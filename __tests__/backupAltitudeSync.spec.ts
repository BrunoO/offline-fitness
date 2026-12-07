import * as FileSystem from 'expo-file-system';
import { createHash } from 'crypto';
import { APP_CONFIG } from '@/constants';
import { pullBackupNow, pushBackupNow } from '@/features/backup/services/backupSync';
import * as webdavAuth from '@/features/backup/services/webdavAuth';
import * as webdavTransport from '@/features/backup/services/webdavTransport';
import {
  deleteOriginalAltitudeBackup,
  loadOriginalAltitudeBackup,
  saveOriginalAltitudeBackupIfMissing
} from '@/features/activities/services/altitudeBackup';
import * as Storage from '@/shared/services/storage';
import type { StreamSet } from '@/features/activities/types/stravaActivityStream.model';

jest.mock('@/shared/services/storage');
jest.mock('@/features/backup/services/webdavAuth');
jest.mock('@/features/backup/services/webdavTransport', () => {
  const actual = jest.requireActual(
    '@/features/backup/services/webdavTransport'
  ) as typeof webdavTransport;
  return {
    ...actual,
    ensureDavFolder: jest.fn(),
    getDavFile: jest.fn(),
    getDavFileBytes: jest.fn(),
    putDavFile: jest.fn(),
    deleteDavFile: jest.fn()
  };
});
jest.mock('@/features/profile', () => ({
  loadUserProfile: jest.fn().mockResolvedValue({ weightHistory: [] }),
  saveUserProfile: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('expo-crypto', () => {
  const crypto = jest.requireActual('crypto') as typeof import('crypto');
  const hash = (data: string | Uint8Array): string =>
    crypto.createHash('md5').update(data).digest('hex');
  return {
    CryptoDigestAlgorithm: { MD5: 'MD5' },
    digestStringAsync: jest.fn(async (_algorithm: unknown, value: string) => hash(value)),
    digest: jest.fn(async (_algorithm: unknown, value: Uint8Array) => {
      const hex = hash(value);
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      return bytes.buffer;
    })
  };
});

function md5hex(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex');
}

const mockStorage = Storage as jest.Mocked<typeof Storage>;
const mockAuth = webdavAuth as jest.Mocked<typeof webdavAuth>;
const mockTransport = webdavTransport as jest.Mocked<typeof webdavTransport>;
const RealTransportError = (
  jest.requireActual('@/features/backup/services/webdavTransport') as typeof webdavTransport
).WebDavTransportError;

const sampleStream: StreamSet = {
  latlng: {
    data: [
      [45.18, 5.72],
      [45.181, 5.721]
    ],
    series_type: 'distance',
    original_size: 2,
    resolution: 'high'
  },
  altitude: {
    data: [210, 230],
    series_type: 'distance',
    original_size: 2,
    resolution: 'high'
  }
};

describe('WebDAV sync for original altitude backups', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (FileSystem as unknown as { __clearMockFiles: () => void }).__clearMockFiles();
    mockAuth.loadWebDavConfig.mockResolvedValue({
      baseUrl: 'https://dav.example.com/dav/offline-fitness/default',
      rootUrl: 'https://dav.example.com/dav',
      username: 'alice',
      password: 'secret',
      profile: 'default'
    });
    mockTransport.ensureDavFolder.mockResolvedValue(undefined);
    mockTransport.putDavFile.mockResolvedValue(undefined);
    mockTransport.deleteDavFile.mockResolvedValue(undefined);
    mockStorage.getAllActivitiesKeys.mockResolvedValue([]);
    mockStorage.loadAllActivities.mockResolvedValue([]);
    mockStorage.retrieveActivityTombstones.mockResolvedValue({});
    mockStorage.storeActivityTombstones.mockResolvedValue(undefined);
    mockStorage.storeStringValue.mockResolvedValue(undefined);
    mockStorage.storeMultiActivities.mockResolvedValue(undefined);
  });

  it('pushes local altitude backups, records altitudeBackupMd5, and deletes stale remote backups on revert', async () => {
    const remoteFiles = new Map<string, string>();
    mockTransport.getDavFile.mockImplementation(async (_config, ...segments) => {
      const key = segments.join('/');
      const value = remoteFiles.get(key);
      if (value === undefined) {
        throw new RealTransportError('not found', 404);
      }
      return value;
    });
    mockTransport.putDavFile.mockImplementation(async (_config, ...args) => {
      const content = args.at(-1);
      const key = args.slice(0, -1).join('/');
      remoteFiles.set(key, String(content));
    });
    mockTransport.deleteDavFile.mockImplementation(async (_config, ...segments) => {
      remoteFiles.delete(segments.join('/'));
    });

    saveOriginalAltitudeBackupIfMissing(
      { id: 'recorded-1-1', total_elevation_gain: 740, elev_high: 230, elev_low: 210 },
      sampleStream
    );

    const firstPush = await pushBackupNow();
    expect(firstPush.errors).toEqual([]);
    expect(mockTransport.ensureDavFolder).toHaveBeenCalledWith(
      expect.anything(),
      APP_CONFIG.BACKUP_ALTITUDE_BACKUPS_FOLDER
    );

    const uploadedRaw = remoteFiles.get('altitude-backups/recorded-1-1.json');
    expect(uploadedRaw).toBeDefined();
    const syncState1 = JSON.parse(remoteFiles.get('sync-state.json') ?? '{}') as {
      altitudeBackupMd5?: Record<string, string>;
    };
    expect(syncState1.altitudeBackupMd5?.['recorded-1-1.json']).toBe(md5hex(uploadedRaw!));

    // Second push skips unchanged backup
    mockTransport.putDavFile.mockClear();
    await pushBackupNow();
    const putKeys2 = mockTransport.putDavFile.mock.calls.map(call => call.slice(1, -1).join('/'));
    expect(putKeys2).not.toContain('altitude-backups/recorded-1-1.json');

    // Delete local backup (simulating post-save Revert) -> next push removes it remotely
    deleteOriginalAltitudeBackup('recorded-1-1');
    await pushBackupNow();
    expect(mockTransport.deleteDavFile).toHaveBeenCalledWith(
      expect.anything(),
      APP_CONFIG.BACKUP_ALTITUDE_BACKUPS_FOLDER,
      'recorded-1-1.json'
    );
    expect(remoteFiles.has('altitude-backups/recorded-1-1.json')).toBe(false);
  });

  it('restores missing altitude backups on pull and skips tombstoned ones', async () => {
    const validBackupJson = JSON.stringify({
      activityId: 'recorded-2-1',
      savedAtIso: '2026-12-07T08:00:00.000Z',
      altitude: [210, 230],
      totalElevationGainM: 740,
      elevHigh: 230,
      elevLow: 210
    });

    mockTransport.getDavFile.mockImplementation(async (_config, ...segments) => {
      const key = segments.join('/');
      if (key === 'collection.json') {
        return JSON.stringify({
          appId: APP_CONFIG.BACKUP_APP_ID,
          profile: 'default',
          schemaVersion: APP_CONFIG.BACKUP_SCHEMA_VERSION,
          createdAt: '2026-12-01T00:00:00.000Z'
        });
      }
      if (key === 'sync-state.json') {
        return JSON.stringify({
          activityMd5: {},
          streamMd5: {},
          altitudeBackupMd5: {
            'recorded-2-1.json': md5hex(validBackupJson),
            'deleted-3-1.json': 'deadbeef'
          },
          deletedAt: {
            'deleted-3-1': '2026-12-06T00:00:00.000Z'
          }
        });
      }
      if (key === 'altitude-backups/recorded-2-1.json') {
        return validBackupJson;
      }
      throw new RealTransportError('not found', 404);
    });

    const summary = await pullBackupNow();
    expect(summary.errors).toEqual([]);

    const restored = await loadOriginalAltitudeBackup('recorded-2-1');
    expect(restored?.altitude).toEqual([210, 230]);
    expect(restored?.totalElevationGainM).toBe(740);
    expect(await loadOriginalAltitudeBackup('deleted-3-1')).toBeNull();
  });
});
