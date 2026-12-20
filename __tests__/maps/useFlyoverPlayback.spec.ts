import { useFlyoverPlayback } from '@/features/maps';
import { ActivityStream } from '@/shared';
import { act, renderHook } from '@testing-library/react-native';

describe('useFlyoverPlayback', () => {
  let frameCallbacks: ((timestamp: number) => void)[] = [];
  let nextFrameId = 1;

  beforeEach(() => {
    frameCallbacks = [];
    nextFrameId = 1;

    jest.spyOn(global, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      frameCallbacks.push(cb);
      return id;
    });

    jest.spyOn(global, 'cancelAnimationFrame').mockImplementation((_id?: number | null) => {
      frameCallbacks = [];
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const triggerNextFrame = (timestamp: number) => {
    const callbacks = [...frameCallbacks];
    frameCallbacks = [];
    for (const cb of callbacks) {
      cb(timestamp);
    }
  };

  const sampleStream: ActivityStream = {
    coordinates: [
      { latitude: 45.0, longitude: 5.0 },
      { latitude: 45.001, longitude: 5.001 },
      { latitude: 45.002, longitude: 5.002 }
    ],
    altitude: [100, 150, 200],
    time: [0, 10, 20]
  };

  it('initializes with default paused state and starting position', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream));

    expect(result.current.isPlaying).toBe(false);
    expect(result.current.progress).toBe(0);
    expect(result.current.elapsedSeconds).toBe(0);
    expect(result.current.totalDurationSeconds).toBe(20);
    expect(result.current.totalDistanceMeters).toBeGreaterThan(0);
    expect(result.current.speedMultiplier).toBe(1);
    expect(result.current.currentPoint?.latitude).toBe(45.0);
    expect(result.current.traveledCoordinates).toHaveLength(1);
  });

  it('respects autoPlay option on mount', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream, { autoPlay: true }));
    expect(result.current.isPlaying).toBe(true);
  });

  it('handles null stream safely without playing', () => {
    const { result } = renderHook(() => useFlyoverPlayback(null, { autoPlay: true }));

    expect(result.current.isPlaying).toBe(false);
    expect(result.current.totalDurationSeconds).toBe(0);
    expect(result.current.currentPoint).toBeNull();

    act(() => {
      result.current.play();
    });
    expect(result.current.isPlaying).toBe(false);
  });

  it('handles play, pause, and togglePlay transitions', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream));

    act(() => {
      result.current.play();
    });
    expect(result.current.isPlaying).toBe(true);

    act(() => {
      result.current.pause();
    });
    expect(result.current.isPlaying).toBe(false);

    act(() => {
      result.current.togglePlay();
    });
    expect(result.current.isPlaying).toBe(true);

    act(() => {
      result.current.togglePlay();
    });
    expect(result.current.isPlaying).toBe(false);
  });

  it('allows seeking by progress and by elapsed time', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream));

    act(() => {
      result.current.seekTo(0.5);
    });

    expect(result.current.progress).toBe(0.5);
    expect(result.current.elapsedSeconds).toBeCloseTo(10, 3);
    expect(result.current.currentPoint?.altitude).toBeCloseTo(150, 1);
    expect(result.current.completedDistanceMeters).toBeGreaterThan(0);

    act(() => {
      result.current.seekToTime(15);
    });

    expect(result.current.progress).toBeCloseTo(0.75, 2);
    expect(result.current.elapsedSeconds).toBe(15);
  });

  it('updates speed multiplier correctly', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream, { initialSpeed: 2 }));

    expect(result.current.speedMultiplier).toBe(2);

    act(() => {
      result.current.setSpeed(5);
    });

    expect(result.current.speedMultiplier).toBe(5);
  });

  it('advances progress across animation frames based on target duration', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream));

    act(() => {
      result.current.play();
    });

    // First frame establishes initial timestamp
    act(() => {
      triggerNextFrame(1000);
    });
    expect(result.current.progress).toBe(0);

    // Second frame: 200ms real delta at 1x speed with default 30s target duration
    // advances by 0.2 / 30 = 0.00667 progress
    act(() => {
      triggerNextFrame(1200); // 200ms real delta
    });

    expect(result.current.progress).toBeCloseTo(0.2 / 30, 4);
    expect(result.current.elapsedSeconds).toBeCloseTo((0.2 / 30) * 20, 3);
  });

  it('scales frame advancement according to speedMultiplier and targetDurationSeconds', () => {
    const { result } = renderHook(() =>
      useFlyoverPlayback(sampleStream, { targetDurationSeconds: 20, initialSpeed: 2 })
    );

    act(() => {
      result.current.play();
    });

    act(() => {
      triggerNextFrame(1000);
    });

    act(() => {
      triggerNextFrame(1200); // 200ms delta, speed = 2, targetDuration = 20s -> 0.4 / 20 = 0.02
    });

    expect(result.current.progress).toBeCloseTo(0.02, 4);
  });

  it('stops at end of route when loop is false', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream, { loop: false }));

    act(() => {
      result.current.seekTo(0.999);
      result.current.play();
    });

    act(() => {
      triggerNextFrame(1000);
    });

    // Jump forward enough to exceed target duration (0.25s delta / 30s > 0.001)
    act(() => {
      triggerNextFrame(1250);
    });

    expect(result.current.progress).toBe(1);
    expect(result.current.isPlaying).toBe(false);
  });

  it('loops back to beginning when loop is true', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream, { loop: true }));

    act(() => {
      result.current.seekTo(0.999);
      result.current.play();
    });

    act(() => {
      triggerNextFrame(1000);
    });

    act(() => {
      triggerNextFrame(1250);
    });

    expect(result.current.isPlaying).toBe(true);
    expect(result.current.progress).toBeLessThan(0.1);
  });

  it('restarts playback from the beginning when restart is invoked', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream));

    act(() => {
      result.current.seekTo(0.8);
      result.current.restart();
    });

    expect(result.current.progress).toBe(0);
    expect(result.current.isPlaying).toBe(true);
  });

  it('throttles traveledCoordinates recomputation during frame playback', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream));

    act(() => {
      result.current.play();
    });
    act(() => {
      triggerNextFrame(1000); // establishes timestamp
    });
    act(() => {
      triggerNextFrame(1200); // first progress tick -> breadcrumb update
    });
    const firstBreadcrumb = result.current.traveledCoordinates;
    const progressAfter1200 = result.current.progress;

    act(() => {
      triggerNextFrame(1400); // +200 ms: progress advances, breadcrumb throttled
    });
    expect(result.current.progress).toBeGreaterThan(progressAfter1200);
    expect(result.current.traveledCoordinates).toBe(firstBreadcrumb);

    act(() => {
      triggerNextFrame(1700); // +500 ms since last breadcrumb update -> refreshes
    });
    expect(result.current.traveledCoordinates).not.toBe(firstBreadcrumb);
  });

  it('plays distance-bearing tracks whose recorded timestamps are identical', () => {
    const zeroDurationStream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.001, longitude: 5.0 }
      ],
      altitude: [100, 100],
      time: [0, 0]
    };

    const { result } = renderHook(() => useFlyoverPlayback(zeroDurationStream));
    expect(result.current.totalDurationSeconds).toBe(0);
    expect(result.current.totalDistanceMeters).toBeGreaterThan(0);

    act(() => {
      result.current.play();
    });
    expect(result.current.isPlaying).toBe(true);

    act(() => {
      triggerNextFrame(1000);
    });
    act(() => {
      triggerNextFrame(1200);
    });
    expect(result.current.progress).toBeGreaterThan(0);
  });

  it('expands traveledCoordinates as playback progresses', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream));

    expect(result.current.traveledCoordinates).toHaveLength(1);

    act(() => {
      result.current.seekTo(0.5);
    });

    // At 50%, point 0 and point 1 plus interpolated point are included
    expect(result.current.traveledCoordinates.length).toBeGreaterThanOrEqual(2);

    act(() => {
      result.current.seekTo(1.0);
    });

    expect(result.current.traveledCoordinates).toHaveLength(3);
  });

  it('safely ignores NaN and non-finite inputs to seekTo, seekToTime, and setSpeed', () => {
    const { result } = renderHook(() => useFlyoverPlayback(sampleStream));

    act(() => {
      result.current.seekTo(0.3);
    });
    expect(result.current.progress).toBe(0.3);

    act(() => {
      result.current.seekTo(NaN);
    });
    expect(result.current.progress).toBe(0.3);

    act(() => {
      result.current.seekToTime(Number.POSITIVE_INFINITY);
    });
    expect(result.current.progress).toBe(0.3);

    act(() => {
      result.current.setSpeed(NaN);
    });
    expect(result.current.speedMultiplier).toBe(1);
  });

  it('resets progress and playback state when stream changes to a different activity', () => {
    const secondStream: ActivityStream = {
      coordinates: [
        { latitude: 46.0, longitude: 6.0 },
        { latitude: 46.002, longitude: 6.002 }
      ],
      altitude: [500, 600],
      time: [0, 40]
    };

    const { result, rerender } = renderHook(
      ({ activeStream }: { activeStream: ActivityStream }) => useFlyoverPlayback(activeStream),
      { initialProps: { activeStream: sampleStream } }
    );

    act(() => {
      result.current.seekTo(0.6);
      result.current.play();
    });
    expect(result.current.progress).toBe(0.6);
    expect(result.current.isPlaying).toBe(true);

    rerender({ activeStream: secondStream });

    expect(result.current.progress).toBe(0);
    expect(result.current.isPlaying).toBe(false);
    expect(result.current.currentPoint?.latitude).toBe(46.0);
    expect(result.current.totalDurationSeconds).toBe(40);
  });

  it('does not leak stale frame progress when stream changes during autoPlay or after seekTo in the same frame', () => {
    const sameDurationSecondStream: ActivityStream = {
      coordinates: [
        { latitude: 46.0, longitude: 6.0 },
        { latitude: 46.002, longitude: 6.002 }
      ],
      altitude: [500, 600],
      time: [0, 20] // Same 20s duration as sampleStream
    };

    const { result, rerender } = renderHook(
      ({ activeStream }: { activeStream: ActivityStream }) =>
        useFlyoverPlayback(activeStream, { autoPlay: true }),
      { initialProps: { activeStream: sampleStream } }
    );

    act(() => {
      result.current.seekTo(0.6);
      triggerNextFrame(1000);
    });

    // Switch to another stream with identical duration while autoPlay is active
    rerender({ activeStream: sameDurationSecondStream });
    expect(result.current.progress).toBe(0);

    // First frame on new stream establishes baseline timestamp at progress 0
    act(() => {
      triggerNextFrame(1100);
    });
    expect(result.current.progress).toBe(0);

    // Next frame advances from 0, not from stale 0.6
    act(() => {
      triggerNextFrame(1300); // 200ms delta -> 0.2 / 30
    });
    expect(result.current.progress).toBeCloseTo(0.2 / 30, 4);

    // Calling seekTo followed by a frame in the same act() block uses the new seek position
    act(() => {
      result.current.seekTo(0.1);
      triggerNextFrame(1500); // 200ms delta from 0.1 -> 0.1 + 0.2 / 30
    });
    expect(result.current.progress).toBeCloseTo(0.1 + 0.2 / 30, 4);
  });

  it('glides smoothly by distance without freezing on a mid-ride pause gap', () => {
    // 1km East in 100s, then a 1,800s (30-min) pause across 1 meter, then 1km East in 100s
    const streamWithPause: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.0, longitude: 5.01 },
        { latitude: 45.0, longitude: 5.01001 }, // 30-min café stop (< 1m movement)
        { latitude: 45.0, longitude: 5.02 }
      ],
      altitude: [100, 120, 120, 140],
      time: [0, 100, 1900, 2000]
    };

    const { result } = renderHook(() => useFlyoverPlayback(streamWithPause));

    act(() => {
      result.current.seekTo(0.25);
    });
    const lonAt25 = result.current.currentPoint!.longitude;

    act(() => {
      result.current.seekTo(0.75);
    });
    const lonAt75 = result.current.currentPoint!.longitude;

    // Because progress is distance-paced, 25% and 75% are cleanly at 25% and 75% of longitude span
    expect(lonAt25).toBeCloseTo(5.005, 3);
    expect(lonAt75).toBeCloseTo(5.015, 3);
  });

  it('reports recorded elapsed time on variable-pace tracks and round-trips seekToTime', () => {
    // 1 km in 100 s, 30-minute cafe stop across <1 m, then 1 km in 100 s.
    const streamWithPause: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.0, longitude: 5.01 },
        { latitude: 45.0, longitude: 5.01001 },
        { latitude: 45.0, longitude: 5.02 }
      ],
      altitude: [100, 120, 120, 140],
      time: [0, 100, 1900, 2000]
    };

    const { result } = renderHook(() => useFlyoverPlayback(streamWithPause));

    // 25% of distance is halfway through the first hour-less 100 s leg -> ~50 s,
    // not 25% of the 2000 s total (500 s).
    act(() => {
      result.current.seekTo(0.25);
    });
    const elapsedAtQuarter = result.current.elapsedSeconds;
    expect(elapsedAtQuarter).toBeGreaterThan(40);
    expect(elapsedAtQuarter).toBeLessThan(60);

    // Seeking back by recorded time lands at the same distance progress.
    act(() => {
      result.current.seekToTime(elapsedAtQuarter);
    });
    expect(result.current.progress).toBeCloseTo(0.25, 3);
  });
});
