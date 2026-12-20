import { useLoadedFlyoverStream } from '@/features/maps/hooks/useLoadedFlyoverStream';
import { act, renderHook, waitFor } from '@testing-library/react-native';

const mockUseActivitiesContext = jest.fn();
const mockLoadStreamForActivity = jest.fn();
const mockFlyoverCoordinatesToStream = jest.fn();

jest.mock('@/features/activities', () => ({
  useActivitiesContext: () => mockUseActivitiesContext(),
  loadStreamForActivity: (...args: unknown[]) => mockLoadStreamForActivity(...args)
}));

jest.mock('@/utils/activityTrack', () => ({
  flyoverCoordinatesToStream: (...args: unknown[]) => mockFlyoverCoordinatesToStream(...args)
}));

const defer = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const coordinates = [
  { latitude: 45, longitude: 5, altitude: 100 },
  { latitude: 45.001, longitude: 5.001, altitude: 110 }
];

describe('useLoadedFlyoverStream', () => {
  beforeEach(() => {
    mockUseActivitiesContext.mockReset();
    mockLoadStreamForActivity.mockReset();
    mockFlyoverCoordinatesToStream.mockReset();
  });

  it('stays loading on cold start when the activities list has not loaded yet', () => {
    mockUseActivitiesContext.mockReturnValue({ globalActivities: [] });
    const { result } = renderHook(() => useLoadedFlyoverStream('activity-1', undefined));

    expect(result.current.isLoading).toBe(true);
    expect(result.current.stream).toBeNull();
    expect(mockLoadStreamForActivity).not.toHaveBeenCalled();
  });

  it('deduplicates in-flight loads for the same activity id', async () => {
    const deferred = defer<{ coordinates: { latitude: number; longitude: number }[] }>();
    mockUseActivitiesContext.mockReturnValue({
      globalActivities: [{ id: 'activity-1', type: 'Run' }]
    });
    mockLoadStreamForActivity.mockReturnValue(deferred.promise);

    const { result, rerender } = renderHook(() => useLoadedFlyoverStream('activity-1', undefined));

    // A re-render while the first load is still pending must not trigger a second load.
    rerender({});
    expect(mockLoadStreamForActivity).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve({ coordinates: [{ latitude: 45, longitude: 5 }] });
      await deferred.promise;
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.stream).toEqual({ coordinates: [{ latitude: 45, longitude: 5 }] });
    expect(result.current.activityType).toBe('Run');
  });

  it('builds a fallback stream from route coordinates when no activity id exists', () => {
    mockUseActivitiesContext.mockReturnValue({ globalActivities: [] });
    const fallback = {
      coordinates: [
        { latitude: 45, longitude: 5 },
        { latitude: 45.001, longitude: 5.001 }
      ]
    };
    mockFlyoverCoordinatesToStream.mockReturnValue(fallback);

    const { result } = renderHook(() => useLoadedFlyoverStream(undefined, coordinates));

    expect(result.current.isLoading).toBe(false);
    expect(result.current.stream).toEqual(fallback);
    expect(mockFlyoverCoordinatesToStream).toHaveBeenCalledWith(coordinates);
  });

  it('discards a stale response after the activity id changes', async () => {
    const first = defer<{ coordinates: { latitude: number; longitude: number }[] }>();
    const second = defer<{ coordinates: { latitude: number; longitude: number }[] }>();
    mockUseActivitiesContext.mockReturnValue({
      globalActivities: [
        { id: 'activity-1', type: 'Run' },
        { id: 'activity-2', type: 'Walk' }
      ]
    });
    mockLoadStreamForActivity
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useLoadedFlyoverStream(id, undefined),
      { initialProps: { id: 'activity-1' } }
    );

    rerender({ id: 'activity-2' });
    expect(mockLoadStreamForActivity).toHaveBeenCalledTimes(2);

    // The first load resolves after the switch and must be ignored.
    await act(async () => {
      first.resolve({ coordinates: [{ latitude: 1, longitude: 1 }] });
      await first.promise;
    });
    expect(result.current.stream).toBeNull();

    await act(async () => {
      second.resolve({ coordinates: [{ latitude: 2, longitude: 2 }] });
      await second.promise;
    });
    await waitFor(() =>
      expect(result.current.stream).toEqual({ coordinates: [{ latitude: 2, longitude: 2 }] })
    );
    expect(result.current.activityType).toBe('Walk');
  });
});
