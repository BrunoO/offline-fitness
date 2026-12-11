import { PROFILE_FILTER_OPTIONS } from './profiles';
import type { FilterOptions } from './profiles';
import type { FixLogEntry, Profile, RecordingMeta } from './gpsTracker';
import type { HeartRateSample } from '../types/heartRate';
import type { EncodableStreamSet } from '@/shared/services/streamCodec';
import {
  BARO_BIAS_ALPHA,
  BARO_WEIGHT_BARO,
  BARO_WEIGHT_GPS,
  barometricAltitude,
  clampBarometricStep,
  HYSTERESIS_THRESHOLD_BARO_M,
  HYSTERESIS_THRESHOLD_GPS_M,
  PROFILE_MAX_VERTICAL_SPEED_MPS,
  SLOPE_DEADBAND_BARO_M,
  SLOPE_DEADBAND_GPS_M,
  SMOOTHING_ALPHA,
  updateSlopeWindow
} from './slope';
import type { AltitudeSample } from './slope';
import { SplitDetector } from './splits';
import type { SplitEvent } from './splits';

const AUTO_PAUSE_DURATION_MS = 3_000;
/** Dual-threshold hysteresis: exiting auto-pause requires 1.5x stationary speed to avoid chatter. */
const AUTO_PAUSE_RESUME_SPEED_MULTIPLIER = 1.5;
/** Half-window (7 -> 15-point symmetric centered moving average) for batch replay altitude smoothing. */
const REPLAY_ALTITUDE_SMOOTH_HALF_WINDOW = 7;
/** Batch replay elevation hysteresis deadband (3.5 m) suppressing residual pocket/GPS chatter while preserving real climbs. */
const REPLAY_HYSTERESIS_THRESHOLD_M = HYSTERESIS_THRESHOLD_GPS_M;

const roundCoordinate = (value: number): number => Math.round(value * 1e6) / 1e6;
const roundElevation = (value: number): number => Math.round(value * 10) / 10;

export interface ReplayResult {
  stream: EncodableStreamSet;
  segments: { startIndex: number; endIndex: number }[];
  stats: {
    distanceMeters: number;
    elapsedTimeSec: number;
    movingTimeSec: number;
    elevationGainMeters: number;
    elevationLossMeters: number;
    maxSpeedMetersPerSec: number;
    averageSpeedMetersPerSec: number;
    averageHeartRate?: number;
    maxHeartRate?: number;
  };
  rejected: { index: number; reason: string }[];
  skipped: number;
  recovered: boolean;
  splits: SplitEvent[];
  autoPausedCount: number;
}

interface AltitudeState {
  smoothed: number | null;
  anchor: number | null;
  gain: number;
  loss: number;
  baselineBaro: number | null;
  lastBaroAlt: number | null;
  lastBaroTimeMs: number | null;
  geoid: number | null;
  samples: AltitudeSample[];
  cumulativeDistance: number;
  slope: number;
}

interface ReplayContext {
  meta: RecordingMeta;
  filterOptions: FilterOptions;
  isSwimming: boolean;
  fixes: FixLogEntry[];
  heartRateSamples: HeartRateSample[];
  latlng: [number, number][];
  altitude: number[];
  time: number[];
  heartrate: (number | null)[];
  segments: { startIndex: number; endIndex: number }[];
  rejected: { index: number; reason: string }[];
  distanceMeters: number;
  maxSpeedMps: number;
  lastAccepted: FixLogEntry | null;
  altitudeState: AltitudeState;
  currentSegmentStart: number | null;
  belowThresholdSince: number | null;
  autoPausedSince: number | null;
  autoPauseGaps: { startMs: number; endMs: number }[];
  splits: SplitEvent[];
  autoPausedCount: number;
  splitDetector: SplitDetector;
  firstKnownEle: number | null;
  lastKnownEle: number | null;
  firstKnownGeoid: number | null;
  lastKnownGeoid: number | null;
  hasBarometer: boolean;
}

function createAltitudeState(): AltitudeState {
  return {
    smoothed: null,
    anchor: null,
    gain: 0,
    loss: 0,
    baselineBaro: null,
    lastBaroAlt: null,
    lastBaroTimeMs: null,
    geoid: null,
    samples: [],
    cumulativeDistance: 0,
    slope: 0
  };
}

function fuseBarometer(
  state: AltitudeState,
  msl: number | null,
  pressure: number,
  timestampMs: number,
  stepDistance: number,
  maxVerticalSpeedMps: number
): number | null {
  const rawBaroAlt = barometricAltitude(pressure);
  const dtMs = state.lastBaroTimeMs !== null ? timestampMs - state.lastBaroTimeMs : 0;
  const baroAlt = clampBarometricStep(
    rawBaroAlt,
    state.lastBaroAlt,
    dtMs,
    maxVerticalSpeedMps,
    stepDistance
  );
  state.lastBaroAlt = baroAlt;
  state.lastBaroTimeMs = timestampMs;

  if (state.baselineBaro == null) {
    if (msl == null) {
      return null;
    }
    state.baselineBaro = baroAlt - msl;
    return msl;
  }
  const baroDerived = baroAlt - state.baselineBaro;
  if (msl == null) {
    return baroDerived;
  }
  state.baselineBaro += BARO_BIAS_ALPHA * (baroAlt - msl - state.baselineBaro);
  return BARO_WEIGHT_GPS * msl + BARO_WEIGHT_BARO * baroDerived;
}

function applyHysteresis(
  state: AltitudeState,
  smoothed: number,
  isSwimming: boolean,
  threshold: number
): void {
  if (isSwimming) {
    state.gain = 0;
    state.loss = 0;
    state.slope = 0;
    return;
  }
  if (state.anchor == null) {
    state.anchor = smoothed;
    return;
  }
  const delta = smoothed - state.anchor;
  if (delta >= threshold) {
    state.gain += delta;
    state.anchor = smoothed;
  } else if (delta <= -threshold) {
    state.loss += Math.abs(delta);
    state.anchor = smoothed;
  }
}

function resolveMslAltitude(
  state: AltitudeState,
  location: FixLogEntry,
  ctx: ReplayContext
): number | null {
  const effectiveEle = location.ele ?? ctx.lastKnownEle ?? ctx.firstKnownEle;
  if (location.ele != null) {
    ctx.lastKnownEle = location.ele;
  }

  // Backfill early fixes if NMEA GGA arrived later in the session,
  // preventing an artificial ~40m drop at the beginning of the recording.
  const effectiveGeoid = location.geoid ?? ctx.lastKnownGeoid ?? ctx.firstKnownGeoid;
  if (location.geoid != null) {
    ctx.lastKnownGeoid = location.geoid;
  }

  let msl: number | null = effectiveEle;
  if (msl != null && effectiveGeoid != null) {
    msl -= effectiveGeoid;
  }
  state.geoid = effectiveGeoid ?? state.geoid;
  return msl;
}

function sampleAltitude(
  state: AltitudeState,
  location: FixLogEntry,
  stepDistance: number,
  isSwimming: boolean,
  ctx: ReplayContext
): { smoothed: number; gain: number; loss: number } {
  const msl = resolveMslAltitude(state, location, ctx);

  let estimated: number | null = msl;
  if (location.pressure != null) {
    const maxVerticalSpeedMps = PROFILE_MAX_VERTICAL_SPEED_MPS[ctx.meta.profile as Profile] ?? 1.0;
    estimated = fuseBarometer(
      state,
      msl,
      location.pressure,
      location.t,
      stepDistance,
      maxVerticalSpeedMps
    );
  }

  state.cumulativeDistance += stepDistance;

  if (estimated == null) {
    return { smoothed: state.smoothed ?? 0, gain: state.gain, loss: state.loss };
  }

  const smoothed =
    state.smoothed == null
      ? estimated
      : SMOOTHING_ALPHA * estimated + (1 - SMOOTHING_ALPHA) * state.smoothed;
  state.smoothed = smoothed;

  if (isSwimming) {
    state.gain = 0;
    state.loss = 0;
    state.slope = 0;
    return { smoothed, gain: 0, loss: 0 };
  }

  // Derive hysteresis threshold and slope deadband per fix: fixes with barometric
  // pressure use tighter thresholds, while GPS-only fixes use wider deadbands to absorb vertical drift.
  const threshold =
    location.pressure != null ? HYSTERESIS_THRESHOLD_BARO_M : HYSTERESIS_THRESHOLD_GPS_M;
  const slopeDeadband = location.pressure != null ? SLOPE_DEADBAND_BARO_M : SLOPE_DEADBAND_GPS_M;
  applyHysteresis(state, smoothed, isSwimming, threshold);
  state.slope =
    updateSlopeWindow(
      state.samples,
      state.cumulativeDistance,
      smoothed,
      location.t,
      state.slope,
      slopeDeadband
    ) ?? 0;

  return { smoothed, gain: state.gain, loss: state.loss };
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const clampedA = Math.min(1, Math.max(0, a));
  const c = 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA));
  return R * c;
}

function isStationaryDrift(
  fix: FixLogEntry,
  lastAccepted: FixLogEntry,
  dist: number,
  deltaMs: number,
  filterOptions: FilterOptions
): boolean {
  if (!filterOptions.driftSuppressionEnabled) {
    return false;
  }
  let speed: number;
  if (fix.speed != null) {
    speed = fix.speed;
  } else if (deltaMs > 0) {
    speed = dist / (deltaMs / 1000);
  } else {
    speed = 0;
  }
  return speed < filterOptions.stationarySpeedThreshold;
}

function preAutoPauseFilterReason(
  fix: FixLogEntry,
  lastAccepted: FixLogEntry | null,
  filterOptions: FilterOptions,
  crossedManualPause: boolean
): string | null {
  if (fix.hAcc > filterOptions.maxAccuracyMeters) {
    return 'accuracy';
  }
  if (lastAccepted === null) {
    return null;
  }
  if (fix.t <= lastAccepted.t) {
    return 'stale-timestamp';
  }
  if (crossedManualPause) {
    return null;
  }
  const deltaMs = fix.t - lastAccepted.t;
  if (deltaMs < filterOptions.minIntervalMs) {
    return 'interval-too-short';
  }
  const dist = haversineMeters(lastAccepted.lat, lastAccepted.lon, fix.lat, fix.lon);
  if (deltaMs > 0) {
    const speed = dist / (deltaMs / 1000);
    if (speed > filterOptions.maxSpeedMps) {
      return 'speed-jump';
    }
  }
  return null;
}

function postAutoPauseFilterReason(
  fix: FixLogEntry,
  lastAccepted: FixLogEntry | null,
  filterOptions: FilterOptions,
  meta: RecordingMeta,
  crossedManualPause: boolean
): string | null {
  if (lastAccepted === null || crossedManualPause) {
    return null;
  }
  const deltaMs = fix.t - lastAccepted.t;
  const dist = haversineMeters(lastAccepted.lat, lastAccepted.lon, fix.lat, fix.lon);
  if (dist < meta.capture.minDistanceM) {
    return 'min-distance';
  }
  if (isStationaryDrift(fix, lastAccepted, dist, deltaMs, filterOptions)) {
    return 'stationary-drift';
  }
  return null;
}

function isManualPauseBetween(
  manualPauses: RecordingMeta['pauses'],
  prevT: number,
  currT: number
): boolean {
  return manualPauses.some(pause => pause.startUtcMs >= prevT && pause.startUtcMs < currT);
}

function firstManualPauseStartBetween(
  manualPauses: RecordingMeta['pauses'],
  prevT: number,
  currT: number
): number | null {
  let earliest: number | null = null;
  for (const pause of manualPauses) {
    if (pause.startUtcMs >= prevT && pause.startUtcMs < currT) {
      if (earliest === null || pause.startUtcMs < earliest) {
        earliest = pause.startUtcMs;
      }
    }
  }
  return earliest;
}

function computeSpeed(
  fix: FixLogEntry,
  lastAccepted: FixLogEntry | null,
  stepDistance: number
): number {
  if (fix.speed != null) {
    return fix.speed;
  }
  if (lastAccepted && fix.t > lastAccepted.t) {
    return stepDistance / ((fix.t - lastAccepted.t) / 1000);
  }
  return 0;
}

function handleManualPauseBoundary(ctx: ReplayContext, fix: FixLogEntry): void {
  if (ctx.lastAccepted === null) {
    return;
  }
  const pauses = ctx.meta.pauses ?? [];
  const pauseStart = firstManualPauseStartBetween(pauses, ctx.lastAccepted.t, fix.t);
  if (pauseStart === null) {
    return;
  }
  if (ctx.currentSegmentStart !== null) {
    ctx.segments.push({ startIndex: ctx.currentSegmentStart, endIndex: ctx.latlng.length - 1 });
    ctx.currentSegmentStart = null;
  }
  if (ctx.autoPausedSince !== null) {
    if (pauseStart > ctx.autoPausedSince) {
      ctx.autoPauseGaps.push({ startMs: ctx.autoPausedSince, endMs: pauseStart });
    }
    ctx.autoPausedSince = null;
  }
  ctx.belowThresholdSince = null;
  // A manual pause can span minutes or hours, so the altitude on the next fix
  // is unrelated to the one before the pause. Reset the hysteresis anchor
  // (mirroring ActivityProfile/AltitudeProcessor.resetAnchor on pause/resume in
  // the legacy library) so the gap is not counted as climb or descent.
  ctx.altitudeState.anchor = null;
  ctx.altitudeState.lastBaroAlt = null;
  ctx.altitudeState.lastBaroTimeMs = null;
}

function handleAutoPause(
  ctx: ReplayContext,
  fix: FixLogEntry,
  speed: number
): { isPaused: boolean; justResumed: boolean } {
  const enterThreshold = ctx.filterOptions.stationarySpeedThreshold;
  const exitThreshold = enterThreshold * AUTO_PAUSE_RESUME_SPEED_MULTIPLIER;

  if (ctx.autoPausedSince !== null) {
    if (speed >= exitThreshold) {
      ctx.autoPauseGaps.push({ startMs: ctx.autoPausedSince, endMs: fix.t });
      ctx.autoPausedSince = null;
      ctx.belowThresholdSince = null;
      // Reset altitude hysteresis anchor so barometric drift during a stop is not counted as climb/descent.
      ctx.altitudeState.anchor = null;
      ctx.altitudeState.lastBaroAlt = null;
      ctx.altitudeState.lastBaroTimeMs = null;
      return { isPaused: false, justResumed: true };
    }
    return { isPaused: true, justResumed: false };
  }

  if (speed < enterThreshold) {
    ctx.belowThresholdSince ??= fix.t;
    if (fix.t - ctx.belowThresholdSince >= AUTO_PAUSE_DURATION_MS) {
      ctx.autoPausedSince = ctx.belowThresholdSince;
      if (ctx.currentSegmentStart !== null && ctx.latlng.length > 0) {
        ctx.segments.push({ startIndex: ctx.currentSegmentStart, endIndex: ctx.latlng.length - 1 });
        ctx.currentSegmentStart = null;
      }
      return { isPaused: true, justResumed: false };
    }
  } else {
    ctx.belowThresholdSince = null;
  }
  return { isPaused: false, justResumed: false };
}

function computeActiveElapsedMsAt(ctx: ReplayContext, timestampMs: number): number {
  const startedAt = ctx.meta.startedAtUtcMs;
  const rawElapsedMs = Math.max(0, timestampMs - startedAt);
  const pauses = ctx.meta.pauses ?? [];

  let manualPauseMs = 0;
  for (const pause of pauses) {
    if (pause.startUtcMs >= timestampMs) continue;
    const end = Math.min(pause.endUtcMs ?? timestampMs, timestampMs);
    manualPauseMs += Math.max(0, end - pause.startUtcMs);
  }

  let autoPauseMs = 0;
  for (const gap of ctx.autoPauseGaps) {
    if (gap.startMs >= timestampMs) continue;
    const end = Math.min(gap.endMs, timestampMs);
    autoPauseMs += subtractManualPauses(gap.startMs, end, pauses, timestampMs);
  }

  return Math.max(0, rawElapsedMs - manualPauseMs - autoPauseMs);
}

const HR_MATCH_WINDOW_MS = 10_000;

/**
 * Heart rate for one accepted track point, or `null` when no sample is close
 * enough to the fix. A gap stays `null` (never 0) so consumers can tell "no
 * reading" apart from a measurement.
 */
function nearestHeartRate(samples: HeartRateSample[], t: number): number | null {
  if (samples.length === 0) return null;
  // Binary search for closest sample within the window.
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (samples[mid].t < t) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  let bestIndex = lo;
  if (
    bestIndex > 0 &&
    Math.abs(samples[bestIndex - 1].t - t) <= Math.abs(samples[bestIndex].t - t)
  ) {
    bestIndex -= 1;
  }
  const delta = Math.abs(samples[bestIndex].t - t);
  if (delta > HR_MATCH_WINDOW_MS) {
    return null;
  }
  return Math.round(samples[bestIndex].bpm);
}

function appendAcceptedPoint(
  ctx: ReplayContext,
  fix: FixLogEntry,
  stepDistance: number,
  crossedManualPause: boolean
): void {
  if (crossedManualPause) {
    handleManualPauseBoundary(ctx, fix);
  }

  const sample = sampleAltitude(ctx.altitudeState, fix, stepDistance, ctx.isSwimming, ctx);
  const roundedLat = roundCoordinate(fix.lat);
  const roundedLon = roundCoordinate(fix.lon);
  const roundedAlt = roundElevation(sample.smoothed);

  if (ctx.latlng.length === 0) {
    ctx.currentSegmentStart = 0;
  } else {
    ctx.currentSegmentStart ??= ctx.latlng.length;
  }

  ctx.latlng.push([roundedLat, roundedLon]);
  ctx.altitude.push(roundedAlt);
  ctx.time.push(Math.max(0, Math.round((fix.t - ctx.meta.startedAtUtcMs) / 1000)));
  ctx.heartrate.push(nearestHeartRate(ctx.heartRateSamples, fix.t));

  ctx.distanceMeters += stepDistance;

  const fixSpeed = computeSpeed(fix, crossedManualPause ? null : ctx.lastAccepted, stepDistance);
  if (fixSpeed > ctx.maxSpeedMps) {
    ctx.maxSpeedMps = fixSpeed;
  }

  const activeElapsedMs = computeActiveElapsedMsAt(ctx, fix.t);
  const splitEvent = ctx.splitDetector.checkSplit(ctx.distanceMeters, activeElapsedMs);
  if (splitEvent) {
    ctx.splits.push(splitEvent);
  }

  ctx.lastAccepted = fix;
}

function processFix(ctx: ReplayContext, fix: FixLogEntry, index: number): void {
  const crossedManualPause =
    ctx.lastAccepted !== null &&
    isManualPauseBetween(ctx.meta.pauses ?? [], ctx.lastAccepted.t, fix.t);

  // Reject corrupt fixes (accuracy, stale timestamp, too-short interval, speed jump)
  // before touching auto-pause state or `lastAccepted`.
  const preReason = preAutoPauseFilterReason(
    fix,
    ctx.lastAccepted,
    ctx.filterOptions,
    crossedManualPause
  );
  if (preReason !== null) {
    ctx.rejected.push({ index, reason: preReason });
    return;
  }

  const rawDistance =
    ctx.lastAccepted === null
      ? 0
      : haversineMeters(ctx.lastAccepted.lat, ctx.lastAccepted.lon, fix.lat, fix.lon);
  // Never accumulate straight-line distance across a manual pause boundary (§3.2).
  let stepDistance = crossedManualPause ? 0 : rawDistance;

  // Auto-pause is checked before stationary/min-distance filters, like the
  // legacy service: a stationary stop is detected from incoming valid fixes
  // even when those fixes are subsequently dropped for min-distance.
  // Swimming is exempt: open-water GPS speed is noisy and a swimmer's slow
  // laps would otherwise false-trigger auto-pause (and freeze moving time).
  const speed = computeSpeed(fix, crossedManualPause ? null : ctx.lastAccepted, stepDistance);
  const autoPauseOutcome =
    ctx.isSwimming || crossedManualPause
      ? { isPaused: false, justResumed: false }
      : handleAutoPause(ctx, fix, speed);
  if (autoPauseOutcome.isPaused) {
    ctx.autoPausedCount += 1;
    ctx.lastAccepted = fix;
    return;
  }
  if (autoPauseOutcome.justResumed) {
    stepDistance = 0;
  }

  const postReason = postAutoPauseFilterReason(
    fix,
    ctx.lastAccepted,
    ctx.filterOptions,
    ctx.meta,
    crossedManualPause || autoPauseOutcome.justResumed
  );
  if (postReason !== null) {
    ctx.rejected.push({ index, reason: postReason });
    return;
  }

  appendAcceptedPoint(ctx, fix, stepDistance, crossedManualPause);
}

function subtractIntervalFromSlice(
  slice: { start: number; end: number },
  pStart: number,
  pEnd: number
): { start: number; end: number }[] {
  if (pEnd <= slice.start || pStart >= slice.end) {
    return [slice];
  }
  const remaining: { start: number; end: number }[] = [];
  if (pStart > slice.start) {
    remaining.push({ start: slice.start, end: pStart });
  }
  if (pEnd < slice.end) {
    remaining.push({ start: pEnd, end: slice.end });
  }
  return remaining;
}

function subtractManualPauses(
  gapStart: number,
  gapEnd: number,
  pauses: RecordingMeta['pauses'],
  endedAt: number
): number {
  let slices: { start: number; end: number }[] = [{ start: gapStart, end: gapEnd }];
  for (const pause of pauses) {
    const pStart = pause.startUtcMs;
    const pEnd = pause.endUtcMs ?? endedAt;
    if (pEnd > pStart) {
      slices = slices.flatMap(slice => subtractIntervalFromSlice(slice, pStart, pEnd));
    }
  }
  return slices.reduce((sum, s) => sum + Math.max(0, s.end - s.start), 0);
}

function computeTimeAccounting(
  ctx: ReplayContext,
  meta: RecordingMeta,
  fixes: FixLogEntry[]
): { elapsedSec: number; manualPauseMs: number; autoPauseMs: number } {
  const startedAt = meta.startedAtUtcMs;
  const endedAt = meta.endedAtUtcMs ?? (fixes.length > 0 ? fixes.at(-1)!.t : startedAt);
  const elapsedSec = Math.max(0, Math.floor((endedAt - startedAt) / 1000));
  const pauses = meta.pauses ?? [];

  let manualPauseMs = 0;
  for (const pause of pauses) {
    const pauseEnd = pause.endUtcMs ?? endedAt;
    manualPauseMs += Math.max(0, pauseEnd - pause.startUtcMs);
  }

  let autoPauseMs = 0;
  for (const gap of ctx.autoPauseGaps) {
    autoPauseMs += subtractManualPauses(gap.startMs, gap.endMs, pauses, endedAt);
  }

  return { elapsedSec, manualPauseMs, autoPauseMs };
}

function isSampleInManualPause(
  sampleTimeMs: number,
  pauses: RecordingMeta['pauses'],
  endedAt: number
): boolean {
  return pauses.some(pause => {
    const pauseEnd = pause.endUtcMs ?? endedAt;
    return sampleTimeMs >= pause.startUtcMs && sampleTimeMs <= pauseEnd;
  });
}

function averageHeartRate(samples: HeartRateSample[]): number | undefined {
  if (samples.length === 0) return undefined;
  return Math.round(samples.reduce((sum, s) => sum + s.bpm, 0) / samples.length);
}

function maxHeartRate(samples: HeartRateSample[]): number | undefined {
  if (samples.length === 0) return undefined;
  let maxBpm = samples[0].bpm;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].bpm > maxBpm) maxBpm = samples[i].bpm;
  }
  return maxBpm;
}

function buildStreamSet(ctx: ReplayContext): EncodableStreamSet {
  const stream: EncodableStreamSet = {
    latlng: {
      data: ctx.latlng,
      series_type: 'distance',
      original_size: ctx.latlng.length,
      resolution: 'high'
    },
    altitude: {
      data: ctx.altitude,
      series_type: 'distance',
      original_size: ctx.altitude.length,
      resolution: 'high'
    },
    time: {
      data: ctx.time,
      series_type: 'distance',
      original_size: ctx.time.length,
      resolution: 'high'
    }
  };
  if (ctx.heartRateSamples.length > 0) {
    stream.heartrate = {
      data: ctx.heartrate,
      series_type: 'distance',
      original_size: ctx.heartrate.length,
      resolution: 'high'
    };
  }
  return stream;
}

function createReplayContext(
  meta: RecordingMeta,
  fixes: FixLogEntry[],
  heartRateSamples: HeartRateSample[],
  splitIntervalMeters: number
): ReplayContext {
  const isSwimming = meta.profile === 'swimming';
  const filterOptions =
    PROFILE_FILTER_OPTIONS[meta.profile as Profile] ?? PROFILE_FILTER_OPTIONS.walking;
  const firstKnownEle = fixes.find(f => f.ele != null)?.ele ?? null;
  const firstKnownGeoid = fixes.find(f => f.geoid != null)?.geoid ?? null;
  const hasBarometer = fixes.some(f => f.pressure != null);
  const endedAt = meta.endedAtUtcMs ?? (fixes.length > 0 ? fixes.at(-1)!.t : meta.startedAtUtcMs);
  const pauses = meta.pauses ?? [];
  const sortedHr = [...heartRateSamples]
    .filter(s => !isSampleInManualPause(s.t, pauses, endedAt))
    .sort((a, b) => a.t - b.t);
  return {
    meta,
    filterOptions,
    isSwimming,
    fixes,
    heartRateSamples: sortedHr,
    latlng: [],
    altitude: [],
    time: [],
    heartrate: [],
    segments: [],
    rejected: [],
    distanceMeters: 0,
    maxSpeedMps: 0,
    lastAccepted: null,
    altitudeState: createAltitudeState(),
    currentSegmentStart: null,
    belowThresholdSince: null,
    autoPausedSince: null,
    autoPauseGaps: [],
    splits: [],
    autoPausedCount: 0,
    splitDetector: new SplitDetector({
      audioEnabled: false,
      hapticEnabled: false,
      intervalMeters: splitIntervalMeters
    }),
    firstKnownEle,
    lastKnownEle: null,
    firstKnownGeoid,
    lastKnownGeoid: null,
    hasBarometer
  };
}

function smoothSegmentAltitudes(altitude: number[], startIndex: number, endIndex: number): void {
  const segLen = endIndex - startIndex + 1;
  if (segLen < 3) return;
  const copy = altitude.slice(startIndex, endIndex + 1);
  for (let i = 0; i < segLen; i++) {
    const k = Math.min(REPLAY_ALTITUDE_SMOOTH_HALF_WINDOW, i, segLen - 1 - i);
    let sum = 0;
    for (let j = i - k; j <= i + k; j++) {
      sum += copy[j];
    }
    altitude[startIndex + i] = roundElevation(sum / (2 * k + 1));
  }
}

function finalizeReplayElevation(ctx: ReplayContext): void {
  if (ctx.isSwimming) {
    ctx.altitudeState.gain = 0;
    ctx.altitudeState.loss = 0;
    return;
  }
  if (ctx.altitude.length < 3 || ctx.segments.length === 0) {
    return;
  }
  let totalGain = 0;
  let totalLoss = 0;
  for (const seg of ctx.segments) {
    smoothSegmentAltitudes(ctx.altitude, seg.startIndex, seg.endIndex);
    let anchor = ctx.altitude[seg.startIndex];
    for (let i = seg.startIndex + 1; i <= seg.endIndex; i++) {
      const curr = ctx.altitude[i];
      const delta = curr - anchor;
      if (delta >= REPLAY_HYSTERESIS_THRESHOLD_M) {
        totalGain += delta;
        anchor = curr;
      } else if (delta <= -REPLAY_HYSTERESIS_THRESHOLD_M) {
        totalLoss += Math.abs(delta);
        anchor = curr;
      }
    }
  }
  ctx.altitudeState.gain = totalGain;
  ctx.altitudeState.loss = totalLoss;
}

export function replaySession(
  meta: RecordingMeta,
  fixes: FixLogEntry[],
  skipped = 0,
  heartRateSamples: HeartRateSample[] = [],
  splitIntervalMeters = 1000
): ReplayResult {
  const ctx = createReplayContext(meta, fixes, heartRateSamples, splitIntervalMeters);
  const isSwimming = ctx.isSwimming;

  for (let i = 0; i < fixes.length; i++) {
    processFix(ctx, fixes[i], i);
  }

  if (ctx.currentSegmentStart !== null && ctx.latlng.length > 0) {
    ctx.segments.push({ startIndex: ctx.currentSegmentStart, endIndex: ctx.latlng.length - 1 });
  }

  finalizeReplayElevation(ctx);

  if (ctx.autoPausedSince !== null && ctx.belowThresholdSince !== null && fixes.length > 0) {
    ctx.autoPauseGaps.push({ startMs: ctx.autoPausedSince, endMs: fixes.at(-1)!.t });
  }

  const { elapsedSec, manualPauseMs, autoPauseMs } = computeTimeAccounting(ctx, meta, fixes);
  const movingTimeSec = Math.max(
    0,
    elapsedSec - Math.round(manualPauseMs / 1000) - Math.round(autoPauseMs / 1000)
  );

  const averageSpeedMps = movingTimeSec > 0 ? ctx.distanceMeters / movingTimeSec : 0;

  return {
    stream: buildStreamSet(ctx),
    segments: ctx.segments,
    stats: {
      distanceMeters: ctx.distanceMeters,
      elapsedTimeSec: elapsedSec,
      movingTimeSec,
      elevationGainMeters: isSwimming ? 0 : ctx.altitudeState.gain,
      elevationLossMeters: isSwimming ? 0 : ctx.altitudeState.loss,
      maxSpeedMetersPerSec: ctx.maxSpeedMps,
      averageSpeedMetersPerSec: averageSpeedMps,
      averageHeartRate: averageHeartRate(ctx.heartRateSamples),
      maxHeartRate: maxHeartRate(ctx.heartRateSamples)
    },
    rejected: ctx.rejected,
    skipped,
    recovered: meta.endedAtUtcMs == null,
    splits: ctx.splits,
    autoPausedCount: ctx.autoPausedCount
  };
}
