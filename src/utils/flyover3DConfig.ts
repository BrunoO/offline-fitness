export type Flyover3DCameraPreset = 'drone' | 'helicopter' | 'chase' | 'diorama' | 'custom';

export interface Sport3DProfile {
  baseRangeMeters: number;
  baseSpeedMps: number;
}

export interface Flyover3DCameraPresetSpec {
  id: Flyover3DCameraPreset;
  label: string;
  tiltDegrees: number;
  rangeScale: number;
}

const FLYOVER_3D_PRESETS: Record<Flyover3DCameraPreset, Flyover3DCameraPresetSpec> = {
  drone: {
    id: 'drone',
    label: 'Drone',
    tiltDegrees: 65,
    rangeScale: 1.0
  },
  helicopter: {
    id: 'helicopter',
    label: 'Heli',
    tiltDegrees: 35,
    rangeScale: 2.1
  },
  chase: {
    id: 'chase',
    label: 'Chase',
    tiltDegrees: 72,
    rangeScale: 0.55
  },
  // The native map frames the whole route for Diorama and replaces these placeholders.
  diorama: {
    id: 'diorama',
    label: 'Diorama',
    tiltDegrees: 50,
    rangeScale: 2.2
  },
  // The native map replaces these placeholder values with the live camera pose in Custom mode.
  custom: {
    id: 'custom',
    label: 'Custom',
    tiltDegrees: 65,
    rangeScale: 1.0
  }
};

export const NEXT_3D_CAMERA_PRESET: Record<Flyover3DCameraPreset, Flyover3DCameraPreset> = {
  drone: 'helicopter',
  helicopter: 'chase',
  chase: 'diorama',
  diorama: 'custom',
  custom: 'drone'
};

const FOOT_SPORT_TYPES = new Set([
  'walk',
  'hike',
  'run',
  'trailrun',
  'snowshoe',
  'virtualrun',
  'wheelchair'
]);

const FAST_SPORT_TYPES = new Set([
  'ride',
  'gravelride',
  'mountainbikeride',
  'ebikeride',
  'emountainbikeride',
  'handcycle',
  'velomobile',
  'alpineski',
  'backcountryski',
  'nordicski',
  'snowboard',
  'rollerski',
  'inlineskate',
  'iceskate'
]);

const MIN_RANGE_METERS = 250;
const MAX_RANGE_METERS = 3000;
const MIN_BASE_SPEED_MPS = 30;
const MAX_BASE_SPEED_MPS = 260;

/**
 * Resolves sport- and distance-adaptive 3D camera range and flyover base speed
 * so short hikes feel intimate while long alpine rides progress briskly.
 */
export function resolveSport3DProfile(
  activityType?: string,
  trackDistanceMeters = 0
): Sport3DProfile {
  const normalized = activityType?.toLowerCase().replaceAll(/[\s_-]+/g, '') ?? '';

  let baseRangeMeters = 750;
  let baseSpeedMps = 85;

  if (FOOT_SPORT_TYPES.has(normalized)) {
    baseRangeMeters = 500;
    baseSpeedMps = 50;
  } else if (FAST_SPORT_TYPES.has(normalized)) {
    baseRangeMeters = 850;
    baseSpeedMps = 110;
  }

  // Gently scale speed up on very long endurance tracks so playback stays engaging.
  if (Number.isFinite(trackDistanceMeters) && trackDistanceMeters > 20_000) {
    const distanceBoost = Math.min(2.0, 1 + (trackDistanceMeters - 20_000) / 80_000);
    baseSpeedMps = Math.round(baseSpeedMps * distanceBoost);
  }

  return {
    baseRangeMeters,
    baseSpeedMps: Math.max(MIN_BASE_SPEED_MPS, Math.min(MAX_BASE_SPEED_MPS, baseSpeedMps))
  };
}

const DRONE_RELIEF_TILT_START = 0.015;
const DRONE_RELIEF_TILT_SPAN = 0.065;
const DRONE_RELIEF_MAX_TILT_REDUCTION_DEGREES = 13;

/**
 * Computes normalized terrain relief (elevation gain / track distance).
 * Returns 0 for missing or non-positive inputs.
 */
export function computeReliefScore(
  trackDistanceMeters: number,
  elevationGainMeters: number
): number {
  const dist = Number.isFinite(trackDistanceMeters) ? Math.max(0, trackDistanceMeters) : 0;
  const gain = Number.isFinite(elevationGainMeters) ? Math.max(0, elevationGainMeters) : 0;
  return dist > 0 ? gain / dist : 0;
}

/**
 * Heuristic: pick the 3D camera preset that best frames the terrain/relief
 * of this activity. Falls back to 'chase' for flat/missing data.
 */
export function resolveOptimalCameraPreset(
  trackDistanceMeters: number,
  elevationGainMeters: number
): Flyover3DCameraPreset {
  const dist = Number.isFinite(trackDistanceMeters) ? Math.max(0, trackDistanceMeters) : 0;
  const reliefScore = computeReliefScore(trackDistanceMeters, elevationGainMeters);

  // Very long outings benefit from a wider, more oblique frame to keep
  // the whole route and its terrain context visible.
  if (dist >= 30_000) return 'helicopter';
  // Rugged / mountainous tracks: oblique + wide to read the relief.
  if (reliefScore >= 0.06) return 'helicopter';
  // Moderate relief: balanced drone framing.
  if (reliefScore >= 0.02) return 'drone';
  // Flat / gentle tracks: closer chase framing keeps the route engaging.
  return 'chase';
}

/**
 * Combines the sport profile with the user's chosen 3D camera preset.
 * For Drone mode, scales the baseline tilt steeper on high-relief tracks
 * (65° on flat terrain down to 52° on steep alpine tracks) to keep sightlines
 * above surrounding ridges while preserving the drone aesthetic.
 */
export function resolve3DCameraParams(
  profile: Sport3DProfile,
  preset: Flyover3DCameraPreset,
  reliefScore = 0
): { tilt: number; range: number; label: string } {
  const spec = FLYOVER_3D_PRESETS[preset];
  const scaledRange = Math.round(profile.baseRangeMeters * spec.rangeScale);
  let tilt = spec.tiltDegrees;

  if (preset === 'drone' && Number.isFinite(reliefScore) && reliefScore > DRONE_RELIEF_TILT_START) {
    const reliefFactor = Math.min(
      1,
      (reliefScore - DRONE_RELIEF_TILT_START) / DRONE_RELIEF_TILT_SPAN
    );
    tilt = Math.round(spec.tiltDegrees - DRONE_RELIEF_MAX_TILT_REDUCTION_DEGREES * reliefFactor);
  }

  return {
    tilt,
    range: Math.max(MIN_RANGE_METERS, Math.min(MAX_RANGE_METERS, scaledRange)),
    label: spec.label
  };
}
