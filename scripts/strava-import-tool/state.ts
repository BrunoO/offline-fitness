import { createHash } from 'node:crypto';

/**
 * Remote `sync-state.json`, mirroring the private `RemoteSyncState` in
 * `src/features/backup/services/backupSync.ts`. It is duplicated deliberately:
 * that module cannot be imported here (it reaches AsyncStorage, expo-file-system
 * and expo-crypto), and the desktop tool must write the file the phone reads.
 * The `schemaVersion` gate in `collection.json` is what turns any drift between
 * the two shapes into a refused sync instead of a corrupt restore.
 */
export interface RemoteSyncState {
  syncedAt?: string;
  activityMd5?: Record<string, string>;
  streamMd5?: Record<string, string>;
  altitudeBackupMd5?: Record<string, string>;
  deletedAt?: Record<string, string>;
  profileMd5?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStringMap(value: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry;
  }
  return result;
}

/**
 * Normalizes parsed `sync-state.json` the same way the phone does: malformed
 * nested maps become absent instead of leaking arrays/strings into index
 * operations, and non-string entries are dropped. A corrupt root yields an
 * empty state so the next run rebuilds the index.
 */
export function normalizeRemoteSyncState(value: unknown): RemoteSyncState {
  if (!isPlainRecord(value)) return {};
  const state: RemoteSyncState = {};
  if (typeof value.syncedAt === 'string') state.syncedAt = value.syncedAt;
  if (typeof value.profileMd5 === 'string') state.profileMd5 = value.profileMd5;
  const activityMd5 = normalizeStringMap(value.activityMd5);
  if (activityMd5) state.activityMd5 = activityMd5;
  const streamMd5 = normalizeStringMap(value.streamMd5);
  if (streamMd5) state.streamMd5 = streamMd5;
  const altitudeBackupMd5 = normalizeStringMap(value.altitudeBackupMd5);
  if (altitudeBackupMd5) state.altitudeBackupMd5 = altitudeBackupMd5;
  const deletedAt = normalizeStringMap(value.deletedAt);
  if (deletedAt) state.deletedAt = deletedAt;
  return state;
}

/**
 * md5 hex of string (as UTF-8 bytes) or raw bytes. Node's `createHash('md5')`
 * produces exactly what the phone produces with `expo-crypto`
 * `digestStringAsync`/`digest`, which is the only way the phone's next push
 * sees the tool's files as "already uploaded" and skips them.
 */
export function md5Hex(content: string | Uint8Array): string {
  return createHash('md5').update(content).digest('hex');
}

/**
 * The file name an activity's record and stream share — `<id>.json` in both
 * the `activities/` and `streams/` folders. The app writes the same name in
 * each folder (`backupSync.ts`), so the tool must too; they are distinguished
 * only by their folder, never by the name.
 */
export function recordName(activityId: string): string {
  return `${activityId}.json`;
}
