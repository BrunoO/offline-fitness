import { simpleLogger, type Activity } from '@/shared';
import { useActivitiesContext } from '@/features/activities';
import { useCallback, useEffect, useRef, useState } from 'react';
import { listUnfinishedSessions, readFixLog, sweepExpiredSessions } from '../services/fixLog';
import { heartRateLogUri, readHeartRateLog } from '../services/heartRateLog';
import type {
  RecordingMeta,
  GpsTrackerCapabilities,
  LiveStats,
  Profile,
  RecordingState,
  RecordingSummary
} from '../services/gpsTracker';
import { GpsTracker, gpsTrackerEvents } from '../services/gpsTracker';
import { buildRecordedActivity } from '../services/buildRecordedActivity';
import { PROFILE_CAPTURE_OPTIONS, saveLastRecordingProfile } from '../services/profiles';
import {
  applyLowResourceCaptureOptions,
  allowsLiveRecordingProcessing,
  loadLowResourceRecordingMode,
  LOW_RESOURCE_UI_THROTTLE_MS,
  resolveLowResourceRecordingMode,
  shouldAttachHeartRateToCapture
} from '../services/lowResourceMode';
import { replaySession } from '../services/replaySession';
import { LiveSlopeCalculator, PROFILE_STATIONARY_SPEED } from '../services/slope';
import { SplitDetector } from '../services/splits';
import {
  computeDisplayDistance,
  summarizePauses,
  tickLiveStats,
  updateMovingTime
} from '../services/liveStats';
import type { SplitEvent } from '../services/splits';
import { useRecordingPermissions } from './useRecordingPermissions';
import { writeStreamFile } from '../services/writeStreamFile';
import { heartRateService } from '@/features/heart-rate';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';

const MODULE_UNAVAILABLE = 'The recording module is not available in this build.';

const IDLE_STATE: RecordingState = { phase: 'idle' };
const TIMER_TICK_MS = 1000;
const FIX_FRESHNESS_MS = 950;

export interface UseRecordingResult {
  capabilities: GpsTrackerCapabilities | null;
  state: RecordingState;
  activeProfile: Profile | null;
  liveStats: LiveStats | null;
  summary: RecordingSummary | null;
  splits?: SplitEvent[];
  heartRateSummary: { average: number; max: number } | null;
  lastSplit: SplitEvent | null;
  isLowResourceMode?: boolean;
  error: string | null;
  isBusy: boolean;
  isSaving: boolean;
  unfinished: RecordingMeta[];
  saveUnfinished: (sessionId: string) => Promise<Activity | null>;
  discardUnfinished: (sessionId: string) => Promise<void>;
  start: (profile: Profile) => Promise<boolean>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  stop: () => Promise<void>;
  save: (name: string, distanceOverrideMeters?: number) => Promise<Activity | null>;
  discard: () => Promise<void>;
}

const resolveExternalStoppedSessionId = (
  nextState: RecordingState,
  hasSummary: boolean,
  isStopping: boolean
): string | null => {
  if (nextState.phase !== 'stopped-unsaved') return null;
  if (!nextState.sessionId || hasSummary || isStopping) return null;
  return nextState.sessionId;
};

const describeError = (cause: unknown, fallback: string): string => {
  if (cause instanceof Error && cause.message) {
    return cause.message;
  }
  return fallback;
};

interface StoppedSessionData {
  readonly meta: RecordingMeta;
  readonly summary: RecordingSummary;
  readonly splits: SplitEvent[];
  readonly heartRateSummary: { average: number; max: number } | null;
}

const readSplitIntervalMeters = async (): Promise<number> => {
  try {
    const raw = await AsyncStorage.getItem('splitsIntervalMeters');
    const parsed = raw ? Number.parseInt(raw, 10) : 1000;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1000;
  } catch {
    return 1000;
  }
};

const createLiveSplitDetector = async (profile: Profile): Promise<SplitDetector> => {
  const [audioRaw, hapticRaw, intervalMeters] = await Promise.all([
    AsyncStorage.getItem('splitsAudioEnabled'),
    AsyncStorage.getItem('splitsHapticEnabled'),
    readSplitIntervalMeters()
  ]);
  const audioEnabled = audioRaw === null ? true : audioRaw === 'true';
  const hapticEnabled = hapticRaw === null ? true : hapticRaw === 'true';
  return new SplitDetector({
    profile,
    audioEnabled,
    hapticEnabled,
    intervalMeters,
    getHeartRateBpm: () => heartRateService.getState().liveHr
  });
};

const loadStoppedSessionData = async (
  sessionId: string,
  existingSummary: RecordingSummary | null
): Promise<StoppedSessionData> => {
  const [meta, splitIntervalMeters] = await Promise.all([
    GpsTracker.getSessionMeta(sessionId),
    readSplitIntervalMeters()
  ]);
  const { fixes, skipped } = readFixLog(meta.logUri, meta);
  const { samples } = readHeartRateLog(heartRateLogUri(meta));
  const replay = replaySession(meta, fixes, skipped, samples, splitIntervalMeters);

  const baseLiveStats: LiveStats = existingSummary?.liveStats ?? {
    elapsedSec: replay.stats.elapsedTimeSec,
    distanceMeters: replay.stats.distanceMeters,
    currentSpeedMps: replay.stats.averageSpeedMetersPerSec,
    altitudeM: replay.stream.altitude?.data.at(-1) ?? null,
    slopePercent: null,
    elevationGainM: replay.stats.elevationGainMeters,
    gpsLost: false,
    hAccM: null
  };

  const summary: RecordingSummary = {
    meta: existingSummary?.meta ?? meta,
    liveStats: {
      ...baseLiveStats,
      movingTimeSec: replay.stats.movingTimeSec,
      elevationGainM: replay.stats.elevationGainMeters,
      currentSpeedMps:
        replay.stats.averageSpeedMetersPerSec > 0
          ? replay.stats.averageSpeedMetersPerSec
          : baseLiveStats.currentSpeedMps
    }
  };

  const heartRateSummary =
    replay.stats.averageHeartRate !== undefined && replay.stats.maxHeartRate !== undefined
      ? {
          average: Math.round(replay.stats.averageHeartRate),
          max: Math.round(replay.stats.maxHeartRate)
        }
      : null;

  return { meta, summary, splits: replay.splits, heartRateSummary };
};

type ActiveSessionHydration =
  | { readonly kind: 'stopped'; readonly data: StoppedSessionData }
  | {
      readonly kind: 'live';
      readonly phase: 'recording' | 'paused';
      readonly meta: RecordingMeta;
      readonly splitDetector: SplitDetector | null;
      readonly slopeCalculator: LiveSlopeCalculator | null;
    };

const prepareActiveSessionHydration = async (
  nextState: RecordingState,
  capabilities: GpsTrackerCapabilities
): Promise<ActiveSessionHydration | null> => {
  const sessionId = nextState.sessionId;
  if (!sessionId) {
    return null;
  }
  if (nextState.phase === 'stopped-unsaved') {
    return {
      kind: 'stopped',
      data: await loadStoppedSessionData(sessionId, null)
    };
  }
  if (nextState.phase !== 'recording' && nextState.phase !== 'paused') {
    return null;
  }

  const meta = await GpsTracker.getSessionMeta(sessionId);
  const isLowResourceSession = meta.capture.lowPowerMode === true;
  return {
    kind: 'live',
    phase: nextState.phase,
    meta,
    splitDetector: isLowResourceSession ? null : await createLiveSplitDetector(meta.profile),
    slopeCalculator: isLowResourceSession
      ? null
      : new LiveSlopeCalculator(
          meta.profile,
          Boolean(capabilities.hasBarometer && meta.capture.useBarometer)
        )
  };
};

const persistSessionAsActivity = async (
  sessionId: string,
  name: string,
  summary: RecordingSummary | null,
  addActivity: (activity: Activity) => Promise<void>,
  distanceOverrideMeters?: number
): Promise<Activity> => {
  const meta = await GpsTracker.getSessionMeta(sessionId);
  const { fixes, skipped } = readFixLog(meta.logUri, meta);
  const { samples: heartRateSamples } = readHeartRateLog(heartRateLogUri(meta));
  const replay = replaySession(meta, fixes, skipped, heartRateSamples);

  // Shadow mode (dev only): compare the replay against the native display
  // numbers and log a mismatch instead of failing the save.
  if (__DEV__ && summary !== null) {
    const nativeDistance = summary.liveStats.distanceMeters;
    const nativeElapsed = summary.liveStats.elapsedSec;
    if (
      Math.abs(replay.stats.distanceMeters - nativeDistance) > 1 ||
      Math.abs(replay.stats.elapsedTimeSec - nativeElapsed) > 1
    ) {
      simpleLogger.log('recording.shadow_mismatch', {
        sessionId,
        replayDistance: replay.stats.distanceMeters,
        nativeDistance,
        replayElapsed: replay.stats.elapsedTimeSec,
        nativeElapsed
      });
    }
  }

  const activity = buildRecordedActivity({ meta, replay, name, distanceOverrideMeters });

  // Save order (§3.7): write the stream before the record, so a failure
  // after the stream write leaves an unreferenced file (harmless, and
  // overwritten on retry) instead of a record with a blank map.
  // `writeStreamFile` is synchronous (expo-file-system JSI File.write /
  // Directory.create), so no `await` is needed: it either finishes on disk
  // or throws before `addActivity` is called.
  writeStreamFile(activity.id, replay.stream);
  await addActivity(activity);
  heartRateService.detachRecording();
  await GpsTracker.markSessionSaved(sessionId, activity.id);
  void sweepExpiredSessions();
  return activity;
};

/**
 * Drives the native recorder and the save flow.
 *
 * The service owns the session, so this hook is a thin client: it starts,
 * pauses, resumes and stops, and it treats the state event as the truth about
 * the phase. Saving is a separate, retryable flow (replay → write stream →
 * store activity → mark saved) so a failed save leaves the session intact and
 * "Save" stays available.
 */
export function useRecording(): UseRecordingResult {
  const { requestPermissions } = useRecordingPermissions();
  const { addActivity } = useActivitiesContext();
  const [capabilities, setCapabilities] = useState<GpsTrackerCapabilities | null>(null);
  const [state, setState] = useState<RecordingState>(IDLE_STATE);
  const [activeProfile, setActiveProfile] = useState<Profile | null>(null);
  const activeProfileRef = useRef<Profile | null>(null);
  useEffect(() => {
    activeProfileRef.current = activeProfile;
  }, [activeProfile]);
  const [liveStats, setLiveStats] = useState<LiveStats | null>(null);
  const [summary, setSummary] = useState<RecordingSummary | null>(null);
  const [splits, setSplits] = useState<SplitEvent[]>([]);
  const [heartRateSummary, setHeartRateSummary] = useState<{ average: number; max: number } | null>(
    null
  );
  const [lastSplit, setLastSplit] = useState<SplitEvent | null>(null);
  // Mirrors `summary` so the state listener (a long-lived closure) can decide
  // whether the summary still needs loading without re-subscribing.
  const summaryRef = useRef<RecordingSummary | null>(null);
  const splitDetectorRef = useRef<SplitDetector | null>(null);
  const slopeCalculatorRef = useRef<LiveSlopeCalculator | null>(null);
  const lastFixWallMsRef = useRef<number>(0);
  const pausedDurationMsRef = useRef<number>(0);
  const pauseStartedAtRef = useRef<number | null>(null);
  const movingTimeSecRef = useRef<number>(0);
  const lastFixTimestampMsRef = useRef<number | null>(null);
  const lastMovingDistanceMetersRef = useRef<number>(0);
  const isMovingRef = useRef<boolean>(false);
  useEffect(() => {
    summaryRef.current = summary;
  }, [summary]);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [unfinished, setUnfinished] = useState<RecordingMeta[]>([]);
  const [isLowResourceMode, setIsLowResourceMode] = useState<boolean>(false);
  const isLowResourceModeRef = useRef<boolean>(false);
  const lastUiEmitWallMsRef = useRef<number>(0);
  const stateEventGenerationRef = useRef<number>(0);

  const applyPauseClockState = useCallback((nextState: RecordingState) => {
    if (nextState.phase === 'paused') {
      pauseStartedAtRef.current ??= Date.now();
      return;
    }
    if (nextState.phase === 'recording') {
      const pauseStartedAt = pauseStartedAtRef.current;
      if (pauseStartedAt !== null) {
        pausedDurationMsRef.current += Math.max(0, Date.now() - pauseStartedAt);
        pauseStartedAtRef.current = null;
      }
      return;
    }
    // stopped/idle: no active pause tracking until the next session starts.
    pauseStartedAtRef.current = null;
  }, []);

  useEffect(() => {
    let isMounted = true;

    const hydrateActiveSession = async (
      nextState: RecordingState,
      nextCapabilities: GpsTrackerCapabilities
    ) => {
      try {
        const hydration = await prepareActiveSessionHydration(nextState, nextCapabilities);
        if (!hydration || !isMounted) return;
        if (hydration.kind === 'stopped') {
          setActiveProfile(hydration.data.meta.profile);
          setSummary(hydration.data.summary);
          setSplits(hydration.data.splits);
          setHeartRateSummary(hydration.data.heartRateSummary);
          return;
        }
        const lowResourceSession = !allowsLiveRecordingProcessing(hydration.meta.capture);
        isLowResourceModeRef.current = lowResourceSession;
        const pauseClock = summarizePauses(hydration.meta.pauses);
        pausedDurationMsRef.current = pauseClock.completedMs;
        pauseStartedAtRef.current =
          hydration.phase === 'paused' ? (pauseClock.openStartMs ?? Date.now()) : null;
        setActiveProfile(hydration.meta.profile);
        setIsLowResourceMode(lowResourceSession);
        if (hydration.splitDetector) {
          splitDetectorRef.current ??= hydration.splitDetector;
        }
        if (hydration.slopeCalculator) {
          slopeCalculatorRef.current ??= hydration.slopeCalculator;
        }
        if (
          hydration.phase === 'recording' &&
          shouldAttachHeartRateToCapture(
            hydration.meta.capture,
            heartRateService.getState().connectionState === 'connected'
          )
        ) {
          heartRateService.attachRecording(hydration.meta);
        }
      } catch (cause: unknown) {
        simpleLogger.error('Could not load the active session', cause);
      }
    };

    const loadState = async () => {
      try {
        const [nextCapabilities, nextState] = await Promise.all([
          GpsTracker.getCapabilities(),
          GpsTracker.getRecordingState()
        ]);
        if (isMounted) {
          setCapabilities(nextCapabilities);
          setState(nextState);
          await hydrateActiveSession(nextState, nextCapabilities);
        }
      } catch (cause: unknown) {
        simpleLogger.error('Recording module unavailable', cause);
        if (isMounted) {
          setError(MODULE_UNAVAILABLE);
        }
      }
    };

    void loadState();

    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    let isMounted = true;
    const loadUnfinished = async () => {
      try {
        const sessions = await listUnfinishedSessions();
        if (isMounted) {
          setUnfinished(sessions.map(item => item.meta));
        }
      } catch (cause: unknown) {
        simpleLogger.error('Could not list unfinished sessions', cause);
      }
    };
    void loadUnfinished();
    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    let isMounted = true;
    const refreshLowResourceMode = async () => {
      let effectiveMode = await loadLowResourceRecordingMode();
      try {
        const currentState = await GpsTracker.getRecordingState();
        if (
          (currentState.phase === 'recording' || currentState.phase === 'paused') &&
          currentState.sessionId
        ) {
          const meta = await GpsTracker.getSessionMeta(currentState.sessionId);
          effectiveMode = meta.capture.lowPowerMode === true;
        }
      } catch {
        // Fall back to the saved preference when the native module is unavailable.
      }
      if (isMounted) {
        isLowResourceModeRef.current = effectiveMode;
        setIsLowResourceMode(effectiveMode);
      }
    };
    void refreshLowResourceMode();
    const sub = AppState.addEventListener('change', nextAppState => {
      if (nextAppState === 'active') {
        void refreshLowResourceMode();
      }
    });
    return () => {
      isMounted = false;
      sub.remove();
    };
  }, []);

  const [isAppActive, setIsAppActive] = useState<boolean>(
    () => (AppState.currentState ?? 'active') === 'active'
  );
  const isAppActiveRef = useRef<boolean>(isAppActive);
  const pendingLiveStatsRef = useRef<LiveStats | null>(null);
  const isStoppingRef = useRef<boolean>(false);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextAppState => {
      const active = nextAppState === 'active';
      isAppActiveRef.current = active;
      setIsAppActive(active);
      if (active && pendingLiveStatsRef.current !== null) {
        setLiveStats(pendingLiveStatsRef.current);
        pendingLiveStatsRef.current = null;
      }
    });
    return () => {
      subscription.remove();
    };
  }, []);

  // Keep the hero elapsed timer ticking while recording in the foreground,
  // even before the first GPS fix arrives or between GPS fixes.
  // Paused while backgrounded and slowed to 3 s in low-resource mode.
  useEffect(() => {
    if (!isAppActive || state.phase !== 'recording' || state.startedAtUtcMs === undefined) {
      return;
    }
    const startedAtUtcMs = state.startedAtUtcMs;
    const tickIntervalMs = isLowResourceMode ? LOW_RESOURCE_UI_THROTTLE_MS : TIMER_TICK_MS;
    const freshnessMs = isLowResourceMode ? LOW_RESOURCE_UI_THROTTLE_MS - 50 : FIX_FRESHNESS_MS;
    const intervalId = setInterval(() => {
      if (Date.now() - lastFixWallMsRef.current >= freshnessMs) {
        const nowMs = Date.now();
        setLiveStats(prev =>
          tickLiveStats(prev, startedAtUtcMs, {
            pausedMs: pausedDurationMsRef.current,
            nowMs
          })
        );
      }
    }, tickIntervalMs);
    return () => {
      clearInterval(intervalId);
    };
  }, [isAppActive, isLowResourceMode, state.phase, state.startedAtUtcMs]);

  useEffect(() => {
    let stateSubscription: { remove: () => void } | null = null;
    let locationSubscription: { remove: () => void } | null = null;

    const applyResumedSessionMeta = async (
      nextState: RecordingState,
      eventGeneration: number
    ): Promise<void> => {
      if (nextState.sessionId === undefined) return;
      try {
        const meta = await GpsTracker.getSessionMeta(nextState.sessionId);
        // A newer pause/resume/stop event superseded this fetch; its pause clock is
        // already tracked by applyPauseClockState and must not be overwritten.
        if (eventGeneration !== stateEventGenerationRef.current) return;
        const lowResourceSession = meta.capture.lowPowerMode === true;
        isLowResourceModeRef.current = lowResourceSession;
        setIsLowResourceMode(lowResourceSession);
        setActiveProfile(meta.profile);
        const pauseClock = summarizePauses(meta.pauses);
        if (pauseClock.openStartMs === null) {
          pausedDurationMsRef.current = pauseClock.completedMs;
          pauseStartedAtRef.current = null;
        }
        if (
          shouldAttachHeartRateToCapture(
            meta.capture,
            heartRateService.getState().connectionState === 'connected'
          )
        ) {
          heartRateService.attachRecording(meta);
        }
      } catch (cause: unknown) {
        simpleLogger.error('Could not re-attach session on resume', cause);
      }
    };

    // A stop triggered from outside the app (e.g. the notification's "Stop" button)
    // still moves the session to stopped-unsaved, but the hook never called
    // GpsTracker.stopRecording(), so the summary is missing. Load it from disk via
    // replaySession so the LastSessionCard shows real distance/duration and the
    // dev-only shadow comparison works.
    const loadExternalStoppedSession = async (
      stoppedSessionId: string,
      eventGeneration: number
    ): Promise<void> => {
      heartRateService.detachRecording();
      try {
        const loaded = await loadStoppedSessionData(stoppedSessionId, summaryRef.current);
        if (eventGeneration !== stateEventGenerationRef.current) return;
        setActiveProfile(loaded.meta.profile);
        if (summaryRef.current === null) {
          setSummary(loaded.summary);
        }
        setSplits(loaded.splits);
        setHeartRateSummary(loaded.heartRateSummary);
      } catch (cause: unknown) {
        simpleLogger.error('Could not load the stopped session', cause);
      }
    };

    const handleExternalStateChange = async (
      nextState: RecordingState,
      eventGeneration: number
    ) => {
      if (nextState.phase === 'paused') {
        heartRateService.detachRecording();
        slopeCalculatorRef.current?.onPause();
        return;
      }
      if (nextState.phase === 'recording' && nextState.sessionId !== undefined) {
        await applyResumedSessionMeta(nextState, eventGeneration);
        return;
      }
      const stoppedSessionId = resolveExternalStoppedSessionId(
        nextState,
        summaryRef.current !== null,
        isStoppingRef.current
      );
      if (stoppedSessionId !== null) {
        await loadExternalStoppedSession(stoppedSessionId, eventGeneration);
      }
    };
    try {
      stateSubscription = gpsTrackerEvents.addStateListener(nextState => {
        stateEventGenerationRef.current += 1;
        const eventGeneration = stateEventGenerationRef.current;
        applyPauseClockState(nextState);
        setState(nextState);
        void handleExternalStateChange(nextState, eventGeneration);
      });
      locationSubscription = gpsTrackerEvents.addLocationListener(update => {
        const nowWallMs = Date.now();
        lastFixWallMsRef.current = nowWallMs;
        const lowResource = isLowResourceModeRef.current;
        const profile = activeProfileRef.current;
        const stationaryThreshold = profile ? (PROFILE_STATIONARY_SPEED[profile] ?? 0.4) : 0.4;
        const isCurrentlyMoving = update.speedMps != null && update.speedMps >= stationaryThreshold;
        const liveSpeedMps = isCurrentlyMoving ? update.speedMps : 0;

        if (
          typeof update.movingTimeSec === 'number' &&
          Number.isFinite(update.movingTimeSec) &&
          update.movingTimeSec > movingTimeSecRef.current
        ) {
          movingTimeSecRef.current = update.movingTimeSec;
        } else {
          movingTimeSecRef.current = updateMovingTime(
            lastFixTimestampMsRef.current,
            update.t,
            isCurrentlyMoving,
            movingTimeSecRef.current
          );
        }
        lastFixTimestampMsRef.current = update.t;

        if (isCurrentlyMoving) {
          isMovingRef.current = true;
          lastMovingDistanceMetersRef.current = update.distanceMeters;
        }

        const displayDistanceMeters = computeDisplayDistance(
          isMovingRef.current,
          isCurrentlyMoving,
          update.distanceMeters,
          lastMovingDistanceMetersRef.current
        );

        const computeSlopeMetrics = (): {
          slopePercent: number | null;
          elevationGainM: number | null;
          smoothedAltitudeM: number | null;
        } => {
          if (lowResource) {
            return { slopePercent: null, elevationGainM: null, smoothedAltitudeM: null };
          }
          slopeCalculatorRef.current ??= new LiveSlopeCalculator();
          return {
            slopePercent: slopeCalculatorRef.current.update(
              update.eleM,
              displayDistanceMeters,
              update.t,
              update.pressureHpa,
              update.speedMps
            ),
            elevationGainM: slopeCalculatorRef.current.getElevationGain(),
            smoothedAltitudeM: slopeCalculatorRef.current.getSmoothedAltitude()
          };
        };

        const { slopePercent, elevationGainM, smoothedAltitudeM } = computeSlopeMetrics();
        const liveMovingTimeSec = Math.round(movingTimeSecRef.current);

        const nextLiveStats: LiveStats = {
          elapsedSec: update.elapsedSec,
          movingTimeSec: liveMovingTimeSec,
          distanceMeters: displayDistanceMeters,
          currentSpeedMps: liveSpeedMps,
          altitudeM: smoothedAltitudeM ?? update.eleM,
          slopePercent,
          elevationGainM,
          gpsLost: update.gpsLost,
          hAccM: update.hAccM
        };

        const canEmitNow =
          isAppActiveRef.current &&
          (!lowResource || nowWallMs - lastUiEmitWallMsRef.current >= LOW_RESOURCE_UI_THROTTLE_MS);
        if (canEmitNow) {
          lastUiEmitWallMsRef.current = nowWallMs;
          setLiveStats(nextLiveStats);
        } else {
          pendingLiveStatsRef.current = nextLiveStats;
        }

        const detector = splitDetectorRef.current;
        if (detector) {
          const event = detector.checkSplit(displayDistanceMeters, update.elapsedSec * 1000);
          if (event) {
            setLastSplit(event);
          }
        }
      });
    } catch (cause: unknown) {
      // The capabilities effect already reports a missing module.
      simpleLogger.error('Recording events unavailable', cause);
    }

    return () => {
      stateSubscription?.remove();
      locationSubscription?.remove();
    };
  }, [applyPauseClockState]);

  const start = useCallback(
    async (profile: Profile): Promise<boolean> => {
      setError(null);
      setIsBusy(true);

      try {
        const isLocationAllowed = await requestPermissions();
        if (!isLocationAllowed) {
          setError('Precise location permission is required to record.');
          setIsBusy(false);
          return false;
        }

        const lowResource = await resolveLowResourceRecordingMode();
        isLowResourceModeRef.current = lowResource;
        setIsLowResourceMode(lowResource);
        const capture = applyLowResourceCaptureOptions(
          PROFILE_CAPTURE_OPTIONS[profile],
          lowResource
        );

        const meta = await GpsTracker.startRecording({
          profile,
          capture
        });
        setActiveProfile(profile);
        void saveLastRecordingProfile(profile);
        if (
          shouldAttachHeartRateToCapture(
            capture,
            heartRateService.getState().connectionState === 'connected'
          )
        ) {
          heartRateService.attachRecording(meta);
        }
        splitDetectorRef.current = lowResource ? null : await createLiveSplitDetector(profile);
        slopeCalculatorRef.current = lowResource
          ? null
          : new LiveSlopeCalculator(
              profile,
              Boolean(capabilities?.hasBarometer && capture.useBarometer)
            );
        lastFixWallMsRef.current = 0;
        lastUiEmitWallMsRef.current = 0;
        pausedDurationMsRef.current = 0;
        pauseStartedAtRef.current = null;
        movingTimeSecRef.current = 0;
        lastFixTimestampMsRef.current = null;
        lastMovingDistanceMetersRef.current = 0;
        isMovingRef.current = false;
        setLastSplit(null);
        setSplits([]);
        setState({
          phase: 'recording',
          sessionId: meta.sessionId,
          startedAtUtcMs: meta.startedAtUtcMs
        });
        setLiveStats(null);
        setIsBusy(false);
        return true;
      } catch (cause: unknown) {
        simpleLogger.error('Could not start recording', cause);
        setError(describeError(cause, 'Could not start the recording service.'));
        setIsBusy(false);
        return false;
      }
    },
    [requestPermissions, capabilities, setIsLowResourceMode]
  );

  const pause = useCallback(async () => {
    setError(null);
    try {
      await GpsTracker.pauseRecording();
      heartRateService.detachRecording();
      slopeCalculatorRef.current?.onPause();
      lastFixTimestampMsRef.current = null;
    } catch (cause: unknown) {
      simpleLogger.error('Could not pause recording', cause);
      setError(describeError(cause, 'Could not pause the recording.'));
    }
  }, []);

  const resume = useCallback(async () => {
    setError(null);
    try {
      await GpsTracker.resumeRecording();
      lastFixTimestampMsRef.current = null;
      if (state.sessionId) {
        const meta = await GpsTracker.getSessionMeta(state.sessionId);
        heartRateService.attachRecording(meta);
      }
    } catch (cause: unknown) {
      simpleLogger.error('Could not resume recording', cause);
      setError(describeError(cause, 'Could not resume the recording.'));
    }
  }, [state.sessionId]);

  const stop = useCallback(async () => {
    setError(null);
    isStoppingRef.current = true;
    pendingLiveStatsRef.current = null;
    try {
      const nextSummary = await GpsTracker.stopRecording();
      heartRateService.detachRecording();
      splitDetectorRef.current = null;
      slopeCalculatorRef.current = null;
      setSummary(nextSummary);
      const recordingState = await GpsTracker.getRecordingState();
      const sessionId = recordingState.sessionId;
      if (sessionId) {
        const loaded = await loadStoppedSessionData(sessionId, nextSummary);
        setSummary(loaded.summary);
        setSplits(loaded.splits);
        setHeartRateSummary(loaded.heartRateSummary);
      }
    } catch (cause: unknown) {
      simpleLogger.error('Could not stop recording', cause);
      setError(describeError(cause, 'Could not stop the recording service.'));
    }
    isStoppingRef.current = false;
  }, []);

  const save = useCallback(
    async (name: string, distanceOverrideMeters?: number): Promise<Activity | null> => {
      const sessionId = state.sessionId;
      if (sessionId === undefined) {
        return null;
      }

      setError(null);
      setIsSaving(true);
      let savedActivity: Activity | null = null;

      try {
        savedActivity = await persistSessionAsActivity(
          sessionId,
          name,
          summary,
          addActivity,
          distanceOverrideMeters
        );
        pendingLiveStatsRef.current = null;
        setSummary(null);
        setSplits([]);
        setHeartRateSummary(null);
        setActiveProfile(null);
        setState(IDLE_STATE);
        setLiveStats(null);
        setLastSplit(null);
      } catch (cause: unknown) {
        simpleLogger.error('Could not save recording', cause);
        setError(describeError(cause, 'Could not save the recording.'));
      }

      setIsSaving(false);
      return savedActivity;
    },
    [state.sessionId, summary, addActivity]
  );

  const discard = useCallback(async () => {
    const sessionId = state.sessionId;
    if (sessionId === undefined) {
      return;
    }

    setError(null);
    try {
      heartRateService.detachRecording();
      await GpsTracker.discardSession(sessionId);
      pendingLiveStatsRef.current = null;
      splitDetectorRef.current = null;
      setSummary(null);
      setSplits([]);
      setHeartRateSummary(null);
      setActiveProfile(null);
      setState(IDLE_STATE);
      setLiveStats(null);
      setLastSplit(null);
    } catch (cause: unknown) {
      simpleLogger.error('Could not discard recording', cause);
      setError(describeError(cause, 'Could not discard the recording.'));
    }
  }, [state.sessionId]);

  const saveUnfinished = useCallback(
    async (sessionId: string): Promise<Activity | null> => {
      setError(null);
      setIsSaving(true);
      let savedActivity: Activity | null = null;
      try {
        savedActivity = await persistSessionAsActivity(sessionId, '', null, addActivity);
        setUnfinished(prev => prev.filter(item => item.sessionId !== sessionId));
      } catch (cause: unknown) {
        simpleLogger.error('Could not save unfinished session', cause);
        setError(describeError(cause, 'Could not recover the unfinished recording.'));
      }
      setIsSaving(false);
      return savedActivity;
    },
    [addActivity]
  );

  const discardUnfinished = useCallback(async (sessionId: string) => {
    try {
      await GpsTracker.discardSession(sessionId);
      setUnfinished(prev => prev.filter(item => item.sessionId !== sessionId));
    } catch (cause: unknown) {
      simpleLogger.error('Could not discard unfinished session', cause);
    }
  }, []);

  return {
    capabilities,
    state,
    activeProfile,
    liveStats,
    summary,
    splits,
    heartRateSummary,
    lastSplit,
    isLowResourceMode,
    error,
    isBusy,
    isSaving,
    unfinished,
    saveUnfinished,
    discardUnfinished,
    start,
    pause,
    resume,
    stop,
    save,
    discard
  };
}
