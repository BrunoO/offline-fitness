import { ActivityStream, LatLng } from '@/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildFlyoverTrack,
  getFlyoverPointAtProgress,
  getFlyoverPointAtTime
} from '../services/flyoverInterpolator';
import {
  FlyoverPlaybackOptions,
  FlyoverPlaybackState,
  FlyoverPoint,
  FlyoverTrack
} from '../types/flyover.types';

const DEFAULT_SPEED_MULTIPLIER = 1;
const MIN_SPEED_MULTIPLIER = 0.1;
const DEFAULT_TARGET_DURATION_SECONDS = 30;
const MAX_DELTA_REAL_SECONDS = 0.25;
const PROGRESS_START = 0;
const PROGRESS_END = 1;

/**
 * Derives the list of traveled coordinates up to the current interpolated point for breadcrumbs.
 */
function deriveTraveledCoordinates(
  track: FlyoverTrack,
  currentPoint: FlyoverPoint | null
): LatLng[] {
  if (!currentPoint || track.points.length === 0) {
    return [];
  }

  const result: LatLng[] = [];
  const targetDistance = currentPoint.distance;

  for (const pt of track.points) {
    if (pt.distance <= targetDistance) {
      result.push({ latitude: pt.latitude, longitude: pt.longitude });
    } else {
      break;
    }
  }

  const lastTraveled = result.at(-1);
  if (
    lastTraveled?.latitude !== currentPoint.latitude ||
    lastTraveled?.longitude !== currentPoint.longitude
  ) {
    result.push({
      latitude: currentPoint.latitude,
      longitude: currentPoint.longitude
    });
  }

  return result;
}

interface ResolvedPlaybackOptions {
  initialSpeed: number;
  autoPlay: boolean;
  loop: boolean;
  smoothingWindow?: number;
  defaultPitch?: number;
  minMovementMeters?: number;
  targetDurationSeconds: number;
  includeTraveledCoordinates: boolean;
}

function resolvePlaybackOptions(options?: FlyoverPlaybackOptions): ResolvedPlaybackOptions {
  return {
    initialSpeed: options?.initialSpeed ?? DEFAULT_SPEED_MULTIPLIER,
    autoPlay: options?.autoPlay ?? false,
    loop: options?.loop ?? false,
    smoothingWindow: options?.smoothingWindow,
    defaultPitch: options?.defaultPitch,
    minMovementMeters: options?.minMovementMeters,
    targetDurationSeconds: Math.max(
      1,
      options?.targetDurationSeconds ?? DEFAULT_TARGET_DURATION_SECONDS
    ),
    includeTraveledCoordinates: options?.includeTraveledCoordinates ?? true
  };
}

/**
 * Custom hook managing the playback state, controls, and frame advancement of a route flyover.
 * @param stream Source activity stream containing coordinates, altitude, and time.
 * @param options Playback options such as speed multiplier, autoPlay, and smoothing.
 * @returns FlyoverPlaybackState containing current position, statistics, and playback controls.
 */
export function useFlyoverPlayback(
  stream: ActivityStream | undefined | null,
  options?: FlyoverPlaybackOptions
): FlyoverPlaybackState {
  const {
    initialSpeed,
    autoPlay,
    loop,
    smoothingWindow,
    defaultPitch,
    minMovementMeters,
    targetDurationSeconds,
    includeTraveledCoordinates
  } = resolvePlaybackOptions(options);

  const track = useMemo(
    () =>
      buildFlyoverTrack(stream, {
        smoothingWindow,
        defaultPitch,
        minMovementMeters
      }),
    [stream, smoothingWindow, defaultPitch, minMovementMeters]
  );

  const [isPlaying, setIsPlaying] = useState(autoPlay && track.totalDuration > 0);
  const [progress, setProgress] = useState(PROGRESS_START);
  const [speedMultiplier, setSpeedMultiplier] = useState(
    Math.max(MIN_SPEED_MULTIPLIER, initialSpeed)
  );
  const [prevStream, setPrevStream] = useState(stream);

  if (stream !== prevStream) {
    setPrevStream(stream);
    setProgress(PROGRESS_START);
    setIsPlaying(autoPlay && track.totalDuration > 0);
  }

  const animFrameIdRef = useRef<number | null>(null);
  const lastTimestampRef = useRef<number | null>(null);
  const speedRef = useRef(speedMultiplier);
  const progressRef = useRef(progress);
  const targetDurationRef = useRef(targetDurationSeconds);

  useEffect(() => {
    lastTimestampRef.current = null;
    progressRef.current = PROGRESS_START;
  }, [stream]);

  useEffect(() => {
    speedRef.current = speedMultiplier;
  }, [speedMultiplier]);

  useEffect(() => {
    progressRef.current = progress;
  }, [progress]);

  useEffect(() => {
    targetDurationRef.current = targetDurationSeconds;
  }, [targetDurationSeconds]);

  const totalDurationSeconds = track.totalDuration;
  const totalDistanceMeters = track.totalDistance;

  const currentPoint = useMemo(() => {
    if (track.points.length === 0) {
      return null;
    }
    if (totalDistanceMeters > 0) {
      return getFlyoverPointAtProgress(track, progress);
    }
    const startTime = track.points[0].time;
    return getFlyoverPointAtTime(track, startTime + progress * totalDurationSeconds);
  }, [track, totalDistanceMeters, progress, totalDurationSeconds]);

  // Progress is a distance fraction; elapsed time must come from the recorded point time
  // (a cafe stop early in a ride makes progress * totalDuration wildly wrong).
  const startTimeSeconds = track.points[0]?.time ?? 0;
  const elapsedSeconds = currentPoint ? Math.max(0, currentPoint.time - startTimeSeconds) : 0;

  const traveledCoordinates = useMemo(
    () => (includeTraveledCoordinates ? deriveTraveledCoordinates(track, currentPoint) : []),
    [includeTraveledCoordinates, track, currentPoint]
  );
  const completedDistanceMeters = currentPoint ? currentPoint.distance : 0;

  const play = useCallback(() => {
    if (track.totalDuration <= 0) return;
    if (progressRef.current >= PROGRESS_END) {
      progressRef.current = PROGRESS_START;
      setProgress(PROGRESS_START);
    }
    setIsPlaying(true);
  }, [track.totalDuration]);

  const pause = useCallback(() => {
    setIsPlaying(false);
  }, []);

  const togglePlay = useCallback(() => {
    if (track.totalDuration <= 0) return;
    if (isPlaying) {
      setIsPlaying(false);
    } else {
      if (progressRef.current >= PROGRESS_END) {
        progressRef.current = PROGRESS_START;
        setProgress(PROGRESS_START);
      }
      setIsPlaying(true);
    }
  }, [isPlaying, track.totalDuration]);

  const seekTo = useCallback((targetProgress: number) => {
    if (!Number.isFinite(targetProgress)) return;
    const clamped = Math.max(PROGRESS_START, Math.min(PROGRESS_END, targetProgress));
    // Skip state updates when the position did not move (e.g. native progress echoes).
    if (clamped === progressRef.current) return;
    progressRef.current = clamped;
    setProgress(clamped);
  }, []);

  const seekToTime = useCallback(
    (timeSeconds: number) => {
      if (!Number.isFinite(timeSeconds)) return;
      if (totalDurationSeconds <= 0) {
        seekTo(PROGRESS_START);
        return;
      }
      const startTime = track.points[0]?.time ?? 0;
      const point = getFlyoverPointAtTime(track, startTime + timeSeconds);
      if (!point) {
        seekTo(PROGRESS_START);
        return;
      }
      if (totalDistanceMeters > 0) {
        seekTo(point.distance / totalDistanceMeters);
        return;
      }
      seekTo(timeSeconds / totalDurationSeconds);
    },
    [track, totalDistanceMeters, totalDurationSeconds, seekTo]
  );

  const setSpeed = useCallback((multiplier: number) => {
    if (!Number.isFinite(multiplier)) return;
    const sanitized = Math.max(MIN_SPEED_MULTIPLIER, multiplier);
    setSpeedMultiplier(sanitized);
  }, []);

  const restart = useCallback(() => {
    lastTimestampRef.current = null;
    progressRef.current = PROGRESS_START;
    setProgress(PROGRESS_START);
    if (track.totalDuration > 0) {
      setIsPlaying(true);
    }
  }, [track.totalDuration]);

  // Frame ticker
  useEffect(() => {
    if (!isPlaying || totalDurationSeconds <= 0) {
      lastTimestampRef.current = null;
      if (animFrameIdRef.current !== null) {
        cancelAnimationFrame(animFrameIdRef.current);
        animFrameIdRef.current = null;
      }
      return;
    }

    const onFrame = (timestamp: number) => {
      if (lastTimestampRef.current !== null) {
        const deltaRealSeconds = Math.min(
          MAX_DELTA_REAL_SECONDS,
          (timestamp - lastTimestampRef.current) / 1000
        );
        const progressIncrement = (deltaRealSeconds * speedRef.current) / targetDurationRef.current;
        const nextProgress = progressRef.current + progressIncrement;

        if (nextProgress >= PROGRESS_END) {
          if (loop) {
            const wrappedProgress = nextProgress - Math.floor(nextProgress);
            progressRef.current = wrappedProgress;
            setProgress(wrappedProgress);
          } else {
            progressRef.current = PROGRESS_END;
            setProgress(PROGRESS_END);
            setIsPlaying(false);
          }
        } else {
          progressRef.current = nextProgress;
          setProgress(nextProgress);
        }
      }

      lastTimestampRef.current = timestamp;
      animFrameIdRef.current = requestAnimationFrame(onFrame);
    };

    animFrameIdRef.current = requestAnimationFrame(onFrame);

    return () => {
      if (animFrameIdRef.current !== null) {
        cancelAnimationFrame(animFrameIdRef.current);
        animFrameIdRef.current = null;
      }
      lastTimestampRef.current = null;
    };
  }, [isPlaying, totalDurationSeconds, loop, stream]);

  return {
    track,
    isPlaying,
    progress,
    speedMultiplier,
    currentPoint,
    elapsedSeconds,
    totalDurationSeconds,
    completedDistanceMeters,
    totalDistanceMeters,
    traveledCoordinates,
    play,
    pause,
    togglePlay,
    seekTo,
    seekToTime,
    setSpeed,
    restart
  };
}
