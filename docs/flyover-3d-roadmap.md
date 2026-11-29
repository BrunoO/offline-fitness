# 3D Flyover & Elevation Roadmap

Reference and tracking list for Android Google Maps 3D flyover (`modules/google-maps-3d/`, `src/screens/FlyoverScreen.tsx`) and optional Google Maps Elevation API enhancements.

---

## Shipped Baseline (`main` @ `9cea3bd`)

- [x] Unified 2.5D / 3D flyover screen with live mode toggle and automatic 2.5D fallback on 3D init errors
- [x] Continuous 60 fps `Choreographer` camera flight with damped look-ahead heading and smoothed `ABSOLUTE` camera altitude
- [x] 12 s full-Earth-to-valley ease-in-out orbital dive (`24,000 km` `SATELLITE`, North-up `0°` heading & `0°` tilt → smooth rotation & pitch to starting trail in final 35%, restoring `HYBRID` on arrival)
- [x] Progressive ground-clamped `9 px` palette-colored track (`CLAMP_TO_GROUND`, white halo, `1.5 m` fidelity matching 2.5D)
- [x] Sport-adaptive base speed & framing, `Drone` / `Heli` / `Chase` presets, and Theater Mode
- [x] Terrain-reactive camera ("auto-drama": wider on steep climbs `> 5%`, tighter on fast descents `< -4%`)
- [x] Touch-to-pause / free-look mid-flight (`dispatchTouchEvent` → `onUserInteraction`)
- [x] Extruded 3D `Start`, `Summit · <elev> m`, and `Finish` markers + 10 s 360° finish orbit
- [x] Shared Activity-validated `Map3DView` reuse across flyover sessions (eliminates 2nd-open view-parent crash)

### Known SDK Constraints (`com.google.android.gms:play-services-maps3d:16.0.1`)

- `Polyline.setPath(...)` does not reliably re-tessellate an existing polyline → solved via append-only incremental chunks with deferred 60-chunk consolidation.
- `Marker.setPosition(...)` does not visually move an existing marker, and `addMarker` + `remove` produces an SDK fade remanence → moving live beacon was intentionally dropped; revisit when Google updates the Maps 3D SDK.
- High-frequency `setCamera(..., RELATIVE_TO_GROUND)` on unloaded terrain tiles can trigger native `bad_optional_access` aborts → solved by using smoothed recorded `ABSOLUTE` altitude for the camera.

---

## 3D View Enhancement Ideas

- [ ] **Elevation-sparkline scrubbing & distance pins**
  - Allow tapping/dragging directly along the elevation sparkline in `FlyoverControls` to jump to any climb or descent (shared across 2.5D and 3D).
  - Optional periodic distance pins (e.g. every `5 km` or `10 km` on longer outings) revealed progressively along the 3D track.

- [ ] **Color-coded telemetry ribbon (Palette | Grade | HR Zone | Speed)**
  - Add a quick mode toggle to color incremental 3D track chunks by local grade (green flat → amber climb → crimson `> 10%`, blue descent), heart-rate zone, or speed/pace instead of a single palette color.
  - Zero new native dependencies (uses existing chunked polyline rendering).

- [ ] **3D "Diorama" Overview Orbit**
  - Pull back to frame the entire activity bounding box in 3D and slowly orbit it (`flyCameraAround`), turning the full route into a tabletop 3D topographic relief map.
  - Useful both as a dedicated camera mode and as an alternative end-of-flyover showcase.

- [ ] **Auto-detected Climb Callouts ("Tour de France" style)**
  - Detect major climbs (e.g. `≥ 150 m` gain at `≥ 5%` average grade) and place extruded 3D pins (`Climb · 6.4 km @ 7.2% · +460 m`).
  - Optional brief cinematic slowdown when cresting a categorized summit.

- [ ] **"Race Your PR" Ghost Comparison in 3D**
  - Leverage existing corridor-overlap route matching (`src/shared/services/trackComparison.ts`) to render a previous effort on the same route as a translucent ghost ribbon synced by elapsed time.

- [ ] **Interactive 3D Popovers during Pause / Free-Look**
  - Use `Marker.setClickListener` and `GoogleMap3D.addPopover(...)` so tapping `Start`, `Summit`, or climb/distance pins while paused displays split pace, HR, VAM (m/h), and grade for that segment.

- [ ] **One-tap 3D Highlight Snapshot (Theater Mode)**
  - Capture the 3D scene with a minimal local stats overlay (title, distance, elevation gain, summit altitude) and save to the device photo library (100% local, no social backend).

- [ ] **Track-aware optimal camera preset**
  - Predetermine the best 3D camera (tilt/range/speed) by analyzing the track: distance, elevation gain, max/avg grade, bounding-box aspect ratio, and a "relief score" (gain/distance).
  - Heuristic mapping: short/steep or rugged tracks → chase (close, steep tilt); long flat rides → helicopter (wide, oblique); mountainous → more oblique + wider range; mixed → drone default.
  - Could auto-select the starting preset and seed the terrain-reactive camera baseline, while still letting the user cycle presets manually.

- [ ] **3D glTF/GLB Avatar (`GoogleMap3D.addModel`)** *(blocked on SDK)*
  - Render a 3D cyclist/runner/hiker model at the leading edge once `play-services-maps3d` supports smooth in-place position/heading updates without fade remanence.

- [ ] **Preserve user zoom/altitude across pause & resume (pinch-to-zoom)**
  - When the user pinches (or otherwise interacts) with the 3D view mid-flight, capture the resulting camera range/altitude/tilt and treat it as the new baseline.
  - On resume (play), continue from the current progress but keep the user's desired altitude/range instead of snapping back to the preset `cameraRange`/`cameraTilt`.
  - **Native plumbing (SDK supports it):** `GoogleMap3D.setCameraChangedListener(OnCameraChangedListener)` + `getCamera()` (tilt/range/center) are available in play-services-maps3d 16.0.1. Add an `onCameraChanged` event to `GoogleMaps3DModule`/`GoogleMap3DContainer`.
  - **Guard against feedback loops:** our 60 fps animation calls `setCamera` every frame. Only emit camera changes when `!isAnimating` (paused/free-look) or during an active gesture; wrap programmatic `setCamera` in a `suppressCameraChanged` flag. Debounce to the last value (or use `OnMapSteadyListener`) to avoid spamming the bridge.
  - **JS state:** store `userCameraOverride: { tilt, range } | null` in `FlyoverScreen`/playback bridge; pass it as `cameraTilt`/`cameraRange` when set; clear on preset change, new flyover, restart, and completion.
  - **Internal vs. external state:** the animation loop uses internal `renderedTilt`/`renderedRange`; the override must update those (or flow through props) or resume ignores it.
  - **Risk:** high potential for camera fights / stale override if clearing is missed; no automated tests currently cover 3D camera restore. Implement only with regression tests (camera restore, resume keeps zoom, clear on new flyover).
  - **Scoped first version:** emit only while paused (debounced), apply override only on resume, keep preset path as fallback.

---

## Google Maps Elevation API Ideas

> **Offline-first guardrails:** Any Elevation API feature must be **strictly opt-in, user-triggered, and cached locally** in the activity's `'OF'` v1 binary stream file so offline viewing, recording, and playback never require network access. 512 points is the per-request API limit (covers ~50 km at ~100 m spacing); chunk or adaptively sample longer/shorter activities to keep resolution, and preserve/allow reverting to raw recorded altitude.

- [ ] **One-tap "Correct Elevation (DEM)"**
  - Replace noisy GPS altitude (`±15–40 m` drift) or weather-drifted barometric readings with Google's Digital Elevation Model on demand.
  - Improves total elevation gain accuracy, climb grade %, and 3D terrain-reactive camera framing.

- [ ] **Backfill missing altitude on flat / GPS-only tracks**
  - Permanently restore elevation profiles, `Summit` pins, VAM stats, and `ABSOLUTE` 3D camera stability for older or GPS-only activities whose altitude stream is missing or all zeros.

- [ ] **Accurate climb categorization & peak-gradient highlights**
  - Compute reliable climb ratings (Cat 1–4 / HC) and steepest-100 m pitches without barometric smoothing lag.

- [ ] **Exact 3D terrain datum alignment**
  - Align track altitude directly with Google's 3D mesh datum to enable future vertical 3D visuals such as extruded elevation curtains (`PolylineOptions.setExtruded(true)`) without floating or underground clipping.

- [ ] **Reliable per-segment slope % from DEM elevation**
  - Use DEM elevation (from the Elevation API) combined with distance along the track to compute slope % per segment/climb, smoothed over a small window to suppress DEM noise.
  - 512 points/request is only the API per-call limit: chunk long activities into multiple requests (or adaptively sample — denser on steep sections, sparser on flats) so short pitches aren't averaged away.
  - More reliable than GPS/barometric-derived slope for climb categorization, color-coded telemetry ribbon, and auto climb callouts; cached locally in the stream file.
