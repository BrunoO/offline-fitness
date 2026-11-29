import * as Location from 'expo-location';
import { useCallback, useState } from 'react';
import { PermissionsAndroid, Platform } from 'react-native';

/** Android 12 (API 31) introduced Approximate vs. Precise foreground location grants. */
const ANDROID_12_API_LEVEL = 31;
/** Android 13 (API 33) is where POST_NOTIFICATIONS became a runtime permission. */
const ANDROID_13_API_LEVEL = 33;

export interface RecordingPermissions {
  isLocationGranted: boolean;
  isPreciseLocationGranted: boolean;
  isNotificationGranted: boolean;
  /**
   * Asks for the foreground location grant (through expo-location, like the
   * maps feature) and for the notification permission.
   *
   * On Android 12+, verifies that Precise (`ACCESS_FINE_LOCATION`) was granted
   * rather than Approximate-only, since coarse fixes (~1-2 km) are rejected by
   * the recording accuracy ceiling.
   *
   * A refused notification is not fatal: the service runs, the notification is
   * simply hidden. A refused or coarse-only location grant stops the recording.
   */
  requestPermissions: () => Promise<boolean>;
}

export async function verifyPreciseLocationGrant(
  platform: string,
  platformVersion: number,
  checkFinePermission: typeof PermissionsAndroid.check | undefined
): Promise<boolean> {
  if (platform !== 'android' || platformVersion < ANDROID_12_API_LEVEL) {
    return true;
  }
  if (typeof checkFinePermission !== 'function') {
    return false;
  }
  try {
    return await checkFinePermission(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
  } catch {
    return false;
  }
}

const hasPreciseLocationGrant = (): Promise<boolean> =>
  verifyPreciseLocationGrant(Platform.OS, Number(Platform.Version), PermissionsAndroid.check);

const requestNotificationPermission = async (): Promise<boolean> => {
  if (Platform.OS !== 'android' || Number(Platform.Version) < ANDROID_13_API_LEVEL) {
    return true;
  }
  const result = await PermissionsAndroid.request(
    PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
  );
  return result === PermissionsAndroid.RESULTS.GRANTED;
};

/**
 * The app owns the recording permissions (D5): the module declares them and
 * asks for none.
 */
export function useRecordingPermissions(): RecordingPermissions {
  const [isLocationGranted, setIsLocationGranted] = useState(false);
  const [isPreciseLocationGranted, setIsPreciseLocationGranted] = useState(false);
  const [isNotificationGranted, setIsNotificationGranted] = useState(false);

  const requestPermissions = useCallback(async (): Promise<boolean> => {
    const location = await Location.requestForegroundPermissionsAsync();
    const isLocationAllowed = location.status === 'granted';
    const isPrecise = isLocationAllowed ? await hasPreciseLocationGrant() : false;
    setIsLocationGranted(isLocationAllowed);
    setIsPreciseLocationGranted(isPrecise);

    const isNotificationAllowed = await requestNotificationPermission();
    setIsNotificationGranted(isNotificationAllowed);

    return isLocationAllowed && isPrecise;
  }, []);

  return {
    isLocationGranted,
    isPreciseLocationGranted,
    isNotificationGranted,
    requestPermissions
  };
}
