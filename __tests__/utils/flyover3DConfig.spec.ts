import {
  computeReliefScore,
  NEXT_3D_CAMERA_PRESET,
  resolve3DCameraParams,
  resolveSport3DProfile,
  resolveOptimalCameraPreset
} from '@/utils/flyover3DConfig';
import { computeElevationHysteresisGain } from '@/features/activities/services/activityTrimmer';

describe('flyover3DConfig', () => {
  it('uses closer range and slower speed for foot sports', () => {
    const hike = resolveSport3DProfile('Hike', 8_000);
    const run = resolveSport3DProfile('Trail Run', 12_000);

    expect(hike).toEqual({ baseRangeMeters: 500, baseSpeedMps: 50 });
    expect(run).toEqual({ baseRangeMeters: 500, baseSpeedMps: 50 });
  });

  it('uses wider range and faster speed for cycling and ski sports', () => {
    const ride = resolveSport3DProfile('Ride', 15_000);
    const ski = resolveSport3DProfile('AlpineSki', 18_000);

    expect(ride).toEqual({ baseRangeMeters: 850, baseSpeedMps: 110 });
    expect(ski).toEqual({ baseRangeMeters: 850, baseSpeedMps: 110 });
  });

  it('scales base speed up gently for long endurance activities', () => {
    const shortRide = resolveSport3DProfile('Ride', 15_000);
    const longRide = resolveSport3DProfile('Ride', 100_000);

    expect(longRide.baseSpeedMps).toBeGreaterThan(shortRide.baseSpeedMps);
    expect(longRide.baseSpeedMps).toBeLessThanOrEqual(260);
  });

  it('combines sport profile with camera presets and cycles presets cleanly', () => {
    const profile = resolveSport3DProfile('Ride', 10_000);
    const drone = resolve3DCameraParams(profile, 'drone');
    const heli = resolve3DCameraParams(profile, 'helicopter');
    const chase = resolve3DCameraParams(profile, 'chase');
    const diorama = resolve3DCameraParams(profile, 'diorama');
    const custom = resolve3DCameraParams(profile, 'custom');

    expect(drone).toEqual({ tilt: 65, range: 850, label: 'Drone' });
    expect(heli.tilt).toBe(35);
    expect(heli.range).toBeGreaterThan(drone.range);
    expect(chase.tilt).toBe(72);
    expect(chase.range).toBeLessThan(drone.range);
    expect(diorama).toEqual({ tilt: 50, range: 1870, label: 'Diorama' });
    expect(custom).toEqual({ tilt: 65, range: 850, label: 'Custom' });

    expect(NEXT_3D_CAMERA_PRESET.drone).toBe('helicopter');
    expect(NEXT_3D_CAMERA_PRESET.helicopter).toBe('chase');
    expect(NEXT_3D_CAMERA_PRESET.chase).toBe('diorama');
    expect(NEXT_3D_CAMERA_PRESET.diorama).toBe('custom');
    expect(NEXT_3D_CAMERA_PRESET.custom).toBe('drone');
  });

  it('adapts Drone baseline tilt steeper on mountainous tracks without altering Heli or Chase', () => {
    const profile = resolveSport3DProfile('Hike', 10_000);

    expect(computeReliefScore(10_000, 800)).toBeCloseTo(0.08, 6);
    expect(computeReliefScore(0, 500)).toBe(0);
    expect(computeReliefScore(NaN, 500)).toBe(0);

    const flatDrone = resolve3DCameraParams(profile, 'drone', 0.005);
    const hillyDrone = resolve3DCameraParams(profile, 'drone', 0.045);
    const alpineDrone = resolve3DCameraParams(profile, 'drone', 0.1);

    expect(flatDrone.tilt).toBe(65);
    expect(hillyDrone.tilt).toBeLessThan(65);
    expect(hillyDrone.tilt).toBeGreaterThan(52);
    expect(alpineDrone.tilt).toBe(52);

    // Helicopter and Chase keep their preset baselines regardless of reliefScore.
    expect(resolve3DCameraParams(profile, 'helicopter', 0.1).tilt).toBe(35);
    expect(resolve3DCameraParams(profile, 'chase', 0.1).tilt).toBe(72);
  });

  describe('resolveOptimalCameraPreset', () => {
    it('picks helicopter for mountainous/high-relief tracks', () => {
      // 500m gain over 5km = 10% relief
      expect(resolveOptimalCameraPreset(5_000, 500)).toBe('helicopter');
    });

    it('picks helicopter for very long outings', () => {
      expect(resolveOptimalCameraPreset(40_000, 200)).toBe('helicopter');
    });

    it('picks drone for moderate relief', () => {
      // 3% relief
      expect(resolveOptimalCameraPreset(10_000, 300)).toBe('drone');
    });

    it('picks chase for flat/gentle tracks', () => {
      expect(resolveOptimalCameraPreset(5_000, 10)).toBe('chase');
    });

    it('does not treat noisy flat altitude jitter as climbing', () => {
      // A flat 5 km walk with +-0.6 m GPS vertical jitter oscillating around 100 m.
      const altitudes = Array.from({ length: 400 }, (_, i) => 100 + (i % 2 === 0 ? 0.6 : -0.6));
      const rawPositiveSum = altitudes.reduce(
        (sum, alt, i) => (i > 0 && alt > altitudes[i - 1] ? sum + (alt - altitudes[i - 1]) : sum),
        0
      );
      const hysteresisGain = computeElevationHysteresisGain(altitudes);

      // Raw point-to-point summation fabricates a false climb (~1.6% relief -> drone).
      expect(resolveOptimalCameraPreset(5_000, rawPositiveSum)).not.toBe('chase');
      // Canonical deadband hysteresis keeps the flat track flat -> chase framing.
      expect(hysteresisGain).toBe(0);
      expect(resolveOptimalCameraPreset(5_000, hysteresisGain)).toBe('chase');
    });

    it('falls back gracefully for missing/invalid data', () => {
      expect(resolveOptimalCameraPreset(0, 0)).toBe('chase');
      expect(resolveOptimalCameraPreset(NaN, 100)).toBe('chase');
    });
  });
});
