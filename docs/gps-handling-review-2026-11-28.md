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

## Confirmed Bugs & Resolution Evidence

### BUG-1 (High) — Silent `FusedLocationProvider` failure without fallback to `AndroidLocationProvider`
- **Status:** Fixed (`8607e76`)
- **Evidence:** Added `onFailure: (Exception) -> Unit = {}` to `ILocationProvider.start`, attached `.addOnFailureListener` in `FusedLocationProvider.kt`, and wired `TrackingService.startProvider` to automatically fall back to `AndroidLocationProvider` via `startAndroidFallbackProvider`.

### BUG-2 (High) — `START_STICKY` process-kill restart leaves a zombie foreground service
- **Status:** Fixed (`8607e76`)
- **Evidence:** Updated `TrackingService.onStartCommand` to call `stopSelf(startId)` and return `START_NOT_STICKY` when `intent == null` and `TrackingSession.phase` is `IDLE`, preventing a stranded `"Waiting to record"` foreground notification after an OS kill.

### BUG-3 (High) — Barometer fusion zero-init phantom climb & static weather-drift baseline
- **Status:** Fixed (`5d9c033`)
- **Evidence:**
  - `fuseBarometer` in `src/features/recording/services/replaySession.ts` now returns `null` when `state.baselineBaro == null && msl == null`, and `sampleAltitude` skips EMA/hysteresis until a valid elevation is available.
  - Added `BARO_BIAS_ALPHA = 0.005` in `src/features/recording/services/slope.ts` and applied slow baseline adaptation in both `replaySession.ts` and `LiveSlopeCalculator.resolveEstimatedAltitude` to absorb multi-hour weather pressure drift.
  - Verified by unit test `'does not count phantom climb when pressure arrives with no GPS altitude (BUG-3)'` in `__tests__/recording/replaySession.spec.ts`.

### BUG-4 (High) — Auto-pause advances `lastAccepted`, skips altitude anchor reset, and manual-pause resume can be blocked by post-filters
- **Status:** Fixed (`5d9c033`)
- **Evidence:**
  - `postAutoPauseFilterReason` in `replaySession.ts` now accepts `crossedManualPause` (also set on auto-pause resume) so the first post-resume fix is never dropped before boundary handling.
  - `handleAutoPause` now returns `{ isPaused, justResumed }`, applies dual-threshold exit hysteresis (`AUTO_PAUSE_RESUME_SPEED_MULTIPLIER = 1.5`), resets `ctx.altitudeState.anchor = null` on resume, and zeroes `stepDistance` on the resume fix to prevent indoor wander teleportation.
  - Verified by unit test `'resets altitude anchor and applies dual-threshold hysteresis on auto-pause resume (BUG-4 / GAP-4)'` in `__tests__/recording/replaySession.spec.ts`.

### BUG-5 (High) — Stale cached fixes from `FusedLocationProvider` can produce negative stream timestamps
- **Status:** Fixed (`8607e76` native + `5d9c033` TS)
- **Evidence:**
  - Added `.setGranularity(Granularity.GRANULARITY_FINE)` and `.setMaxUpdateAgeMillis(5_000L)` in `FusedLocationProvider.kt`.
  - Clamped `ctx.time` entries to `>= 0` in `replaySession.ts`.
  - Verified by unit test `'clamps stale cached fix timestamps to non-negative relative seconds (BUG-5)'` in `__tests__/recording/replaySession.spec.ts`.

### BUG-6 (Medium-High) — Live moving time truncates sub-second deltas and drops hiking fixes; JS reloads reset live moving time
- **Status:** Fixed (`8607e76` native + `fa9a5a5` JS)
- **Evidence:**
  - Replaced integer-truncated `movingTimeSec` increments in `TrackingService.kt` with millisecond accumulation (`movingTimeMs`) and a profile-aware ceiling `maxOf(5_000L, meta.capture.intervalMs * 2L)`.
  - Updated `useRecording.ts` to seed `movingTimeSecRef` from native `update.movingTimeSec` when higher (e.g., after JS reload or screen remount).

### BUG-7 (Medium) — Android 12+ "Approximate Location" grant silently rejects 100% of fixes
- **Status:** Fixed (`fa9a5a5`)
- **Evidence:** Added `hasPreciseLocationGrant()` (`PermissionsAndroid.check(ACCESS_FINE_LOCATION)` on Android 12+ / API 31+) and `isPreciseLocationGranted` in `useRecordingPermissions.ts`, returning `false` when only Approximate location is granted and surfacing `'Precise location permission is required to record.'` in `useRecording.ts`.

### BUG-8 (Medium) — `replaySession` splits include manual and auto-pause wall-clock time
- **Status:** Fixed (`5d9c033`)
- **Evidence:** Added `computeActiveElapsedMsAt(ctx, fix.t)` in `replaySession.ts` (subtracting manual and non-overlapping auto-pause gaps up to `fix.t`) and passed it to `splitDetector.checkSplit(...)`.
- Verified by unit test `'excludes manual pause duration from split pace timing (BUG-8)'` in `__tests__/recording/replaySession.spec.ts`.

### BUG-9 (Medium) — `buildRecordedActivity` ignores `meta.deviceUtcOffsetSeconds`
- **Status:** Fixed (`5d9c033`)
- **Evidence:** Updated `buildRecordedActivity.ts` to compute `local_date`, `local_time`, `start_year`, `start_month`, `start_day`, `start_week`, and `utc_offset` from `startUtcMs + meta.deviceUtcOffsetSeconds * 1000` using UTC getters.
- Verified by unit test `'uses meta.deviceUtcOffsetSeconds instead of save-time timezone offset (BUG-9)'` in `__tests__/recording/replaySession.spec.ts`.

### BUG-10 (Medium) — `deleteAllSessions()` needlessly starts the foreground service
- **Status:** Fixed (`8607e76`)
- **Evidence:** Updated `GpsTrackerModule.kt` `deleteAllSessions` to call `storage().deleteAll()` and `TrackingSession.clear()` directly without invoking `withService(...)`.

### BUG-11 (Low-Medium) — NMEA GGA parsing skips checksum and fix-quality validation
- **Status:** Fixed (`8607e76`)
- **Evidence:** Added `verifyAndStripNmeaChecksum` (`*XX` XOR validation) and fix-quality check (`fixQuality in 1..8`) in `AltitudeProcessor.onNmeaSentence`.

---

## Gaps vs. State of the Art (Post-Remediation Status)

| # | Area | Status | Notes / Next Step |
| --- | --- | --- | --- |
| GAP-1 | **2D Kalman Position Filtering** | Open (Roadmap) | Suppress urban-canyon/forest multipath zig-zags (3–8% distance inflation) using a constant-velocity Kalman filter weighted by `hAcc` & `speedAccuracy`. |
| GAP-2 | **Pre-Start GPS Lock & GNSS Diagnostics** | Open (Roadmap) | Add `GnssStatus.Callback` pre-recording lock indicator (satellites used in fix, average C/N0) before pressing Start. |
| GAP-3 | **Barometric Weather-Drift Adaptation** | **Addressed (`5d9c033`)** | Slow bias adaptation (`BARO_BIAS_ALPHA = 0.005`) added to both `replaySession.ts` and `LiveSlopeCalculator`. |
| GAP-4 | **Auto-Pause Hysteresis** | **Addressed (`5d9c033`)** | Dual-threshold exit hysteresis (`1.5x` stationary threshold) implemented; optional API 26+ `speedAccuracyMetersPerSecond` gating remains a future refinement. |
| GAP-5 | **Pause Segments in Persisted Streams** | Open (Roadmap) | Extend `'OF'` binary stream codec to v2 to persist `segments` so maps/flyovers don't draw straight-line connectors across manual pauses. |
| GAP-6 | **Battery & WakeLock Safety** | **Partially Addressed (`8607e76`)** | Bounded `PARTIAL_WAKE_LOCK` with 6-hour safety timeout; screen-off GNSS batching (`setMaxUpdateDelayMillis`) remains optional future work. |
| GAP-7 | **3D Distance** | Open (Roadmap) | Optional `sqrt(d_h² + d_z²)` for steep mountain terrain. |
| GAP-8 | **iOS Recording Support** | Open (Roadmap) | Implement `CLLocationManager` + `CMAltimeter` in `GpsTrackerModule.swift`. |

---

## Verification Evidence

- **Commits pushed to `main`:**
  - `93417ed` — `docs(gps): add full GPS handling review and remediation plan`
  - `8607e76` — `fix(gps-android): harden provider fallback, stale-fix gating, NMEA validation, and service lifecycle`
  - `5d9c033` — `fix(recording): fix barometer fusion, auto-pause/manual-pause replay, moving-time splits, and UTC offset`
  - `fa9a5a5` — `fix(recording): verify precise location on Android 12+ and hydrate live moving time across reloads`
- **Automated checks:**
  - `npx jest __tests__/recording/ --watchAll=false`: **9/9 suites, 114/114 tests passed** (including 5 new regression tests in `replaySession.spec.ts`).
  - `npx tsc --noEmit`: **0 errors**.
  - `npm run lint`: **0 errors** (2 pre-existing complexity warnings).
  - `npm run check:imports`, `npm run check:mobile-only`, `npm run check:install-scripts`: **all passed**.
- **Pending local / CI verification:**
  - Android Kotlin compilation & on-device recording test (requires local OpenJDK 21 + Android SDK).
  - `scripts/sonar_gate.sh --scan` (blocked in this VM due to missing `SONARQUBE_TOKEN`; will run in CI or locally with token).
