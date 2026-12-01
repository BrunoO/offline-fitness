package com.offlinefitness.maps3d

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FlyoverMathTest {

  @Test
  fun parseTrackPoints_filtersInvalidAndDeduplicatesClosePoints() {
    val raw = listOf(
      mapOf("latitude" to 45.0, "longitude" to 6.0, "altitude" to 500.0),
      // Duplicate point (0 m away) must be dropped.
      mapOf("latitude" to 45.0, "longitude" to 6.0, "altitude" to 500.0),
      // Non-finite coordinates must be dropped.
      mapOf("latitude" to Double.NaN, "longitude" to 6.01, "altitude" to 510.0),
      mapOf("latitude" to 45.001, "longitude" to Double.POSITIVE_INFINITY, "altitude" to 510.0),
      // Missing / non-finite altitude falls back to 0.0.
      mapOf("latitude" to 45.001, "longitude" to 6.0, "altitude" to Double.NaN),
      // Valid distant point.
      mapOf("latitude" to 45.002, "longitude" to 6.0, "altitude" to 550.0)
    )

    val parsed = FlyoverMath.parseTrackPoints(raw)
    assertEquals(3, parsed.size)
    assertEquals(500.0, parsed[0].altitude, 1e-6)
    assertEquals(0.0, parsed[1].altitude, 1e-6)
    assertEquals(550.0, parsed[2].altitude, 1e-6)
  }

  @Test
  fun sanitizePolylineVertices_dropsZeroLengthAndSubMeterSegments() {
    val raw = listOf(
      TrackPoint(45.0, 6.0, 0.0),
      // ~0.11 m north — must be dropped to avoid Maps3DDynamite bad_optional_access.
      TrackPoint(45.000001, 6.0, 0.0),
      // Non-finite point — must be dropped.
      TrackPoint(Double.NaN, 6.0, 0.0),
      // ~111 m north — must be kept.
      TrackPoint(45.001, 6.0, 0.0)
    )

    val sanitized = FlyoverMath.sanitizePolylineVertices(
      rawPath = raw,
      latOf = { it.latitude },
      lonOf = { it.longitude },
      altOf = { it.altitude }
    )
    assertEquals(2, sanitized.size)
    assertEquals(45.0, sanitized[0].latitude, 1e-9)
    assertEquals(45.001, sanitized[1].latitude, 1e-9)
  }

  @Test
  fun sanitizePolylineVertices_returnsEmptyWhenFewerThanTwoDistinctVertices() {
    val collapsed = listOf(
      TrackPoint(45.0, 6.0, 0.0),
      TrackPoint(45.0, 6.0, 0.0),
      TrackPoint(45.0000001, 6.0, 0.0)
    )

    val sanitized = FlyoverMath.sanitizePolylineVertices(
      rawPath = collapsed,
      latOf = { it.latitude },
      lonOf = { it.longitude },
      altOf = { it.altitude }
    )
    assertTrue(sanitized.isEmpty())
  }

  @Test
  fun detectUsableAltitude_validatesCoverageAndPlausibleSpan() {
    val valid = listOf(
      TrackPoint(45.0, 6.0, 200.0),
      TrackPoint(45.001, 6.0, 250.0),
      TrackPoint(45.002, 6.0, 300.0)
    )
    assertTrue(FlyoverMath.detectUsableAltitude(valid))

    val allZero = listOf(
      TrackPoint(45.0, 6.0, 0.0),
      TrackPoint(45.001, 6.0, 0.0),
      TrackPoint(45.002, 6.0, 0.0)
    )
    assertFalse(FlyoverMath.detectUsableAltitude(allZero))

    val implausibleSpike = listOf(
      TrackPoint(45.0, 6.0, 200.0),
      TrackPoint(45.001, 6.0, 7000.0),
      TrackPoint(45.002, 6.0, 210.0)
    )
    assertFalse(FlyoverMath.detectUsableAltitude(implausibleSpike))
  }

  @Test
  fun findSummitSourceIndex_enforcesProminenceAndSeparation() {
    val climb = listOf(
      TrackPoint(45.000, 6.0, 500.0),
      TrackPoint(45.002, 6.0, 580.0), // +80 m gain, >200 m from start & finish
      TrackPoint(45.004, 6.0, 510.0)
    )
    assertEquals(1, FlyoverMath.findSummitSourceIndex(climb))

    val flat = listOf(
      TrackPoint(45.000, 6.0, 500.0),
      TrackPoint(45.002, 6.0, 515.0), // only +15 m (< 30 m prominence)
      TrackPoint(45.004, 6.0, 500.0)
    )
    assertEquals(-1, FlyoverMath.findSummitSourceIndex(flat))

    val tooCloseToStart = listOf(
      TrackPoint(45.0000, 6.0, 500.0),
      TrackPoint(45.0002, 6.0, 600.0), // ~22 m from start (< 100 m separation)
      TrackPoint(45.0040, 6.0, 500.0)
    )
    assertEquals(-1, FlyoverMath.findSummitSourceIndex(tooCloseToStart))
  }

  @Test
  fun bearingAndAngleWrapping_handleNorthCrossingCorrectly() {
    val origin = TrackPoint(45.0, 6.0, 0.0)
    val north = TrackPoint(45.01, 6.0, 0.0)
    val east = TrackPoint(45.0, 6.01, 0.0)
    val south = TrackPoint(44.99, 6.0, 0.0)

    assertEquals(0.0, FlyoverMath.computeBearing(origin, north), 0.5)
    assertEquals(90.0, FlyoverMath.computeBearing(origin, east), 0.5)
    assertEquals(180.0, FlyoverMath.computeBearing(origin, south), 0.5)

    assertEquals(350.0, FlyoverMath.normalizeBearing(-10.0), 1e-6)
    assertEquals(10.0, FlyoverMath.normalizeBearing(370.0), 1e-6)

    // Crossing 0° clockwise (355° -> 5°) should be +10°, not -350°.
    assertEquals(10.0, FlyoverMath.shortestSignedAngularDelta(355.0, 5.0), 1e-6)
    // Crossing 0° counter-clockwise (5° -> 355°) should be -10°, not +350°.
    assertEquals(-10.0, FlyoverMath.shortestSignedAngularDelta(5.0, 355.0), 1e-6)
  }

  @Test
  fun haversineMeters_matchesOneDegreeLatitude() {
    val dist = FlyoverMath.haversineMeters(45.0, 6.0, 46.0, 6.0)
    // 1 degree of latitude is ~111.195 km on a 6,371 km sphere.
    assertEquals(111_194.9, dist, 50.0)
  }

  @Test
  fun cameraPanOffset_isPreservedRelativeToTheRouteAcrossLatitudeAndAntimeridian() {
    val routeAnchor = TrackPoint(45.0, 179.99, 500.0)
    val cameraCenter = TrackPoint(45.001, -179.988, 500.0)
    val panOffset = FlyoverMath.computeCameraPanOffset(
      routeAnchor,
      cameraCenter.latitude,
      cameraCenter.longitude
    )
    val nextRoutePoint = TrackPoint(46.0, 12.0, 700.0)
    val pannedNextPoint = FlyoverMath.applyCameraPanOffset(nextRoutePoint, panOffset)
    val restoredOffset = FlyoverMath.computeCameraPanOffset(
      nextRoutePoint,
      pannedNextPoint.latitude,
      pannedNextPoint.longitude
    )

    assertTrue(panOffset.eastMeters > 0.0)
    assertTrue(panOffset.northMeters > 0.0)
    assertEquals(panOffset.eastMeters, restoredOffset.eastMeters, 0.01)
    assertEquals(panOffset.northMeters, restoredOffset.northMeters, 0.01)
    assertEquals(nextRoutePoint.altitude, pannedNextPoint.altitude, 1e-6)
  }

  @Test
  fun cameraPanOffset_zeroPanLeavesRoutePointUnchanged() {
    val routePoint = TrackPoint(45.0, 6.0, 500.0)
    val result = FlyoverMath.applyCameraPanOffset(
      routePoint,
      FlyoverMath.ZERO_CAMERA_PAN_OFFSET
    )

    assertEquals(routePoint, result)
  }
}
