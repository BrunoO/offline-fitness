package com.offlinefitness.maps3d

/** Pure custom-camera pose snapshot (tilt/range/roll/heading/pan/altitude framing). */
internal data class CapturedCustomPose(
  val tiltDegrees: Double,
  val rangeMeters: Double,
  val rollDegrees: Double,
  val headingDegrees: Double,
  val panOffset: FlyoverMath.CameraPanOffset,
  val centerAltitudeOffsetMeters: Double,
  val altitudeMode: Int?
)

internal data class SavedCustomPose(
  val poseKey: String?,
  val trackSignature: Long?,
  val pose: CapturedCustomPose
)

/**
 * In-memory cache retaining a custom camera pose across 3D view remounts (e.g. switching
 * 3D -> 2.5D -> 3D on the same Flyover screen). Keyed by the screen pose key plus the
 * track coordinate signature so a different activity/route cannot reuse a stale pose.
 */
internal class CustomCameraPoseCache {
  private var saved: SavedCustomPose? = null

  fun save(poseKey: String?, trackSignature: Long?, pose: CapturedCustomPose) {
    saved = SavedCustomPose(poseKey = poseKey, trackSignature = trackSignature, pose = pose)
  }

  fun clear() {
    saved = null
  }

  fun clearIfKeyDiffers(poseKey: String?) {
    val current = saved ?: return
    if (current.poseKey != poseKey) {
      saved = null
    }
  }

  fun canRestore(poseKey: String?, trackSignature: Long?): Boolean {
    val current = saved ?: return false
    if (current.poseKey != poseKey) return false
    if (trackSignature == null || current.trackSignature != trackSignature) return false
    return true
  }

  fun restore(poseKey: String?, trackSignature: Long?): CapturedCustomPose? {
    return if (canRestore(poseKey, trackSignature)) saved?.pose else null
  }
}

/** Pure predicates/transforms for custom camera capture and heading behavior. */
internal object CustomCameraPoseRules {
  fun canCapture(
    hasMap: Boolean,
    trackPointCount: Int,
    isInitialGliding: Boolean,
    isOrbitingFinish: Boolean
  ): Boolean = hasMap && trackPointCount >= 2 && !isInitialGliding && !isOrbitingFinish

  fun shouldPreserveHeading(
    isCustomMode: Boolean,
    hasCapturedPose: Boolean,
    hasSmoothedHeading: Boolean
  ): Boolean = isCustomMode && hasCapturedPose && hasSmoothedHeading

  fun shouldClearPendingOnDiveInterrupt(
    isCustomMode: Boolean,
    hasCapturedPose: Boolean,
    isInitialGliding: Boolean
  ): Boolean = isCustomMode && !hasCapturedPose && isInitialGliding

  fun shouldCaptureDeferredAtOrbitEnd(
    isCustomMode: Boolean,
    pendingCapture: Boolean,
    isOrbitingFinish: Boolean
  ): Boolean = isCustomMode && pendingCapture && !isOrbitingFinish

  fun shouldCaptureAtReplayStart(
    isCustomMode: Boolean,
    hasCapturedPose: Boolean,
    isCompleted: Boolean
  ): Boolean = isCustomMode && !hasCapturedPose && isCompleted

  fun shouldKeepFinishOrbitOnPlaybackStop(
    isCompleted: Boolean,
    isOrbitingFinish: Boolean,
    isAnimating: Boolean
  ): Boolean = isCompleted && isOrbitingFinish && !isAnimating

  fun normalizeRoll(degrees: Double): Double = ((degrees % 360.0) + 360.0) % 360.0
}
