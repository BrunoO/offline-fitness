import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  allowsLiveRecordingProcessing,
  applyLowResourceCaptureOptions,
  loadLowResourceRecordingMode,
  LOW_RESOURCE_GPS_INTERVAL_MS,
  LOW_RESOURCE_MODE_STORAGE_KEY,
  saveLowResourceRecordingMode,
  shouldAttachHeartRateToCapture
} from '@/features/recording/services/lowResourceMode';
import { PROFILE_CAPTURE_OPTIONS } from '@/features/recording/services/profiles';

describe('lowResourceMode', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  it('defaults to false and persists true/false to AsyncStorage', async () => {
    expect(await loadLowResourceRecordingMode()).toBe(false);

    await saveLowResourceRecordingMode(true);
    expect(await AsyncStorage.getItem(LOW_RESOURCE_MODE_STORAGE_KEY)).toBe('true');
    expect(await loadLowResourceRecordingMode()).toBe(true);

    await saveLowResourceRecordingMode(false);
    expect(await loadLowResourceRecordingMode()).toBe(false);
  });

  it('returns base capture options unchanged when disabled', () => {
    const running = PROFILE_CAPTURE_OPTIONS.running;
    expect(applyLowResourceCaptureOptions(running, false)).toBe(running);
  });

  it('relaxes GPS interval to at least 3 s, disables barometer, and sets lowPowerMode when enabled', () => {
    const runningLow = applyLowResourceCaptureOptions(PROFILE_CAPTURE_OPTIONS.running, true);
    expect(runningLow.intervalMs).toBe(LOW_RESOURCE_GPS_INTERVAL_MS);
    expect(runningLow.useBarometer).toBe(false);
    expect(runningLow.lowPowerMode).toBe(true);
    expect(runningLow.minDistanceM).toBe(PROFILE_CAPTURE_OPTIONS.running.minDistanceM);

    // Hiking already uses 4000 ms (> 3000 ms), so its interval is preserved.
    const hikingLow = applyLowResourceCaptureOptions(PROFILE_CAPTURE_OPTIONS.hiking, true);
    expect(hikingLow.intervalMs).toBe(4000);
    expect(hikingLow.useBarometer).toBe(false);
    expect(hikingLow.lowPowerMode).toBe(true);
  });

  it('keeps rehydrated low-resource sessions out of live processing unless heart rate is connected', () => {
    const regularCapture = PROFILE_CAPTURE_OPTIONS.running;
    const lowResourceCapture = applyLowResourceCaptureOptions(regularCapture, true);

    expect(allowsLiveRecordingProcessing(regularCapture)).toBe(true);
    expect(allowsLiveRecordingProcessing(lowResourceCapture)).toBe(false);
    expect(shouldAttachHeartRateToCapture(lowResourceCapture, false)).toBe(false);
    expect(shouldAttachHeartRateToCapture(lowResourceCapture, true)).toBe(true);
  });
});
