import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { GpsTracker, type CaptureOptions } from './gpsTracker';

export const LOW_RESOURCE_MODE_STORAGE_KEY = 'recordingLowResourceMode';

/** Minimum GPS fix interval (ms) when low-resource recording mode is active. */
export const LOW_RESOURCE_GPS_INTERVAL_MS = 3000;

/** Minimum interval (ms) between foreground live-stats UI updates in low-resource mode. */
export const LOW_RESOURCE_UI_THROTTLE_MS = 3000;

const LOW_RESOURCE_MAX_SDK_INT = 29;
const LOW_RESOURCE_MIN_RAM_BYTES = 3 * 1024 * 1024 * 1024;

export async function loadLowResourceRecordingMode(): Promise<boolean> {
  try {
    const raw = await AsyncStorage.getItem(LOW_RESOURCE_MODE_STORAGE_KEY);
    return raw === 'true';
  } catch {
    return false;
  }
}

export async function saveLowResourceRecordingMode(enabled: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(LOW_RESOURCE_MODE_STORAGE_KEY, String(enabled));
  } catch {
    // Non-fatal preference write failure.
  }
}

export async function detectLowResourceDevice(): Promise<boolean> {
  if (Platform.OS === 'android' && Number(Platform.Version) <= LOW_RESOURCE_MAX_SDK_INT) {
    return true;
  }
  try {
    const diag = await GpsTracker.getDeviceDiagnostics();
    const totalMemBytes = diag?.memory?.totalMemBytes;
    if (
      typeof totalMemBytes === 'number' &&
      totalMemBytes > 0 &&
      totalMemBytes < LOW_RESOURCE_MIN_RAM_BYTES
    ) {
      return true;
    }
    return typeof diag?.sdkInt === 'number' && diag.sdkInt <= LOW_RESOURCE_MAX_SDK_INT;
  } catch {
    return false;
  }
}

/**
 * Resolves low-resource mode: honors an explicit user preference when one
 * exists, otherwise auto-detects for this device (older Android or low RAM)
 * and persists the result so the Settings toggle reflects it.
 */
export async function resolveLowResourceRecordingMode(): Promise<boolean> {
  try {
    const stored = await AsyncStorage.getItem(LOW_RESOURCE_MODE_STORAGE_KEY);
    if (stored !== null) {
      return stored === 'true';
    }
    const detected = await detectLowResourceDevice();
    await saveLowResourceRecordingMode(detected);
    return detected;
  } catch {
    return loadLowResourceRecordingMode();
  }
}

export function allowsLiveRecordingProcessing(
  capture: Pick<CaptureOptions, 'lowPowerMode'>
): boolean {
  return capture.lowPowerMode !== true;
}

export function shouldAttachHeartRateToCapture(
  capture: Pick<CaptureOptions, 'lowPowerMode'>,
  isHeartRateConnected: boolean
): boolean {
  return allowsLiveRecordingProcessing(capture) || isHeartRateConnected;
}

/**
 * Adjusts capture options for low-resource recording mode: relaxes the GPS
 * interval to at least 3 s, disables barometer/NMEA callbacks, and signals
 * `lowPowerMode: true` so the native service throttles disk/notification I/O.
 */
export function applyLowResourceCaptureOptions(
  base: CaptureOptions,
  enabled: boolean
): CaptureOptions {
  if (!enabled) {
    return base;
  }
  return {
    ...base,
    intervalMs: Math.max(base.intervalMs, LOW_RESOURCE_GPS_INTERVAL_MS),
    useBarometer: false,
    lowPowerMode: true
  };
}
