# GPS Handling Review & State-of-the-Art Gap Analysis (2026-11-28)

Comprehensive audit of the Offline Fitness GPS capture, altitude processing, filtering, replay, permissions, and persistence pipeline across `modules/gps-tracker/` and `src/features/recording/`.

---

## Scope Reviewed

- **Android Native (`modules/gps-tracker/android/`)**
  - `provider/FusedLocationProvider.kt`, `provider/AndroidLocationProvider.kt`, `provider/ILocationProvider.kt`
  - `altitude/AltitudeProcessor.kt`
  - `service/TrackingService.kt`, `service/TrackingSession.kt`, `service/FixLogWriter.kt`, `service/SessionStorage.kt`
  - `GpsTrackerModule.kt`, `AndroidManifest.xml`
- **iOS Native (`modules/gps-tracker/ios/`)**
  - `GpsTrackerModule.swift`
- **TypeScript Recording Pipeline (`src/features/recording/`)**
  - `services/replaySession.ts`, `services/slope.ts`, `services/splits.ts`, `services/profiles.ts`, `services/liveStats.ts`, `services/fixLog.ts`, `services/buildRecordedActivity.ts`
  - `hooks/useRecording.ts`, `hooks/useRecordingPermissions.ts`
- **Track Simplification (`src/utils/`)**
  - `gpsSmoothing.ts`

---

## Architectural Strengths

1. **Append-only JSONL fix log + deterministic TypeScript replay (`fixes.jsonl` → `replaySession.ts`):** Raw sensor data is persisted on disk and all derived metrics (distance, moving time, D+/D-, splits, streams) are deterministically re-derived in TS, enabling crash recovery and filter tuning without re-recording.
2. **Service-owned session (`TrackingSession.kt`):** Decoupling the Android foreground `Service` from the React Native module lifecycle prevents JS reloads from dropping an active recording.
3. **NMEA GGA geoid backfill & Android 14 MSL API (`AltitudeProcessor.kt`, `replaySession.ts`):** Backfilling early fixes when GGA arrives late prevents the classic ~40 m WGS84-ellipsoid-to-MSL drop at the start of a recording.
4. **Least-squares sliding-window slope with sensor-adaptive deadband (`slope.ts`):** Avoids noisy point-to-point grade spikes.

---

## Confirmed Bugs

### BUG-1 (High) — Silent `FusedLocationProvider` failure without fallback to `AndroidLocationProvider`
- **Status:** Open
- **Files:**
  - `modules/gps-tracker/android/src/main/java/com/gpslib/tracker/service/TrackingService.kt:402-413`
  - `modules/gps-tracker/android/src/main/java/com/gpslib/tracker/provider/FusedLocationProvider.kt:48`
- **Problem:** `runCatching { FusedLocationProvider(this) }` only guards client construction. `fusedClient.requestLocationUpdates(...)` returns a `Task` whose `addOnFailureListener` is never attached, so Play Services failures silently yield zero fixes forever instead of falling back to `AndroidLocationProvider`.
- **Fix:** Pass an `onFailure` callback to `ILocationProvider.start(...)` (or attach `addOnFailureListener` in `FusedLocationProvider`) so `TrackingService` automatically falls back to `AndroidLocationProvider` on failure.

### BUG-2 (High) — `START_STICKY` process-kill restart leaves a zombie foreground service
- **Status:** Open
- **File:** `modules/gps-tracker/android/src/main/java/com/gpslib/tracker/service/TrackingService.kt:91-117`
- **Problem:** `onStartCommand` returns `START_STICKY`, but after an OS process kill `TrackingSession.phase` resets to `IDLE`. On restart (`intent == null`), `onStartCommand` posts a permanent `"Recording / Waiting to record"` notification without restoring the session or stopping itself.
- **Fix:** When `intent == null` and `TrackingSession.phase` is `IDLE`, call `stopSelf()` and return `START_NOT_STICKY` so Android never leaves a zombie foreground notification running.

### BUG-3 (High) — Barometer fusion zero-init phantom climb & static weather-drift baseline
- **Status:** Open
- **Files:**
  - `src/features/recording/services/replaySession.ts:103-117, 170-189`
  - `src/features/recording/services/slope.ts:165-185`
- **Problem:**
  1. In `replaySession.ts`, `fuseBarometer` returns `0` when `state.baselineBaro == null && msl == null`, initializing `state.smoothed = 0` and `state.anchor = 0`. When the first real GPS altitude arrives (e.g., 800 m), EMA + hysteresis counts a phantom climb from 0 m to 800 m.
  2. `baselineBaro = baroAlt - msl` is locked permanently from the single first GPS altitude fix (often ±30–60 m on cold start) and never adapts for weather pressure drift over multi-hour sessions.
- **Fix:** Return `null` from `fuseBarometer` until the first valid MSL altitude arrives (skipping EMA/hysteresis until initialized), and slowly adapt `baselineBaro` with a low-gain bias tracker (`BARO_BIAS_ALPHA`) when GPS MSL is present so barometer handles short-term precision while long-term weather drift is absorbed.

### BUG-4 (High) — Auto-pause advances `lastAccepted`, skips altitude anchor reset, and manual-pause resume can be blocked by post-filters
- **Status:** Open
- **File:** `src/features/recording/services/replaySession.ts:342-392, 472-518`
- **Problem:**
  1. During auto-pause, `ctx.lastAccepted = fix` is updated without appending a point, and `ctx.altitudeState.anchor` is not reset on resume—allowing barometric pressure drift during a long stop to accumulate false D+/D- and indoor wander to teleport on resume.
  2. `postAutoPauseFilterReason` does not receive `crossedManualPause`, so a slow or short first fix after a manual resume is rejected before `handleManualPauseBoundary` can execute inside `appendAcceptedPoint`.
- **Fix:** Pass `crossedManualPause` to `postAutoPauseFilterReason` (bypassing `min-distance` and `stationary-drift` on the first post-manual-pause fix), reset `ctx.altitudeState.anchor = null` when exiting auto-pause, zero out step distance on auto-pause resume, and add dual-threshold auto-pause exit hysteresis (`1.5x` stationary threshold) to prevent chatter on slow climbs.

### BUG-5 (High) — Stale cached fixes from `FusedLocationProvider` can produce negative stream timestamps
- **Status:** Open
- **Files:**
  - `modules/gps-tracker/android/src/main/java/com/gpslib/tracker/provider/FusedLocationProvider.kt:34-38`
  - `src/features/recording/services/replaySession.ts:451`
- **Problem:** `LocationRequest.Builder` does not set `setGranularity(Granularity.GRANULARITY_FINE)` or `setMaxUpdateAgeMillis(...)`. A cached fix older than `startedAtUtcMs` produces negative relative timestamps in `ctx.time`.
- **Fix:** Set `setGranularity(Granularity.GRANULARITY_FINE)` and `setMaxUpdateAgeMillis(5_000L)` in `FusedLocationProvider`, and clamp `ctx.time` entries to `>= 0` in `replaySession.ts`.

### BUG-6 (Medium-High) — Live moving time truncates sub-second deltas and drops hiking fixes; JS reloads reset live moving time
- **Status:** Open
- **Files:**
  - `modules/gps-tracker/android/src/main/java/com/gpslib/tracker/service/TrackingService.kt:309-312`
  - `src/features/recording/hooks/useRecording.ts:256-270, 394-424`
- **Problem:** `(location.time - previous.time) / 1000L` integer-truncates fixes arriving 980 ms apart to `0L` (ignored by `dt in 1L..5L`), and hiking fixes (`intervalMs = 4000`) delayed to 6 s are also dropped. On JS reload, `useRecording` resets `movingTimeSecRef` to `0` instead of syncing from native `update.movingTimeSec`.
- **Fix:** Accumulate `movingTimeMs: Long` in `TrackingService` with a profile-aware ceiling `maxOf(5_000L, meta.capture.intervalMs * 2L)`, and seed `movingTimeSecRef` from `update.movingTimeSec` when hydrating an active session.

### BUG-7 (Medium) — Android 12+ "Approximate Location" grant silently rejects 100% of fixes
- **Status:** Open
- **File:** `src/features/recording/hooks/useRecordingPermissions.ts:40-48`
- **Problem:** `Location.requestForegroundPermissionsAsync()` returns `status: 'granted'` even when the user grants only **Approximate** location (`ACCESS_COARSE_LOCATION` without `ACCESS_FINE_LOCATION`). Fused delivers ~1–2 km accuracy fixes that are 100% rejected by `accuracyCeilingM` (15–25 m).
- **Fix:** On Android 12+ (API 31+), verify `PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION)` after foreground permission grant; surface a clear error instructing the user to enable **Precise** location if denied.

### BUG-8 (Medium) — `replaySession` splits include manual and auto-pause wall-clock time
- **Status:** Open
- **Files:**
  - `src/features/recording/services/replaySession.ts:461-464`
  - `src/features/recording/services/splits.ts:151-161`
- **Problem:** `splitDetector.checkSplit` is called with wall-clock `fix.t - meta.startedAtUtcMs`, inflating split pace by any manual or auto-pause duration inside that kilometer.
- **Fix:** Pass active moving time (subtracting elapsed manual and auto-pause gaps up to `fix.t`) into `splitDetector.checkSplit` in `replaySession.ts`.

### BUG-9 (Medium) — `buildRecordedActivity` ignores `meta.deviceUtcOffsetSeconds`
- **Status:** Open
- **File:** `src/features/recording/services/buildRecordedActivity.ts:104-114`
- **Problem:** Local date/time and `utc_offset` are computed from `new Date(startUtcMs).getTimezoneOffset()` at *save time* instead of `meta.deviceUtcOffsetSeconds` captured at *start time*, which skews timestamps across DST changes or travel before saving a recovered session.
- **Fix:** Derive `local_date`, `local_time`, `start_year/month/day/week`, and `utc_offset` from `startUtcMs + meta.deviceUtcOffsetSeconds * 1000` (using UTC getters on the shifted `Date`).

### BUG-10 (Medium) — `deleteAllSessions()` needlessly starts the foreground service
- **Status:** Open
- **File:** `modules/gps-tracker/android/src/main/java/com/gpslib/tracker/GpsTrackerModule.kt:240-250`
- **Problem:** `deleteAllSessions` uses `withService(...)`, calling `startForegroundService` just to delete files—risking `ForegroundServiceStartNotAllowedException` on Android 12+ and leaving a `"Waiting to record"` notification running.
- **Fix:** Call `storage().deleteAll()` and `TrackingSession.clear()` directly without starting the service.

### BUG-11 (Low-Medium) — NMEA GGA parsing skips checksum and fix-quality validation
- **Status:** Open
- **File:** `modules/gps-tracker/android/src/main/java/com/gpslib/tracker/altitude/AltitudeProcessor.kt:64-75`
- **Problem:** `onNmeaSentence` checks `sentence.contains("GGA")` without validating the XOR checksum (`*XX`) or fix quality (`parts[6] != "0"`).
- **Fix:** Validate NMEA checksum when `*XX` is present and require valid fix quality (`parts[6]` in `1..8`).

---

## Gaps vs. State of the Art

| # | Area | Current State | State-of-the-Art Practice | Priority |
| --- | --- | --- | --- | --- |
| GAP-1 | **Position Filtering** | Threshold rejection (`hAcc`, `maxSpeed`) + post-hoc RDP (`gpsSmoothing.ts`) | 2D constant-velocity Kalman filter weighted by `hAcc` & `speedAccuracy` to suppress urban-canyon/forest multipath zig-zags (3–8% distance inflation) | Medium |
| GAP-2 | **Pre-Start GPS Lock & GNSS Diagnostics** | Starts immediately on tap; 10 s `gpsLost` timeout only | `GnssStatus.Callback` pre-recording lock indicator (satellites used in fix, C/N0) so the first 100 m isn't corrupted by cold-start drift | Medium |
| GAP-3 | **Barometric Weather-Drift Adaptation** | Static single-fix baseline (`baselineBaro = baroAlt - msl`) | Slow-adapting bias estimator (`BARO_BIAS_ALPHA`) weighted by GPS MSL / `vAcc` to reject weather drift while keeping short-term barometric precision | High *(addressed in BUG-3)* |
| GAP-4 | **Auto-Pause Hysteresis** | Single threshold `stationarySpeedThreshold` | Dual-threshold hysteresis (separate enter/exit thresholds) + `speedAccuracyMetersPerSecond` (API 26+) to prevent climb chatter | High *(partially addressed in BUG-4)* |
| GAP-5 | **Pause Segments in Persisted Streams** | `'OF'` v1 binary codec flattens `replaySession.segments` into one continuous polyline | Persist segment breaks (or pause intervals) in a future `'OF'` v2 codec so maps/flyovers don't draw straight-line connectors across manual pauses | Low |
| GAP-6 | **Battery & WakeLock Safety** | Unbounded `PARTIAL_WAKE_LOCK.acquire()` with no timeout; 1 Hz continuous wakeups | Timeout-bounded wakelock refreshed on each fix + optional GNSS batching (`setMaxUpdateDelayMillis`) when screen is off | High *(wakelock timeout addressed in Commit 2)* |
| GAP-7 | **3D Distance** | 2D Haversine only | Include vertical component `sqrt(d_h² + d_z²)` on steep terrain | Low |
| GAP-8 | **iOS Recording Support** | Stub (`canRecord: false`) in `GpsTrackerModule.swift` | `CLLocationManager` (`activityType = .fitness`, `allowsBackgroundLocationUpdates = true`) + `CMAltimeter` | Future |

---

## Remediation Plan

1. **Commit 1:** Document full GPS audit (`docs/gps-handling-review-2026-11-28.md`).
2. **Commit 2:** Native Android hardening (`BUG-1`, `BUG-2`, `BUG-5` native half, `BUG-6` native half, `BUG-10`, `BUG-11`, `GAP-6` wakelock timeout).
3. **Commit 3:** TypeScript replay & activity-build fixes (`BUG-3`, `BUG-4`, `BUG-5` TS clamp, `BUG-8`, `BUG-9`, `GAP-3`, `GAP-4` dual-threshold hysteresis) + unit tests.
4. **Commit 4:** Precise location check on Android 12+ & reload moving-time hydration (`BUG-6` JS half, `BUG-7`) + unit tests.
5. **Commit 5:** Update this document with commit SHAs, verification evidence, and remaining roadmap items.
