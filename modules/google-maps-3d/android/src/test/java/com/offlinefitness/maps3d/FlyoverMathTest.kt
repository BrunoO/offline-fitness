package com.offlinefitness.maps3d

import kotlin.math.abs
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FlyoverMathTest {

  @Test
  fun parseTrackData_matchesPointParseDistancesAndSanitizeIndices() {
    val raw = listOf(
      mapOf("latitude" to 45.0, "longitude" to 6.0, "altitude" to 500.0),
      // Duplicate dropped by parse dedup.
      mapOf("latitude" to 45.0, "longitude" to 6.0, "altitude" to 500.0),
      // ~0.67 m north: kept by the 0.5 m parse rule but dropped by the 1 m polyline rule.
      mapOf("latitude" to 45.000006, "longitude" to 6.0, "altitude" to 510.0),
      // ~1.34 m north of the original: kept by both rules.
      mapOf("latitude" to 45.000012, "longitude" to 6.0, "altitude" to 540.0),
      // Non-finite coordinate dropped.
      mapOf("latitude" to Double.NaN, "longitude" to 6.0, "altitude" to 600.0),
      // Distant point kept.
      mapOf("latitude" to 45.001, "longitude" to 6.0, "altitude" to 560.0)
    )

    val parsed = FlyoverMath.parseTrackData(raw)
    val points = FlyoverMath.parseTrackPoints(raw)
    assertEquals(points, parsed.points)
    assertEquals(points.size, parsed.cumulativeDistances.size)
    assertEquals(0.0, parsed.cumulativeDistances[0], 0.0)

    var cumulative = 0.0
    for (i in 1 until points.size) {
      cumulative += FlyoverMath.haversineMeters(points[i - 1], points[i])
      assertEquals(cumulative, parsed.cumulativeDistances[i], 1e-9)
    }

    val expectedSanitized = FlyoverMath.sanitizePolylineVertices(
      rawPath = points.map { TrackPoint(it.latitude, it.longitude, 0.0) },
      latOf = { it.latitude },
      lonOf = { it.longitude },
      altOf = { it.altitude }
    )
    assertEquals(expectedSanitized.size, parsed.sanitizedIndices.size)
    for (j in parsed.sanitizedIndices.indices) {
      val idx = parsed.sanitizedIndices[j]
      assertEquals(expectedSanitized[j].latitude, points[idx].latitude, 0.0)
      assertEquals(expectedSanitized[j].longitude, points[idx].longitude, 0.0)
    }
    assertEquals(FlyoverMath.detectUsableAltitude(points), parsed.hasUsableAltitude)
    assertEquals(FlyoverMath.findSummitSourceIndex(points), parsed.summitSourceIndex)
  }

  @Test
  fun sanitizeTrackIndices_requiresAtLeastTwoVerticesOneMeterApart() {
    val closeOnly = listOf(
      TrackPoint(45.0, 6.0, 0.0),
      TrackPoint(45.000006, 6.0, 0.0) // ~0.67 m apart
    )
    assertTrue(FlyoverMath.sanitizeTrackIndices(closeOnly).isEmpty())
    assertTrue(FlyoverMath.sanitizeTrackIndices(emptyList()).isEmpty())
    assertTrue(FlyoverMath.sanitizeTrackIndices(listOf(TrackPoint(45.0, 6.0, 0.0))).isEmpty())
  }

  @Test
  fun parseTrackData_handlesEmptyInput() {
    val parsed = FlyoverMath.parseTrackData(emptyList())
    assertTrue(parsed.points.isEmpty())
    assertTrue(parsed.cumulativeDistances.isEmpty())
    assertTrue(parsed.sanitizedIndices.isEmpty())
    assertFalse(parsed.hasUsableAltitude)
    assertEquals(-1, parsed.summitSourceIndex)
  }

  @Test
  fun parseTrackPoints_rejectsOutOfRangeCoordinates() {
    val raw = listOf(
      mapOf("latitude" to 45.0, "longitude" to 6.0, "altitude" to 500.0),
      mapOf("latitude" to 91.0, "longitude" to 6.0, "altitude" to 500.0),
      mapOf("latitude" to 45.0, "longitude" to -181.0, "altitude" to 500.0),
      mapOf("latitude" to 45.001, "longitude" to 6.0, "altitude" to 510.0)
    )

    val parsed = FlyoverMath.parseTrackPoints(raw)
    assertEquals(2, parsed.size)
    assertEquals(45.0, parsed[0].latitude, 1e-9)
    assertEquals(45.001, parsed[1].latitude, 1e-9)
  }

  @Test
  fun interpolateLongitude_usesShortestPathAcrossAntimeridian() {
    val midpoint = FlyoverMath.interpolateLongitude(179.999, -179.999, 0.5)
    assertTrue("Expected near +-180, got $midpoint", abs(abs(midpoint) - 180.0) < 0.01)

    val quarter = FlyoverMath.interpolateLongitude(179.999, -179.999, 0.25)
    assertTrue("Expected east of 179.999, got $quarter", quarter > 179.999)

    assertEquals(5.005, FlyoverMath.interpolateLongitude(5.0, 5.01, 0.5), 1e-9)
    assertEquals(-180.0, FlyoverMath.normalizeLongitude(180.0), 1e-9)
  }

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
  fun computeDioramaFraming_centersOnBoundingBoxAndFitsDiagonal() {
    assertEquals(null, FlyoverMath.computeDioramaFraming(emptyList()))
    assertEquals(
      null,
      FlyoverMath.computeDioramaFraming(listOf(TrackPoint(45.0, 6.0, 100.0)))
    )

    val framing = FlyoverMath.computeDioramaFraming(
      listOf(
        TrackPoint(45.0, 6.0, 100.0),
        TrackPoint(45.01, 6.01, 200.0)
      )
    )!!
    assertEquals(45.005, framing.centerLatitude, 1e-9)
    assertEquals(6.005, framing.centerLongitude, 1e-9)
    assertEquals(150.0, framing.centerAltitudeMeters, 1e-9)
    assertEquals(90.0, framing.baseHeadingDegrees, 0.0)
    val northMeters = 0.01 * 111_320.0
    val eastMeters = 0.01 * 111_320.0 * kotlin.math.cos(Math.toRadians(45.005))
    val expectedRange = kotlin.math.sqrt(
      eastMeters * eastMeters + northMeters * northMeters
    ) * 2.2
    assertEquals(expectedRange, framing.rangeMeters, 1e-6)
  }

  @Test
  fun computeDioramaFraming_handlesAntimeridianAndMinimumRange() {
    val framing = FlyoverMath.computeDioramaFraming(
      listOf(
        TrackPoint(45.0, 179.999, 100.0),
        TrackPoint(45.0005, -179.999, 120.0)
      )
    )!!
    assertTrue(kotlin.math.abs(kotlin.math.abs(framing.centerLongitude) - 180.0) < 1e-9)
    assertEquals(0.0, framing.baseHeadingDegrees, 0.0)
    assertEquals(900.0, framing.rangeMeters, 1e-9)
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

  @Test
  fun curvatureFactor_distinguishesStraightGentleAndHairpinTurns() {
    val start = TrackPoint(45.000, 6.000, 500.0)
    val mid = TrackPoint(45.002, 6.000, 500.0) // ~222 m north
    val straightAhead = TrackPoint(45.004, 6.000, 500.0)
    val rightAngleEast = TrackPoint(45.002, 6.003, 500.0) // ~235 m east (90 deg turn)
    val hairpinSouth = TrackPoint(45.000, 6.0005, 500.0) // ~180 deg reversal

    assertEquals(0.0, FlyoverMath.computeCurvatureFactor(start, mid, straightAhead), 1e-6)
    val rightAngleFactor = FlyoverMath.computeCurvatureFactor(start, mid, rightAngleEast)
    assertTrue("Expected strong curvature on 90° bend, got $rightAngleFactor", rightAngleFactor > 0.8)
    assertEquals(1.0, FlyoverMath.computeCurvatureFactor(start, mid, hairpinSouth), 1e-6)
  }

  @Test
  fun terrainAndCurvatureTargets_pitchesSteeperOnDescentAndHugsCorridorInTurns() {
    val flat = FlyoverMath.computeTerrainAndCurvatureTargets(
      baseTiltDegrees = 65.0,
      baseRangeMeters = 800.0,
      grade = 0.0,
      curvatureFactor = 0.0,
      minTiltDegrees = 0.0,
      maxTiltDegrees = 85.0,
      minRangeMeters = 50.0,
      maxRangeMeters = 20_000.0
    )
    assertEquals(65.0, flat.tiltDegrees, 1e-6)
    assertEquals(800.0, flat.rangeMeters, 1e-6)
    assertEquals(FlyoverMath.BASE_HEADING_SMOOTHING_TAU_SEC, flat.headingTauSeconds, 1e-6)

    // Steep descent (-10%) must pitch steeper (lower tilt), never flatter into the ridge behind.
    val descent = FlyoverMath.computeTerrainAndCurvatureTargets(
      baseTiltDegrees = 65.0,
      baseRangeMeters = 800.0,
      grade = -0.10,
      curvatureFactor = 0.0,
      minTiltDegrees = 0.0,
      maxTiltDegrees = 85.0,
      minRangeMeters = 50.0,
      maxRangeMeters = 20_000.0
    )
    assertEquals(55.0, descent.tiltDegrees, 1e-6)
    assertTrue(descent.rangeMeters < 800.0)

    // Tight turn (curvature = 1.0) pulls range in, pitches steeper, and speeds up heading tracking.
    val hairpin = FlyoverMath.computeTerrainAndCurvatureTargets(
      baseTiltDegrees = 65.0,
      baseRangeMeters = 800.0,
      grade = 0.0,
      curvatureFactor = 1.0,
      minTiltDegrees = 0.0,
      maxTiltDegrees = 85.0,
      minRangeMeters = 50.0,
      maxRangeMeters = 20_000.0
    )
    assertEquals(51.0, hairpin.tiltDegrees, 1e-6)
    assertEquals(624.0, hairpin.rangeMeters, 1e-6)
    assertEquals(FlyoverMath.MIN_CURVATURE_HEADING_TAU_SEC, hairpin.headingTauSeconds, 1e-6)

    // Helicopter baseline (35°) already clears ridges and should not reduce tilt further.
    val heliDescent = FlyoverMath.computeTerrainAndCurvatureTargets(
      baseTiltDegrees = 35.0,
      baseRangeMeters = 1600.0,
      grade = -0.10,
      curvatureFactor = 1.0,
      minTiltDegrees = 0.0,
      maxTiltDegrees = 85.0,
      minRangeMeters = 50.0,
      maxRangeMeters = 20_000.0
    )
    assertEquals(35.0, heliDescent.tiltDegrees, 1e-6)
  }

  @Test
  fun sightlineClearanceTilt_risesOverBehindRidgeAndIgnoresFlatOrOffAxisPoints() {
    // Track runs due north (heading = 0°); camera eye sits due south (backBearing = 180°).
    // Point 0 is a high ridge ~333 m south of point 3.
    val ridgeTrack = listOf(
      TrackPoint(45.000, 6.0, 2000.0), // ~333 m south of target, +270 m higher
      TrackPoint(45.001, 6.0, 1900.0),
      TrackPoint(45.002, 6.0, 1800.0),
      TrackPoint(45.003, 6.0, 1730.0)  // current target
    )
    val distances = DoubleArray(ridgeTrack.size)
    for (i in 1 until ridgeTrack.size) {
      distances[i] = distances[i - 1] + FlyoverMath.haversineMeters(ridgeTrack[i - 1], ridgeTrack[i])
    }

    val clearedTilt = FlyoverMath.computeSightlineClearanceTilt(
      track = ridgeTrack,
      trackDistances = distances,
      currentSegmentIndex = ridgeTrack.lastIndex,
      currentDistanceMeters = distances.last(),
      targetPoint = ridgeTrack.last(),
      targetAltitudeMeters = 1740.0,
      headingDegrees = 0.0,
      proposedTiltDegrees = 65.0,
      rangeMeters = 800.0
    )
    assertTrue("Expected tilt to pitch steeper (< 50°) to clear ridge, got $clearedTilt", clearedTilt < 50.0)
    assertTrue(clearedTilt >= FlyoverMath.MIN_REACTIVE_TILT_DEGREES)

    // Flat track must not alter proposed tilt.
    val flatTrack = ridgeTrack.map { it.copy(altitude = 500.0) }
    val flatTilt = FlyoverMath.computeSightlineClearanceTilt(
      track = flatTrack,
      trackDistances = distances,
      currentSegmentIndex = flatTrack.lastIndex,
      currentDistanceMeters = distances.last(),
      targetPoint = flatTrack.last(),
      targetAltitudeMeters = 510.0,
      headingDegrees = 0.0,
      proposedTiltDegrees = 65.0,
      rangeMeters = 800.0
    )
    assertEquals(65.0, flatTilt, 1e-6)

    // Looking south (heading = 180°): the ridge is ahead of the target, not behind the camera.
    val lookingBackTilt = FlyoverMath.computeSightlineClearanceTilt(
      track = ridgeTrack,
      trackDistances = distances,
      currentSegmentIndex = ridgeTrack.lastIndex,
      currentDistanceMeters = distances.last(),
      targetPoint = ridgeTrack.last(),
      targetAltitudeMeters = 1740.0,
      headingDegrees = 180.0,
      proposedTiltDegrees = 65.0,
      rangeMeters = 800.0
    )
    assertEquals(65.0, lookingBackTilt, 1e-6)

    // Primitive-coordinate overload (allocation-free frame path) must match exactly.
    val primitiveTilt = FlyoverMath.computeSightlineClearanceTilt(
      track = ridgeTrack,
      trackDistances = distances,
      currentSegmentIndex = ridgeTrack.lastIndex,
      currentDistanceMeters = distances.last(),
      targetLatitude = ridgeTrack.last().latitude,
      targetLongitude = ridgeTrack.last().longitude,
      targetAltitudeMeters = 1740.0,
      headingDegrees = 0.0,
      proposedTiltDegrees = 65.0,
      rangeMeters = 800.0
    )
    assertEquals(clearedTilt, primitiveTilt, 1e-12)
  }

  @Test
  fun sampleTrackInto_interpolatesAndHandlesBoundariesAndAntimeridian() {
    val p0 = TrackPoint(45.0, 179.999, 100.0)
    val p1 = TrackPoint(45.0, -179.999, 120.0)
    val total = FlyoverMath.haversineMeters(p0, p1)
    val points = listOf(p0, p1)
    val distances = doubleArrayOf(0.0, total)
    val out = TrackSample()

    FlyoverMath.sampleTrackInto(points, distances, total, 0.0, out)
    assertEquals(45.0, out.latitude, 1e-9)
    assertEquals(179.999, out.longitude, 1e-9)
    assertEquals(100.0, out.altitude, 1e-9)
    assertEquals(0, out.segmentIndex)

    FlyoverMath.sampleTrackInto(points, distances, total, total, out)
    assertEquals(-179.999, out.longitude, 1e-9)
    assertEquals(120.0, out.altitude, 1e-9)
    assertEquals(0, out.segmentIndex)

    FlyoverMath.sampleTrackInto(points, distances, total, total * 0.5, out)
    assertEquals(45.0, out.latitude, 1e-9)
    assertTrue(
      "Expected midpoint near antimeridian, got ${out.longitude}",
      kotlin.math.abs(kotlin.math.abs(out.longitude) - 180.0) < 0.01
    )
    assertEquals(110.0, out.altitude, 1e-9)

    // Multi-segment search: end clamps to last segment index, midpoint interpolates.
    val mid = TrackPoint(0.0, 0.005, 50.0)
    val end = TrackPoint(0.0, 0.01, 100.0)
    val line = listOf(TrackPoint(0.0, 0.0, 0.0), mid, end)
    val seg1 = FlyoverMath.haversineMeters(line[0], mid)
    val seg2 = FlyoverMath.haversineMeters(mid, end)
    val lineDistances = doubleArrayOf(0.0, seg1, seg1 + seg2)
    FlyoverMath.sampleTrackInto(line, lineDistances, seg1 + seg2, seg1 + seg2, out)
    assertEquals(1, out.segmentIndex)
    assertEquals(100.0, out.altitude, 1e-9)
    FlyoverMath.sampleTrackInto(line, lineDistances, seg1 + seg2, seg1 + seg2 * 0.5, out)
    assertEquals(1, out.segmentIndex)
    assertEquals(75.0, out.altitude, 1e-9)

    // Degenerate/empty tracks fall back to first point / zeroed sample.
    FlyoverMath.sampleTrackInto(listOf(TrackPoint(1.0, 2.0, 3.0)), doubleArrayOf(0.0), 0.0, 50.0, out)
    assertEquals(1.0, out.latitude, 0.0)
    assertEquals(0, out.segmentIndex)
    FlyoverMath.sampleTrackInto(emptyList(), DoubleArray(0), 0.0, 0.0, out)
    assertEquals(0.0, out.latitude, 0.0)
    assertEquals(0, out.segmentIndex)
  }

  @Test
  fun buildSanitizedPrefixCounts_matchesKeptVertexPositions() {
    val counts = FlyoverMath.buildSanitizedPrefixCounts(7, intArrayOf(0, 2, 5))
    assertArrayEquals(intArrayOf(1, 1, 2, 2, 2, 3, 3), counts)
    assertArrayEquals(
      intArrayOf(0, 0, 0),
      FlyoverMath.buildSanitizedPrefixCounts(3, IntArray(0))
    )
    assertArrayEquals(IntArray(0), FlyoverMath.buildSanitizedPrefixCounts(0, IntArray(0)))
  }

  @Test
  fun primitiveOverloads_matchTrackPointReferenceMath() {
    val start = TrackPoint(45.0, 6.0, 0.0)
    val mid = TrackPoint(45.002, 6.0, 0.0)
    val east = TrackPoint(45.002, 6.003, 0.0)

    assertEquals(
      FlyoverMath.computeBearing(start, east),
      FlyoverMath.computeBearing(start.latitude, start.longitude, east.latitude, east.longitude),
      1e-12
    )
    assertEquals(
      FlyoverMath.computeCurvatureFactor(start, mid, east),
      FlyoverMath.computeCurvatureFactor(
        start.latitude,
        start.longitude,
        mid.latitude,
        mid.longitude,
        east.latitude,
        east.longitude
      ),
      1e-12
    )

    val pan = FlyoverMath.CameraPanOffset(eastMeters = 120.0, northMeters = 80.0)
    val out = DoubleArray(2)
    FlyoverMath.applyCameraPanOffset(45.01, 6.02, pan, out)
    val reference = FlyoverMath.applyCameraPanOffset(TrackPoint(45.01, 6.02, 15.0), pan)
    assertEquals(reference.latitude, out[0], 1e-12)
    assertEquals(reference.longitude, out[1], 1e-12)

    FlyoverMath.applyCameraPanOffset(45.01, 6.02, FlyoverMath.CameraPanOffset(Double.NaN, 0.0), out)
    assertEquals(45.01, out[0], 0.0)
    assertEquals(6.02, out[1], 0.0)

    val scratch = MutableCameraReactiveTargets()
    FlyoverMath.computeTerrainAndCurvatureTargets(
      baseTiltDegrees = 65.0,
      baseRangeMeters = 800.0,
      grade = -0.1,
      curvatureFactor = 0.4,
      minTiltDegrees = 0.0,
      maxTiltDegrees = 85.0,
      minRangeMeters = 50.0,
      maxRangeMeters = 20_000.0,
      out = scratch
    )
    val targets = FlyoverMath.computeTerrainAndCurvatureTargets(
      baseTiltDegrees = 65.0,
      baseRangeMeters = 800.0,
      grade = -0.1,
      curvatureFactor = 0.4,
      minTiltDegrees = 0.0,
      maxTiltDegrees = 85.0,
      minRangeMeters = 50.0,
      maxRangeMeters = 20_000.0
    )
    assertEquals(targets.tiltDegrees, scratch.tiltDegrees, 1e-12)
    assertEquals(targets.rangeMeters, scratch.rangeMeters, 1e-12)
    assertEquals(targets.headingTauSeconds, scratch.headingTauSeconds, 1e-12)
  }
}
