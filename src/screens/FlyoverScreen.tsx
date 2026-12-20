import {
  buildElevationSparkline,
  Flyover25DCameraMode,
  Flyover25DRenderer,
  FlyoverCameraMode,
  FlyoverControls,
  FlyoverHeader,
  FlyoverHud,
  FlyoverRenderMode,
  HAS_GOOGLE_MAPS_KEY,
  useFlyoverPlayback,
  useKeepFlyoverAwake
} from '@/features/maps';
import {
  computeElevationHysteresisGain,
  loadStreamForActivity,
  useActivitiesContext
} from '@/features/activities';
import { ActivityStream, RootStackParamList, simpleLogger } from '@/shared';
import { useTheme } from '@/theme';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useIsFocused, useNavigation, useRoute } from '@react-navigation/native';
import type { RouteProp } from '@react-navigation/native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { MapType } from 'react-native-maps';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  GoogleMap3DFlyover,
  GoogleMaps3DViewRef,
  Map3DCoordinate,
  Map3DModeType
} from '../components/GoogleMap3DFlyover';
import {
  computeReliefScore,
  Flyover3DCameraPreset,
  NEXT_3D_CAMERA_PRESET,
  resolve3DCameraParams,
  resolveSport3DProfile,
  resolveOptimalCameraPreset
} from '../utils/flyover3DConfig';
import { flyoverCoordinatesToStream } from '../utils/activityTrack';

const NEXT_MAP_TYPE: Partial<Record<MapType, MapType>> = {
  hybrid: 'satellite',
  satellite: 'terrain',
  terrain: 'standard',
  standard: 'hybrid',
  mutedStandard: 'hybrid'
};

const NEXT_CAMERA_MODE: Record<Flyover25DCameraMode, Flyover25DCameraMode> = {
  follow: 'north-up',
  'north-up': 'overview',
  overview: 'follow'
};

const createStyles = (theme: ReturnType<typeof useTheme>, topInset: number, bottomInset: number) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.surface
    },
    map: {
      ...StyleSheet.absoluteFill
    },
    hudContainer: {
      position: 'absolute',
      top: Math.max(topInset, 16) + 64,
      left: 16,
      right: 16,
      zIndex: 9
    },
    controlsContainer: {
      position: 'absolute',
      bottom: Math.max(bottomInset, 16) + 8,
      left: 16,
      right: 16,
      zIndex: 10
    },
    fallbackBanner: {
      position: 'absolute',
      top: Math.max(topInset, 16) + 132,
      alignSelf: 'center',
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 16,
      backgroundColor: theme.surface,
      borderWidth: 1,
      borderColor: theme.border,
      zIndex: 11
    },
    fallbackBannerText: {
      fontSize: 12,
      fontWeight: '600',
      color: theme.textStrong
    },
    theaterExitButton: {
      position: 'absolute',
      top: Math.max(topInset, 16) + 8,
      right: 16,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 44,
      gap: 6,
      paddingHorizontal: 12,
      borderRadius: 22,
      backgroundColor:
        theme.scheme === 'dark' ? 'rgba(24, 24, 27, 0.78)' : 'rgba(255, 255, 255, 0.85)',
      borderWidth: 1,
      borderColor: theme.border,
      zIndex: 12
    },
    theaterExitText: {
      fontSize: 12,
      fontWeight: '600',
      color: theme.textStrong
    },
    emptyContainer: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 32,
      backgroundColor: theme.surface
    },
    emptyTitle: {
      fontSize: 18,
      fontWeight: '700',
      color: theme.textStrong,
      marginTop: 16,
      marginBottom: 8,
      textAlign: 'center'
    },
    emptySubtitle: {
      fontSize: 14,
      color: theme.textMuted,
      textAlign: 'center',
      lineHeight: 20
    }
  });

function flyoverTrackTo3DCoordinates(
  points: { latitude: number; longitude: number; altitude: number }[]
): Map3DCoordinate[] {
  return points.map(pt => ({
    latitude: pt.latitude,
    longitude: pt.longitude,
    altitude: Number.isFinite(pt.altitude) ? pt.altitude : 0
  }));
}

function useLoadedFlyoverStream(
  activityId: string | undefined,
  routeCoordinates: Map3DCoordinate[] | undefined
): { stream: ActivityStream | null; isLoading: boolean; activityType: string | undefined } {
  const { globalActivities } = useActivitiesContext();
  const [loadedStream, setLoadedStream] = useState<ActivityStream | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(Boolean(activityId));

  const activity = activityId ? globalActivities.find(a => a.id === activityId) : undefined;
  const generationRef = useRef(0);
  const inFlightActivityIdRef = useRef<string | null>(null);
  const loadedActivityIdRef = useRef<string | null>(null);

  // Invalidate any in-flight load when the requested activity changes or the screen unmounts.
  useEffect(() => {
    return () => {
      generationRef.current += 1;
    };
  }, [activityId]);

  useEffect(() => {
    if (!activityId) {
      inFlightActivityIdRef.current = null;
      loadedActivityIdRef.current = null;
      setLoadedStream(null);
      setIsLoading(false);
      return;
    }
    if (!activity) {
      if (globalActivities.length === 0) {
        // Activities are still loading from storage on a cold open: stay in the loading
        // state instead of flashing "No GPS Track Data".
        setIsLoading(true);
        return;
      }
      inFlightActivityIdRef.current = null;
      loadedActivityIdRef.current = null;
      setLoadedStream(null);
      setIsLoading(false);
      return;
    }
    if (
      loadedActivityIdRef.current === activityId ||
      inFlightActivityIdRef.current === activityId
    ) {
      return;
    }
    inFlightActivityIdRef.current = activityId;
    const generation = generationRef.current;
    setIsLoading(true);
    void loadStreamForActivity(activity)
      .then(result => {
        if (generationRef.current !== generation) return;
        inFlightActivityIdRef.current = null;
        loadedActivityIdRef.current = activityId;
        setLoadedStream(result ?? null);
        setIsLoading(false);
      })
      .catch(() => {
        if (generationRef.current !== generation) return;
        inFlightActivityIdRef.current = null;
        loadedActivityIdRef.current = activityId;
        setLoadedStream(null);
        setIsLoading(false);
      });
  }, [activityId, activity, globalActivities.length]);

  const fallbackStream = useMemo(() => {
    if (activityId || !routeCoordinates || routeCoordinates.length < 2) return null;
    const stream = flyoverCoordinatesToStream(routeCoordinates);
    return stream.coordinates.length >= 2 ? stream : null;
  }, [activityId, routeCoordinates]);

  return {
    stream: loadedStream ?? fallbackStream,
    isLoading,
    activityType: activity?.type
  };
}

interface FlyoverMapBodyProps {
  isLoading: boolean;
  stream: ActivityStream | null;
  renderMode: FlyoverRenderMode;
  isFocused: boolean;
  coordinates3D: Map3DCoordinate[];
  strokeColor: string;
  isPlaying3D: boolean;
  speedMultiplier: number;
  baseSpeedMps: number;
  cameraTilt: number;
  cameraRange: number;
  customCameraMode: boolean;
  customPoseKey: string;
  mapMode3D: Map3DModeType;
  initialProgress3D?: number;
  mapType25D: MapType;
  cameraMode: Flyover25DCameraMode;
  forceCameraTick: number;
  playback: ReturnType<typeof useFlyoverPlayback>;
  map3DRef: React.RefObject<GoogleMaps3DViewRef | null>;
  on3DMapReady: () => void;
  on3DMapError: (message: string) => void;
  on3DProgress: (progress: number) => void;
  on3DComplete: () => void;
  on3DUserInteraction: () => void;
  styles: ReturnType<typeof createStyles>;
  textMutedColor: string;
}

function FlyoverMapBody({
  isLoading,
  stream,
  renderMode,
  isFocused,
  coordinates3D,
  strokeColor,
  isPlaying3D,
  speedMultiplier,
  baseSpeedMps,
  cameraTilt,
  cameraRange,
  customCameraMode,
  customPoseKey,
  mapMode3D,
  initialProgress3D,
  mapType25D,
  cameraMode,
  forceCameraTick,
  playback,
  map3DRef,
  on3DMapReady,
  on3DMapError,
  on3DProgress,
  on3DComplete,
  on3DUserInteraction,
  styles,
  textMutedColor
}: Readonly<FlyoverMapBodyProps>) {
  if (isLoading) {
    return (
      <View style={styles.emptyContainer}>
        <Text style={styles.emptySubtitle}>Loading track…</Text>
      </View>
    );
  }
  if (!stream || stream.coordinates.length < 2) {
    return (
      <View style={styles.emptyContainer}>
        <Ionicons name="location-outline" size={48} color={textMutedColor} />
        <Text style={styles.emptyTitle}>No GPS Track Data</Text>
        <Text style={styles.emptySubtitle}>
          This activity does not contain recorded GPS coordinates for flyover playback.
        </Text>
      </View>
    );
  }
  if (renderMode === '3d') {
    return (
      <View style={styles.map} pointerEvents={isFocused ? 'auto' : 'none'}>
        <GoogleMap3DFlyover
          ref={map3DRef}
          style={styles.map}
          coordinates={coordinates3D}
          strokeColor={strokeColor}
          strokeWidth={9}
          isPlaying={isPlaying3D}
          speedMultiplier={speedMultiplier}
          baseSpeedMps={baseSpeedMps}
          cameraTilt={cameraTilt}
          cameraRange={cameraRange}
          customCameraMode={customCameraMode}
          customPoseKey={customPoseKey}
          mapMode={mapMode3D}
          initialProgress={initialProgress3D}
          smoothingToleranceMeters={0}
          onMapReady={on3DMapReady}
          onMapError={on3DMapError}
          onFlyoverProgress={on3DProgress}
          onFlyoverComplete={on3DComplete}
          onUserInteraction={on3DUserInteraction}
        />
      </View>
    );
  }
  return (
    <Flyover25DRenderer
      stream={stream}
      track={playback.track}
      currentPoint={playback.currentPoint}
      traveledCoordinates={playback.traveledCoordinates}
      mapType={mapType25D}
      cameraMode={cameraMode}
      active={isFocused}
      forceCameraTick={forceCameraTick}
    />
  );
}

function use3DPlaybackBridge(
  seekPlayback: (targetProgress: number) => void,
  setIsPlaying3D: React.Dispatch<React.SetStateAction<boolean>>,
  map3DRef: React.RefObject<GoogleMaps3DViewRef | null>
) {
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

interface FlyoverPlaybackActionsParams {
  canUse3D: boolean;
  renderMode: FlyoverRenderMode;
  setRenderMode: React.Dispatch<React.SetStateAction<FlyoverRenderMode>>;
  isPlaying: boolean;
  isPlaying3D: boolean;
  setIsPlaying3D: React.Dispatch<React.SetStateAction<boolean>>;
  setMapMode3D: React.Dispatch<React.SetStateAction<Map3DModeType>>;
  setMapType25D: React.Dispatch<React.SetStateAction<MapType>>;
  setCameraMode: React.Dispatch<React.SetStateAction<Flyover25DCameraMode>>;
  setForceCameraTick: React.Dispatch<React.SetStateAction<number>>;
  seekPlayback: (targetProgress: number) => void;
  pausePlayback: () => void;
  playPlayback: () => void;
  togglePlayPlayback: () => void;
  restartPlayback: () => void;
  isPlaying25D: boolean;
  getPlaybackProgress: () => number;
  map3DRef: React.RefObject<GoogleMaps3DViewRef | null>;
  schedulePendingSeek3D: (progressRatio: number, resumeAfterReady?: boolean) => void;
  is3DReadyRef: React.RefObject<boolean>;
  set3DReady: (ready: boolean) => void;
  setScrubbing3D: (scrubbing: boolean) => void;
}

function useFlyoverPlaybackActions({
  canUse3D,
  renderMode,
  setRenderMode,
  isPlaying,
  isPlaying3D,
  setIsPlaying3D,
  setMapMode3D,
  setMapType25D,
  setCameraMode,
  setForceCameraTick,
  seekPlayback,
  pausePlayback,
  playPlayback,
  togglePlayPlayback,
  restartPlayback,
  isPlaying25D,
  getPlaybackProgress,
  map3DRef,
  schedulePendingSeek3D,
  is3DReadyRef,
  set3DReady,
  setScrubbing3D
}: FlyoverPlaybackActionsParams) {
  const wasPlayingBeforeScrubRef = useRef(false);

  const handleTogglePlay = useCallback(() => {
    if (renderMode === '3d') {
      if (getPlaybackProgress() >= 0.999) {
        seekPlayback(0);
        void map3DRef.current?.restartFlyover();
        setIsPlaying3D(true);
        return;
      }
      setIsPlaying3D(prev => !prev);
      return;
    }
    togglePlayPlayback();
  }, [renderMode, getPlaybackProgress, seekPlayback, togglePlayPlayback, map3DRef, setIsPlaying3D]);

  const handleRestart = useCallback(() => {
    if (renderMode === '3d') {
      seekPlayback(0);
      void map3DRef.current?.restartFlyover();
      return;
    }
    restartPlayback();
    setForceCameraTick(t => t + 1);
  }, [renderMode, seekPlayback, restartPlayback, map3DRef, setForceCameraTick]);

  const handleSlidingStart = useCallback(() => {
    wasPlayingBeforeScrubRef.current = isPlaying;
    if (renderMode === '3d') {
      setScrubbing3D(true);
      setIsPlaying3D(false);
    } else {
      pausePlayback();
    }
  }, [isPlaying, renderMode, pausePlayback, setIsPlaying3D, setScrubbing3D]);

  const handleSeek = useCallback(
    (targetProgress: number) => {
      // During a 3D drag update only the JS progress (HUD/slider); the single native
      // seek is issued on sliding complete instead of rebuilding the polyline per tick.
      seekPlayback(targetProgress);
    },
    [seekPlayback]
  );

  const handleSlidingComplete = useCallback(
    (targetProgress: number) => {
      seekPlayback(targetProgress);
      if (renderMode === '3d') {
        setScrubbing3D(false);
        if (is3DReadyRef.current) {
          void map3DRef.current?.seekTo(targetProgress * 100);
          if (wasPlayingBeforeScrubRef.current) {
            setIsPlaying3D(true);
          }
        } else {
          // Map not ready yet: keep the user's scrub as the pending restore target so the
          // stale pre-load pending seek does not snap the camera back when onMapReady fires.
          schedulePendingSeek3D(targetProgress, wasPlayingBeforeScrubRef.current);
        }
        return;
      }
      setForceCameraTick(t => t + 1);
      if (wasPlayingBeforeScrubRef.current) {
        playPlayback();
      }
    },
    [
      seekPlayback,
      playPlayback,
      renderMode,
      map3DRef,
      is3DReadyRef,
      schedulePendingSeek3D,
      setIsPlaying3D,
      setForceCameraTick,
      setScrubbing3D
    ]
  );

  const handleToggleRenderMode = useCallback(() => {
    if (!canUse3D) return;
    if (renderMode === '3d') {
      const resumeIn25D = isPlaying3D;
      set3DReady(false);
      setIsPlaying3D(false);
      setRenderMode('2.5d');
      setForceCameraTick(t => t + 1);
      if (resumeIn25D) {
        playPlayback();
      }
      return;
    }
    const resumeIn3D = isPlaying25D;
    pausePlayback();
    set3DReady(false);
    schedulePendingSeek3D(getPlaybackProgress(), resumeIn3D);
    setIsPlaying3D(false);
    setRenderMode('3d');
  }, [
    canUse3D,
    renderMode,
    isPlaying3D,
    isPlaying25D,
    getPlaybackProgress,
    pausePlayback,
    playPlayback,
    schedulePendingSeek3D,
    set3DReady,
    setForceCameraTick,
    setIsPlaying3D,
    setRenderMode
  ]);

  const handleCycleMapType = useCallback(() => {
    if (renderMode === '3d') {
      setMapMode3D(current => (current === 'HYBRID' ? 'SATELLITE' : 'HYBRID'));
      return;
    }
    setMapType25D(current => NEXT_MAP_TYPE[current] ?? 'hybrid');
  }, [renderMode, setMapMode3D, setMapType25D]);

  const handleCycleCameraMode = useCallback(() => {
    setCameraMode(current => NEXT_CAMERA_MODE[current]);
    setForceCameraTick(t => t + 1);
  }, [setCameraMode, setForceCameraTick]);

  return {
    handleTogglePlay,
    handleRestart,
    handleSlidingStart,
    handleSeek,
    handleSlidingComplete,
    handleToggleRenderMode,
    handleCycleMapType,
    handleCycleCameraMode
  };
}

interface FlyoverChromeProps {
  showChrome: boolean;
  isLoading: boolean;
  hasValidTrack: boolean;
  canUse3D: boolean;
  renderMode: FlyoverRenderMode;
  title: string;
  mapType25D: MapType;
  mapTypeLabel: string;
  cameraMode: FlyoverCameraMode;
  cameraModeLabel?: string;
  topInset: number;
  fallbackNotice: string | null;
  activityType?: string;
  isPlaying: boolean;
  playback: ReturnType<typeof useFlyoverPlayback>;
  elevationSparkline: number[];
  onClose: () => void;
  onCycleMapType: () => void;
  onCycleCamera: () => void;
  onToggleRenderMode: () => void;
  onToggleTheaterMode: () => void;
  onTogglePlay: () => void;
  onRestart: () => void;
  onSeek: (progress: number) => void;
  onSlidingStart: () => void;
  onSlidingComplete: (progress: number) => void;
  styles: ReturnType<typeof createStyles>;
  textStrongColor: string;
}

function FlyoverChrome({
  showChrome,
  isLoading,
  hasValidTrack,
  canUse3D,
  renderMode,
  title,
  mapType25D,
  mapTypeLabel,
  cameraMode,
  cameraModeLabel,
  topInset,
  fallbackNotice,
  activityType,
  isPlaying,
  playback,
  elevationSparkline,
  onClose,
  onCycleMapType,
  onCycleCamera,
  onToggleRenderMode,
  onToggleTheaterMode,
  onTogglePlay,
  onRestart,
  onSeek,
  onSlidingStart,
  onSlidingComplete,
  styles,
  textStrongColor
}: Readonly<FlyoverChromeProps>) {
  const currentPoint = playback.currentPoint;
  return (
    <>
      {showChrome ? (
        <FlyoverHeader
          title={title}
          mapType={mapType25D}
          mapTypeLabel={mapTypeLabel}
          cameraMode={cameraMode}
          cameraModeLabel={cameraModeLabel}
          renderMode={canUse3D ? renderMode : undefined}
          onClose={onClose}
          onCycleMapType={onCycleMapType}
          onCycleCameraMode={onCycleCamera}
          onToggleRenderMode={canUse3D ? onToggleRenderMode : undefined}
          onToggleTheaterMode={hasValidTrack ? onToggleTheaterMode : undefined}
          topInset={topInset}
        />
      ) : (
        <TouchableOpacity
          style={styles.theaterExitButton}
          onPress={onToggleTheaterMode}
          accessibilityRole="button"
          accessibilityLabel="Show flyover controls"
        >
          <Ionicons name="eye-outline" size={16} color={textStrongColor} />
          <Text style={styles.theaterExitText}>Controls</Text>
        </TouchableOpacity>
      )}

      {fallbackNotice ? (
        <View style={styles.fallbackBanner} accessibilityRole="alert">
          <Text style={styles.fallbackBannerText}>{fallbackNotice}</Text>
        </View>
      ) : null}

      {showChrome && !isLoading && hasValidTrack ? (
        <>
          <View style={styles.hudContainer}>
            <FlyoverHud
              speedMps={currentPoint?.speed ?? 0}
              completedDistanceMeters={playback.completedDistanceMeters}
              totalDistanceMeters={playback.totalDistanceMeters}
              altitudeMeters={currentPoint?.altitude ?? 0}
              elapsedSeconds={playback.elapsedSeconds}
              totalDurationSeconds={playback.totalDurationSeconds}
              activityType={activityType}
              gradePercent={currentPoint?.grade}
              heartrateBpm={currentPoint?.heartrate}
            />
          </View>

          <View style={styles.controlsContainer}>
            <FlyoverControls
              isPlaying={isPlaying}
              progress={playback.progress}
              speedMultiplier={playback.speedMultiplier}
              elevationProfile={elevationSparkline}
              onTogglePlay={onTogglePlay}
              onRestart={onRestart}
              onSeek={onSeek}
              onSetSpeed={playback.setSpeed}
              onSlidingStart={onSlidingStart}
              onSlidingComplete={onSlidingComplete}
            />
          </View>
        </>
      ) : null}
    </>
  );
}

function useAutoClearNotice(notice: string | null, clear: () => void) {
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(clear, 4000);
    return () => clearTimeout(timer);
  }, [notice, clear]);
}

function resolveInitialRenderMode(
  requestedMode: FlyoverRenderMode | undefined,
  canUse3D: boolean
): FlyoverRenderMode {
  return requestedMode === '2.5d' || !canUse3D ? '2.5d' : '3d';
}

function resolveHeaderCameraMode(
  renderMode: FlyoverRenderMode,
  cameraPreset: Flyover3DCameraPreset,
  cameraMode: Flyover25DCameraMode
): FlyoverCameraMode {
  return renderMode === '3d' && cameraPreset === 'custom' ? 'custom' : cameraMode;
}

interface Flyover3DCameraSelection {
  cameraPreset3D: Flyover3DCameraPreset;
  lastNonCustomCameraPreset: Flyover3DCameraPreset;
  handleCycleCamera: () => void;
}

function useFlyover3DCameraSelection(
  activityKey: string,
  renderMode: FlyoverRenderMode,
  onCycle25DCamera: () => void,
  trackDistanceMeters: number,
  elevationGainMeters: number
): Flyover3DCameraSelection {
  const [manualPreset, setManualPreset] = useState<{
    activityKey: string;
    preset: Flyover3DCameraPreset;
    fallbackPreset: Flyover3DCameraPreset;
  } | null>(null);
  // Derive the auto preset during render so the first 3D frame already uses the optimal
  // framing; a manual cycle is a keyed override that expires when the activity changes.
  const optimalCameraPreset = useMemo(
    () => resolveOptimalCameraPreset(trackDistanceMeters, elevationGainMeters),
    [trackDistanceMeters, elevationGainMeters]
  );
  const activeManualPreset =
    manualPreset !== null && manualPreset.activityKey === activityKey ? manualPreset : null;
  const cameraPreset3D: Flyover3DCameraPreset = activeManualPreset?.preset ?? optimalCameraPreset;
  const lastNonCustomCameraPreset: Flyover3DCameraPreset =
    cameraPreset3D === 'custom'
      ? (activeManualPreset?.fallbackPreset ?? optimalCameraPreset)
      : cameraPreset3D;

  const handleCycleCamera = useCallback(() => {
    if (renderMode === '3d') {
      const nextPreset = NEXT_3D_CAMERA_PRESET[cameraPreset3D];
      setManualPreset({
        activityKey,
        preset: nextPreset,
        fallbackPreset: nextPreset === 'custom' ? cameraPreset3D : nextPreset
      });
      return;
    }
    onCycle25DCamera();
  }, [renderMode, onCycle25DCamera, cameraPreset3D, activityKey]);

  return { cameraPreset3D, lastNonCustomCameraPreset, handleCycleCamera };
}

function resolveFlyoverActivityKey(params: RootStackParamList['Flyover3D']): string {
  return params?.activityId ?? params?.title ?? 'flyover';
}

function resolveFlyoverTitle(params: RootStackParamList['Flyover3D']): string {
  return params?.title ?? 'Route Flyover';
}

function resolveFlyoverActivityType(
  params: RootStackParamList['Flyover3D'],
  loadedActivityType: string | undefined
): string | undefined {
  return params?.activityType ?? loadedActivityType;
}

function resolveFlyoverMapTypeLabel(
  renderMode: FlyoverRenderMode,
  mapMode3D: Map3DModeType,
  mapType25D: MapType
): string {
  return renderMode === '3d' ? mapMode3D.toLowerCase() : mapType25D;
}

function resolveFlyoverCameraModeLabel(
  renderMode: FlyoverRenderMode,
  label: string
): string | undefined {
  return renderMode === '3d' ? label : undefined;
}

function resolveSelected3DCameraParams(
  profile: ReturnType<typeof resolveSport3DProfile>,
  cameraPreset: Flyover3DCameraPreset,
  lastNonCustomPreset: Flyover3DCameraPreset,
  reliefScore: number
) {
  const presetForParams = cameraPreset === 'custom' ? lastNonCustomPreset : cameraPreset;
  const resolved = resolve3DCameraParams(profile, presetForParams, reliefScore);
  return cameraPreset === 'custom' ? { ...resolved, label: 'Custom' } : resolved;
}

export function FlyoverScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const route = useRoute<RouteProp<RootStackParamList, 'Flyover3D'>>();
  const isFocused = useIsFocused();
  const routeActivityKey = resolveFlyoverActivityKey(route.params);

  const styles = useMemo(
    () => createStyles(theme, insets.top, insets.bottom),
    [theme, insets.top, insets.bottom]
  );

  useKeepFlyoverAwake(isFocused);

  const [unavailableActivityKey, setUnavailableActivityKey] = useState<string | null>(null);
  const is3DUnavailable = unavailableActivityKey === routeActivityKey;
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const canUse3D = Platform.OS === 'android' && HAS_GOOGLE_MAPS_KEY && !is3DUnavailable;
  const initialMode = resolveInitialRenderMode(route.params?.initialMode, canUse3D);

  const [renderMode, setRenderMode] = useState<FlyoverRenderMode>(initialMode);
  const [mapType25D, setMapType25D] = useState<MapType>('hybrid');
  const [mapMode3D, setMapMode3D] = useState<Map3DModeType>('HYBRID');
  const [cameraMode, setCameraMode] = useState<Flyover25DCameraMode>('follow');
  const [isTheaterMode, setIsTheaterMode] = useState(false);
  const [forceCameraTick, setForceCameraTick] = useState(0);
  const [isPlaying3D, setIsPlaying3D] = useState(false);

  const clearFallbackNotice = useCallback(() => setFallbackNotice(null), []);
  useAutoClearNotice(fallbackNotice, clearFallbackNotice);

  const map3DRef = useRef<GoogleMaps3DViewRef | null>(null);

  const {
    stream,
    isLoading,
    activityType: loadedActivityType
  } = useLoadedFlyoverStream(route.params?.activityId, route.params?.coordinates);

  const playback = useFlyoverPlayback(stream, {
    autoPlay: false,
    loop: false,
    includeTraveledCoordinates: renderMode !== '3d'
  });
  // Handlers depend on the stable callbacks, not the whole playback object (which is
  // recreated on every progress tick and would churn every consumer callback/native prop).
  const {
    seekTo: seekPlayback,
    pause: pausePlayback,
    play: playPlayback,
    togglePlay: togglePlayPlayback,
    restart: restartPlayback
  } = playback;
  const coordinates3D = useMemo(
    () => flyoverTrackTo3DCoordinates(playback.track.points),
    [playback.track.points]
  );
  const elevationSparkline = useMemo(
    () => buildElevationSparkline(playback.track),
    [playback.track]
  );

  const {
    initialProgress3D,
    schedulePendingSeek3D,
    handle3DMapReady,
    handle3DProgress,
    handle3DComplete,
    handle3DUserInteraction,
    is3DReadyRef,
    set3DReady,
    setScrubbing3D
  } = use3DPlaybackBridge(seekPlayback, setIsPlaying3D, map3DRef);

  const latestProgressRef = useRef(playback.progress);
  useEffect(() => {
    latestProgressRef.current = playback.progress;
  }, [playback.progress]);
  const getPlaybackProgress = useCallback(() => latestProgressRef.current, []);

  // On blur: pause playback in place. The 3D view stays mounted (hidden from touch) so
  // restoring focus does not rebuild/re-dive or race pending seeks.
  useFocusEffect(
    useCallback(() => {
      return () => {
        setIsPlaying3D(false);
        pausePlayback();
      };
    }, [pausePlayback, setIsPlaying3D])
  );

  const isPlaying = renderMode === '3d' ? isPlaying3D : playback.isPlaying;

  const {
    handleTogglePlay,
    handleRestart,
    handleSlidingStart,
    handleSeek,
    handleSlidingComplete,
    handleToggleRenderMode,
    handleCycleMapType,
    handleCycleCameraMode
  } = useFlyoverPlaybackActions({
    canUse3D,
    renderMode,
    setRenderMode,
    isPlaying,
    isPlaying3D,
    setIsPlaying3D,
    setMapMode3D,
    setMapType25D,
    setCameraMode,
    setForceCameraTick,
    seekPlayback,
    pausePlayback,
    playPlayback,
    togglePlayPlayback,
    restartPlayback,
    isPlaying25D: playback.isPlaying,
    getPlaybackProgress,
    map3DRef,
    schedulePendingSeek3D,
    is3DReadyRef,
    set3DReady,
    setScrubbing3D
  });

  const handle3DMapError = useCallback(
    (message: string) => {
      simpleLogger.warn('3D map unavailable, falling back to 2.5D:', message);
      const wasPlaying = isPlaying3D;
      set3DReady(false);
      setIsPlaying3D(false);
      setUnavailableActivityKey(routeActivityKey);
      setRenderMode('2.5d');
      setForceCameraTick(t => t + 1);
      if (wasPlaying) {
        playPlayback();
      }
      setFallbackNotice('3D map unavailable — switched to 2.5D');
    },
    [isPlaying3D, playPlayback, routeActivityKey, set3DReady]
  );

  const handleClose = useCallback(() => {
    setIsPlaying3D(false);
    pausePlayback();
    if (navigation.canGoBack()) {
      navigation.goBack();
    }
  }, [navigation, pausePlayback]);

  const handleToggleTheaterMode = useCallback(() => {
    setIsTheaterMode(prev => !prev);
  }, []);

  const title = resolveFlyoverTitle(route.params);
  const activityType = resolveFlyoverActivityType(route.params, loadedActivityType);
  const hasValidTrack = Boolean(stream && stream.coordinates.length >= 2);

  const mapTypeLabel = resolveFlyoverMapTypeLabel(renderMode, mapMode3D, mapType25D);
  // Sum raw positive altitude deltas through the canonical 1.5 m deadband hysteresis so
  // GPS vertical jitter on flat tracks does not masquerade as climbing and skew the preset.
  const elevationGainMeters = useMemo(() => {
    const finiteAltitudes = (stream?.altitude ?? []).filter(alt => Number.isFinite(alt));
    return computeElevationHysteresisGain(finiteAltitudes);
  }, [stream]);

  const { cameraPreset3D, lastNonCustomCameraPreset, handleCycleCamera } =
    useFlyover3DCameraSelection(
      routeActivityKey,
      renderMode,
      handleCycleCameraMode,
      playback.totalDistanceMeters,
      elevationGainMeters
    );

  const sport3DProfile = resolveSport3DProfile(activityType, playback.totalDistanceMeters);
  const reliefScore = computeReliefScore(playback.totalDistanceMeters, elevationGainMeters);
  const camera3D = resolveSelected3DCameraParams(
    sport3DProfile,
    cameraPreset3D,
    lastNonCustomCameraPreset,
    reliefScore
  );
  const showChrome = !isTheaterMode;

  return (
    <View style={styles.container}>
      <FlyoverMapBody
        isLoading={isLoading}
        stream={stream}
        renderMode={renderMode}
        isFocused={isFocused}
        coordinates3D={coordinates3D}
        strokeColor={theme.primary}
        isPlaying3D={isPlaying3D}
        speedMultiplier={playback.speedMultiplier}
        baseSpeedMps={sport3DProfile.baseSpeedMps}
        cameraTilt={camera3D.tilt}
        cameraRange={camera3D.range}
        customCameraMode={cameraPreset3D === 'custom'}
        customPoseKey={route.key}
        mapMode3D={mapMode3D}
        initialProgress3D={initialProgress3D}
        mapType25D={mapType25D}
        cameraMode={cameraMode}
        forceCameraTick={forceCameraTick}
        playback={playback}
        map3DRef={map3DRef}
        on3DMapReady={handle3DMapReady}
        on3DMapError={handle3DMapError}
        on3DProgress={handle3DProgress}
        on3DComplete={handle3DComplete}
        on3DUserInteraction={handle3DUserInteraction}
        styles={styles}
        textMutedColor={theme.textMuted}
      />

      <FlyoverChrome
        showChrome={showChrome}
        isLoading={isLoading}
        hasValidTrack={hasValidTrack}
        canUse3D={canUse3D}
        renderMode={renderMode}
        title={title}
        mapType25D={mapType25D}
        mapTypeLabel={mapTypeLabel}
        cameraMode={resolveHeaderCameraMode(renderMode, cameraPreset3D, cameraMode)}
        cameraModeLabel={resolveFlyoverCameraModeLabel(renderMode, camera3D.label)}
        topInset={insets.top}
        fallbackNotice={fallbackNotice}
        activityType={activityType}
        isPlaying={isPlaying}
        playback={playback}
        elevationSparkline={elevationSparkline}
        onClose={handleClose}
        onCycleMapType={handleCycleMapType}
        onCycleCamera={handleCycleCamera}
        onToggleRenderMode={handleToggleRenderMode}
        onToggleTheaterMode={handleToggleTheaterMode}
        onTogglePlay={handleTogglePlay}
        onRestart={handleRestart}
        onSeek={handleSeek}
        onSlidingStart={handleSlidingStart}
        onSlidingComplete={handleSlidingComplete}
        styles={styles}
        textStrongColor={theme.textStrong}
      />
    </View>
  );
}

export default FlyoverScreen;
