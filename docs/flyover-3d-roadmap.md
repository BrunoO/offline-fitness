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

- [x] **3D "Diorama" Overview Orbit**
  - Dedicated `Diorama` preset frames the whole activity bounding box in 3D with a 50° oblique camera, full ground-clamped route polyline, milestone markers and a slow 8°/s Choreographer orbit around the route center. Playback/seek stay usable without moving the overview camera; touch stops the orbit for free-look. (An end-of-flyover showcase variant remains optional.)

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

- [ ] **3D glTF/GLB Avatar (`GoogleMap3D.addModel`)** _(blocked on SDK)_
  - Render a 3D cyclist/runner/hiker model at the leading edge once `play-services-maps3d` supports smooth in-place position/heading updates without fade remanence.

- [x] **Preserve Custom camera framing across pause & resume (pinch, tilt, and pan)**
  - In Custom mode, the native container snapshots the live camera when Custom is selected and again on play/resume, restart, and seek. It retains range, tilt, roll, and heading; the camera center is stored as a geodesic east/north offset from the current route point and reapplied to each following point. This keeps the camera following the activity while preserving the user's pan.
  - This is native-only at interaction boundaries: `getCamera()` is read when needed, so no per-frame camera-change event, JS override, debounce, or animation feedback loop is required.
  - Leaving Custom clears the pan offset and restores the selected preset. Manual camera changes in Drone, Heli, and Chase are still not retained across resume.
  - JVM regression tests cover offset round-tripping across latitude/antimeridian changes and the zero-offset case. Device-level verification of gesture → pause → pan → resume remains outstanding.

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
