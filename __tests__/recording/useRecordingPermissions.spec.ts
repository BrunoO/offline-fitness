import { PermissionsAndroid } from 'react-native';
import { verifyPreciseLocationGrant } from '@/features/recording/hooks/useRecordingPermissions';

describe('verifyPreciseLocationGrant', () => {
  it('rejects approximate-only Android 12 grants', async () => {
    const checkFinePermission = jest.fn(async () => false);

    await expect(verifyPreciseLocationGrant('android', 31, checkFinePermission)).resolves.toBe(
      false
    );
    expect(checkFinePermission).toHaveBeenCalledWith(
      PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION
    );
  });

  it('fails closed when the precise permission check is unavailable or throws', async () => {
    await expect(verifyPreciseLocationGrant('android', 31, undefined)).resolves.toBe(false);
    await expect(
      verifyPreciseLocationGrant('android', 31, async () => {
        throw new Error('permission bridge unavailable');
      })
    ).resolves.toBe(false);
  });

  it('does not require Android 12 precise-grant checks on other platforms or older Android', async () => {
    await expect(verifyPreciseLocationGrant('ios', 0, undefined)).resolves.toBe(true);
    await expect(verifyPreciseLocationGrant('android', 30, undefined)).resolves.toBe(true);
  });
});
