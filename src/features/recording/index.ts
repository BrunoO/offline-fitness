export { appendHeartRateSample, heartRateLogUri, readHeartRateLog } from './services/heartRateLog';
export type { ReadHeartRateLogResult } from './services/heartRateLog';
export {
  applyLowResourceCaptureOptions,
  loadLowResourceRecordingMode,
  LOW_RESOURCE_GPS_INTERVAL_MS,
  LOW_RESOURCE_MODE_STORAGE_KEY,
  LOW_RESOURCE_UI_THROTTLE_MS,
  saveLowResourceRecordingMode
} from './services/lowResourceMode';
export { discardSessionForActivity, sweepExpiredSessions } from './services/fixLog';
export { writeStreamFile } from './services/writeStreamFile';
export { GpsTracker, gpsTrackerEvents } from './services/gpsTracker';
export type {
  FixLogEntry,
  GpsTrackerCapabilities,
  LiveStats,
  LocationUpdate,
  RecordingMeta,
  RecordingPhase,
  Profile,
  RecordingState,
  RecordingSummary
} from './services/gpsTracker';
export type { HeartRateSample } from './types/heartRate';
