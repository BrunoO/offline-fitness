# 3D Flyover Review — 2026-11-28

## Scope

Initial review covered today’s 3D flyover work (commits `7e2e11c1..74efe6a2`). This assessment updates that review against the current working tree.

Current working-tree state assessed:
- Latest commit: `b5d442a 2026-11-28 fix(maps3d): use 24,000km SATELLITE orbital dive to prevent drawGlyphs crash and show full Earth`
- Unstaged changes: `GoogleMap3DContainer.kt`, `GoogleMaps3DModule.kt`, `GoogleMaps3D.types.ts`, `GoogleMap3DFlyover.tsx`, `src/screens/FlyoverScreen.tsx`
- Untracked: this review doc

Files reviewed:
- `src/screens/FlyoverScreen.tsx`
- `src/components/GoogleMap3DFlyover.tsx`
- `src/utils/flyover3DConfig.ts`
- `modules/google-maps-3d/src/GoogleMaps3D.types.ts`
- `modules/google-maps-3d/src/GoogleMaps3DView.tsx`
- `modules/google-maps-3d/src/index.ts`
- `modules/google-maps-3d/android/src/main/java/com/offlinefitness/maps3d/GoogleMaps3DModule.kt`
- `modules/google-maps-3d/android/src/main/java/com/offlinefitness/maps3d/GoogleMap3DContainer.kt`
- Integration context: `src/features/maps/hooks/useFlyoverPlayback.ts`

Notes:
- Assessment is static + git-diff based; no Android runtime validation was run.
- Line references in older finding descriptions may be stale after fixes; trust current status/resolution notes and cited current code where present.

## Findings

### HIGH-1 — Focus restore restarts the 12s orbital dive and flashes before snapping

**Status:** Fixed (hardened 2026-11-28)  
**Resolution:** Added `initialProgress` prop across `GoogleMaps3DModule.kt`, `GoogleMap3DContainer.kt`, `GoogleMaps3D.types.ts`, `GoogleMap3DFlyover.tsx`, and `FlyoverScreen.tsx`. `applyTrackToMap` snaps when `restoredMidTrack` (`initialSeek != null && initialSeek > 0.0`) instead of gliding. Hardening pass: `setInitialProgress` now applies immediately via `seekTo(clamped)` when map/track are already ready (prop-order race safety), and `handle3DMapReady` always seeks when `pending !== null` as an idempotent JS fallback.  
**Assessment (2026-11-28, post-hardening):** The main race is covered by two layers: native initialProgress-before-applyTrack prevents the glide flash, JS seekTo fallback covers late prop ordering. Remaining minor behavior: a blur-at-0% restore kills the intro dive and snaps to 0 (different from a fresh mount) because `restoredMidTrack` is false for 0 and JS fallback seeks to 0.

**Area:** JS/native restore lifecycle  
**Files:**
- `src/screens/FlyoverScreen.tsx:279-304` — 3D view still unmounts when `!isFocused`
- `src/screens/FlyoverScreen.tsx:321-351` — pending seek/initialProgress bridge; JS fallback seek
- `src/screens/FlyoverScreen.tsx:724-744` — blur saves pending seek
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:459-471` — `setInitialProgress` stores pending or applies immediately
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:532-558` — `applyTrackToMap` restore snap/glide decision

**Problem:** On blur, the 3D view unmounts. On remount, restore must snap to saved progress without replaying the 12s dive.

**Impact:** Main restore flash/race addressed; minor 0%-restore behavior difference remains. Unmount-on-blur still adds lifecycle complexity.

**Suggested follow-up:**
- Consider not unmounting the 3D view on blur, or formalize a native restore snapshot.
- If 0%-restore should preserve the intro dive, treat it explicitly (currently snaps).

---

### HIGH-2 — Blur loses 3D play state

**Status:** By design (matches 2.5D)  
**Assessment:** Pausing on screen blur without auto-resuming on return matches 2.5D mode (`playback.pause()`) and avoids surprising playback when returning from another screen or app.  
**Area:** JS focus lifecycle  
**Files:**
- `src/screens/FlyoverScreen.tsx:721-732`

**Problem:** Blur cleanup always calls `schedulePendingSeek3D(currentProgress, false)` and then sets `isPlaying3D(false)` / pauses JS playback. The previous 3D play state is not preserved.

**Impact:** Returning to the flyover restores position but never resumes playback, even if it was actively playing before navigation.

**Suggested fix:**
- Capture whether 3D was playing before blur (e.g., include `isPlaying3D` in `latestBlurStateRef`).
- Pass `wasPlaying` to `schedulePendingSeek3D(currentProgress, wasPlaying)`.
- Ensure `handle3DMapReady`/native resume path restores play intent cleanly after seek.

---

### HIGH-3 — Replay after completion can restart with stale terrain-reactive camera framing

**Status:** Fixed  
**Resolution:** Extracted `resetCameraFraming()` (`hasSmoothedHeading = false`, `renderedTilt = cameraTilt`, `renderedRange = cameraRange`) in `GoogleMap3DContainer.kt` and called it in `setIsPlaying(true)`'s `isCompleted` replay branch as well as `restartFlyover`, `seekTo`, and `applyTrackToMap`.  
**Area:** Native camera state reset  
**Files:**
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:397-407` — `setIsPlaying` completed-replay branch
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:463-465` — `restartFlyover` resets tilt/range
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:487-489` — `seekTo` resets tilt/range

**Problem:** When replaying after completion through `setIsPlaying(true)`, the code resets distance/progress/heading but does not reset `renderedTilt` and `renderedRange`. Terrain-reactive adjustments near the end of the route can leave these smoothed values skewed.

**Impact:** Replaying via play toggle can start with incorrect camera framing/zoom; camera then slowly smooths back.

**Suggested fix:**
- In the `isCompleted` branch of `setIsPlaying`, add:
  - `renderedTilt = cameraTilt`
  - `renderedRange = cameraRange`
- Consider extracting a shared “reset camera framing state” helper used by restart/seek/replay.

---

### HIGH-4 — 3D HUD/progress uses a different track than the native camera

**Status:** Fixed  
**Resolution:** `FlyoverScreen.tsx` now builds `coordinates3D` directly from `playback.track.points` (output of `buildFlyoverTrack(stream)`) and passes `smoothingToleranceMeters={0}` to `GoogleMap3DFlyover`, making 2.5D and 3D share the exact same vertices and cumulative distance contract (also resolves LOW-2).  
**Area:** JS/native data contract  
**Files:**
- `src/components/GoogleMap3DFlyover.tsx:101-107` — JS simplifies coordinates with `simplifyGpsTrack(..., 1.5m)` before native bridge
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:1332-1348` — native parses/dedups points (<0.5m)
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:1103-1119` — native distance/progress computed on native track
- `src/screens/FlyoverScreen.tsx:341-345` — native progress events drive `playback.seekTo`
- `src/screens/FlyoverScreen.tsx:693-699,827-856` — HUD reads from `useFlyoverPlayback` JS track

**Problem:** Native camera motion and JS HUD do not share the same track pipeline. Native receives simplified coordinates and applies its own dedup; JS `useFlyoverPlayback` builds its own track from the original stream. Progress is exchanged as a percentage, but percentage of native total distance is not equivalent to percentage of JS track distance/geometry.

**Impact:** HUD distance, altitude, speed, grade, heartrate, and elapsed can drift from the actual camera position, especially on long/noisy GPS routes. Scrub/seek also maps the same percentage onto two different tracks.

**Suggested fix:**
- Pick one source of truth for 3D mode. Preferred: native emits physical progress/state (distance meters, current point metrics, or index+fraction) and HUD consumes it.
- Alternatively, align preprocessing exactly: same simplification/dedup/total-distance contract on both sides.
- Add parity tests/diagnostics comparing JS and native cumulative distance/progress for representative tracks.

---

### MED-1 — Pressing play during initial glide causes a camera jump

**Status:** Deferred (minor / subjective UX)  
**Assessment:** Tapping Play during the 24,000 km orbital dive intentionally skips the intro and starts playback at the trailhead rather than flying forward while still in space.  
**Area:** Native animation handoff  
**Files:**
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:766-798` — initial glide sets end-state targets
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:987-1009` — `resumeFlyoverFromCurrentDistance` interrupts glide and starts frame loop
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:1030-1073` — first frame renders using stored rendered camera state

**Problem:** `flyCameraToInitialDistance()` stores end-glide targets in `renderedTilt`, `renderedRange`, and `smoothedHeading`, while the visible camera is still mid-glide. If play starts during glide, `resumeFlyoverFromCurrentDistance()` stops the glide and starts the flyover loop; the next frame snaps to the stored end-glide framing.

**Impact:** Jarring visual jump when user starts playback during intro dive.

**Suggested fix:**
- Capture current interpolated glide camera state at interruption time, or smooth from current visual state to flyover framing.
- Alternatively, if glide is active, fast-finish it with a short eased transition rather than a hard snap.

---

### MED-2 — 3D error fallback does not resume 2.5D playback

**Status:** Deferred (low impact)  
**Assessment:** 3D initialization errors occur on mount before Play is tapped, so `isPlaying3D` is almost always `false` at fallback time.  
**Area:** JS fallback behavior  
**Files:**
- `src/screens/FlyoverScreen.tsx:761-768`

**Problem:** On 3D map error, the screen disables 3D, switches to 2.5D, resets camera tick, and shows a notice. It does not resume playback if the user was already playing in 3D.

**Impact:** Playback silently stops during fallback, making the failure feel worse and requiring extra user action.

**Suggested fix:**
- Capture whether 3D was playing before fallback.
- After switching to 2.5D, call `playback.play()` when appropriate.

---

### MED-3 — Initial-glide SATELLITE mode restore is brittle

**Status:** Verified safe (committed in `b5d442a`)  
**Assessment:** Audited all exit paths (`stopFrameLoop`, `dispatchTouchEvent`, `snapCameraToCurrentDistance`, `resumeFlyoverFromCurrentDistance`, `onHostPause`, `destroyMapInstance`, `onInitialGlideFrame` completion); every path routes through `stopInitialGlide()` which restores `currentMapMode`.  
**Area:** Native map mode/glide contract  
**Files:**
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:446-456` — `setMapMode` deferred during glide
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:766-798` — glide enters SATELLITE directly
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:800-813` — `stopInitialGlide` restores `currentMapMode`

**Problem:** The unstaged fix correctly defers prop-driven map mode changes during glide and restores on glide stop. However, it creates a state contract: any glide exit path must go through `stopInitialGlide()`, and any direct `setMapMode` must be intentional.

**Impact:** A future early return or alternate glide-exit path could leave the map stuck in SATELLITE or restore an unexpected mode.

**Suggested fix:**
- Centralize glide enter/exit visual mode transitions.
- Add debug-only invariant logging/assertion when `isInitialGliding == false` and mode is unexpectedly SATELLITE due to glide.
- Add tests/comments around glide interruption paths (touch, play, seek, destroy, host pause, coordinates change).

---

### MED-4 — Finish orbit is not interruptible by user touch

**Status:** Fixed  
**Resolution:** Added `isOrbitingFinish` flag and `stopFinishOrbit()` in `GoogleMap3DContainer.kt`, invoked on `ACTION_DOWN` in `dispatchTouchEvent` as well as in `stopFrameLoop()` (covering pause, seek, restart, and destroy).  
**Area:** Native touch/animation UX  
**Files:**
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:192-204` — touch only pauses when `isAnimating && desiredPlaying`
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:857-882` — finish orbit uses `flyCameraAround`
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:1093-1097` — completion stops frame loop, marks completed, starts orbit

**Problem:** The finish orbit is a native camera animation. `isAnimating` is false during orbit and JS has already set playing false on completion, so `dispatchTouchEvent` does not interrupt it.

**Impact:** The map can feel unresponsive after completion; user cannot cancel the orbit with a touch.

**Suggested fix:**
- Track orbit state separately, or treat active camera animation/orbit as interruptible.
- On touch, call `stopCameraAnimation()`, clear orbit state, and optionally emit `onUserInteraction`.

---

### LOW-1 — Unmount-on-blur amplifies 3D lifecycle complexity

**Status:** Deferred (mitigated by HIGH-1)  
**Assessment:** Passing `initialProgress` eliminates the visual restore glitch without risking GL/lifecycle contention from keeping a hidden `Map3DView` alive under other screens.  
**Area:** JS/native lifecycle design  
**Files:**
- `src/screens/FlyoverScreen.tsx:279-299`

**Problem:** The 3D view is destroyed on blur and recreated on focus. The native side already has shared Map3DView reuse and lifecycle management; remounting adds ordering races around props, `onMapReady`, seek restore, and intro glide.

**Impact:** Increases brittleness and contributes to HIGH-1. Also causes unnecessary teardown/rebuild work.

**Suggested fix:**
- Prefer keeping the 3D view mounted while screen is blurred; pause animation and hide/disable interaction as needed.
- If keeping mounted is undesirable, formalize a native “restore snapshot” contract.

---

### LOW-2 — JS/native track preprocessing is duplicated and inconsistent

**Status:** Fixed (via HIGH-4)  
**Resolution:** `FlyoverScreen` now passes `playback.track.points` with `smoothingToleranceMeters={0}`, eliminating duplicate Douglas–Peucker simplification on the 3D flyover path. Native retains its `0.5 m` dedup floor only as a defensive guard for direct callers.  
**Area:** Data contract / maintainability  
**Files:**
- `src/components/GoogleMap3DFlyover.tsx:101-107`
- `modules/google-maps-3d/android/.../GoogleMap3DContainer.kt:1332-1348`

**Problem:** JS applies Douglas–Peucker simplification before sending coordinates to native. Native then applies its own 0.5m dedup. The pipelines are different and undocumented as a shared contract.

**Impact:** Makes drift/debugging harder and contributes to HIGH-4.

**Suggested fix:**
- Document the intended contract, or move to a single canonical preprocessing path.
- Expose debug metrics (input points, simplified points, native points, total distance).

---

### LOW-3 — 3D progress updates cause avoidable JS render churn

**Status:** Deferred (low priority)  
**Assessment:** 15 Hz native progress updates are 4× lighter than 2.5D's 60 Hz RAF loop and have not shown frame drops on device.  
**Area:** Performance / maintainability  
**Files:**
- `src/screens/FlyoverScreen.tsx:341-345`
- `src/features/maps/hooks/useFlyoverPlayback.ts` (returns new object each render)

**Problem:** Native progress arrives ~15Hz and calls `playback.seekTo`, causing React state updates. `useFlyoverPlayback` returns a fresh object each render, so many callbacks depending on `playback` are recreated frequently.

**Impact:** Not a correctness bug today, but increases CPU/render churn during flyover and makes timing-sensitive bugs harder to reason about.

**Suggested fix:**
- Stabilize hook return values/callbacks where practical.
- Consider isolating high-frequency 3D progress state from the full screen render tree.

## Validation gaps

- No automated coverage for 3D blur/focus restore (position + play state), including `initialProgress` prop-order races.
- No automated coverage for replay-after-complete camera reset.
- No automated coverage for pressing play during initial glide.
- No automated coverage for JS/native 3D track distance/progress parity.
- No automated coverage for 3D error fallback preserving play intent.
- Existing automated test coverage found: `__tests__/utils/flyover3DConfig.spec.ts` only.

## Suggested next debugging order

1. Add regression tests for HIGH-1/HIGH-3/HIGH-4 fixes (restore, replay reset, track parity, prop-order race).
2. Decide HIGH-2 product behavior (pause-on-blur by design vs resume-on-return) and document it explicitly in code/tests.
3. Tackle MED-1/MED-2 UX polish after correctness is validated on device.
4. Consider LOW-1 (keep 3D mounted-but-hidden on blur) if lifecycle edge cases persist.
