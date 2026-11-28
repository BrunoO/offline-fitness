import * as fetchAndStoreStreams from '../src/features/activities/services/fetchAndStoreStreams';
import {
  compareTracks,
  findSimilarActivitiesByTrack
} from '../src/shared/services/trackComparison';
import { Activity } from '../src/shared/types/types';

jest.mock('../src/features/activities/services/fetchAndStoreStreams');

describe('compareTracks', () => {
  it('should return 0 if either track is empty', () => {
    const track1 = [{ latitude: 0, longitude: 0 }];
    const track2: { latitude: number; longitude: number }[] = [];
    expect(compareTracks(track1, track2)).toEqual({ similarity: 0, reversed: false });
    expect(compareTracks(track2, track1)).toEqual({ similarity: 0, reversed: false });
  });

  it('should return 1 for identical tracks', () => {
    const track1 = [
      { latitude: 0, longitude: 0 },
      { latitude: 1, longitude: 1 }
    ];
    const track2 = [
      { latitude: 0, longitude: 0 },
      { latitude: 1, longitude: 1 }
    ];
    expect(compareTracks(track1, track2)).toEqual({ similarity: 1, reversed: false });
  });

  it('should return a value between 0 and 1 for different tracks', () => {
    const track1 = [
      { latitude: 0, longitude: 0 },
      { latitude: 1, longitude: 1 }
    ];
    const track2 = [
      { latitude: 0, longitude: 0 },
      { latitude: 2, longitude: 2 }
    ];
    const result = compareTracks(track1, track2);
    expect(result.similarity).toBeGreaterThan(0);
    expect(result.similarity).toBeLessThan(1);
    expect(result.reversed).toBe(false);
  });

  // ~1 km eastward line near Paris; METRE_LON = degrees of longitude per metre.
  const LAT = 48.85;
  const METRE_LON = 1 / (111_320 * Math.cos((LAT * Math.PI) / 180));
  const METRE_LAT = 1 / 111_320;
  const line = (count: number, metres: number, offsetNorthM = 0, startM = 0) =>
    Array.from({ length: count }, (_, i) => ({
      latitude: LAT + offsetNorthM * METRE_LAT,
      longitude: 2.35 + (startM + (metres * i) / (count - 1)) * METRE_LON
    }));

  it('is independent of sampling rate (same route, 5x more points)', () => {
    const res = compareTracks(line(100, 1000), line(500, 1000));
    expect(res.similarity).toBeCloseTo(1, 5);
    expect(res.reversed).toBe(false);
  });

  it('identifies identical track travelled in reverse direction', () => {
    const res = compareTracks(line(100, 1000), line(100, 1000).reverse());
    expect(res.similarity).toBeCloseTo(1, 5);
    expect(res.reversed).toBe(true);
  });

  it('tolerates GPS offset within the corridor', () => {
    const res = compareTracks(line(100, 1000), line(100, 1000, 15));
    expect(res.similarity).toBeCloseTo(1, 5);
    expect(res.reversed).toBe(false);
  });

  it('returns 0 for parallel routes outside the corridor', () => {
    const res = compareTracks(line(100, 1000), line(100, 1000, 100));
    expect(res.similarity).toBe(0);
    expect(res.reversed).toBe(false);
  });

  it('scores a partial overlap by the less-covered track', () => {
    // Track 2 covers the first half of track 1.
    expect(compareTracks(line(100, 1000), line(50, 500)).similarity).toBeCloseTo(0.5, 1);
    // Track 2 shares 500 m of track 1 and adds 500 m of its own.
    expect(compareTracks(line(100, 1000), line(100, 1000, 0, 500)).similarity).toBeCloseTo(0.5, 1);
  });

  it('ignores stationary points (pauses)', () => {
    const paused = [
      ...line(50, 500),
      ...Array(1000).fill(line(50, 500)[49]),
      ...line(50, 500, 0, 500)
    ];
    const res = compareTracks(line(100, 1000), paused);
    expect(res.similarity).toBeCloseTo(1, 5);
    expect(res.reversed).toBe(false);
  });

  it('skips invalid coordinates', () => {
    const noisy = [...line(100, 1000), { latitude: Number.NaN, longitude: 0 }];
    const res = compareTracks(line(100, 1000), noisy);
    expect(res.similarity).toBeCloseTo(1, 5);
    expect(res.reversed).toBe(false);
  });
});

describe('findSimilarActivitiesByTrack', () => {
  const activity1: Activity = { id: '1' } as Activity;
  const activity2: Activity = { id: '2' } as Activity;
  const activity3: Activity = { id: '3' } as Activity;

  const track1 = [
    { latitude: 0, longitude: 0 },
    { latitude: 1, longitude: 1 }
  ];
  const track2 = [
    { latitude: 0, longitude: 0 },
    { latitude: 1, longitude: 1 }
  ];
  const track3 = [
    { latitude: 0, longitude: 0 },
    { latitude: 2, longitude: 2 }
  ];

  const mockGetActivityStreams = jest.spyOn(fetchAndStoreStreams, 'getActivityStreams');

  beforeEach(() => {
    mockGetActivityStreams.mockClear();
  });

  it('should return activities with similar tracks', async () => {
    mockGetActivityStreams.mockResolvedValue([
      { activity: { id: '1' }, streamSet: { coordinates: track1 } },
      { activity: { id: '2' }, streamSet: { coordinates: track2 } },
      { activity: { id: '3' }, streamSet: { coordinates: track3 } }
    ] as unknown as Awaited<ReturnType<typeof fetchAndStoreStreams.getActivityStreams>>);

    const similarActivities = [activity2, activity3];
    const result = await findSimilarActivitiesByTrack(activity1, similarActivities);
    // Both activities should be returned since they have some similarity
    expect(result.map((a: { activity: Activity; similarity: number }) => a.activity.id)).toEqual([
      '2',
      '3'
    ]);
  });

  it('should return activities with some similarity even for different tracks', async () => {
    mockGetActivityStreams.mockResolvedValue([
      { activity: { id: '1' }, streamSet: { coordinates: track1 } },
      { activity: { id: '3' }, streamSet: { coordinates: track3 } }
    ] as unknown as Awaited<ReturnType<typeof fetchAndStoreStreams.getActivityStreams>>);

    const similarActivities = [activity3];
    const result = await findSimilarActivitiesByTrack(activity1, similarActivities);
    // The algorithm returns some similarity even for different tracks
    expect(result.length).toBeGreaterThan(0);
    expect(result[0].activity.id).toBe('3');
  });

  it('should return an empty array if the main activity has no stream', async () => {
    mockGetActivityStreams.mockResolvedValue([
      { activity: { id: '2' }, streamSet: { coordinates: track2 } },
      { activity: { id: '3' }, streamSet: { coordinates: track3 } }
    ] as unknown as Awaited<ReturnType<typeof fetchAndStoreStreams.getActivityStreams>>);

    const similarActivities = [activity2, activity3];
    const result = await findSimilarActivitiesByTrack(activity1, similarActivities);
    expect(result).toEqual([]);
  });

  it('uses a preloaded base stream without re-reading the base activity', async () => {
    mockGetActivityStreams.mockResolvedValue([
      { activity: { id: '2' }, streamSet: { coordinates: track2 } },
      { activity: { id: '3' }, streamSet: { coordinates: track3 } }
    ] as unknown as Awaited<ReturnType<typeof fetchAndStoreStreams.getActivityStreams>>);

    const similarActivities = [activity2, activity3];
    const result = await findSimilarActivitiesByTrack(activity1, similarActivities, {
      coordinates: track1,
      altitude: [],
      time: []
    });

    expect(mockGetActivityStreams).toHaveBeenCalledWith(similarActivities);
    expect(result.map(r => r.activity.id)).toEqual(['2', '3']);
  });
});
