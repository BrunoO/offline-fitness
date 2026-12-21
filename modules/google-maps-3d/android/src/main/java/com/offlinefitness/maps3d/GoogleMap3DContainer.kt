package com.offlinefitness.maps3d

import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Choreographer
import android.view.MotionEvent
import android.view.ViewGroup
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.ReactContext
import com.google.android.gms.maps3d.GoogleMap3D
import com.google.android.gms.maps3d.Map3DView
import com.google.android.gms.maps3d.OnCameraAnimationEndListener
import com.google.android.gms.maps3d.OnMap3DViewReadyCallback
import com.google.android.gms.maps3d.model.AltitudeMode
import com.google.android.gms.maps3d.model.Camera
import com.google.android.gms.maps3d.model.CollisionBehavior
import com.google.android.gms.maps3d.model.FlyAroundOptions
import com.google.android.gms.maps3d.model.LatLngAltitude
import com.google.android.gms.maps3d.model.Map3DMode
import com.google.android.gms.maps3d.model.Marker
import com.google.android.gms.maps3d.model.MarkerOptions
import com.google.android.gms.maps3d.model.Polyline
import com.google.android.gms.maps3d.model.PolylineOptions
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

data class TrackPoint(
  val latitude: Double,
  val longitude: Double,
  val altitude: Double
)

/** Fully prepared track geometry produced on the parse worker for main-thread install. */
private class PreparedTrack(
  val parsed: ParsedTrack,
  val vertices: List<LatLngAltitude>,
  val sanitizedVertices: List<LatLngAltitude>,
  val prefixCounts: IntArray
)



class GoogleMap3DContainer(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext), OnMap3DViewReadyCallback, LifecycleEventListener {

  override val shouldUseAndroidLayout: Boolean = true

  private val onMapReady by EventDispatcher()
  private val onMapError by EventDispatcher()
  private val onFlyoverProgress by EventDispatcher()
  private val onFlyoverComplete by EventDispatcher()
  private val onUserInteraction by EventDispatcher()

  private val mainHandler = Handler(Looper.getMainLooper())
  private val reactContext: ReactContext? =
    (appContext.reactContext as? ReactContext) ?: (context as? ReactContext)

  private var map3DView: Map3DView? = null
  private var googleMap3D: GoogleMap3D? = null
  private val traveledPolylines = mutableListOf<Polyline>()
  private val recentChunkPolylines = mutableListOf<Polyline>()
  private val pendingRemovalPolylines = mutableListOf<Polyline>()
  private val recentChunkPath = ArrayList<LatLngAltitude>()
  private var dioramaPolyline: Polyline? = null
  private var hasTrackAltitude: Boolean = false
  private var renderedCenterAltitude: Double = 0.0
  private var drawnUpToDistanceMeters: Double = 0.0
  private var drawnUpToSegmentIndex: Int = 0
  private var lastDrawnLatLng: LatLngAltitude? = null
  private var startMarker: Marker? = null
  private var summitMarker: Marker? = null
  private var finishMarker: Marker? = null
  private var summitSourceIndex: Int = -1

  private var isLifecycleRegistered = false
  private var isStarted = false
  private var isResumed = false
  private var isDestroyed = false

  // Track & polyline state
  private val parseExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "offlinefitness-maps3d-parse").apply { isDaemon = true }
  }
  private var coordinatesGeneration: Long = 0L
  private var lastCoordinatesSignature: Long? = null
  private var pendingTrack: PreparedTrack? = null
  private var latestPreparedTrack: PreparedTrack? = null
  private var currentTrack: List<TrackPoint> = emptyList()
  private var currentSanitizedIndices: IntArray = IntArray(0)
  private var fullTrackLatLng: List<LatLngAltitude> = emptyList()
  private var sanitizedFullTrackLatLng: List<LatLngAltitude> = emptyList()
  private var sanitizedPrefixCountAt: IntArray = IntArray(0)
  private var trackDistances: DoubleArray = DoubleArray(0)
  private var totalTrackDistance: Double = 0.0
  private var strokeColorInt: Int = DEFAULT_STROKE_COLOR
  private var strokeWidthPx: Double = DEFAULT_STROKE_WIDTH
  private var currentMapMode: Int = Map3DMode.HYBRID

  // Continuous 60fps flyover animation state
  private var desiredPlaying: Boolean = false
  private var isAnimating: Boolean = false
  private var isCompleted: Boolean = false
  private var currentDistanceMeters: Double = 0.0
  private var pendingSeekProgress: Double? = null
  private var speedMultiplier: Double = DEFAULT_SPEED_MULTIPLIER
  private var baseSpeedMps: Double = BASE_FLYOVER_SPEED_MPS
  private var cameraTilt: Double = DEFAULT_CAMERA_TILT
  private var cameraRange: Double = DEFAULT_CAMERA_RANGE
  private var configuredCameraTilt: Double = DEFAULT_CAMERA_TILT
  private var configuredCameraRange: Double = DEFAULT_CAMERA_RANGE
  private var cameraRoll: Double = 0.0
  private var customCameraPanOffset = FlyoverMath.ZERO_CAMERA_PAN_OFFSET
  private var isCustomCameraMode: Boolean = false
  private var isDioramaMode: Boolean = false
  private var isDioramaOrbitRunning: Boolean = false
  private var dioramaFraming: FlyoverMath.DioramaFraming? = null
  private var dioramaHeadingDegrees: Double = 0.0
  private var lastDioramaFrameNanos: Long = 0L
  private var hasCapturedCustomPose: Boolean = false
  private var pendingCustomCapture: Boolean = false
  private var customPoseKey: String? = null
  private var customCenterAltitudeOffsetMeters: Double = CAMERA_ABSOLUTE_OFFSET_METERS
  private var customAltitudeMode: Int? = null
  private var renderedTilt: Double = DEFAULT_CAMERA_TILT
  private var renderedRange: Double = DEFAULT_CAMERA_RANGE
  private var smoothedHeadingDegrees: Double = 0.0
  private var hasSmoothedHeading: Boolean = false
  private var lastFrameTimeNanos: Long = 0L
  private var lastPolylineUpdateNanos: Long = 0L
  private var lastPolylineDistanceMeters: Double = -1.0
  private var lastProgressEmitNanos: Long = 0L

  // Reusable main-thread scratch objects for the 60 fps frame loop (no per-sample allocations).
  private val currentFrameSample = TrackSample()
  private val behindSample = TrackSample()
  private val aheadSample = TrackSample()
  private val cameraCenterScratch = DoubleArray(2)
  private val reactiveTargetsScratch = MutableCameraReactiveTargets()
  private val rawChunkScratch = ArrayList<LatLngAltitude>()

  // Initial regional-to-start eased dive & finish orbit state
  private var isInitialGliding: Boolean = false
  private var isOrbitingFinish: Boolean = false
  private var glideStartTimeNanos: Long = 0L
  private var glideTargetPoint: TrackPoint? = null
  private var glideHeadingDegrees: Double = 0.0
  private var glideStartRange: Double = INITIAL_OVERVIEW_RANGE_METERS
  private var glideEndRange: Double = DEFAULT_CAMERA_RANGE
  private var glideEndTilt: Double = DEFAULT_CAMERA_TILT
  private var glideProgress: Double = 0.0

  private val orbitAnimationEndListener = OnCameraAnimationEndListener {
    val completedNaturally = isOrbitingFinish
    isOrbitingFinish = false
    if (completedNaturally && CustomCameraPoseRules.shouldCaptureDeferredAtOrbitEnd(
        isCustomMode = isCustomCameraMode,
        pendingCapture = pendingCustomCapture,
        isOrbitingFinish = isOrbitingFinish
      )
    ) {
      // Finish-orbit completed after the user selected Custom mid-orbit: capture the
      // deferred pose now that the animation is over and getCamera() is stable.
      mainHandler.post {
        if (isDestroyed) return@post
        if (CustomCameraPoseRules.shouldCaptureDeferredAtOrbitEnd(
            isCustomMode = isCustomCameraMode,
            pendingCapture = pendingCustomCapture,
            isOrbitingFinish = isOrbitingFinish
          )
        ) {
          captureCustomCameraPose()
        }
      }
    }
  }

  private val frameCallback = Choreographer.FrameCallback { frameTimeNanos ->
    onAnimationFrame(frameTimeNanos)
  }

  private val initialGlideCallback = Choreographer.FrameCallback { frameTimeNanos ->
    onInitialGlideFrame(frameTimeNanos)
  }

  private val dioramaOrbitCallback = Choreographer.FrameCallback { frameTimeNanos ->
    onDioramaOrbitFrame(frameTimeNanos)
  }

  init {
    // Enforce Google Maps 3D single-instance rule.
    releaseExistingActiveInstance(except = this)
    activeInstance = this

    val hostContext = appContext.currentActivity ?: context

    // Reuse the shared Map3DView if available. onCreate must only be called
    // ONCE per view instance — calling it twice crashes with
    // "child already has a parent" in the Google Play Services delegate.
    val existingSharedView = sharedMap3DView
    val canReuse = existingSharedView != null && isReusableSharedView(hostContext)
    if (existingSharedView != null && !canReuse) {
      disposeSharedMapView()
    }

    val reusableView = if (canReuse) sharedMap3DView else null
    if (reusableView != null) {
      // Reuse: detach from old parent, clear any recycled children, re-add, and reuse
      // the live GoogleMap3D handle without calling onCreate again (zzbb.onCreate crashes
      // with "child already has a parent" if called on a 2nd Map3DView in the same process).
      removeAllViews()
      detachFromParent(reusableView)
      reusableView.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
      addView(reusableView)
      map3DView = reusableView

      val existingMap = sharedGoogleMap3D
      if (existingMap != null && sharedViewIsRunning) {
        // Shared view was kept running on detach; sync container lifecycle state.
        isStarted = true
        isResumed = true
        onMap3DViewReady(existingMap)
      } else {
        // Shared view was stopped (e.g. host paused while detached) or never bound;
        // resume before requesting the handle.
        startAndResumeMap()
        try {
          reusableView.getMap3DViewAsync(this)
        } catch (e: Exception) {
          Log.e(TAG, "Failed to bind reused Map3DView", e)
          emitMapError(e.message ?: "Failed to bind Map3DView")
        }
      }
    } else {
      // Create fresh view — onCreate is called only once per Activity lifecycle.
      removeAllViews()
      map3DView = null

      val view = Map3DView(hostContext, Map3DMode.HYBRID)
      view.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
      addView(view)
      map3DView = view
      sharedMap3DView = view
      sharedHostActivity = (hostContext as? Activity)?.let { WeakReference(it) }
      reactContext?.let { ensureSharedLifecycleListener(it) }

      try {
        view.onCreate(null)
        view.getMap3DViewAsync(this)
      } catch (e: Exception) {
        Log.e(TAG, "Failed to initialize Map3DView", e)
        emitMapError(e.message ?: "Failed to initialize Map3DView")
      }
    }

    reactContext?.let { rc ->
      rc.addLifecycleEventListener(this)
      isLifecycleRegistered = true
      if (rc.hasCurrentActivity()) {
        startAndResumeMap()
      }
    }
  }

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    if (ev.actionMasked == MotionEvent.ACTION_DOWN) {
      if (isInitialGliding) {
        stopInitialGlide()
        // Settle at the start position instead of freezing at orbital altitude.
        snapCameraToCurrentDistance()
      }
      if (isOrbitingFinish) {
        stopFinishOrbit()
      }
      if (isDioramaMode) {
        stopDioramaOrbit()
      }
      if (isAnimating && desiredPlaying) {
        desiredPlaying = false
        pauseAnimationInternal()
        onUserInteraction(emptyMap())
      }
    } else if (ev.actionMasked == MotionEvent.ACTION_UP && isCustomCameraMode) {
      // Commit the frame the user just panned/tilted/zoomed while paused so switching
      // render modes or pausing/resuming keeps the latest custom framing.
      if (!isAnimating && canCaptureCustomPoseNow()) {
        captureCustomCameraPose()
      }
    }
    return super.dispatchTouchEvent(ev)
  }

  // ---------------------------------------------------------------------------
  // LifecycleEventListener (strict Map3DView lifecycle relay)
  // ---------------------------------------------------------------------------

  override fun onHostResume() {
    if (isDestroyed) return
    mainHandler.post {
      if (isDestroyed) return@post
      startAndResumeMap()
      if (isDioramaMode && !isDioramaOrbitRunning && currentTrack.size >= 2 && googleMap3D != null) {
        if (dioramaFraming == null) applyDioramaFraming(resetHeading = true) else startDioramaOrbit()
      }
      if (desiredPlaying && !isAnimating && !isCompleted && currentTrack.size >= 2 && googleMap3D != null) {
        resumeFlyoverFromCurrentDistance()
      }
    }
  }

  override fun onHostPause() {
    if (isDestroyed) return
    mainHandler.post {
      if (isDestroyed) return@post
      pauseAnimationInternal()
      pauseAndStopMap()
    }
  }

  override fun onHostDestroy() {
    mainHandler.post {
      if (!isDestroyed) {
        destroyMapInstance(destroySharedView = true)
      } else {
        // View was already destroyed; ensure shared view is cleaned up.
        disposeSharedMapView()
      }
    }
  }

  private fun startAndResumeMap() {
    val view = map3DView ?: return
    if (isDestroyed) return
    try {
      if (!isStarted) {
        view.onStart()
        isStarted = true
      }
      if (!isResumed) {
        view.onResume()
        isResumed = true
      }
      if (sharedMap3DView === view) {
        sharedViewIsRunning = true
      }
    } catch (e: Exception) {
      Log.w(TAG, "Map3DView start/resume warning", e)
    }
  }

  private fun pauseAndStopMap() {
    val view = map3DView ?: return
    try {
      if (isResumed) {
        view.onPause()
        isResumed = false
      }
      if (isStarted) {
        view.onStop()
        isStarted = false
      }
      if (sharedMap3DView === view) {
        sharedViewIsRunning = false
      }
    } catch (e: Exception) {
      Log.w(TAG, "Map3DView pause/stop warning", e)
    }
  }

  fun destroyMapInstance(destroySharedView: Boolean = false) {
    if (isDestroyed) return
    isDestroyed = true
    coordinatesGeneration += 1
    lastCoordinatesSignature = null
    pendingTrack = null
    latestPreparedTrack = null
    parseExecutor.shutdownNow()
    stopFrameLoop()
    stopDioramaOrbit()
    mainHandler.removeCallbacksAndMessages(null)

    if (isLifecycleRegistered) {
      reactContext?.removeLifecycleEventListener(this)
      isLifecycleRegistered = false
    }

    try {
      googleMap3D?.setCameraAnimationEndListener(null)
      googleMap3D?.stopCameraAnimation()
    } catch (e: Exception) {
      Log.w(TAG, "Error stopping camera animation during destroy", e)
    }

    clearTraveledPolylines()
    removeDioramaPolyline()
    clearMilestoneMarkers()
    googleMap3D = null

    val view = map3DView
    map3DView = null
    if (view != null) {
      val isSharedReuse = !destroySharedView && sharedMap3DView === view
      val sharedViewWasRunning = isSharedReuse && (isResumed || isStarted)
      try {
        if (sharedViewWasRunning) {
          // Keep the shared view running across flyover sessions while host is resumed;
          // calling onPause/onStop invalidates the cached GoogleMap3D handle.
          // Companion sharedLifecycleListener pauses/stops it if the app backgrounds.
        } else {
          if (isResumed) {
            view.onPause()
            isResumed = false
          }
          if (isStarted) {
            view.onStop()
            isStarted = false
          }
        }
        if (destroySharedView) {
          view.onDestroy()
          clearChildViews(view)
          if (sharedMap3DView === view) {
            sharedMap3DView = null
            sharedGoogleMap3D = null
            sharedHostActivity = null
            sharedViewIsRunning = false
            unregisterSharedLifecycleListener()
          }
        } else if (isSharedReuse && !sharedViewWasRunning) {
          // View was stopped (e.g. host paused); drop stale map handle for clean rebind.
          sharedGoogleMap3D = null
          sharedViewIsRunning = false
        }
      } catch (e: Exception) {
        Log.w(TAG, "Error detaching/destroying Map3DView", e)
      }
      detachFromParent(view)
    }

    if (activeInstance === this) {
      activeInstance = null
    }
  }

  // ---------------------------------------------------------------------------
  // OnMap3DViewReadyCallback
  // ---------------------------------------------------------------------------

  override fun onMap3DViewReady(googleMap3D: GoogleMap3D) {
    mainHandler.post {
      if (isDestroyed) return@post
      sharedGoogleMap3D = googleMap3D
      this.googleMap3D = googleMap3D
      googleMap3D.setMapMode(currentMapMode)

      onMapReady(emptyMap())

      val pending = pendingTrack
      if (pending != null) {
        pendingTrack = null
        applyPreparedTrack(pending)
      } else if (currentTrack.isNotEmpty()) {
        latestPreparedTrack?.let { applyPreparedTrack(it) }
      }
    }
  }

  override fun onError(error: Exception) {
    Log.e(TAG, "Map3DView initialization error", error)
    emitMapError(error.message ?: "Map3DView initialization error")
  }

  private fun emitMapError(message: String) {
    mainHandler.post {
      if (isDestroyed) return@post
      onMapError(mapOf("message" to message))
    }
  }

  // ---------------------------------------------------------------------------
  // Props & Commands
  // ---------------------------------------------------------------------------

  fun setCoordinates(rawCoordinates: List<Map<String, Any?>>) {
    val signature = coordinatesSignature(rawCoordinates)
    if (signature == lastCoordinatesSignature) {
      return
    }
    lastCoordinatesSignature = signature
    if (isCustomCameraMode && !hasCapturedCustomPose) {
      tryRestoreCustomPose()
    }
    val generation = ++coordinatesGeneration
    try {
      parseExecutor.execute parse@{
        val prepared = try {
          buildPreparedTrack(FlyoverMath.parseTrackData(rawCoordinates))
        } catch (e: Exception) {
          Log.e(TAG, "Failed to parse track coordinates", e)
          null
        } ?: return@parse
        mainHandler.post {
          if (isDestroyed || generation != coordinatesGeneration) return@post
          applyParsedTrackResult(prepared)
        }
      }
    } catch (e: Exception) {
      Log.w(TAG, "Coordinate parse rejected", e)
    }
  }

  private fun coordinatesSignature(rawCoordinates: List<Map<String, Any?>>): Long {
    var hash = 1125899906842597L
    for (entry in rawCoordinates) {
      val lat = (entry["latitude"] as? Number)?.toDouble()
      val lon = (entry["longitude"] as? Number)?.toDouble()
      val alt = (entry["altitude"] as? Number)?.toDouble()
      hash = 31 * hash + (lat?.toBits() ?: 0L)
      hash = 31 * hash + (lon?.toBits() ?: 0L)
      hash = 31 * hash + (alt?.toBits() ?: 0L)
    }
    return 31 * hash + rawCoordinates.size
  }

  private fun buildPreparedTrack(parsed: ParsedTrack): PreparedTrack {
    val vertices = parsed.points.map { polylineVertex(it) }
    val sanitized = ArrayList<LatLngAltitude>(parsed.sanitizedIndices.size)
    for (index in parsed.sanitizedIndices) {
      sanitized.add(vertices[index])
    }
    return PreparedTrack(
      parsed = parsed,
      vertices = vertices,
      sanitizedVertices = sanitized,
      prefixCounts = FlyoverMath.buildSanitizedPrefixCounts(
        parsed.points.size,
        parsed.sanitizedIndices
      )
    )
  }

  private fun applyParsedTrackResult(prepared: PreparedTrack) {
    val parsed = prepared.parsed
    if (parsed.points == currentTrack) {
      return
    }
    currentTrack = parsed.points
    currentSanitizedIndices = parsed.sanitizedIndices
    latestPreparedTrack = prepared
    if (googleMap3D == null) {
      pendingTrack = prepared
      return
    }
    applyPreparedTrack(prepared)
  }

  fun setStrokeColor(colorHex: String?) {
    val parsed = parseColorOrDefault(colorHex, DEFAULT_STROKE_COLOR)
    if (parsed == strokeColorInt) return
    strokeColorInt = parsed
    if (isDioramaMode) {
      rebuildDioramaPolyline()
    }
    if (traveledPolylines.isNotEmpty() || recentChunkPolylines.isNotEmpty()) {
      rebuildTraveledPolylineAtDistance(currentDistanceMeters)
    }
  }

  fun setStrokeWidth(width: Double?) {
    val rawWidth = width?.takeIf { it.isFinite() } ?: DEFAULT_STROKE_WIDTH
    val nextWidth = rawWidth.coerceIn(1.0, 64.0)
    if (nextWidth == strokeWidthPx) return
    strokeWidthPx = nextWidth
    if (isDioramaMode) {
      rebuildDioramaPolyline()
    }
    if (traveledPolylines.isNotEmpty() || recentChunkPolylines.isNotEmpty()) {
      rebuildTraveledPolylineAtDistance(currentDistanceMeters)
    }
  }

  private fun resetCameraFraming() {
    // A captured custom pose owns its heading; route/seek replays must not discard it.
    if (!isCustomCameraMode || !hasCapturedCustomPose) {
      hasSmoothedHeading = false
    }
    renderedTilt = cameraTilt
    renderedRange = cameraRange
  }

  private fun canCaptureCustomPoseNow(): Boolean =
    !isDioramaMode &&
      CustomCameraPoseRules.canCapture(
        hasMap = googleMap3D != null,
        trackPointCount = currentTrack.size,
        isInitialGliding = isInitialGliding,
        isOrbitingFinish = isOrbitingFinish
      )

  private fun saveCustomPoseToCache() {
    if (!isCustomCameraMode || !hasCapturedCustomPose) return
    customPoseCache.save(
      poseKey = customPoseKey,
      trackSignature = lastCoordinatesSignature,
      pose = CapturedCustomPose(
        tiltDegrees = cameraTilt,
        rangeMeters = cameraRange,
        rollDegrees = cameraRoll,
        headingDegrees = if (hasSmoothedHeading) smoothedHeadingDegrees else 0.0,
        panOffset = customCameraPanOffset,
        centerAltitudeOffsetMeters = customCenterAltitudeOffsetMeters,
        altitudeMode = customAltitudeMode
      )
    )
  }

  private fun tryRestoreCustomPose(): Boolean {
    if (isCustomCameraMode && hasCapturedCustomPose) return true
    val pose = customPoseCache.restore(customPoseKey, lastCoordinatesSignature) ?: return false

    cameraTilt = pose.tiltDegrees.coerceIn(MIN_TILT_DEGREES, MAX_TILT_DEGREES)
    cameraRange = pose.rangeMeters.coerceIn(MIN_RANGE_METERS, MAX_RANGE_METERS)
    cameraRoll = CustomCameraPoseRules.normalizeRoll(pose.rollDegrees)
    smoothedHeadingDegrees = normalizeBearing(pose.headingDegrees)
    hasSmoothedHeading = true
    customCameraPanOffset = pose.panOffset
    customCenterAltitudeOffsetMeters = pose.centerAltitudeOffsetMeters
    customAltitudeMode = pose.altitudeMode
    renderedTilt = cameraTilt
    renderedRange = cameraRange
    hasCapturedCustomPose = true
    pendingCustomCapture = false
    return true
  }

  fun setCustomPoseKey(key: String?) {
    if (key == customPoseKey) return
    customPoseKey = key
    customPoseCache.clearIfKeyDiffers(key)
    if (isCustomCameraMode && !hasCapturedCustomPose && tryRestoreCustomPose()) {
      if (canCaptureCustomPoseNow()) {
        snapCameraToCurrentDistance()
      }
    }
  }

  fun setIsPlaying(playing: Boolean) {
    desiredPlaying = playing
    if (googleMap3D == null || currentTrack.size < 2) {
      return
    }
    if (playing) {
      if (isCustomCameraMode && !isCompleted && !isDioramaMode) {
        if (canCaptureCustomPoseNow()) {
          captureCustomCameraPose()
        } else if (CustomCameraPoseRules.shouldClearPendingOnDiveInterrupt(
            isCustomMode = isCustomCameraMode,
            hasCapturedPose = hasCapturedCustomPose,
            isInitialGliding = isInitialGliding
          )
        ) {
          // Play interrupts the intro dive before a custom pose existed: do not freeze a
          // mid-dive/orbital pose; the next pause/play boundary captures the live view.
          pendingCustomCapture = false
        } else if (!isInitialGliding && !isOrbitingFinish) {
          pendingCustomCapture = true
        }
      }
      if (isCompleted) {
        val captureReplayStart = !isDioramaMode &&
          CustomCameraPoseRules.shouldCaptureAtReplayStart(
            isCustomMode = isCustomCameraMode,
            hasCapturedPose = hasCapturedCustomPose,
            isCompleted = isCompleted
          )
        // Replay interrupts any finish orbit; stop it before snapping/capturing so an
        // orbit-end deferred capture cannot race the restart.
        stopFinishOrbit()
        currentDistanceMeters = 0.0
        isCompleted = false
        resetCameraFraming()
        rebuildTraveledPolylineAtDistance(0.0)
        if (!isDioramaMode) {
          snapCameraToCurrentDistance()
        }
        emitProgress(0.0)
        if (captureReplayStart) {
          // A pending Custom selection from the interrupted orbit is resolved at the
          // trailhead instead of staying armed for a later orbit end.
          pendingCustomCapture = false
          captureCustomCameraPose()
        }
      }
      if (!isAnimating) {
        resumeFlyoverFromCurrentDistance()
      }
    } else if (!CustomCameraPoseRules.shouldKeepFinishOrbitOnPlaybackStop(
        isCompleted = isCompleted,
        isOrbitingFinish = isOrbitingFinish,
        isAnimating = isAnimating
      )
    ) {
      pauseAnimationInternal()
    }
    // Completion dispatches `onFlyoverComplete`, and JS echoes isPlaying=false back
    // through this prop; the finish orbit must outlive that prop round-trip.
  }

  fun setSpeedMultiplier(multiplier: Double?) {
    val raw = multiplier?.takeIf { it.isFinite() } ?: DEFAULT_SPEED_MULTIPLIER
    speedMultiplier = raw.coerceIn(MIN_SPEED_MULTIPLIER, MAX_SPEED_MULTIPLIER)
  }

  fun setBaseSpeedMps(speedMps: Double?) {
    val raw = speedMps?.takeIf { it.isFinite() } ?: BASE_FLYOVER_SPEED_MPS
    baseSpeedMps = raw.coerceIn(MIN_BASE_SPEED_MPS, MAX_BASE_SPEED_MPS)
  }

  fun setCameraTilt(tilt: Double?) {
    val raw = tilt?.takeIf { it.isFinite() } ?: DEFAULT_CAMERA_TILT
    val next = raw.coerceIn(MIN_TILT_DEGREES, MAX_TILT_DEGREES)
    configuredCameraTilt = next
    if (isCustomCameraMode || next == cameraTilt) return
    cameraTilt = next
    if (isDioramaMode) {
      renderedTilt = next
      return
    }
    if (isInitialGliding) {
      glideEndTilt = next
      return
    }
    if (!isAnimating && googleMap3D != null && currentTrack.size >= 2) {
      renderedTilt = next
      snapCameraToCurrentDistance()
    }
  }

  fun setCameraRange(range: Double?) {
    val raw = range?.takeIf { it.isFinite() } ?: DEFAULT_CAMERA_RANGE
    val next = raw.coerceIn(MIN_RANGE_METERS, MAX_RANGE_METERS)
    configuredCameraRange = next
    if (isCustomCameraMode || next == cameraRange) return
    cameraRange = next
    if (isDioramaMode) {
      renderedRange = next
      return
    }
    if (isInitialGliding) {
      glideEndRange = next
      return
    }
    if (!isAnimating && googleMap3D != null && currentTrack.size >= 2) {
      renderedRange = next
      snapCameraToCurrentDistance()
    }
  }

  fun setCustomCameraMode(enabled: Boolean) {
    if (!enabled) {
      hasCapturedCustomPose = false
      pendingCustomCapture = false
      customPoseCache.clear()
    }
    if (enabled == isCustomCameraMode) return
    isCustomCameraMode = enabled
    if (enabled) {
      hasCapturedCustomPose = false
      pendingCustomCapture = false
      customCameraPanOffset = FlyoverMath.ZERO_CAMERA_PAN_OFFSET
      cameraRoll = 0.0
      customCenterAltitudeOffsetMeters =
        if (hasTrackAltitude) CAMERA_ABSOLUTE_OFFSET_METERS else CAMERA_GROUND_OFFSET_METERS
      customAltitudeMode = null
      if (isDioramaMode) {
        // Diorama owns the camera until it exits; setDioramaMode(false) performs capture.
        return
      }
      if (tryRestoreCustomPose()) {
        if (canCaptureCustomPoseNow()) {
          snapCameraToCurrentDistance()
        }
        return
      }
      if (canCaptureCustomPoseNow() && captureCustomCameraPose()) {
        return
      }
      pendingCustomCapture = true
      return
    }

    cameraTilt = configuredCameraTilt
    cameraRange = configuredCameraRange
    cameraRoll = 0.0
    customCameraPanOffset = FlyoverMath.ZERO_CAMERA_PAN_OFFSET
    customCenterAltitudeOffsetMeters =
      if (hasTrackAltitude) CAMERA_ABSOLUTE_OFFSET_METERS else CAMERA_GROUND_OFFSET_METERS
    customAltitudeMode = null
    renderedTilt = cameraTilt
    renderedRange = cameraRange
    if (isInitialGliding) {
      // Let the opening dive finish into the selected preset instead of snapping mid-dive.
      glideEndTilt = cameraTilt
      glideEndRange = cameraRange
      return
    }
    if (isDioramaMode) return
    snapCameraToCurrentDistance()
  }

  fun setDioramaMode(enabled: Boolean) {
    if (enabled == isDioramaMode) return
    if (enabled) {
      isDioramaMode = true
      stopInitialGlide()
      stopFinishOrbit()
      stopDioramaOrbit()
      removeDioramaPolyline()
      dioramaFraming = null
      dioramaHeadingDegrees = 0.0
      applyDioramaFraming(resetHeading = true)
      return
    }

    isDioramaMode = false
    stopDioramaOrbit()
    removeDioramaPolyline()
    dioramaFraming = null
    resetCameraFraming()
    if (googleMap3D != null && currentTrack.size >= 2) {
      snapCameraToCurrentDistance()
      if (isCustomCameraMode && !hasCapturedCustomPose) {
        captureCustomCameraPose()
      }
      rebuildTraveledPolylineAtDistance(currentDistanceMeters)
    }
  }

  private fun applyDioramaFraming(resetHeading: Boolean) {
    val map = googleMap3D ?: return
    if (!isDioramaMode || currentTrack.size < 2) return
    val framing = FlyoverMath.computeDioramaFraming(currentTrack) ?: return
    dioramaFraming = framing
    if (resetHeading) {
      dioramaHeadingDegrees = framing.baseHeadingDegrees
    }
    rebuildDioramaPolyline()
    syncMilestoneMarkers(currentTrack.lastIndex)
    startDioramaOrbit()
  }

  private fun removeDioramaPolyline() {
    val polyline = dioramaPolyline ?: return
    dioramaPolyline = null
    try {
      polyline.remove()
    } catch (e: Exception) {
      Log.w(TAG, "Error removing diorama polyline", e)
    }
  }

  private fun rebuildDioramaPolyline() {
    val map = googleMap3D ?: return
    removeDioramaPolyline()
    if (!isDioramaMode || sanitizedFullTrackLatLng.size < 2) return
    val added = try {
      map.addPolyline(buildPolylineOptions(sanitizedFullTrackLatLng, DIORAMA_POLYLINE_Z_INDEX))
    } catch (e: Exception) {
      Log.w(TAG, "Error adding diorama polyline", e)
      null
    }
    if (added != null) {
      dioramaPolyline = added
    }
  }

  private fun buildDioramaCamera(
    framing: FlyoverMath.DioramaFraming,
    headingDegrees: Double
  ): Camera {
    val altitude = if (hasTrackAltitude) {
      framing.centerAltitudeMeters + CAMERA_ABSOLUTE_OFFSET_METERS
    } else {
      CAMERA_GROUND_OFFSET_METERS
    }
    return Camera(
      LatLngAltitude(framing.centerLatitude, framing.centerLongitude, altitude),
      normalizeBearing(headingDegrees),
      DIORAMA_TILT_DEGREES,
      0.0,
      framing.rangeMeters,
      cameraAltitudeMode()
    )
  }

  private fun startDioramaOrbit() {
    val map = googleMap3D ?: return
    val framing = dioramaFraming ?: return
    if (!isDioramaMode || currentTrack.size < 2) return
    isDioramaOrbitRunning = true
    lastDioramaFrameNanos = 0L
    try {
      map.setCamera(buildDioramaCamera(framing, dioramaHeadingDegrees))
    } catch (e: Exception) {
      Log.w(TAG, "Error setting diorama camera", e)
    }
    Choreographer.getInstance().removeFrameCallback(dioramaOrbitCallback)
    Choreographer.getInstance().postFrameCallback(dioramaOrbitCallback)
  }

  private fun stopDioramaOrbit() {
    isDioramaOrbitRunning = false
    lastDioramaFrameNanos = 0L
    Choreographer.getInstance().removeFrameCallback(dioramaOrbitCallback)
  }

  private fun onDioramaOrbitFrame(frameTimeNanos: Long) {
    if (isDestroyed || !isDioramaMode || !isDioramaOrbitRunning) return
    val map = googleMap3D ?: return
    val framing = dioramaFraming ?: return
    if (lastDioramaFrameNanos == 0L) {
      lastDioramaFrameNanos = frameTimeNanos
    } else {
      val dtSeconds = ((frameTimeNanos - lastDioramaFrameNanos) / 1_000_000_000.0)
        .coerceIn(0.0, MAX_FRAME_DT_SECONDS)
      lastDioramaFrameNanos = frameTimeNanos
      dioramaHeadingDegrees = normalizeBearing(
        dioramaHeadingDegrees + DIORAMA_ORBIT_DEGREES_PER_SECOND * dtSeconds
      )
    }
    try {
      map.setCamera(buildDioramaCamera(framing, dioramaHeadingDegrees))
    } catch (e: Exception) {
      Log.w(TAG, "Error updating diorama orbit frame", e)
    }
    Choreographer.getInstance().postFrameCallback(dioramaOrbitCallback)
  }

  private fun captureCustomCameraPose(): Boolean {
    if (isInitialGliding || isOrbitingFinish || isDioramaMode) return false
    if (googleMap3D == null || currentTrack.size < 2) return false
    val currentCamera = try {
      googleMap3D?.getCamera()
    } catch (e: Exception) {
      Log.w(TAG, "Unable to read current 3D camera pose", e)
      null
    } ?: return false

    currentCamera.tilt
      ?.takeIf { it.isFinite() }
      ?.let { cameraTilt = it.coerceIn(MIN_TILT_DEGREES, MAX_TILT_DEGREES) }
    currentCamera.range
      ?.takeIf { it.isFinite() }
      ?.let { cameraRange = it.coerceIn(MIN_RANGE_METERS, MAX_RANGE_METERS) }
    currentCamera.roll
      ?.takeIf { it.isFinite() }
      ?.let { cameraRoll = CustomCameraPoseRules.normalizeRoll(it) }
    val capturedHeading = currentCamera.heading?.takeIf { it.isFinite() }
      ?: if (hasSmoothedHeading) smoothedHeadingDegrees else 0.0
    smoothedHeadingDegrees = normalizeBearing(capturedHeading)
    hasSmoothedHeading = true
    customAltitudeMode = currentCamera.altitudeMode
    currentCamera.center?.let { center ->
      val routeSample = sampleTrackAtDistance(currentDistanceMeters)
      val routeAnchor = TrackPoint(routeSample.latitude, routeSample.longitude, routeSample.altitude)
      customCameraPanOffset = FlyoverMath.computeCameraPanOffset(
        routeAnchor = routeAnchor,
        cameraLatitude = center.latitude,
        cameraLongitude = center.longitude
      )
      if (center.altitude.isFinite()) {
        customCenterAltitudeOffsetMeters = if (hasTrackAltitude) {
          center.altitude - routeAnchor.altitude
        } else {
          center.altitude
        }
      }
    }
    renderedTilt = cameraTilt
    renderedRange = cameraRange
    hasCapturedCustomPose = true
    pendingCustomCapture = false
    saveCustomPoseToCache()
    return true
  }

  fun setMapMode(mode: String?) {
    val next = when (mode?.uppercase()) {
      "SATELLITE" -> Map3DMode.SATELLITE
      else -> Map3DMode.HYBRID
    }
    if (next == currentMapMode) return
    currentMapMode = next
    if (!isInitialGliding) {
      googleMap3D?.setMapMode(next)
    }
  }

  fun setInitialProgress(progressPercent: Double?) {
    if (progressPercent == null || !progressPercent.isFinite() || progressPercent <= 0.0) {
      return
    }
    val clamped = progressPercent.coerceIn(0.0, 100.0)
    if (googleMap3D == null || currentTrack.size < 2) {
      pendingSeekProgress = clamped
      return
    }
    // Prop-order race safety: if the track is already applied, snap immediately.
    seekTo(clamped)
  }

  fun restartFlyover() {
    mainHandler.post {
      if (isDestroyed || googleMap3D == null || currentTrack.size < 2) return@post
      val wasCompleted = isCompleted
      pauseAnimationInternal()
      pendingSeekProgress = null
      if (isCustomCameraMode && !wasCompleted && canCaptureCustomPoseNow()) {
        captureCustomCameraPose()
      }
      currentDistanceMeters = 0.0
      isCompleted = false
      resetCameraFraming()
      rebuildTraveledPolylineAtDistance(0.0)
      if (!isDioramaMode) {
        snapCameraToCurrentDistance()
      }
      if (isCustomCameraMode && !hasCapturedCustomPose && !isDioramaMode) {
        captureCustomCameraPose()
      }
      emitProgress(0.0)
      if (desiredPlaying) {
        resumeFlyoverFromCurrentDistance()
      }
    }
  }

  fun seekTo(progressPercent: Double) {
    if (!progressPercent.isFinite()) return
    val clamped = progressPercent.coerceIn(0.0, 100.0)
    mainHandler.post {
      if (isDestroyed) return@post
      if (googleMap3D == null || currentTrack.size < 2) {
        pendingSeekProgress = clamped
        return@post
      }
      val wasCompleted = isCompleted
      pauseAnimationInternal()
      pendingSeekProgress = null
      if (isCustomCameraMode && !wasCompleted && canCaptureCustomPoseNow()) {
        captureCustomCameraPose()
      }
      currentDistanceMeters = distanceForProgress(clamped)
      isCompleted = currentDistanceMeters >= totalTrackDistance - COMPLETION_EPSILON_METERS
      resetCameraFraming()
      rebuildTraveledPolylineAtDistance(currentDistanceMeters)
      if (!isDioramaMode) {
        snapCameraToCurrentDistance()
      }
      if (isCustomCameraMode && !hasCapturedCustomPose && !isDioramaMode) {
        captureCustomCameraPose()
      }
      emitProgress(progressForDistance(currentDistanceMeters))
      if (desiredPlaying && !isCompleted) {
        resumeFlyoverFromCurrentDistance()
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 3D Polyline Rendering (append-only during playback for thread safety)
  // ---------------------------------------------------------------------------

  private fun applyPreparedTrack(prepared: PreparedTrack) {
    if (googleMap3D == null) {
      pendingTrack = prepared
      return
    }
    val parsed = prepared.parsed
    val points = parsed.points
    pauseAnimationInternal()
    if (isDioramaMode) {
      stopDioramaOrbit()
      removeDioramaPolyline()
      dioramaFraming = null
    }
    clearTraveledPolylines()
    clearMilestoneMarkers()
    // A new track invalidates any user pan/roll captured on the previous route, unless a
    // captured custom pose is active (then it is re-anchored to the new route).
    val preserveCustomPose = isCustomCameraMode && hasCapturedCustomPose
    if (!preserveCustomPose) {
      customCameraPanOffset = FlyoverMath.ZERO_CAMERA_PAN_OFFSET
      cameraRoll = 0.0
    }

    if (points.size < 2) {
      fullTrackLatLng = emptyList()
      sanitizedFullTrackLatLng = emptyList()
      sanitizedPrefixCountAt = IntArray(0)
      currentSanitizedIndices = IntArray(0)
      trackDistances = DoubleArray(0)
      totalTrackDistance = 0.0
      summitSourceIndex = -1
      currentDistanceMeters = 0.0
      hasSmoothedHeading = false
      isCompleted = false
      if (isDioramaMode) {
        stopDioramaOrbit()
        removeDioramaPolyline()
        dioramaFraming = null
      }
      return
    }

    currentTrack = points
    currentSanitizedIndices = parsed.sanitizedIndices
    hasTrackAltitude = parsed.hasUsableAltitude
    trackDistances = parsed.cumulativeDistances
    totalTrackDistance = trackDistances.lastOrNull() ?: 0.0
    summitSourceIndex = parsed.summitSourceIndex
    fullTrackLatLng = prepared.vertices
    sanitizedFullTrackLatLng = prepared.sanitizedVertices
    sanitizedPrefixCountAt = prepared.prefixCounts

    val initialSeek = pendingSeekProgress
    pendingSeekProgress = null
    val restoredMidTrack = initialSeek != null && initialSeek > 0.0
    currentDistanceMeters = if (initialSeek != null) distanceForProgress(initialSeek) else 0.0
    isCompleted = currentDistanceMeters >= totalTrackDistance - COMPLETION_EPSILON_METERS
    resetCameraFraming()
    lastPolylineDistanceMeters = -1.0

    rebuildTraveledPolylineAtDistance(currentDistanceMeters)
    emitProgress(progressForDistance(currentDistanceMeters))

    if (isDioramaMode) {
      applyDioramaFraming(resetHeading = true)
      if (desiredPlaying && !isCompleted && !isAnimating) {
        resumeFlyoverFromCurrentDistance()
      }
      return
    }

    if (desiredPlaying && !isCompleted) {
      snapCameraToCurrentDistance()
      resumeFlyoverFromCurrentDistance()
    } else if (restoredMidTrack || preserveCustomPose) {
      snapCameraToCurrentDistance()
    } else {
      flyCameraToInitialDistance()
    }
    if (isCustomCameraMode && !hasCapturedCustomPose && !isInitialGliding) {
      captureCustomCameraPose()
    }
    if (isCustomCameraMode && hasCapturedCustomPose) {
      saveCustomPoseToCache()
    }
  }

  private fun clearTraveledPolylines() {
    for (polyline in traveledPolylines + recentChunkPolylines + pendingRemovalPolylines) {
      try {
        polyline.remove()
      } catch (e: Exception) {
        Log.w(TAG, "Error removing polyline", e)
      }
    }
    traveledPolylines.clear()
    recentChunkPolylines.clear()
    pendingRemovalPolylines.clear()
    recentChunkPath.clear()
    drawnUpToDistanceMeters = 0.0
    drawnUpToSegmentIndex = 0
    lastDrawnLatLng = null
    lastPolylineDistanceMeters = -1.0
  }

  /**
   * Clamps polylines directly to the 3D ground surface so they never float above terrain
   * (especially in close-up Chase mode) and disables occluded-segment rendering so no
   * desaturated grey ghost line appears through terrain.
   */
  private fun polylineVertex(point: TrackPoint): LatLngAltitude {
    return LatLngAltitude(point.latitude, point.longitude, 0.0)
  }

  private fun buildPolylineOptions(
    path: List<LatLngAltitude>,
    zIndex: Int = POLYLINE_Z_INDEX
  ): PolylineOptions {
    return PolylineOptions().apply {
      setPath(path)
      setAltitudeMode(AltitudeMode.CLAMP_TO_GROUND)
      setStrokeColor(strokeColorInt)
      setStrokeWidth(strokeWidthPx)
      setOuterColor(Color.WHITE)
      setOuterWidth(DEFAULT_OUTER_WIDTH_RATIO)
      setDrawsOccludedSegments(false)
      setZIndex(zIndex)
    }
  }

  /** Merges the small recent chunks into one polyline so the native object count stays bounded. */
  private fun consolidateRecentChunksIfNeeded(map: GoogleMap3D) {
    if (recentChunkPolylines.size < CHUNKS_PER_CONSOLIDATION) return
    // recentChunkPath is already sanitized chunk-by-chunk (each chunk is sanitized and its
    // duplicate leading vertex is skipped when appended), so only copy it for the SDK path.
    val merged = ArrayList(recentChunkPath)
    if (merged.size < 2) return
    val consolidated = try {
      map.addPolyline(buildPolylineOptions(merged))
    } catch (e: Exception) {
      Log.w(TAG, "Error adding consolidated polyline", e)
      null
    } ?: return
    traveledPolylines.add(consolidated)
    val obsoleteChunks = ArrayList(recentChunkPolylines)
    pendingRemovalPolylines.addAll(obsoleteChunks)
    recentChunkPolylines.clear()
    val tail = recentChunkPath.last()
    recentChunkPath.clear()
    recentChunkPath.add(tail)
    // Defer removal briefly so Maps3DDynamite renders the consolidated polyline first.
    mainHandler.postDelayed({
      for (chunk in obsoleteChunks) {
        pendingRemovalPolylines.remove(chunk)
        try {
          chunk.remove()
        } catch (e: Exception) {
          Log.w(TAG, "Error removing consolidated chunk", e)
        }
      }
    }, CHUNK_REMOVAL_DELAY_MS)
  }

  private fun sanitizePolylinePath(rawPath: List<LatLngAltitude>): List<LatLngAltitude> =
    FlyoverMath.sanitizePolylineVertices(
      rawPath = rawPath,
      latOf = { it.latitude },
      lonOf = { it.longitude },
      altOf = { it.altitude }
    )

  private fun rebuildTraveledPolylineAtDistance(
    distanceMeters: Double,
    preSampled: TrackSample? = null
  ) {
    val map = googleMap3D ?: return
    clearTraveledPolylines()
    if (fullTrackLatLng.size < 2 || trackDistances.size != fullTrackLatLng.size) {
      return
    }
    val sampled = preSampled ?: sampleTrackAtDistance(distanceMeters)
    val reachedEnd = distanceMeters >= totalTrackDistance - COMPLETION_EPSILON_METERS
    val markerSourceIndex = if (reachedEnd) currentTrack.lastIndex else sampled.segmentIndex
    syncMilestoneMarkers(markerSourceIndex)

    if (distanceMeters < MIN_VISIBLE_POLYLINE_METERS) {
      return
    }

    val sanitizedPath = buildSanitizedTraveledPath(sampled, reachedEnd)
    if (sanitizedPath.size < 2) {
      return
    }

    map.addPolyline(buildPolylineOptions(sanitizedPath))?.let { traveledPolylines.add(it) }
    recentChunkPath.add(sanitizedPath.last())
    drawnUpToDistanceMeters = distanceMeters
    drawnUpToSegmentIndex = sampled.segmentIndex
    lastDrawnLatLng = sanitizedPath.last()
    lastPolylineDistanceMeters = distanceMeters
  }

  private fun buildSanitizedTraveledPath(
    sampled: TrackSample,
    reachedEnd: Boolean
  ): List<LatLngAltitude> {
    if (sanitizedFullTrackLatLng.isEmpty()) {
      return emptyList()
    }
    if (reachedEnd) {
      return ArrayList(sanitizedFullTrackLatLng)
    }
    val segmentIndex = sampled.segmentIndex.coerceIn(0, fullTrackLatLng.lastIndex)
    val prefixCount = if (segmentIndex < sanitizedPrefixCountAt.size) {
      sanitizedPrefixCountAt[segmentIndex]
    } else {
      sanitizedFullTrackLatLng.size
    }
    val path = ArrayList<LatLngAltitude>(prefixCount + 1)
    path.addAll(sanitizedFullTrackLatLng.subList(0, prefixCount))
    appendSanitizedVertex(
      path,
      LatLngAltitude(sampled.latitude, sampled.longitude, 0.0)
    )
    return path
  }

  private fun appendSanitizedVertex(path: MutableList<LatLngAltitude>, candidate: LatLngAltitude) {
    if (!candidate.latitude.isFinite() ||
      !candidate.longitude.isFinite() ||
      !candidate.altitude.isFinite()
    ) {
      return
    }
    val last = path.lastOrNull()
    if (last == null ||
      FlyoverMath.haversineMeters(
        last.latitude,
        last.longitude,
        candidate.latitude,
        candidate.longitude
      ) >= FlyoverMath.MIN_POLYLINE_VERTEX_SPACING_METERS
    ) {
      path.add(candidate)
    }
  }

  private fun appendTraveledPolylineTo(
    distanceMeters: Double,
    sampled: TrackSample
  ) {
    val map = googleMap3D ?: return
    if (fullTrackLatLng.size < 2 || trackDistances.size != fullTrackLatLng.size) {
      return
    }
    val reachedEnd = distanceMeters >= totalTrackDistance - COMPLETION_EPSILON_METERS
    val markerSourceIndex = if (reachedEnd) currentTrack.lastIndex else sampled.segmentIndex
    syncMilestoneMarkers(markerSourceIndex)

    if (distanceMeters < MIN_VISIBLE_POLYLINE_METERS) {
      return
    }
    if (lastDrawnLatLng == null || distanceMeters < drawnUpToDistanceMeters) {
      rebuildTraveledPolylineAtDistance(distanceMeters, sampled)
      return
    }

    // Append-only incremental chunk with strict vertex deduplication: Maps3DDynamite's C++
    // tessellator aborts with bad_optional_access on zero-length/duplicate consecutive vertices.
    // Reuse the raw assembly buffer across chunks; only the sanitized list handed to the SDK is new.
    val rawChunk = rawChunkScratch
    rawChunk.clear()
    rawChunk.add(lastDrawnLatLng!!)
    val nextVertexStart = drawnUpToSegmentIndex + 1
    val nextVertexEnd = min(sampled.segmentIndex, fullTrackLatLng.lastIndex)
    for (i in nextVertexStart..nextVertexEnd) {
      rawChunk.add(fullTrackLatLng[i])
    }
    val tip = if (reachedEnd) {
      fullTrackLatLng.last()
    } else {
      LatLngAltitude(sampled.latitude, sampled.longitude, 0.0)
    }
    rawChunk.add(tip)

    val sanitizedChunk = sanitizePolylinePath(rawChunk)
    if (sanitizedChunk.size >= 2) {
      val added = try {
        map.addPolyline(buildPolylineOptions(sanitizedChunk))
      } catch (e: Exception) {
        Log.w(TAG, "Error appending polyline chunk", e)
        null
      }
      if (added != null) {
        recentChunkPolylines.add(added)
        if (recentChunkPath.isEmpty()) {
          recentChunkPath.add(sanitizedChunk.first())
        }
        recentChunkPath.addAll(sanitizedChunk.subList(1, sanitizedChunk.size))
        drawnUpToDistanceMeters = distanceMeters
        drawnUpToSegmentIndex = sampled.segmentIndex
        lastDrawnLatLng = sanitizedChunk.last()
        lastPolylineDistanceMeters = distanceMeters
        consolidateRecentChunksIfNeeded(map)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Continuous 60fps Flyover Camera Engine
  // ---------------------------------------------------------------------------

  private fun snapCameraToCurrentDistance() {
    if (isDioramaMode) return
    val map = googleMap3D ?: return
    if (currentTrack.size < 2) return
    stopInitialGlide()
    val sampled = sampleTrackAtDistance(currentDistanceMeters)
    val preserveCustomHeading = CustomCameraPoseRules.shouldPreserveHeading(
      isCustomMode = isCustomCameraMode,
      hasCapturedPose = hasCapturedCustomPose,
      hasSmoothedHeading = hasSmoothedHeading
    )
    val heading = if (preserveCustomHeading) {
      smoothedHeadingDegrees
    } else {
      computeTargetHeading(
        currentDistanceMeters,
        sampled.latitude,
        sampled.longitude
      )
    }
    if (!preserveCustomHeading) {
      smoothedHeadingDegrees = heading
      hasSmoothedHeading = true
    }
    renderedCenterAltitude = sampled.altitude
    try {
      map.setCamera(
        buildCamera(
          sampled.latitude,
          sampled.longitude,
          heading,
          renderedTilt,
          renderedRange
        )
      )
    } catch (e: Exception) {
      Log.w(TAG, "Error snapping 3D camera", e)
    }
  }

  private fun flyCameraToInitialDistance() {
    val map = googleMap3D ?: return
    if (currentTrack.size < 2) return
    stopInitialGlide()
    val sampled = sampleTrackAtDistance(currentDistanceMeters)
    val heading = computeTargetHeading(
      currentDistanceMeters,
      sampled.latitude,
      sampled.longitude
    )
    smoothedHeadingDegrees = heading
    hasSmoothedHeading = true
    renderedCenterAltitude = sampled.altitude
    glideTargetPoint = TrackPoint(sampled.latitude, sampled.longitude, sampled.altitude)
    glideHeadingDegrees = heading
    glideStartRange = INITIAL_OVERVIEW_RANGE_METERS
    glideEndRange = renderedRange
    glideEndTilt = renderedTilt
    glideStartTimeNanos = 0L
    glideProgress = 0.0
    isInitialGliding = true
    clearMilestoneMarkers()
    try {
      // Use clean SATELLITE mode during the orbital dive: shows an uncluttered full Earth
      // and avoids Maps3DDynamite TextEngine/Skia drawGlyphs crashes across global label LODs.
      map.setMapMode(Map3DMode.SATELLITE)
      map.setCamera(
        buildCamera(
          sampled.latitude,
          sampled.longitude,
          headingDegrees = 0.0,
          tiltDegrees = INITIAL_OVERVIEW_TILT_DEGREES,
          rangeMeters = glideStartRange
        )
      )
    } catch (e: Exception) {
      Log.w(TAG, "Error setting initial overview camera", e)
    }
    Choreographer.getInstance().removeFrameCallback(initialGlideCallback)
    Choreographer.getInstance().postFrameCallback(initialGlideCallback)
  }

  private fun stopInitialGlide() {
    val wasGliding = isInitialGliding
    isInitialGliding = false
    glideStartTimeNanos = 0L
    glideProgress = 0.0
    glideTargetPoint = null
    Choreographer.getInstance().removeFrameCallback(initialGlideCallback)
    if (wasGliding && !isDestroyed) {
      try {
        googleMap3D?.setMapMode(currentMapMode)
      } catch (e: Exception) {
        Log.w(TAG, "Error restoring map mode after initial glide", e)
      }
      syncMilestoneMarkers(drawnUpToSegmentIndex)
    }
  }

  private fun glideEase(t: Double): Double {
    return if (t < 0.5) {
      2.0 * t * t
    } else {
      val k = -2.0 * t + 2.0
      1.0 - (k * k) / 2.0
    }
  }

  private fun glideApproachEased(t: Double): Double {
    val approachRaw = ((t - INITIAL_TILT_START_FRACTION) / (1.0 - INITIAL_TILT_START_FRACTION))
      .coerceIn(0.0, 1.0)
    return approachRaw * approachRaw * (3.0 - 2.0 * approachRaw)
  }

  private fun glideRangeAt(t: Double): Double {
    val eased = glideEase(t)
    val logStart = ln(glideStartRange)
    val logEnd = ln(glideEndRange)
    return exp(logStart + (logEnd - logStart) * eased)
  }

  private fun glideTiltAt(t: Double): Double =
    INITIAL_OVERVIEW_TILT_DEGREES +
      (glideEndTilt - INITIAL_OVERVIEW_TILT_DEGREES) * glideApproachEased(t)

  private fun glideHeadingAt(t: Double): Double =
    normalizeBearing(shortestSignedAngularDelta(0.0, glideHeadingDegrees) * glideApproachEased(t))

  private fun onInitialGlideFrame(frameTimeNanos: Long) {
    if (isDestroyed || !isInitialGliding) return
    val map = googleMap3D ?: return
    val target = glideTargetPoint ?: return
    if (glideStartTimeNanos == 0L) {
      glideStartTimeNanos = frameTimeNanos
    }
    val elapsedMs = (frameTimeNanos - glideStartTimeNanos) / 1_000_000.0
    val t = (elapsedMs / INITIAL_FLY_TO_DURATION_MS.toDouble()).coerceIn(0.0, 1.0)
    glideProgress = t
    // Quadratic ease-in-out keeps the full-Earth view visible at the start and decelerates
    // smoothly into the starting point without rushing the final approach.
    val currentRange = glideRangeAt(t)
    // Stay North-up (0 deg heading) and straight down (0 deg tilt) during orbital descent so
    // the Earth is oriented naturally, then smoothly rotate and pitch into the starting trail
    // during the final 35% of the approach.
    val currentTilt = glideTiltAt(t)
    val currentHeading = glideHeadingAt(t)

    try {
      map.setCamera(buildCamera(target, currentHeading, currentTilt, currentRange))
    } catch (e: Exception) {
      Log.w(TAG, "Error updating initial glide frame", e)
    }

    if (t >= 1.0) {
      stopInitialGlide()
      if (isCustomCameraMode) {
        if (pendingCustomCapture) {
          captureCustomCameraPose()
        } else if (hasCapturedCustomPose) {
          snapCameraToCurrentDistance()
        }
      }
      return
    }
    Choreographer.getInstance().postFrameCallback(initialGlideCallback)
  }

  private fun startFinishOrbit() {
    val map = googleMap3D ?: return
    if (isDestroyed || currentTrack.size < 2) return
    val finishPoint = currentTrack.last()
    val approachHeading = if (hasSmoothedHeading) {
      smoothedHeadingDegrees
    } else {
      computeTargetHeading(totalTrackDistance, finishPoint.latitude, finishPoint.longitude)
    }
    renderedCenterAltitude = finishPoint.altitude
    val orbitCamera = Camera(
      cameraCenter(finishPoint.latitude, finishPoint.longitude),
      normalizeBearing(approachHeading),
      if (isCustomCameraMode) cameraTilt else FINISH_ORBIT_TILT_DEGREES,
      cameraRoll,
      max(cameraRange, FINISH_ORBIT_MIN_RANGE_METERS),
      cameraAltitudeMode()
    )
    try {
      isOrbitingFinish = true
      map.setCameraAnimationEndListener(orbitAnimationEndListener)
      map.flyCameraAround(
        FlyAroundOptions(orbitCamera, FINISH_ORBIT_DURATION_MS, FINISH_ORBIT_ROUNDS)
      )
    } catch (e: Exception) {
      isOrbitingFinish = false
      try {
        map.setCameraAnimationEndListener(null)
      } catch (_: Exception) {
      }
      Log.w(TAG, "Finish orbit warning", e)
    }
  }

  private fun stopFinishOrbit() {
    if (!isOrbitingFinish) return
    isOrbitingFinish = false
    try {
      googleMap3D?.stopCameraAnimation()
      googleMap3D?.setCameraAnimationEndListener(null)
    } catch (e: Exception) {
      Log.w(TAG, "Error stopping finish orbit", e)
    }
  }

  private fun removeMarkerSafely(marker: Marker?, label: String) {
    if (marker == null) return
    try {
      marker.remove()
    } catch (e: Exception) {
      Log.w(TAG, "Error removing $label marker", e)
    }
  }

  private fun clearMilestoneMarkers() {
    removeMarkerSafely(startMarker, "start")
    removeMarkerSafely(summitMarker, "summit")
    removeMarkerSafely(finishMarker, "finish")
    startMarker = null
    summitMarker = null
    finishMarker = null
  }

  private fun syncMilestoneMarkers(endSourceIndex: Int) {
    if (isInitialGliding) return
    val map = googleMap3D ?: return
    if (currentTrack.size < 2) return
    val effectiveEndIndex = if (isDioramaMode) currentTrack.lastIndex else endSourceIndex

    if (startMarker == null) {
      startMarker = addExtrudedMarker(
        map = map,
        point = currentTrack.first(),
        label = "Start",
        stemHeightMeters = START_MARKER_HEIGHT_METERS
      )
    }

    val summitIdx = summitSourceIndex
    if (summitIdx in currentTrack.indices && effectiveEndIndex >= summitIdx) {
      if (summitMarker == null) {
        val summit = currentTrack[summitIdx]
        val elevLabel = "Summit · ${summit.altitude.roundToLong()} m"
        summitMarker = addExtrudedMarker(
          map = map,
          point = summit,
          label = elevLabel,
          stemHeightMeters = SUMMIT_MARKER_HEIGHT_METERS
        )
      }
    } else if (summitMarker != null) {
      removeMarkerSafely(summitMarker, "summit")
      summitMarker = null
    }

    if (effectiveEndIndex >= currentTrack.lastIndex) {
      if (finishMarker == null) {
        finishMarker = addExtrudedMarker(
          map = map,
          point = currentTrack.last(),
          label = "Finish",
          stemHeightMeters = FINISH_MARKER_HEIGHT_METERS
        )
      }
    } else if (finishMarker != null) {
      removeMarkerSafely(finishMarker, "finish")
      finishMarker = null
    }
  }

  private fun addExtrudedMarker(
    map: GoogleMap3D,
    point: TrackPoint,
    label: String,
    stemHeightMeters: Double
  ): Marker? {
    return try {
      val options = MarkerOptions().apply {
        setPosition(LatLngAltitude(point.latitude, point.longitude, stemHeightMeters))
        setLabel(label)
        setAltitudeMode(AltitudeMode.RELATIVE_TO_GROUND)
        setExtruded(true)
        setDrawnWhenOccluded(true)
        setCollisionBehavior(CollisionBehavior.REQUIRED_AND_HIDES_OPTIONAL)
      }
      map.addMarker(options)
    } catch (e: Exception) {
      Log.w(TAG, "Failed to add 3D marker '$label'", e)
      null
    }
  }

  private fun resumeFlyoverFromCurrentDistance() {
    if (isDestroyed || googleMap3D == null || currentTrack.size < 2) return
    if (isInitialGliding) {
      // Preserve the current orbital framing so playback continues the descent smoothly
      // instead of snapping to the configured range on the first frame.
      val t = glideProgress.coerceIn(0.0, 1.0)
      renderedRange = glideRangeAt(t)
      renderedTilt = glideTiltAt(t)
      smoothedHeadingDegrees = glideHeadingAt(t)
      hasSmoothedHeading = true
      renderedCenterAltitude = glideTargetPoint?.altitude ?: renderedCenterAltitude
      if (CustomCameraPoseRules.shouldClearPendingOnDiveInterrupt(
          isCustomMode = isCustomCameraMode,
          hasCapturedPose = hasCapturedCustomPose,
          isInitialGliding = isInitialGliding
        )
      ) {
        pendingCustomCapture = false
      }
    }
    stopInitialGlide()
    stopFinishOrbit()
    if (currentDistanceMeters >= totalTrackDistance - COMPLETION_EPSILON_METERS) {
      isCompleted = true
      stopFrameLoop()
      emitProgress(100.0)
      onFlyoverComplete(emptyMap())
      return
    }
    try {
      // Cancel any in-flight initial flyCameraTo glide or finish orbit before taking frame control.
      googleMap3D?.stopCameraAnimation()
    } catch (e: Exception) {
      Log.w(TAG, "Error cancelling camera animation on resume", e)
    }
    isAnimating = true
    lastFrameTimeNanos = 0L
    lastPolylineUpdateNanos = 0L
    lastProgressEmitNanos = 0L
    Choreographer.getInstance().removeFrameCallback(frameCallback)
    Choreographer.getInstance().postFrameCallback(frameCallback)
  }

  private fun stopFrameLoop() {
    stopInitialGlide()
    stopFinishOrbit()
    isAnimating = false
    lastFrameTimeNanos = 0L
    Choreographer.getInstance().removeFrameCallback(frameCallback)
  }

  private fun pauseAnimationInternal() {
    val wasAnimating = isAnimating
    val wasGliding = isInitialGliding
    stopFrameLoop()
    if (wasAnimating) {
      try {
        googleMap3D?.stopCameraAnimation()
      } catch (e: Exception) {
        Log.w(TAG, "Error stopping camera animation", e)
      }
    } else if (wasGliding && googleMap3D != null && currentTrack.size >= 2) {
      // Pausing during the opening orbital dive should settle at the trailhead, not freeze
      // the camera at orbital altitude with the map style restored around it.
      snapCameraToCurrentDistance()
    }
  }

  private fun onAnimationFrame(frameTimeNanos: Long) {
    if (isDestroyed || !isAnimating || !desiredPlaying) return
    val map = googleMap3D ?: return
    if (currentTrack.size < 2 || totalTrackDistance <= 0.0) {
      stopFrameLoop()
      return
    }

    val dtSeconds = if (lastFrameTimeNanos == 0L) {
      0.0
    } else {
      ((frameTimeNanos - lastFrameTimeNanos) / 1_000_000_000.0).coerceIn(0.0, MAX_FRAME_DT_SECONDS)
    }
    lastFrameTimeNanos = frameTimeNanos

    val stepMeters = baseSpeedMps * speedMultiplier * dtSeconds
    currentDistanceMeters = min(currentDistanceMeters + stepMeters, totalTrackDistance)

    sampleTrackInto(currentDistanceMeters, currentFrameSample)
    val currentLatitude = currentFrameSample.latitude
    val currentLongitude = currentFrameSample.longitude
    val currentAltitude = currentFrameSample.altitude
    val currentSegmentIndex = currentFrameSample.segmentIndex
    val curvatureFactor = if (isCustomCameraMode) {
      0.0
    } else {
      computeCurvatureFactor(currentDistanceMeters, currentLatitude, currentLongitude)
    }
    val reactiveTargets = computeTerrainReactiveCameraTargets(currentDistanceMeters, curvatureFactor)
    val preserveCustomHeading = CustomCameraPoseRules.shouldPreserveHeading(
      isCustomMode = isCustomCameraMode,
      hasCapturedPose = hasCapturedCustomPose,
      hasSmoothedHeading = hasSmoothedHeading
    )
    val targetHeading = if (preserveCustomHeading) {
      smoothedHeadingDegrees
    } else {
      computeTargetHeading(currentDistanceMeters, currentLatitude, currentLongitude)
    }
    if (!preserveCustomHeading) {
      if (!hasSmoothedHeading) {
        smoothedHeadingDegrees = targetHeading
        hasSmoothedHeading = true
      } else if (dtSeconds > 0.0) {
        val headingAlpha = 1.0 - exp(-dtSeconds / reactiveTargets.headingTauSeconds)
        val delta = shortestSignedAngularDelta(smoothedHeadingDegrees, targetHeading)
        smoothedHeadingDegrees = normalizeBearing(smoothedHeadingDegrees + delta * headingAlpha)
      }
    }

    if (dtSeconds > 0.0) {
      val targetTilt = if (!isCustomCameraMode && hasTrackAltitude) {
        FlyoverMath.computeSightlineClearanceTilt(
          track = currentTrack,
          trackDistances = trackDistances,
          currentSegmentIndex = currentSegmentIndex,
          currentDistanceMeters = currentDistanceMeters,
          targetLatitude = currentLatitude,
          targetLongitude = currentLongitude,
          targetAltitudeMeters = renderedCenterAltitude + CAMERA_ABSOLUTE_OFFSET_METERS,
          headingDegrees = smoothedHeadingDegrees,
          proposedTiltDegrees = reactiveTargets.tiltDegrees,
          rangeMeters = reactiveTargets.rangeMeters
        )
      } else {
        reactiveTargets.tiltDegrees
      }
      val tiltTau = if (targetTilt < renderedTilt) {
        CAMERA_TILT_RISE_SMOOTHING_TAU_SEC
      } else {
        CAMERA_PARAM_SMOOTHING_TAU_SEC
      }
      val tiltAlpha = 1.0 - exp(-dtSeconds / tiltTau)
      val rangeAlpha = 1.0 - exp(-dtSeconds / CAMERA_PARAM_SMOOTHING_TAU_SEC)
      renderedTilt += (targetTilt - renderedTilt) * tiltAlpha
      renderedRange += (reactiveTargets.rangeMeters - renderedRange) * rangeAlpha
      val altitudeAlpha = 1.0 - exp(-dtSeconds / CAMERA_ALTITUDE_SMOOTHING_TAU_SEC)
      renderedCenterAltitude += (currentAltitude - renderedCenterAltitude) * altitudeAlpha
    }

    if (!isDioramaMode) {
      try {
        map.setCamera(buildCamera(currentLatitude, currentLongitude, smoothedHeadingDegrees, renderedTilt, renderedRange))
      } catch (e: Exception) {
        Log.w(TAG, "Error updating 3D camera frame", e)
      }
    }

    val reachedEnd = currentDistanceMeters >= totalTrackDistance - COMPLETION_EPSILON_METERS
    val polylineDue = reachedEnd ||
      lastPolylineUpdateNanos == 0L ||
      (frameTimeNanos - lastPolylineUpdateNanos >= POLYLINE_UPDATE_INTERVAL_NANOS &&
        abs(currentDistanceMeters - lastPolylineDistanceMeters) >= MIN_POLYLINE_STEP_METERS)
    if (polylineDue) {
      appendTraveledPolylineTo(currentDistanceMeters, currentFrameSample)
      lastPolylineUpdateNanos = frameTimeNanos
    }

    if (reachedEnd ||
      lastProgressEmitNanos == 0L ||
      frameTimeNanos - lastProgressEmitNanos >= PROGRESS_EMIT_INTERVAL_NANOS
    ) {
      emitProgress(progressForDistance(currentDistanceMeters))
      lastProgressEmitNanos = frameTimeNanos
    }

    if (reachedEnd) {
      stopFrameLoop()
      isCompleted = true
      onFlyoverComplete(emptyMap())
      if (!isDioramaMode) {
        startFinishOrbit()
      }
      return
    }

    Choreographer.getInstance().postFrameCallback(frameCallback)
  }

  private fun progressForDistance(distanceMeters: Double): Double {
    if (totalTrackDistance <= 0.0) return 100.0
    return ((distanceMeters / totalTrackDistance) * 100.0).coerceIn(0.0, 100.0)
  }

  private fun distanceForProgress(progressPercent: Double): Double {
    if (totalTrackDistance <= 0.0) return 0.0
    return (progressPercent.coerceIn(0.0, 100.0) / 100.0) * totalTrackDistance
  }

  private fun sampleTrackAtDistance(distanceMeters: Double): TrackSample {
    val sample = TrackSample()
    sampleTrackInto(distanceMeters, sample)
    return sample
  }

  private fun sampleTrackInto(distanceMeters: Double, out: TrackSample) {
    FlyoverMath.sampleTrackInto(
      points = currentTrack,
      trackDistances = trackDistances,
      totalDistance = totalTrackDistance,
      distanceMeters = distanceMeters,
      out = out
    )
  }

  private fun computeTargetHeading(
    distanceMeters: Double,
    currentLatitude: Double,
    currentLongitude: Double
  ): Double {
    if (currentTrack.size < 2 || totalTrackDistance <= 0.0) return 0.0
    val lookAheadMeters = (renderedRange * LOOK_AHEAD_RANGE_FACTOR)
      .coerceIn(MIN_LOOK_AHEAD_METERS, MAX_LOOK_AHEAD_METERS)
    if (distanceMeters < totalTrackDistance - 1.0) {
      sampleTrackInto(min(distanceMeters + lookAheadMeters, totalTrackDistance), aheadSample)
      // Guard coincident points (loops/hairpins returning to the current position) so atan2(0,0)
      // does not snap the heading north.
      if (FlyoverMath.haversineMeters(
          currentLatitude,
          currentLongitude,
          aheadSample.latitude,
          aheadSample.longitude
        ) >= 0.5
      ) {
        return FlyoverMath.computeBearing(
          currentLatitude,
          currentLongitude,
          aheadSample.latitude,
          aheadSample.longitude
        )
      }
    }
    sampleTrackInto(max(0.0, totalTrackDistance - lookAheadMeters), behindSample)
    if (FlyoverMath.haversineMeters(
        behindSample.latitude,
        behindSample.longitude,
        currentLatitude,
        currentLongitude
      ) >= 0.5
    ) {
      return FlyoverMath.computeBearing(
        behindSample.latitude,
        behindSample.longitude,
        currentLatitude,
        currentLongitude
      )
    }
    return if (hasSmoothedHeading) smoothedHeadingDegrees else 0.0
  }

  private fun computeLocalGrade(distanceMeters: Double): Double {
    if (currentTrack.size < 2 || totalTrackDistance < 20.0) return 0.0
    val dBehind = max(0.0, distanceMeters - GRADE_WINDOW_HALF_METERS)
    val dAhead = min(totalTrackDistance, distanceMeters + GRADE_WINDOW_HALF_METERS)
    val span = dAhead - dBehind
    if (span < 15.0) return 0.0
    sampleTrackInto(dBehind, behindSample)
    val altBehind = behindSample.altitude
    sampleTrackInto(dAhead, aheadSample)
    val altAhead = aheadSample.altitude
    if (!altBehind.isFinite() || !altAhead.isFinite()) return 0.0
    return ((altAhead - altBehind) / span).coerceIn(-0.25, 0.25)
  }

  private fun computeCurvatureFactor(
    distanceMeters: Double,
    currentLatitude: Double,
    currentLongitude: Double
  ): Double {
    if (currentTrack.size < 3 || totalTrackDistance < 50.0) return 0.0
    sampleTrackInto(max(0.0, distanceMeters - CURVATURE_BEHIND_METERS), behindSample)
    val behindLatitude = behindSample.latitude
    val behindLongitude = behindSample.longitude
    sampleTrackInto(min(totalTrackDistance, distanceMeters + CURVATURE_AHEAD_METERS), aheadSample)
    return FlyoverMath.computeCurvatureFactor(
      behindLatitude,
      behindLongitude,
      currentLatitude,
      currentLongitude,
      aheadSample.latitude,
      aheadSample.longitude
    )
  }

  private fun computeTerrainReactiveCameraTargets(
    distanceMeters: Double,
    curvatureFactor: Double
  ): MutableCameraReactiveTargets {
    if (isCustomCameraMode) {
      reactiveTargetsScratch.tiltDegrees = cameraTilt
      reactiveTargetsScratch.rangeMeters = cameraRange
      reactiveTargetsScratch.headingTauSeconds = FlyoverMath.BASE_HEADING_SMOOTHING_TAU_SEC
      return reactiveTargetsScratch
    }
    val grade = computeLocalGrade(distanceMeters)
    FlyoverMath.computeTerrainAndCurvatureTargets(
      baseTiltDegrees = cameraTilt,
      baseRangeMeters = cameraRange,
      grade = grade,
      curvatureFactor = curvatureFactor,
      minTiltDegrees = MIN_TILT_DEGREES,
      maxTiltDegrees = MAX_TILT_DEGREES,
      minRangeMeters = MIN_RANGE_METERS,
      maxRangeMeters = MAX_RANGE_METERS,
      out = reactiveTargetsScratch
    )
    return reactiveTargetsScratch
  }

  private fun cameraAltitudeMode(): Int {
    if (isCustomCameraMode && hasCapturedCustomPose) {
      customAltitudeMode?.let { return it }
    }
    return if (hasTrackAltitude) AltitudeMode.ABSOLUTE else AltitudeMode.RELATIVE_TO_GROUND
  }

  private fun cameraCenter(point: TrackPoint): LatLngAltitude =
    cameraCenter(point.latitude, point.longitude)

  private fun cameraCenter(latitude: Double, longitude: Double): LatLngAltitude {
    var centerLatitude = latitude
    var centerLongitude = longitude
    if (isCustomCameraMode) {
      FlyoverMath.applyCameraPanOffset(latitude, longitude, customCameraPanOffset, cameraCenterScratch)
      centerLatitude = cameraCenterScratch[0]
      centerLongitude = cameraCenterScratch[1]
    }
    val altitude = if (isCustomCameraMode && hasCapturedCustomPose) {
      if (hasTrackAltitude) {
        renderedCenterAltitude + customCenterAltitudeOffsetMeters
      } else {
        customCenterAltitudeOffsetMeters
      }
    } else if (hasTrackAltitude) {
      renderedCenterAltitude + CAMERA_ABSOLUTE_OFFSET_METERS
    } else {
      CAMERA_GROUND_OFFSET_METERS
    }
    return LatLngAltitude(centerLatitude, centerLongitude, altitude)
  }

  private fun buildCamera(
    point: TrackPoint,
    headingDegrees: Double,
    tiltDegrees: Double,
    rangeMeters: Double
  ): Camera = buildCamera(point.latitude, point.longitude, headingDegrees, tiltDegrees, rangeMeters)

  private fun buildCamera(
    latitude: Double,
    longitude: Double,
    headingDegrees: Double,
    tiltDegrees: Double,
    rangeMeters: Double
  ): Camera {
    return Camera(
      cameraCenter(latitude, longitude),
      normalizeBearing(headingDegrees),
      tiltDegrees,
      cameraRoll,
      rangeMeters,
      cameraAltitudeMode()
    )
  }

  private fun emitProgress(progressPercent: Double) {
    val clamped = progressPercent.coerceIn(0.0, 100.0)
    onFlyoverProgress(mapOf("progress" to clamped))
  }

  companion object {
    private const val TAG = "GoogleMap3DContainer"

    private val DEFAULT_STROKE_COLOR: Int = Color.parseColor("#FC4C02")
    private const val DEFAULT_STROKE_WIDTH = 9.0
    private const val DEFAULT_OUTER_WIDTH_RATIO = 0.25
    private const val CHUNKS_PER_CONSOLIDATION = 60
    private const val CHUNK_REMOVAL_DELAY_MS = 100L
    private const val CAMERA_ABSOLUTE_OFFSET_METERS = 10.0
    private const val CAMERA_ALTITUDE_SMOOTHING_TAU_SEC = 1.0
    private const val POLYLINE_Z_INDEX = 10
    private const val DIORAMA_POLYLINE_Z_INDEX = 9
    private const val DIORAMA_TILT_DEGREES = 50.0
    private const val DIORAMA_ORBIT_DEGREES_PER_SECOND = 8.0
    private const val DEFAULT_SPEED_MULTIPLIER = 1.0
    private const val MIN_SPEED_MULTIPLIER = 0.25
    private const val MAX_SPEED_MULTIPLIER = 16.0
    private const val DEFAULT_CAMERA_TILT = 65.0
    private const val MIN_TILT_DEGREES = 0.0
    private const val MAX_TILT_DEGREES = 85.0
    private const val DEFAULT_CAMERA_RANGE = 800.0
    private const val MIN_RANGE_METERS = 50.0
    private const val MAX_RANGE_METERS = 20_000.0
    private const val CAMERA_GROUND_OFFSET_METERS = 20.0

    private const val MAX_FRAME_DT_SECONDS = 0.1
    private const val CAMERA_PARAM_SMOOTHING_TAU_SEC = 0.6
    private const val CAMERA_TILT_RISE_SMOOTHING_TAU_SEC = 0.35
    private const val GRADE_WINDOW_HALF_METERS = 80.0
    private const val CURVATURE_BEHIND_METERS = 120.0
    private const val CURVATURE_AHEAD_METERS = 220.0
    private const val LOOK_AHEAD_RANGE_FACTOR = 0.35
    private const val MIN_LOOK_AHEAD_METERS = 120.0
    private const val MAX_LOOK_AHEAD_METERS = 600.0
    private const val POLYLINE_UPDATE_INTERVAL_NANOS = 250_000_000L // ~4 Hz
    private const val MIN_POLYLINE_STEP_METERS = 20.0
    private const val MIN_VISIBLE_POLYLINE_METERS = 1.0
    private const val COMPLETION_EPSILON_METERS = 0.05
    private const val PROGRESS_EMIT_INTERVAL_NANOS = 66_000_000L // ~15 Hz

    private const val BASE_FLYOVER_SPEED_MPS = 90.0
    private const val MIN_BASE_SPEED_MPS = 20.0
    private const val MAX_BASE_SPEED_MPS = 400.0
    private const val INITIAL_FLY_TO_DURATION_MS = 12_000L
    private const val INITIAL_OVERVIEW_RANGE_METERS = 24_000_000.0
    private const val INITIAL_OVERVIEW_TILT_DEGREES = 0.0
    private const val INITIAL_TILT_START_FRACTION = 0.65
    private const val FINISH_ORBIT_DURATION_MS = 10_000L
    private const val FINISH_ORBIT_ROUNDS = 1.0
    private const val FINISH_ORBIT_TILT_DEGREES = 55.0
    private const val FINISH_ORBIT_MIN_RANGE_METERS = 900.0
    private const val START_MARKER_HEIGHT_METERS = 45.0
    private const val SUMMIT_MARKER_HEIGHT_METERS = 70.0
    private const val FINISH_MARKER_HEIGHT_METERS = 55.0

    private var activeInstance: GoogleMap3DContainer? = null
    private val customPoseCache = CustomCameraPoseCache()
    private var sharedMap3DView: Map3DView? = null
    private var sharedGoogleMap3D: GoogleMap3D? = null
    private var sharedHostActivity: WeakReference<Activity>? = null
    private var sharedViewIsRunning: Boolean = false
    private var sharedLifecycleContext: WeakReference<ReactContext>? = null
    private var sharedLifecycleListener: LifecycleEventListener? = null
    private val sharedMainHandler = Handler(Looper.getMainLooper())

    private fun ensureSharedLifecycleListener(rc: ReactContext) {
      if (sharedLifecycleListener != null && sharedLifecycleContext?.get() === rc) {
        return
      }
      unregisterSharedLifecycleListener()
      val listener = object : LifecycleEventListener {
        override fun onHostResume() {
          // Active container resumes the view when mounted; detached views stay paused until reused.
        }

        override fun onHostPause() {
          sharedMainHandler.post {
            if (activeInstance != null) return@post
            val view = sharedMap3DView ?: return@post
            if (!sharedViewIsRunning) return@post
            try {
              view.onPause()
              view.onStop()
            } catch (e: Exception) {
              Log.w(TAG, "Error pausing detached shared Map3DView", e)
            }
            sharedViewIsRunning = false
            sharedGoogleMap3D = null
          }
        }

        override fun onHostDestroy() {
          sharedMainHandler.post {
            if (activeInstance != null) return@post
            disposeSharedMapView()
          }
        }
      }
      rc.addLifecycleEventListener(listener)
      sharedLifecycleContext = WeakReference(rc)
      sharedLifecycleListener = listener
    }

    private fun unregisterSharedLifecycleListener() {
      val listener = sharedLifecycleListener
      val rc = sharedLifecycleContext?.get()
      sharedLifecycleListener = null
      sharedLifecycleContext = null
      if (listener != null && rc != null) {
        try {
          rc.removeLifecycleEventListener(listener)
        } catch (e: Exception) {
          Log.w(TAG, "Error removing shared lifecycle listener", e)
        }
      }
    }

    private fun isReusableSharedView(currentHostContext: Context): Boolean {
      val viewActivity = sharedHostActivity?.get()
      val currentActivity = currentHostContext as? Activity
      if (viewActivity != null && (viewActivity.isDestroyed || viewActivity.isFinishing)) {
        return false
      }
      if (viewActivity != null && currentActivity != null && viewActivity !== currentActivity) {
        return false
      }
      if (sharedHostActivity != null && viewActivity == null) {
        return false
      }
      return true
    }

    private fun disposeSharedMapView() {
      val view = sharedMap3DView
      val wasRunning = sharedViewIsRunning
      sharedMap3DView = null
      sharedGoogleMap3D = null
      sharedHostActivity = null
      sharedViewIsRunning = false
      unregisterSharedLifecycleListener()
      if (view != null) {
        try {
          if (wasRunning) {
            view.onPause()
            view.onStop()
          }
          detachFromParent(view)
          view.onDestroy()
          clearChildViews(view)
        } catch (e: Exception) {
          Log.w(TAG, "Error disposing stale shared Map3DView", e)
        }
      }
    }

    private fun clearChildViews(viewGroup: ViewGroup) {
      for (i in 0 until viewGroup.childCount) {
        val child = viewGroup.getChildAt(i)
        child.clearAnimation()
        viewGroup.endViewTransition(child)
      }
      viewGroup.removeAllViews()
      viewGroup.clearDisappearingChildren()
    }

    private fun detachFromParent(view: android.view.View) {
      view.clearAnimation()
      val parent = view.parent as? ViewGroup ?: return
      parent.endViewTransition(view)
      parent.removeView(view)
      if (view.parent != null) {
        parent.clearDisappearingChildren()
      }
      if (view.parent != null) {
        Log.w(
          TAG,
          "detachFromParent: view still has parent=${view.parent?.javaClass?.name} " +
            "index=${parent.indexOfChild(view)}"
        )
      }
    }

    private fun releaseExistingActiveInstance(except: GoogleMap3DContainer) {
      val existing = activeInstance
      if (existing != null && existing !== except) {
        existing.destroyMapInstance(destroySharedView = false)
      }
    }

    private fun parseColorOrDefault(colorHex: String?, fallback: Int): Int {
      if (colorHex.isNullOrBlank()) return fallback
      return try {
        Color.parseColor(colorHex)
      } catch (_: IllegalArgumentException) {
        fallback
      }
    }

    private fun haversineMeters(a: TrackPoint, b: TrackPoint): Double =
      FlyoverMath.haversineMeters(a, b)

    private fun normalizeBearing(degrees: Double): Double =
      FlyoverMath.normalizeBearing(degrees)

    private fun shortestSignedAngularDelta(fromDeg: Double, toDeg: Double): Double =
      FlyoverMath.shortestSignedAngularDelta(fromDeg, toDeg)
  }
}
