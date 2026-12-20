import { use3DPlaybackBridge } from '@/features/maps/hooks/use3DPlaybackBridge';
import { act, renderHook } from '@testing-library/react-native';

describe('use3DPlaybackBridge', () => {
  it('treats a pending seek at 0% as no seek so the intro dive replays', () => {
    const seekPlayback = jest.fn();
    const setIsPlaying3D = jest.fn();
    const seekTo = jest.fn().mockResolvedValue(undefined);
    const map3DRef = { current: { seekTo, restartFlyover: jest.fn() } };
    const { result } = renderHook(() =>
      use3DPlaybackBridge(seekPlayback, setIsPlaying3D, map3DRef)
    );

    act(() => {
      result.current.schedulePendingSeek3D(0);
    });

    expect(result.current.initialProgress3D).toBeUndefined();

    act(() => {
      result.current.handle3DMapReady();
    });

    expect(seekTo).not.toHaveBeenCalled();
    expect(setIsPlaying3D).not.toHaveBeenCalled();
  });

  it('seeks to a positive pending progress on ready and optionally resumes playback', () => {
    const seekPlayback = jest.fn();
    const setIsPlaying3D = jest.fn();
    const seekTo = jest.fn().mockResolvedValue(undefined);
    const map3DRef = { current: { seekTo, restartFlyover: jest.fn() } };
    const { result } = renderHook(() =>
      use3DPlaybackBridge(seekPlayback, setIsPlaying3D, map3DRef)
    );

    act(() => {
      result.current.schedulePendingSeek3D(0.4, true);
    });

    expect(result.current.initialProgress3D).toBeCloseTo(40, 5);

    act(() => {
      result.current.handle3DMapReady();
    });

    expect(seekTo).toHaveBeenCalledWith(40);
    expect(result.current.initialProgress3D).toBeUndefined();
    expect(setIsPlaying3D).toHaveBeenCalledWith(true);
  });

  it('clamps out-of-range and non-finite seek progress', () => {
    const map3DRef = { current: { seekTo: jest.fn(), restartFlyover: jest.fn() } };
    const { result } = renderHook(() => use3DPlaybackBridge(jest.fn(), jest.fn(), map3DRef));

    act(() => {
      result.current.schedulePendingSeek3D(2.5);
    });
    expect(result.current.initialProgress3D).toBe(100);

    act(() => {
      result.current.schedulePendingSeek3D(Number.NaN);
    });
    expect(result.current.initialProgress3D).toBeUndefined();
  });

  it('ignores progress echoes while scrubbing and handles complete/interaction', () => {
    const seekPlayback = jest.fn();
    const setIsPlaying3D = jest.fn();
    const map3DRef = { current: { seekTo: jest.fn(), restartFlyover: jest.fn() } };
    const { result } = renderHook(() =>
      use3DPlaybackBridge(seekPlayback, setIsPlaying3D, map3DRef)
    );

    act(() => {
      result.current.setScrubbing3D(true);
      result.current.handle3DProgress(50);
    });
    expect(seekPlayback).not.toHaveBeenCalled();

    act(() => {
      result.current.setScrubbing3D(false);
      result.current.handle3DProgress(50);
    });
    expect(seekPlayback).toHaveBeenCalledWith(0.5);

    act(() => {
      result.current.handle3DComplete();
    });
    expect(setIsPlaying3D).toHaveBeenCalledWith(false);
    expect(seekPlayback).toHaveBeenCalledWith(1);

    act(() => {
      result.current.handle3DUserInteraction();
    });
    expect(setIsPlaying3D).toHaveBeenCalledTimes(2);
  });
});
