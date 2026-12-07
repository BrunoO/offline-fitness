import type { Profile } from './gpsTracker';
import { PROFILE_FILTER_OPTIONS } from './profiles';

export const SLOPE_WINDOW_METERS = 45;
export const SLOPE_WINDOW_MS = 60_000;
export const SLOPE_MIN_DISTANCE_M = 10;
export const SLOPE_DEADBAND_BARO_M = 0.4;
export const SLOPE_DEADBAND_GPS_M = 1;
export const SMOOTHING_ALPHA = 0.25;
export const BARO_WEIGHT_GPS = 0.15;
export const BARO_WEIGHT_BARO = 0.85;
/** Slow bias adaptation rate (~200 fixes) to absorb weather pressure drift while preserving barometric precision. */
export const BARO_BIAS_ALPHA = 0.005;
export const HYSTERESIS_THRESHOLD_BARO_M = 1.5;
export const HYSTERESIS_THRESHOLD_GPS_M = 3.5;
const STATIONARY_HOLD_MS = 5_000;

export const PROFILE_STATIONARY_SPEED: Record<Profile, number> = {
  walking: PROFILE_FILTER_OPTIONS.walking.stationarySpeedThreshold,
  running: PROFILE_FILTER_OPTIONS.running.stationarySpeedThreshold,
  hiking: PROFILE_FILTER_OPTIONS.hiking.stationarySpeedThreshold,
  cycling: PROFILE_FILTER_OPTIONS.cycling.stationarySpeedThreshold,
  swimming: PROFILE_FILTER_OPTIONS.swimming.stationarySpeedThreshold
};

/**
 * Maximum plausible vertical speed (m/s) per sport profile used to suppress
 * sudden waterproof-phone pocket/wind barometric pressure spikes before EMA.
 */
export const PROFILE_MAX_VERTICAL_SPEED_MPS: Record<Profile, number> = {
  walking: 1.0,
  running: 1.5,
  hiking: 1.0,
  cycling: 3.0,
  swimming: 1.0
};

const BARO_RATE_CLAMP_MAX_GAP_MS = 30_000;
const BARO_RATE_CLAMP_MIN_STEP_M = 0.5;
const BARO_RATE_CLAMP_MAX_GRADE = 0.35;

/**
 * Clamps an instantaneous barometric altitude change to a physically plausible
 * vertical rate (time-based) or grade (distance-based) so transient pocket/hand
 * compression pulses do not drag the smoothed altitude or hysteresis anchor down.
 */
export function clampBarometricStep(
  rawBaroAlt: number,
  prevBaroAlt: number | null,
  dtMs: number,
  maxVerticalSpeedMps: number,
  stepDistanceM = 0
): number {
  if (prevBaroAlt === null || dtMs <= 0 || dtMs > BARO_RATE_CLAMP_MAX_GAP_MS) {
    return rawBaroAlt;
  }
  const maxStepM = Math.max(
    BARO_RATE_CLAMP_MIN_STEP_M,
    maxVerticalSpeedMps * (dtMs / 1000),
    Math.max(0, stepDistanceM) * BARO_RATE_CLAMP_MAX_GRADE
  );
  const delta = rawBaroAlt - prevBaroAlt;
  if (Math.abs(delta) <= maxStepM) {
    return rawBaroAlt;
  }
  return prevBaroAlt + Math.sign(delta) * maxStepM;
}

export interface AltitudeSample {
  readonly t: number;
  readonly distance: number;
  readonly altitude: number;
}

export function barometricAltitude(pressureHpa: number): number {
  return 44330 * (1 - Math.pow(pressureHpa / 1013.25, 0.1903));
}

function pruneSlopeSamples(
  samples: AltitudeSample[],
  cumulativeDistance: number,
  timestampMs: number
): void {
  while (samples.length > 2) {
    const oldest = samples[0];
    const nextOldest = samples[1];
    const distDiff = cumulativeDistance - oldest.distance;
    const timeDiffMs = timestampMs - oldest.t;
    const nextDistDiff = cumulativeDistance - nextOldest.distance;
    if (
      (distDiff > SLOPE_WINDOW_METERS || timeDiffMs > SLOPE_WINDOW_MS) &&
      nextDistDiff >= SLOPE_MIN_DISTANCE_M
    ) {
      samples.shift();
    } else {
      break;
    }
  }
}

function computeLeastSquaresDeltaAlt(
  samples: readonly AltitudeSample[],
  spanDist: number
): number | null {
  let meanDist = 0;
  let meanAlt = 0;
  for (const sample of samples) {
    meanDist += sample.distance;
    meanAlt += sample.altitude;
  }
  meanDist /= samples.length;
  meanAlt /= samples.length;

  let covDistAlt = 0;
  let varDist = 0;
  for (const sample of samples) {
    const dd = sample.distance - meanDist;
    covDistAlt += dd * (sample.altitude - meanAlt);
    varDist += dd * dd;
  }
  if (varDist <= 0) {
    return null;
  }
  return (covDistAlt / varDist) * spanDist;
}

function applyVerticalDeadband(deltaAlt: number, deadbandMeters: number): number {
  if (deadbandMeters <= 0) {
    return deltaAlt;
  }
  const absDelta = Math.abs(deltaAlt);
  if (absDelta <= deadbandMeters) {
    return 0;
  }
  return Math.sign(deltaAlt) * (absDelta - deadbandMeters);
}

/**
 * Updates a sliding distance/time window of smoothed altitude samples and
 * returns the updated slope percentage using least-squares linear regression
 * and a vertical noise deadband (or `currentSlope` if distance delta is still
 * under `SLOPE_MIN_DISTANCE_M`).
 */
export function updateSlopeWindow(
  samples: AltitudeSample[],
  cumulativeDistance: number,
  smoothedAltitude: number,
  timestampMs: number,
  currentSlope: number | null,
  deadbandMeters = 0
): number | null {
  if (samples.length > 0 && cumulativeDistance <= samples.at(-1)!.distance) {
    return currentSlope;
  }

  samples.push({ t: timestampMs, distance: cumulativeDistance, altitude: smoothedAltitude });
  pruneSlopeSamples(samples, cumulativeDistance, timestampMs);

  if (samples.length >= 2) {
    const spanDist = cumulativeDistance - samples[0].distance;
    if (spanDist >= SLOPE_MIN_DISTANCE_M) {
      const fittedDeltaAlt = computeLeastSquaresDeltaAlt(samples, spanDist);
      if (fittedDeltaAlt !== null) {
        const effectiveDeltaAlt = applyVerticalDeadband(fittedDeltaAlt, deadbandMeters);
        const effectiveDist = Math.max(spanDist, SLOPE_WINDOW_METERS / 2);
        const rawSlope = (effectiveDeltaAlt / effectiveDist) * 100;
        return Math.max(-50, Math.min(50, rawSlope));
      }
    }
  }

  return currentSlope;
}

/**
 * Calculates live slope percentage based on barometer/GPS complementary fusion,
 * low-pass smoothed altitude, and a least-squares sliding distance/time window.
 *
 * Replicates the logic from `AltitudeProcessor.kt` and `replaySession.ts`:
 * - Optional barometer fusion (`0.85 * baro + 0.15 * gps`) when pressure is present.
 * - EMA low-pass filter on incoming elevation (`alpha = 0.25`).
 * - Sliding window buffer capped at 45 meters or 60 seconds.
 * - Minimum delta distance of 10 meters and sensor-adaptive vertical deadband
 *   (`0.4m` barometer / `1.0m` GPS-only) to prevent flat-ground noise artifacts.
 * - Swimming activities always report 0% slope.
 */
export class LiveSlopeCalculator {
  private readonly samples: AltitudeSample[] = [];
  private smoothedAltitude: number | null = null;
  private anchorAltitude: number | null = null;
  private baselineBaro: number | null = null;
  private lastBaroAlt: number | null = null;
  private lastBaroTimestampMs: number | null = null;
  private gainMeters = 0;
  private currentSlope: number | null = null;
  private stationarySince: number | null = null;
  private hasMoved = false;
  private readonly isSwimming: boolean;
  private readonly useBarometer: boolean;
  private readonly hysteresisThresholdM: number;
  private readonly stationarySpeedThreshold: number;
  private readonly maxVerticalSpeedMps: number;

  constructor(profile: Profile = 'walking', useBarometer = false) {
    this.isSwimming = profile === 'swimming';
    this.useBarometer = useBarometer;
    this.hysteresisThresholdM = useBarometer
      ? HYSTERESIS_THRESHOLD_BARO_M
      : HYSTERESIS_THRESHOLD_GPS_M;
    this.stationarySpeedThreshold = PROFILE_STATIONARY_SPEED[profile] ?? 0.4;
    this.maxVerticalSpeedMps = PROFILE_MAX_VERTICAL_SPEED_MPS[profile] ?? 1.0;
  }

  private resolveEstimatedAltitude(
    eleM: number | null,
    timestampMs: number,
    stepDistanceM: number,
    pressureHpa?: number | null
  ): number | null {
    if (!this.useBarometer || pressureHpa == null) {
      return eleM;
    }
    const rawBaroAlt = barometricAltitude(pressureHpa);
    const dtMs = this.lastBaroTimestampMs !== null ? timestampMs - this.lastBaroTimestampMs : 0;
    const baroAlt = clampBarometricStep(
      rawBaroAlt,
      this.lastBaroAlt,
      dtMs,
      this.maxVerticalSpeedMps,
      stepDistanceM
    );
    this.lastBaroAlt = baroAlt;
    this.lastBaroTimestampMs = timestampMs;

    if (this.baselineBaro == null) {
      if (eleM == null) {
        return null;
      }
      this.baselineBaro = baroAlt - eleM;
      return eleM;
    }
    const baroDerived = baroAlt - this.baselineBaro;
    if (eleM == null) {
      return baroDerived;
    }
    this.baselineBaro += BARO_BIAS_ALPHA * (baroAlt - eleM - this.baselineBaro);
    return BARO_WEIGHT_GPS * eleM + BARO_WEIGHT_BARO * baroDerived;
  }

  private updateElevationGain(smoothed: number): void {
    if (this.anchorAltitude == null) {
      this.anchorAltitude = smoothed;
      return;
    }
    const delta = smoothed - this.anchorAltitude;
    if (delta >= this.hysteresisThresholdM) {
      this.gainMeters += delta;
      this.anchorAltitude = smoothed;
    } else if (delta <= -this.hysteresisThresholdM) {
      // Move the hysteresis anchor down on descents so subsequent climbs from
      // the bottom are counted toward D+. Unlike `replaySession.ts`, we do
      // not accumulate a separate `loss` (D-) counter here because `LiveStats`
      // only surfaces cumulative elevation gain (`D+`).
      this.anchorAltitude = smoothed;
    }
  }

  private isStationarySpeed(
    speedMps: number | null | undefined,
    distanceMeters: number,
    timestampMs: number
  ): boolean {
    let speed = speedMps;
    if (speed === undefined || speed === null) {
      const last = this.samples.at(-1);
      if (last != null) {
        const deltaSec = (timestampMs - last.t) / 1000;
        speed = deltaSec > 0 ? (distanceMeters - last.distance) / deltaSec : 0;
      }
    }
    return speed != null && speed < this.stationarySpeedThreshold;
  }

  private handleStationary(timestampMs: number): number | null {
    this.stationarySince ??= timestampMs;
    if (!this.hasMoved || timestampMs - this.stationarySince >= STATIONARY_HOLD_MS) {
      this.currentSlope = null;
    }
    return this.currentSlope;
  }

  update(
    eleM: number | null,
    distanceMeters: number,
    timestampMs: number,
    pressureHpa?: number | null,
    speedMps?: number | null
  ): number | null {
    if (this.isSwimming) {
      this.currentSlope = 0;
      this.gainMeters = 0;
      return 0;
    }

    if (this.isStationarySpeed(speedMps, distanceMeters, timestampMs)) {
      return this.handleStationary(timestampMs);
    }
    this.stationarySince = null;

    const prevDist = this.samples.at(-1)?.distance ?? distanceMeters;
    const stepDistanceM = Math.max(0, distanceMeters - prevDist);
    const estimated = this.resolveEstimatedAltitude(eleM, timestampMs, stepDistanceM, pressureHpa);
    if (estimated == null) {
      return this.currentSlope;
    }
    if (this.samples.length > 0 && distanceMeters <= this.samples.at(-1)!.distance) {
      return this.currentSlope;
    }

    const smoothed =
      this.smoothedAltitude == null
        ? estimated
        : SMOOTHING_ALPHA * estimated + (1 - SMOOTHING_ALPHA) * this.smoothedAltitude;
    this.smoothedAltitude = smoothed;

    this.updateElevationGain(smoothed);

    const hasActiveBaro = this.useBarometer && (pressureHpa != null || this.baselineBaro != null);
    const deadbandMeters = hasActiveBaro ? SLOPE_DEADBAND_BARO_M : SLOPE_DEADBAND_GPS_M;

    this.currentSlope = updateSlopeWindow(
      this.samples,
      distanceMeters,
      smoothed,
      timestampMs,
      this.currentSlope,
      deadbandMeters
    );

    if (
      this.samples.length >= 2 &&
      distanceMeters - this.samples[0].distance >= SLOPE_MIN_DISTANCE_M
    ) {
      this.hasMoved = true;
    }

    return this.currentSlope;
  }

  /**
   * Clears the sliding slope window and hysteresis anchor on pause while
   * preserving cumulative session elevation gain (`D+`).
   */
  onPause(): void {
    this.samples.length = 0;
    this.smoothedAltitude = null;
    this.anchorAltitude = null;
    this.lastBaroAlt = null;
    this.lastBaroTimestampMs = null;
    this.currentSlope = null;
    this.stationarySince = null;
    this.hasMoved = false;
  }

  reset(): void {
    this.onPause();
    this.baselineBaro = null;
    this.gainMeters = 0;
  }

  getSlope(): number | null {
    return this.currentSlope;
  }

  getSmoothedAltitude(): number | null {
    return this.smoothedAltitude;
  }

  getElevationGain(): number {
    return this.gainMeters;
  }
}
