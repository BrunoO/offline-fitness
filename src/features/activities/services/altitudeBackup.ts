import { Directory, File, Paths } from 'expo-file-system';
import { APP_CONFIG } from '@/constants';
import type { Activity } from '@/shared';
import type { EncodableStreamSet } from '@/shared/services/streamCodec';
import type { StreamSet } from '../types/stravaActivityStream.model';

export const ALTITUDE_BACKUPS_FOLDER = APP_CONFIG.ALTITUDE_BACKUPS_FOLDER;

export interface OriginalAltitudeBackup {
  activityId: string;
  savedAtIso: string;
  altitude: number[];
  totalElevationGainM: number;
  elevHigh?: number;
  elevLow?: number;
}

function getBackupFolder(): Directory {
  return new Directory(Paths.document, ALTITUDE_BACKUPS_FOLDER);
}

function getBackupFile(activityId: string): File {
  return new File(getBackupFolder(), `${activityId}.json`);
}

function isValidNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(item => typeof item === 'number' && Number.isFinite(item))
  );
}

/**
 * Persists the activity's original recorded altitude series in a sidecar file
 * the first time an elevation correction is saved. Never overwrites an existing
 * backup so repeated corrections always preserve the true recorded baseline.
 */
export function saveOriginalAltitudeBackupIfMissing(
  activity: Pick<Activity, 'id' | 'total_elevation_gain' | 'elev_high' | 'elev_low'>,
  rawStream: StreamSet | null | undefined
): boolean {
  const altitude = rawStream?.altitude?.data;
  if (!altitude || altitude.length === 0) {
    return false;
  }

  const folder = getBackupFolder();
  folder.create({ idempotent: true });
  const file = getBackupFile(activity.id);
  if (file.exists) {
    return false;
  }

  const payload: OriginalAltitudeBackup = {
    activityId: activity.id,
    savedAtIso: new Date().toISOString(),
    altitude: [...altitude],
    totalElevationGainM: activity.total_elevation_gain ?? 0,
    elevHigh: activity.elev_high,
    elevLow: activity.elev_low
  };

  file.writeSync(JSON.stringify(payload));
  return true;
}

/**
 * Reads the saved original altitude sidecar for an activity, or returns `null`
 * if none exists or the file cannot be parsed.
 */
export async function loadOriginalAltitudeBackup(
  activityId: string
): Promise<OriginalAltitudeBackup | null> {
  const file = getBackupFile(activityId);
  if (!file.exists) {
    return null;
  }
  try {
    const raw = await file.text();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const candidate = parsed as Partial<OriginalAltitudeBackup>;
    if (
      typeof candidate.activityId !== 'string' ||
      !isValidNumberArray(candidate.altitude) ||
      typeof candidate.totalElevationGainM !== 'number'
    ) {
      return null;
    }
    return {
      activityId: candidate.activityId,
      savedAtIso: typeof candidate.savedAtIso === 'string' ? candidate.savedAtIso : '',
      altitude: candidate.altitude,
      totalElevationGainM: candidate.totalElevationGainM,
      elevHigh: typeof candidate.elevHigh === 'number' ? candidate.elevHigh : undefined,
      elevLow: typeof candidate.elevLow === 'number' ? candidate.elevLow : undefined
    };
  } catch {
    return null;
  }
}

/**
 * Removes the original altitude sidecar for an activity (e.g. after reverting
 * back to the original altitude or deleting the activity).
 */
export function deleteOriginalAltitudeBackup(activityId: string): void {
  const file = getBackupFile(activityId);
  if (!file.exists) {
    return;
  }
  try {
    file.delete();
  } catch {
    // Non-fatal cleanup error
  }
}

function copySeries<T>(
  series:
    | { data: T[]; series_type?: string; original_size?: number; resolution?: string }
    | undefined
): { data: T[]; series_type: string; original_size: number; resolution: string } | undefined {
  if (!series?.data || series.data.length === 0) {
    return undefined;
  }
  return {
    data: series.data,
    series_type: series.series_type ?? 'distance',
    original_size: series.data.length,
    resolution: series.resolution ?? 'high'
  };
}

/**
 * Rebuilds an `EncodableStreamSet` by restoring the backed-up original altitude
 * array onto the current stream's latlng/time/heartrate series.
 */
export function buildRestoredAltitudeStream(
  rawStream: StreamSet,
  backup: Readonly<OriginalAltitudeBackup>
): EncodableStreamSet {
  return {
    latlng: copySeries(rawStream.latlng),
    time: copySeries(rawStream.time),
    heartrate: copySeries(rawStream.heartrate),
    altitude: {
      data: [...backup.altitude],
      series_type: 'distance',
      original_size: backup.altitude.length,
      resolution: 'high'
    }
  };
}
