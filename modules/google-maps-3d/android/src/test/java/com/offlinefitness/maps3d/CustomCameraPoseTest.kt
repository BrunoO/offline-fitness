package com.offlinefitness.maps3d

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CustomCameraPoseTest {
  private fun samplePose(
    tilt: Double = 55.0,
    range: Double = 1200.0,
    heading: Double = 42.0
  ) = CapturedCustomPose(
    tiltDegrees = tilt,
    rangeMeters = range,
    rollDegrees = 15.0,
    headingDegrees = heading,
    panOffset = FlyoverMath.CameraPanOffset(eastMeters = 25.0, northMeters = -10.0),
    centerAltitudeOffsetMeters = 10.0,
    altitudeMode = 1
  )

  @Test
  fun cache_restoresOnlyMatchingPoseKeyAndTrackSignature() {
    val cache = CustomCameraPoseCache()
    val pose = samplePose()
    cache.save(poseKey = "screen-a", trackSignature = 1234L, pose = pose)

    assertEquals(pose, cache.restore("screen-a", 1234L))
    assertTrue(cache.canRestore("screen-a", 1234L))
    assertNull(cache.restore("screen-b", 1234L))
    assertNull(cache.restore("screen-a", 9999L))
    assertNull(cache.restore("screen-a", null))
    assertNull(cache.restore(null, 1234L))
  }

  @Test
  fun cache_clearAndKeyMismatchThrowAwayStalePose() {
    val cache = CustomCameraPoseCache()
    cache.save("screen-a", 10L, samplePose())

    cache.clearIfKeyDiffers("screen-a")
    assertTrue(cache.canRestore("screen-a", 10L))

    cache.clearIfKeyDiffers("screen-b")
    assertFalse(cache.canRestore("screen-b", 10L))
    assertFalse(cache.canRestore("screen-a", 10L))

    cache.save("screen-c", 11L, samplePose())
    cache.clear()
    assertNull(cache.restore("screen-c", 11L))
  }

  @Test
  fun rules_gateCaptureDuringGlideAndOrbit() {
    assertTrue(CustomCameraPoseRules.canCapture(true, 2, false, false))
    assertFalse(CustomCameraPoseRules.canCapture(false, 2, false, false))
    assertFalse(CustomCameraPoseRules.canCapture(true, 1, false, false))
    assertFalse(CustomCameraPoseRules.canCapture(true, 10, true, false))
    assertFalse(CustomCameraPoseRules.canCapture(true, 10, false, true))
  }

  @Test
  fun rules_headingPreservationAndDiveInterrupt() {
    assertTrue(CustomCameraPoseRules.shouldPreserveHeading(true, true, true))
    assertFalse(CustomCameraPoseRules.shouldPreserveHeading(true, false, true))
    assertFalse(CustomCameraPoseRules.shouldPreserveHeading(false, true, true))
    assertFalse(CustomCameraPoseRules.shouldPreserveHeading(true, true, false))

    assertTrue(CustomCameraPoseRules.shouldClearPendingOnDiveInterrupt(true, false, true))
    assertFalse(CustomCameraPoseRules.shouldClearPendingOnDiveInterrupt(true, true, true))
    assertFalse(CustomCameraPoseRules.shouldClearPendingOnDiveInterrupt(false, false, true))
    assertFalse(CustomCameraPoseRules.shouldClearPendingOnDiveInterrupt(true, false, false))

    assertTrue(CustomCameraPoseRules.shouldCaptureDeferredAtOrbitEnd(true, true, false))
    assertFalse(CustomCameraPoseRules.shouldCaptureDeferredAtOrbitEnd(true, true, true))
    assertFalse(CustomCameraPoseRules.shouldCaptureDeferredAtOrbitEnd(true, false, false))
    assertFalse(CustomCameraPoseRules.shouldCaptureDeferredAtOrbitEnd(false, true, false))

    assertTrue(CustomCameraPoseRules.shouldCaptureAtReplayStart(true, false, true))
    assertFalse(CustomCameraPoseRules.shouldCaptureAtReplayStart(false, false, true))
    assertFalse(CustomCameraPoseRules.shouldCaptureAtReplayStart(true, true, true))
    assertFalse(CustomCameraPoseRules.shouldCaptureAtReplayStart(true, false, false))

    assertTrue(CustomCameraPoseRules.shouldKeepFinishOrbitOnPlaybackStop(true, true, false))
    assertFalse(CustomCameraPoseRules.shouldKeepFinishOrbitOnPlaybackStop(false, true, false))
    assertFalse(CustomCameraPoseRules.shouldKeepFinishOrbitOnPlaybackStop(true, false, false))
    assertFalse(CustomCameraPoseRules.shouldKeepFinishOrbitOnPlaybackStop(true, true, true))
  }

  @Test
  fun normalizeRoll_wrapsNegativeAndOverflowValues() {
    assertEquals(15.0, CustomCameraPoseRules.normalizeRoll(15.0), 0.0)
    assertEquals(350.0, CustomCameraPoseRules.normalizeRoll(-10.0), 0.0)
    assertEquals(10.0, CustomCameraPoseRules.normalizeRoll(370.0), 0.0)
    assertEquals(0.0, CustomCameraPoseRules.normalizeRoll(360.0), 0.0)
  }
}
