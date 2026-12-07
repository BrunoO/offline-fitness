import * as FileSystem from 'expo-file-system';
import {
  buildRestoredAltitudeStream,
  deleteOriginalAltitudeBackup,
  loadOriginalAltitudeBackup,
  saveOriginalAltitudeBackupIfMissing
} from '@/features/activities/services/altitudeBackup';
import type { StreamSet } from '@/features/activities/types/stravaActivityStream.model';

const sampleStream: StreamSet = {
  latlng: {
    data: [
      [45.18, 5.72],
      [45.181, 5.721],
      [45.182, 5.722]
    ],
    series_type: 'distance',
    original_size: 3,
    resolution: 'high'
  },
  altitude: {
    data: [210, 225, 215],
    series_type: 'distance',
    original_size: 3,
    resolution: 'high'
  },
  time: {
    data: [0, 10, 20],
    series_type: 'distance',
    original_size: 3,
    resolution: 'high'
  }
};

describe('altitudeBackup sidecar service', () => {
  beforeEach(() => {
    (FileSystem as unknown as { __clearMockFiles: () => void }).__clearMockFiles();
  });

  it('saves original altitude once and never overwrites on subsequent calls', async () => {
    const activity = {
      id: 'recorded-123-1',
      total_elevation_gain: 740,
      elev_high: 225,
      elev_low: 210
    };

    expect(saveOriginalAltitudeBackupIfMissing(activity, sampleStream)).toBe(true);

    // Second call with altered altitude must not overwrite the original backup
    const modifiedStream: StreamSet = {
      ...sampleStream,
      altitude: {
        data: [212, 212.5, 213],
        series_type: 'distance',
        original_size: 3,
        resolution: 'high'
      }
    };
    expect(
      saveOriginalAltitudeBackupIfMissing(
        { id: 'recorded-123-1', total_elevation_gain: 5, elev_high: 213, elev_low: 212 },
        modifiedStream
      )
    ).toBe(false);

    const loaded = await loadOriginalAltitudeBackup('recorded-123-1');
    expect(loaded).not.toBeNull();
    expect(loaded?.altitude).toEqual([210, 225, 215]);
    expect(loaded?.totalElevationGainM).toBe(740);
    expect(loaded?.elevHigh).toBe(225);
    expect(loaded?.elevLow).toBe(210);
  });

  it('deletes the backup cleanly and returns null afterward', async () => {
    saveOriginalAltitudeBackupIfMissing(
      { id: 'act-del-1', total_elevation_gain: 42, elev_high: 225, elev_low: 210 },
      sampleStream
    );
    expect(await loadOriginalAltitudeBackup('act-del-1')).not.toBeNull();

    deleteOriginalAltitudeBackup('act-del-1');
    expect(await loadOriginalAltitudeBackup('act-del-1')).toBeNull();
  });

  it('rebuilds an EncodableStreamSet with restored original altitude', () => {
    const encodable = buildRestoredAltitudeStream(sampleStream, {
      activityId: 'recorded-123-1',
      savedAtIso: '2026-12-07T08:00:00.000Z',
      altitude: [200, 205, 210],
      totalElevationGainM: 10,
      elevHigh: 210,
      elevLow: 200
    });

    expect(encodable.altitude?.data).toEqual([200, 205, 210]);
    expect(encodable.latlng?.data).toEqual(sampleStream.latlng?.data);
    expect(encodable.time?.data).toEqual(sampleStream.time?.data);
  });

  it('returns false when stream has no altitude data', () => {
    expect(
      saveOriginalAltitudeBackupIfMissing(
        { id: 'no-alt-1', total_elevation_gain: 0, elev_high: 0, elev_low: 0 },
        { latlng: sampleStream.latlng }
      )
    ).toBe(false);
  });
});
