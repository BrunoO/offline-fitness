import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CaptureOptions } from './gpsTracker';

export const LOW_RESOURCE_MODE_STORAGE_KEY = 'recordingLowResourceMode';

/** Minimum GPS fix interval (ms) when low-resource recording mode is active. */
export const LOW_RESOURCE_GPS_INTERVAL_MS = 3000;

/** Minimum interval (ms) between foreground live-stats UI updates in low-resource mode. */
export const LOW_RESOURCE_UI_THROTTLE_MS = 3000;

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
