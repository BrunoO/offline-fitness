import type { LiveStats } from './gpsTracker';

/**
 * Pure helpers for the live (per-second) stats shown while recording.
 *
 * Extracted from `useRecording` so they can be unit-tested in isolation and so
 * the hook itself stays focused on orchestration. None of these touch state,
 * storage, or the native module.
 */

/** Minimal pause-interval shape needed to derive elapsed time (matches recording metadata). */
export interface PauseIntervalLike {
  readonly startUtcMs: number;
  readonly endUtcMs?: number | null;
}

export interface PauseClock {
  /** Total duration of completed pauses, in milliseconds. */
  completedMs: number;
  /** Start timestamp of an open pause when currently paused, otherwise null. */
  openStartMs: number | null;
}

/**
 * Splits pause intervals into completed-pause duration and an open pause start.
 * Elapsed time is `(wall clock - startedAt) - (completed pauses + current pause)`.
 */
export function summarizePauses(
  pauses: readonly PauseIntervalLike[] | undefined | null
): PauseClock {
  let completedMs = 0;
  let openStartMs: number | null = null;
  for (const pause of pauses ?? []) {
    if (pause.endUtcMs == null) {
      openStartMs = pause.startUtcMs;
    } else {
      completedMs += Math.max(0, pause.endUtcMs - pause.startUtcMs);
    }
  }
  return { completedMs, openStartMs };
}

/**
 * Advances the live stats between GPS fixes. Elapsed time is derived from the
 * wall clock minus manual paused duration, so a delayed/coalesced interval
 * tick (or time spent backgrounded while recording) does not drift behind the
 * native timer until the next fix. Paused periods stay excluded.
 */
export function tickLiveStats(
  prev: LiveStats | null,
  startedAtUtcMs: number,
  options?: { pausedMs?: number; nowMs?: number }
): LiveStats {
  const nowMs = options?.nowMs ?? Date.now();
  const pausedMs = Math.max(0, options?.pausedMs ?? 0);
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedAtUtcMs - pausedMs) / 1000));
  if (prev !== null) {
    return {
      ...prev,
      elapsedSec
    };
  }
  return {
    elapsedSec,
    movingTimeSec: 0,
    distanceMeters: 0,
    currentSpeedMps: null,
    altitudeM: null,
    slopePercent: null,
    elevationGainM: 0,
    gpsLost: false,
    hAccM: null
  };
}

/**
 * Display distance: 0 until the first move, otherwise the live distance while
 * moving or the last known distance while stationary.
 */
export function computeDisplayDistance(
  hasMoved: boolean,
  isMoving: boolean,
  currentDistance: number,
  lastDistance: number
): number {
  if (!hasMoved) {
    return 0;
  }
  return isMoving ? currentDistance : lastDistance;
}

/**
 * Accumulates moving time from consecutive fixes: only deltas between 0 and
 * 5 seconds count, and only while currently moving. Returns the unchanged
 * total when there is no previous timestamp.
 */
export function updateMovingTime(
  lastTimestampMs: number | null,
  currentTimestampMs: number,
  isCurrentlyMoving: boolean,
  currentMovingTimeSec: number
): number {
  if (lastTimestampMs === null) {
    return currentMovingTimeSec;
  }
  const deltaSec = (currentTimestampMs - lastTimestampMs) / 1000;
  if (deltaSec > 0 && deltaSec <= 5 && isCurrentlyMoving) {
    return currentMovingTimeSec + deltaSec;
  }
  return currentMovingTimeSec;
}
