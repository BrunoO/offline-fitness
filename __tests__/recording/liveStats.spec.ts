import {
  computeDisplayDistance,
  summarizePauses,
  tickLiveStats,
  updateMovingTime
} from '@/features/recording/services/liveStats';

describe('summarizePauses', () => {
  it('returns zero completed time and no open start without pauses', () => {
    expect(summarizePauses(undefined)).toEqual({ completedMs: 0, openStartMs: null });
    expect(summarizePauses([])).toEqual({ completedMs: 0, openStartMs: null });
  });

  it('sums completed pauses and reports the open pause start', () => {
    expect(
      summarizePauses([
        { startUtcMs: 1_000, endUtcMs: 4_000 },
        { startUtcMs: 2_000, endUtcMs: 1_500 },
        { startUtcMs: 9_000 }
      ])
    ).toEqual({ completedMs: 3_000, openStartMs: 9_000 });
  });
});

describe('tickLiveStats', () => {
  it('derives elapsedSec from wall clock minus paused duration and keeps other fields', () => {
    const prev = {
      elapsedSec: 5,
      movingTimeSec: 0,
      distanceMeters: 10,
      currentSpeedMps: 1,
      altitudeM: 100,
      slopePercent: null,
      elevationGainM: 0,
      gpsLost: false,
      hAccM: 3
    };
    const next = tickLiveStats(prev, 1_000, { pausedMs: 0, nowMs: 7_000 });
    expect(next.elapsedSec).toBe(6);
    expect(next).not.toBe(prev);
    expect(next.distanceMeters).toBe(10);

    const pausedNext = tickLiveStats(prev, 1_000, { pausedMs: 3_000, nowMs: 11_000 });
    expect(pausedNext.elapsedSec).toBe(7);
  });

  it('does not lose elapsed time when a timer tick is stalled or coalesced', () => {
    const prev = {
      elapsedSec: 5,
      movingTimeSec: 0,
      distanceMeters: 10,
      currentSpeedMps: 1,
      altitudeM: 100,
      slopePercent: null,
      elevationGainM: 0,
      gpsLost: false,
      hAccM: 3
    };
    // Timer tick arrives 8s after start instead of after 1s: wall clock catches up.
    expect(tickLiveStats(prev, 1_000, { pausedMs: 0, nowMs: 9_000 }).elapsedSec).toBe(8);
  });

  it('creates default stats from the wall clock when no previous sample exists', () => {
    const next = tickLiveStats(null, 1_000, { nowMs: 3_000 });
    expect(next.elapsedSec).toBe(2);
    expect(next.distanceMeters).toBe(0);
    expect(next.currentSpeedMps).toBeNull();
    expect(next.gpsLost).toBe(false);
  });

  it('clamps elapsedSec to 0 when started in the future or paused longer than elapsed', () => {
    expect(tickLiveStats(null, 11_000, { pausedMs: 0, nowMs: 1_000 }).elapsedSec).toBe(0);
    expect(tickLiveStats(null, 1_000, { pausedMs: 9_000, nowMs: 5_000 }).elapsedSec).toBe(0);
  });
});

describe('computeDisplayDistance', () => {
  it('returns 0 until the first move', () => {
    expect(computeDisplayDistance(false, true, 100, 50)).toBe(0);
    expect(computeDisplayDistance(false, false, 100, 50)).toBe(0);
  });

  it('returns the live distance while moving', () => {
    expect(computeDisplayDistance(true, true, 100, 50)).toBe(100);
  });

  it('returns the last known distance while stationary', () => {
    expect(computeDisplayDistance(true, false, 100, 50)).toBe(50);
  });
});

describe('updateMovingTime', () => {
  it('returns unchanged when there is no previous timestamp', () => {
    expect(updateMovingTime(null, 1000, true, 42)).toBe(42);
  });

  it('adds the delta when moving and within the 5s window', () => {
    expect(updateMovingTime(1000, 3000, true, 10)).toBe(12);
  });

  it('ignores deltas larger than 5s', () => {
    expect(updateMovingTime(1000, 7000, true, 10)).toBe(10);
  });

  it('ignores non-positive deltas', () => {
    expect(updateMovingTime(2000, 1000, true, 10)).toBe(10);
  });

  it('ignores deltas while not moving', () => {
    expect(updateMovingTime(1000, 3000, false, 10)).toBe(10);
  });
});
