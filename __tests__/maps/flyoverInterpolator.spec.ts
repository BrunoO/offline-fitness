import { parseGpx, toStreamSet } from '@/features/strava-import/services/gpxParser';
import {
  buildElevationSparkline,
  buildFlyoverTrack,
  calculateBearing,
  circularMean,
  computeAdaptiveZoom,
  computeFollowCameraCenter,
  computeLookAheadBearing,
  getFlyoverPointAtProgress,
  getFlyoverPointAtTime,
  haversineDistance,
  interpolateAngle,
  interpolateFlyoverPoint,
  resampleTrackByDistance,
  shortestAngularDifference,
  smoothSpeeds
} from '@/features/maps';
import type { FlyoverPoint, FlyoverTrack } from '@/features/maps/types/flyover.types';
import { ActivityStream, LatLng } from '@/shared';

const SAMPLE_GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx creator="StravaGPX" version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
 <trk>
  <name>Col du Galibier</name>
  <type>cycling</type>
  <trkseg>
   <trkpt lat="45.0500" lon="6.4000"><ele>1800.0</ele><time>2023-07-14T09:00:00Z</time></trkpt>
   <trkpt lat="45.0505" lon="6.4005"><ele>1820.0</ele><time>2023-07-14T09:00:10Z</time></trkpt>
   <trkpt lat="45.0510" lon="6.4010"><ele>1845.0</ele><time>2023-07-14T09:00:20Z</time></trkpt>
   <trkpt lat="45.0515" lon="6.4015"><ele>1870.0</ele><time>2023-07-14T09:00:30Z</time></trkpt>
  </trkseg>
 </trk>
</gpx>`;

describe('haversineDistance', () => {
  it('returns 0 for identical points', () => {
    const p = { latitude: 45.0, longitude: 5.0 };
    expect(haversineDistance(p, p)).toBe(0);
  });

  it('calculates expected distance along a meridian', () => {
    // 1 degree of latitude is roughly 111.195 km
    const p1 = { latitude: 45.0, longitude: 5.0 };
    const p2 = { latitude: 46.0, longitude: 5.0 };
    const distanceMeters = haversineDistance(p1, p2);
    expect(distanceMeters).toBeGreaterThan(111_000);
    expect(distanceMeters).toBeLessThan(112_000);
  });
});

describe('calculateBearing', () => {
  it('computes 0 degrees for due North', () => {
    const p1 = { latitude: 45.0, longitude: 5.0 };
    const p2 = { latitude: 46.0, longitude: 5.0 };
    expect(calculateBearing(p1, p2)).toBeCloseTo(0, 1);
  });

  it('computes 90 degrees for due East on the equator', () => {
    const p1 = { latitude: 0.0, longitude: 0.0 };
    const p2 = { latitude: 0.0, longitude: 1.0 };
    expect(calculateBearing(p1, p2)).toBeCloseTo(90, 1);
  });

  it('computes 180 degrees for due South', () => {
    const p1 = { latitude: 46.0, longitude: 5.0 };
    const p2 = { latitude: 45.0, longitude: 5.0 };
    expect(calculateBearing(p1, p2)).toBeCloseTo(180, 1);
  });

  it('computes 270 degrees for due West on the equator', () => {
    const p1 = { latitude: 0.0, longitude: 1.0 };
    const p2 = { latitude: 0.0, longitude: 0.0 };
    expect(calculateBearing(p1, p2)).toBeCloseTo(270, 1);
  });
});

describe('shortestAngularDifference', () => {
  it('calculates straightforward positive difference', () => {
    expect(shortestAngularDifference(10, 50)).toBe(40);
  });

  it('calculates straightforward negative difference', () => {
    expect(shortestAngularDifference(50, 10)).toBe(-40);
  });

  it('handles clockwise wrap around 0 / 360', () => {
    expect(shortestAngularDifference(350, 10)).toBe(20);
  });

  it('handles counter-clockwise wrap around 0 / 360', () => {
    expect(shortestAngularDifference(10, 350)).toBe(-20);
  });
});

describe('interpolateAngle', () => {
  it('correctly crosses the North boundary without full rotation', () => {
    // Halfway between 350 and 10 is 0 (due North)
    const mid = interpolateAngle(350, 10, 0.5);
    expect(mid).toBeCloseTo(0, 1);
  });

  it('interpolates counter-clockwise wrap', () => {
    const mid = interpolateAngle(10, 350, 0.5);
    expect(mid).toBeCloseTo(0, 1);
  });

  it('clamps ratio below 0 to start angle and above 1 to end angle', () => {
    expect(interpolateAngle(40, 80, -0.5)).toBe(40);
    expect(interpolateAngle(40, 80, 1.5)).toBe(80);
  });
});

describe('circularMean', () => {
  it('returns 0 for empty array', () => {
    expect(circularMean([])).toBe(0);
  });

  it('returns the same angle for a single element', () => {
    expect(circularMean([120])).toBeCloseTo(120, 1);
  });

  it('averages angles spanning North meridian correctly', () => {
    expect(circularMean([350, 10])).toBeCloseTo(0, 1);
    expect(circularMean([355, 0, 5])).toBeCloseTo(0, 1);
  });

  it('averages standard angles correctly', () => {
    expect(circularMean([80, 100])).toBeCloseTo(90, 1);
  });

  it('falls back to first angle when vectors completely cancel out', () => {
    expect(circularMean([0, 180])).toBe(0);
  });
});

describe('interpolateFlyoverPoint', () => {
  const p1: FlyoverPoint = {
    latitude: 45.0,
    longitude: 5.0,
    altitude: 1000,
    time: 0,
    distance: 0,
    speed: 5.0,
    bearing: 350,
    smoothBearing: 350,
    pitch: 60
  };

  const p2: FlyoverPoint = {
    latitude: 45.1,
    longitude: 5.1,
    altitude: 1200,
    time: 60,
    distance: 1000,
    speed: 15.0,
    bearing: 10,
    smoothBearing: 10,
    pitch: 50
  };

  it('interpolates midway at ratio 0.5', () => {
    const mid = interpolateFlyoverPoint(p1, p2, 0.5);
    expect(mid.latitude).toBeCloseTo(45.05, 4);
    expect(mid.longitude).toBeCloseTo(5.05, 4);
    expect(mid.altitude).toBe(1100);
    expect(mid.time).toBe(30);
    expect(mid.distance).toBe(500);
    expect(mid.speed).toBe(10);
    expect(mid.bearing).toBeCloseTo(0, 1);
    expect(mid.smoothBearing).toBeCloseTo(0, 1);
    expect(mid.pitch).toBe(55);
  });

  it('clamps ratio at boundaries', () => {
    const atStart = interpolateFlyoverPoint(p1, p2, -0.2);
    expect(atStart.distance).toBe(0);

    const atEnd = interpolateFlyoverPoint(p1, p2, 1.2);
    expect(atEnd.distance).toBe(1000);
  });
});

describe('buildFlyoverTrack', () => {
  it('returns empty track when stream is null or has no coordinates', () => {
    expect(buildFlyoverTrack(null).points).toHaveLength(0);
    expect(buildFlyoverTrack({ coordinates: [], altitude: [], time: [] }).points).toHaveLength(0);
  });

  it('returns single point track when only 1 coordinate is supplied', () => {
    const stream: ActivityStream = {
      coordinates: [{ latitude: 45.0, longitude: 5.0 }],
      altitude: [500],
      time: [0]
    };
    const track = buildFlyoverTrack(stream);
    expect(track.points).toHaveLength(1);
    expect(track.totalDistance).toBe(0);
    expect(track.minAltitude).toBe(500);
    expect(track.maxAltitude).toBe(500);
  });

  it('processes realistic stream and computes distance and duration', () => {
    const stream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.001, longitude: 5.001 },
        { latitude: 45.002, longitude: 5.002 }
      ],
      altitude: [300, 310, 325],
      time: [0, 10, 20]
    };
    const track = buildFlyoverTrack(stream);

    expect(track.points).toHaveLength(3);
    expect(track.totalDistance).toBeGreaterThan(0);
    expect(track.totalDuration).toBe(20);
    expect(track.minAltitude).toBe(300);
    expect(track.maxAltitude).toBe(325);
    expect(track.maxSpeed).toBeGreaterThan(0);
    expect(track.points[0].distance).toBe(0);
    expect(track.points[2].distance).toBe(track.totalDistance);
  });

  it('preserves prior bearing when stationary or movement is below threshold', () => {
    const coords: LatLng[] = [
      { latitude: 45.0, longitude: 5.0 },
      { latitude: 45.001, longitude: 5.0 }, // moves North
      { latitude: 45.001008, longitude: 5.0 } // moved ~0.9 m (above dedup, below 1.5 m movement)
    ];
    const stream: ActivityStream = {
      coordinates: coords,
      altitude: [100, 100, 100],
      time: [0, 5, 10]
    };
    const track = buildFlyoverTrack(stream, { minMovementMeters: 1.5 });
    expect(track.points).toHaveLength(3);
    expect(track.points[2].bearing).toBeCloseTo(track.points[1].bearing, 1);
  });

  it('drops sub-0.5 m jitter and non-finite coordinates like the native camera', () => {
    const keptA = { latitude: 45.0, longitude: 5.0 };
    const keptB = { latitude: 45.001, longitude: 5.0 };
    const keptC = { latitude: 45.002, longitude: 5.0 };
    const stream: ActivityStream = {
      coordinates: [
        keptA,
        { latitude: 45.0000001, longitude: 5.0 }, // ~1 cm jitter from keptA
        keptB,
        { latitude: NaN, longitude: 5.001 }, // corrupt GPS fix
        keptB, // duplicate of last kept
        keptC
      ],
      altitude: [100, 999, 110, 500, 110, 120],
      time: [0, 1, 10, 15, 20, 30],
      heartrate: [80, 200, 85, 999, 85, 90]
    };
    const track = buildFlyoverTrack(stream);

    expect(track.points.map(p => p.latitude)).toEqual([45.0, 45.001, 45.002]);
    expect(track.points.map(p => p.altitude)).toEqual([100, 110, 120]);
    expect(track.points.map(p => p.time)).toEqual([0, 10, 30]);
    expect(track.points.map(p => p.heartrate)).toEqual([80, 85, 90]);
    // Total distance equals the sum of kept-segment haversines (native parity rule).
    const expected = haversineDistance(keptA, keptB) + haversineDistance(keptB, keptC);
    expect(track.totalDistance).toBeCloseTo(expected, 6);
  });

  it('collapses fully stationary duplicate fixes to a single-point track', () => {
    const stream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.0, longitude: 5.0 }
      ],
      altitude: [250, 250, 250],
      time: [0, 5, 10]
    };
    const track = buildFlyoverTrack(stream);
    expect(track.points).toHaveLength(1);
    expect(track.totalDistance).toBe(0);
    expect(track.points[0].altitude).toBe(250);
  });

  it('smooths noisy heading oscillations using circular window', () => {
    // Zig-zag heading oscillating around North (bearing alternating between 340 and 20)
    const coords: LatLng[] = [
      { latitude: 45.0, longitude: 5.0 },
      { latitude: 45.001, longitude: 4.999 }, // ~340 deg
      { latitude: 45.002, longitude: 5.001 }, // ~20 deg
      { latitude: 45.003, longitude: 4.999 }, // ~340 deg
      { latitude: 45.004, longitude: 5.001 } // ~20 deg
    ];
    const stream: ActivityStream = {
      coordinates: coords,
      altitude: [100, 100, 100, 100, 100],
      time: [0, 5, 10, 15, 20]
    };
    const track = buildFlyoverTrack(stream, { smoothingWindow: 5 });

    // The middle point smoothBearing should be close to 0 (North) despite individual oscillations
    const middleSmooth = track.points[2].smoothBearing;
    expect(Math.min(middleSmooth, 360 - middleSmooth)).toBeLessThan(15);
  });

  it('handles missing altitude and time gracefully', () => {
    const stream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.001, longitude: 5.001 }
      ],
      altitude: [],
      time: []
    };
    const track = buildFlyoverTrack(stream);
    expect(track.points[0].altitude).toBe(0);
    expect(track.points[1].time).toBeGreaterThan(0);
    expect(track.totalDistance).toBeGreaterThan(0);
  });

  it('builds a track successfully from a parsed Strava GPX fixture', () => {
    const parsed = parseGpx(SAMPLE_GPX);
    const converted = toStreamSet(parsed.points);
    expect(converted).toBeDefined();

    const stream: ActivityStream = {
      coordinates: converted!.stream.latlng.data.map(([latitude, longitude]) => ({
        latitude,
        longitude
      })),
      altitude: converted!.stream.altitude.data,
      time: converted!.stream.time.data
    };
    const track = buildFlyoverTrack(stream);

    expect(track.points).toHaveLength(4);
    expect(track.minAltitude).toBe(1800);
    expect(track.maxAltitude).toBe(1870);
    expect(track.totalDuration).toBe(30);
    expect(track.totalDistance).toBeGreaterThan(200);
  });
});

describe('getFlyoverPointAtProgress', () => {
  const stream: ActivityStream = {
    coordinates: [
      { latitude: 45.0, longitude: 5.0 },
      { latitude: 45.002, longitude: 5.0 }
    ],
    altitude: [100, 200],
    time: [0, 20]
  };
  const track = buildFlyoverTrack(stream);

  it('returns null on empty track', () => {
    const emptyTrack: FlyoverTrack = {
      points: [],
      totalDistance: 0,
      totalDuration: 0,
      minAltitude: 0,
      maxAltitude: 0,
      maxSpeed: 0
    };
    expect(getFlyoverPointAtProgress(emptyTrack, 0.5)).toBeNull();
  });

  it('returns start point on progress <= 0', () => {
    const pt = getFlyoverPointAtProgress(track, -0.1);
    expect(pt?.distance).toBe(0);
    expect(pt?.altitude).toBe(100);
  });

  it('returns end point on progress >= 1', () => {
    const pt = getFlyoverPointAtProgress(track, 1.2);
    expect(pt?.distance).toBeCloseTo(track.totalDistance, 1);
    expect(pt?.altitude).toBe(200);
  });

  it('interpolates precisely at progress 0.5', () => {
    const pt = getFlyoverPointAtProgress(track, 0.5);
    expect(pt?.altitude).toBeCloseTo(150, 1);
    expect(pt?.time).toBeCloseTo(10, 1);
    expect(pt?.distance).toBeCloseTo(track.totalDistance / 2, 1);
  });
});

describe('getFlyoverPointAtTime', () => {
  const stream: ActivityStream = {
    coordinates: [
      { latitude: 45.0, longitude: 5.0 },
      { latitude: 45.002, longitude: 5.0 }
    ],
    altitude: [100, 200],
    time: [0, 40]
  };
  const track = buildFlyoverTrack(stream);

  it('returns start point when requested time is before or at start', () => {
    const pt = getFlyoverPointAtTime(track, -5);
    expect(pt?.time).toBe(0);
    expect(pt?.altitude).toBe(100);
  });

  it('returns end point when requested time is beyond end', () => {
    const pt = getFlyoverPointAtTime(track, 100);
    expect(pt?.time).toBe(40);
    expect(pt?.altitude).toBe(200);
  });

  it('interpolates midway at time 20s', () => {
    const pt = getFlyoverPointAtTime(track, 20);
    expect(pt?.altitude).toBeCloseTo(150, 1);
    expect(pt?.distance).toBeCloseTo(track.totalDistance / 2, 1);
  });
});

describe('resampleTrackByDistance', () => {
  const stream: ActivityStream = {
    coordinates: [
      { latitude: 45.0, longitude: 5.0 },
      { latitude: 45.01, longitude: 5.0 } // ~1110 meters
    ],
    altitude: [100, 200],
    time: [0, 100]
  };
  const track = buildFlyoverTrack(stream);

  it('returns original points if track distance is smaller than interval', () => {
    const resampled = resampleTrackByDistance(track, 5000);
    expect(resampled).toHaveLength(track.points.length);
  });

  it('resamples track into consistent distance increments', () => {
    const intervalMeters = 200;
    const resampled = resampleTrackByDistance(track, intervalMeters);

    expect(resampled.length).toBeGreaterThan(4);
    expect(resampled[0].distance).toBe(0);
    expect(resampled.at(-1)!.distance).toBeCloseTo(track.totalDistance, 1);

    // Verify distance steps
    for (let i = 1; i < resampled.length - 1; i++) {
      expect(resampled[i].distance).toBeCloseTo(i * intervalMeters, 1);
    }
  });
});

describe('smoothSpeeds', () => {
  it('returns original array when empty or single element', () => {
    expect(smoothSpeeds([], 5)).toEqual([]);
    expect(smoothSpeeds([10], 5)).toEqual([10]);
    expect(smoothSpeeds([5, 10, 15], 1)).toEqual([5, 10, 15]);
  });

  it('smooths spikes using moving average window', () => {
    const raw = [10, 10, 50, 10, 10]; // 50 is an isolated GPS spike
    const smoothed = smoothSpeeds(raw, 3);
    // index 2 average: (10 + 50 + 10) / 3 = 23.33 m/s instead of 50
    expect(smoothed[2]).toBeCloseTo(23.33, 1);
    expect(smoothed[2]).toBeLessThan(50);
  });
});

describe('speed calculation realism and stream alignment', () => {
  it('computes realistic cycling speed when coordinates and time are aligned', () => {
    // 2 points ~100m apart over 15 seconds -> ~6.67 m/s = ~24 km/h
    const stream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.0009, longitude: 5.0 } // 100 meters
      ],
      altitude: [200, 202],
      time: [0, 15]
    };
    const track = buildFlyoverTrack(stream);
    const speedKmh = track.points[1].speed * 3.6;
    expect(speedKmh).toBeGreaterThan(20);
    expect(speedKmh).toBeLessThan(30);
    expect(track.maxSpeed * 3.6).toBeLessThan(35);
  });

  it('does not explode to 400 km/h when stream.time length differs from coordinates length', () => {
    // Suppose coordinates has 3 points (simplified), but time has 30 points (unsimplified 300 seconds)
    const stream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.0045, longitude: 5.0 }, // ~500m
        { latitude: 45.009, longitude: 5.0 } // ~1000m
      ],
      altitude: Array.from({ length: 30 }, (_, i) => 100 + i * 2),
      time: Array.from({ length: 30 }, (_, i) => i * 10) // 0 to 290 seconds (~1000m in ~300s -> ~3.4 m/s = 12 km/h)
    };

    const track = buildFlyoverTrack(stream);
    expect(track.totalDuration).toBe(290);
    // Every point speed must be realistic (around 3-4 m/s = 10-15 km/h), NOT 400 km/h!
    for (const pt of track.points) {
      const kmh = pt.speed * 3.6;
      expect(kmh).toBeLessThan(25);
    }
  });
});

describe('computeLookAheadBearing and computeAdaptiveZoom', () => {
  it('smooths switchbacks by computing bearing toward a macro look-ahead point', () => {
    // Switchback route overall heading due North (lat 45.0 -> 45.01, lon 5.0),
    // with an initial sharp East-West zig-zag in the first 30m
    const stream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.0001, longitude: 5.0002 }, // sharp East (~54 deg)
        { latitude: 45.0002, longitude: 5.0 }, // back to meridian
        { latitude: 45.005, longitude: 5.0 },
        { latitude: 45.01, longitude: 5.0 }
      ],
      altitude: [100, 105, 110, 150, 200],
      time: [0, 10, 20, 100, 200]
    };

    const track = buildFlyoverTrack(stream);
    const lookAheadBearing = computeLookAheadBearing(track, track.points[0]);
    // Despite starting with an East segment (~54 deg), the macro look-ahead points due North (~0 deg)
    expect(Math.min(lookAheadBearing, 360 - lookAheadBearing)).toBeLessThan(5);
  });

  it('scales adaptive zoom down as total route distance increases', () => {
    expect(computeAdaptiveZoom(300)).toBe(16.5);
    expect(computeAdaptiveZoom(1_500)).toBe(16.0);
    expect(computeAdaptiveZoom(5_000)).toBe(15.2);
    expect(computeAdaptiveZoom(20_000)).toBe(14.5);
    expect(computeAdaptiveZoom(50_000)).toBe(14.0);
    expect(computeAdaptiveZoom(120_000)).toBe(13.5);
  });

  it('computes grade, heartrate, follow camera look-ahead center, and elevation sparkline', () => {
    const stream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.001, longitude: 5.0 }, // ~111m North
        { latitude: 45.002, longitude: 5.0 } // ~222m North
      ],
      altitude: [100, 111, 122], // ~10% climb
      time: [0, 20, 40],
      heartrate: [140, 155, 170]
    };

    const track = buildFlyoverTrack(stream);
    expect(track.points[1].grade).toBeGreaterThan(8);
    expect(track.points[1].grade).toBeLessThan(12);
    expect(track.points[1].heartrate).toBe(155);

    // At start (distance 0), follow camera center anchors directly on start point
    const startCenter = computeFollowCameraCenter(track, track.points[0]);
    expect(startCenter).toEqual({ latitude: 45.0, longitude: 5.0 });

    // Mid-route, follow camera center leads ahead of current point
    const midCenter = computeFollowCameraCenter(track, track.points[1]);
    expect(midCenter.latitude).toBeGreaterThan(track.points[1].latitude);

    const sparkline = buildElevationSparkline(track, 16);
    expect(sparkline).toHaveLength(16);
    expect(sparkline[0]).toBeCloseTo(0.18, 2);
    expect(sparkline.at(-1)).toBeCloseTo(1.0, 2);
  });
});
