import { useCallback, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { GoogleMaps3DViewRef } from '../../../components/GoogleMap3DFlyover';

export interface Use3DPlaybackBridgeResult {
  initialProgress3D: number | undefined;
  schedulePendingSeek3D: (progressRatio: number, resumeAfterReady?: boolean) => void;
  handle3DMapReady: () => void;
  handle3DProgress: (nextProgressPercent: number) => void;
  handle3DComplete: () => void;
  handle3DUserInteraction: () => void;
  is3DReadyRef: RefObject<boolean>;
  set3DReady: (ready: boolean) => void;
  setScrubbing3D: (scrubbing: boolean) => void;
}

/**
 * Bridges 3D native progress/seek events to JS playback state. A pending restore at 0% is
 * treated as "no seek" so a fresh 3D mount replays its intro dive instead of snapping.
 */
export function use3DPlaybackBridge(
  seekPlayback: (targetProgress: number) => void,
  setIsPlaying3D: React.Dispatch<React.SetStateAction<boolean>>,
  map3DRef: RefObject<GoogleMaps3DViewRef | null>
): Use3DPlaybackBridgeResult {
  const [initialProgress3D, setInitialProgress3D] = useState<number | undefined>(undefined);
  const pendingSeek3DRef = useRef<number | null>(null);
  const resumeAfterReadyRef = useRef(false);
  const is3DReadyRef = useRef(false);
  const isScrubbing3DRef = useRef(false);

  const set3DReady = useCallback((ready: boolean) => {
    is3DReadyRef.current = ready;
  }, []);

  const setScrubbing3D = useCallback((scrubbing: boolean) => {
    isScrubbing3DRef.current = scrubbing;
  }, []);

  const schedulePendingSeek3D = useCallback((progressRatio: number, resumeAfterReady = false) => {
    // Progress 0 is not a seek: let a fresh 3D mount replay its intro dive instead of
    // snapping to the trailhead via seekTo(0).
    const normalized = Number.isFinite(progressRatio) ? Math.min(1, Math.max(0, progressRatio)) : 0;
    pendingSeek3DRef.current = normalized > 0 ? normalized : null;
    resumeAfterReadyRef.current = resumeAfterReady;
    setInitialProgress3D(normalized > 0 ? normalized * 100 : undefined);
  }, []);

  const handle3DMapReady = useCallback(() => {
    is3DReadyRef.current = true;
    const pending = pendingSeek3DRef.current;
    const shouldResume = resumeAfterReadyRef.current;
    pendingSeek3DRef.current = null;
    resumeAfterReadyRef.current = false;
    setInitialProgress3D(undefined);
    // Always seek as a fallback: initialProgress prop may race with coordinates/applyTrack.
    if (pending !== null && pending > 0) {
      void map3DRef.current?.seekTo(pending * 100);
    }
    if (shouldResume) {
      setIsPlaying3D(true);
    }
  }, [map3DRef, setIsPlaying3D]);

  const handle3DProgress = useCallback(
    (nextProgressPercent: number) => {
      // Ignore camera progress echoes while the user is dragging: the slider owns progress.
      if (isScrubbing3DRef.current) return;
      seekPlayback(nextProgressPercent / 100);
    },
    [seekPlayback]
  );

  const handle3DComplete = useCallback(() => {
    setIsPlaying3D(false);
    seekPlayback(1);
  }, [seekPlayback, setIsPlaying3D]);

  const handle3DUserInteraction = useCallback(() => {
    setIsPlaying3D(false);
  }, [setIsPlaying3D]);

  return {
    initialProgress3D,
    schedulePendingSeek3D,
    handle3DMapReady,
    handle3DProgress,
    handle3DComplete,
    handle3DUserInteraction,
    is3DReadyRef,
    set3DReady,
    setScrubbing3D
  };
}
