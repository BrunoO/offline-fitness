import AsyncStorage from '@react-native-async-storage/async-storage';

import { heartRateService } from '@/features/heart-rate/services/heartRate';
import type {
  HeartRateBatteryLevelEvent,
  HeartRateConnectionStateEvent,
  HeartRateDevice,
  HeartRateSampleEvent,
  HeartRateScanStateEvent
} from '../../modules/heart-rate/src';

type HeartRateEventPayload =
  | HeartRateBatteryLevelEvent
  | HeartRateConnectionStateEvent
  | HeartRateDevice
  | HeartRateSampleEvent
  | HeartRateScanStateEvent;
type MockListener = (payload: unknown) => void;
type AsyncMock = jest.Mock<Promise<unknown>, unknown[]>;
interface MockNativeModule {
  getCapabilities: AsyncMock;
  startScan: AsyncMock;
  stopScan: AsyncMock;
  connectToDevice: AsyncMock;
  disconnectFromDevice: AsyncMock;
  startHrStreaming: AsyncMock;
  stopHrStreaming: AsyncMock;
  getConnectedDeviceId: AsyncMock;
}

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn()
  }
}));

const mockListeners: Record<string, MockListener[]> = {};

jest.mock('../../modules/heart-rate/src', () => {
  const mockNative = {
    getCapabilities: jest
      .fn()
      .mockResolvedValue({ canScan: true, canConnect: true, platform: 'android' }),
    startScan: jest.fn().mockResolvedValue(undefined),
    stopScan: jest.fn().mockResolvedValue(undefined),
    connectToDevice: jest.fn().mockResolvedValue(undefined),
    disconnectFromDevice: jest.fn().mockResolvedValue(undefined),
    startHrStreaming: jest.fn().mockResolvedValue(undefined),
    stopHrStreaming: jest.fn().mockResolvedValue(undefined),
    getConnectedDeviceId: jest.fn().mockResolvedValue(null)
  };
  (globalThis as typeof globalThis & { __mockNative: MockNativeModule }).__mockNative = mockNative;
  const registerListener = <Payload>(
    event: string,
    callback: (payload: Payload) => void
  ): { remove: () => void } => {
    (mockListeners[event] ??= []).push(payload => callback(payload as Payload));
    return { remove: () => undefined };
  };
  return {
    __esModule: true,
    HeartRate: mockNative,
    heartRateEvents: {
      addDeviceFoundListener: jest.fn((callback: (payload: HeartRateDevice) => void) =>
        registerListener('onDeviceFound', callback)
      ),
      addScanStateListener: jest.fn((callback: (payload: HeartRateScanStateEvent) => void) =>
        registerListener('onScanStateChanged', callback)
      ),
      addConnectionStateListener: jest.fn(
        (callback: (payload: HeartRateConnectionStateEvent) => void) =>
          registerListener('onConnectionStateChanged', callback)
      ),
      addHeartRateListener: jest.fn((callback: (payload: HeartRateSampleEvent) => void) =>
        registerListener('onHeartRate', callback)
      ),
      addBatteryLevelListener: jest.fn((callback: (payload: HeartRateBatteryLevelEvent) => void) =>
        registerListener('onBatteryLevel', callback)
      )
    }
  };
});

const mockNative = (globalThis as typeof globalThis & { __mockNative: MockNativeModule })
  .__mockNative;

function emit(event: string, payload: HeartRateEventPayload): void {
  (mockListeners[event] ?? []).forEach(cb => cb(payload));
}

describe('heartRateService', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    jest.mocked(AsyncStorage.getItem).mockResolvedValue(null);
    jest.mocked(AsyncStorage.setItem).mockResolvedValue(undefined);
    jest.mocked(AsyncStorage.removeItem).mockResolvedValue(undefined);
    await heartRateService.ready();
  });

  it('starts with disconnected state', () => {
    const state = heartRateService.getState();
    expect(state.connectionState).toBe('disconnected');
    expect(state.liveHr).toBeNull();
  });

  it('startScan clears devices and sets scanning via event', async () => {
    await heartRateService.startScan();
    expect(mockNative.startScan).toHaveBeenCalled();
    emit('onScanStateChanged', { scanning: true });
    expect(heartRateService.getState().scanning).toBe(true);
  });

  it('dedups discovered devices', () => {
    emit('onDeviceFound', { id: 'A', name: 'Polar H10', rssi: -40 });
    emit('onDeviceFound', { id: 'A', name: 'Polar H10', rssi: -40 });
    emit('onDeviceFound', { id: 'B', name: 'Polar H9', rssi: -60 });
    expect(heartRateService.getState().devices).toHaveLength(2);
  });

  it('connect persists and calls native connect', async () => {
    await heartRateService.connect('A', 'Polar H10');
    expect(AsyncStorage.setItem).toHaveBeenCalledWith('heartRateDeviceId', 'A');
    expect(AsyncStorage.setItem).toHaveBeenCalledWith('heartRateDeviceName', 'Polar H10');
    expect(mockNative.connectToDevice).toHaveBeenCalledWith('A');
    expect(heartRateService.getState().connectedDevice).toEqual({ id: 'A', name: 'Polar H10' });
  });

  it('updates live HR on sample event', () => {
    emit('onHeartRate', { deviceId: 'A', hr: 72, rrMs: [830], contact: true, receivedAt: 1000 });
    const state = heartRateService.getState();
    expect(state.liveHr).toBe(72);
    expect(state.liveRrMs).toEqual([830]);
  });

  it('ignores heart-rate samples from a different (stale) device id', async () => {
    await heartRateService.connect('A', 'Polar H10');
    emit('onConnectionStateChanged', { deviceId: 'A', state: 'connected' });
    emit('onHeartRate', { deviceId: 'A', hr: 72, rrMs: [830], contact: true, receivedAt: 1000 });
    expect(heartRateService.getState().liveHr).toBe(72);

    emit('onHeartRate', { deviceId: 'B', hr: 190, rrMs: [], contact: true, receivedAt: 1100 });
    expect(heartRateService.getState().liveHr).toBe(72);
  });

  it('disconnect clears live state without wiping persisted device from storage', async () => {
    await heartRateService.connect('A', 'Polar H10');
    jest.clearAllMocks();

    await heartRateService.disconnect();
    expect(AsyncStorage.removeItem).not.toHaveBeenCalled();
    expect(mockNative.disconnectFromDevice).toHaveBeenCalledWith('A');
    expect(heartRateService.getState().connectionState).toBe('disconnected');
    expect(heartRateService.getState().liveHr).toBeNull();
  });

  it('forget clears state and removes device from storage', async () => {
    await heartRateService.connect('A', 'Polar H10');
    jest.clearAllMocks();

    await heartRateService.forget();
    expect(AsyncStorage.removeItem).toHaveBeenCalledWith('heartRateDeviceId');
    expect(AsyncStorage.removeItem).toHaveBeenCalledWith('heartRateDeviceName');
    expect(heartRateService.getState().connectedDevice).toBeNull();
    expect(heartRateService.getState().liveHr).toBeNull();
  });
});
