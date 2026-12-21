package com.offlinefitness.maps3d

import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Prepared track data produced off the UI thread: deduplicated points, cumulative
 * distances, the greedy-sanitized polyline vertex indices, and altitude/summit flags.
 */
internal class ParsedTrack(
  val points: List<TrackPoint>,
  val cumulativeDistances: DoubleArray,
  val sanitizedIndices: IntArray,
  val hasUsableAltitude: Boolean,
  val summitSourceIndex: Int
)

/** Reusable destination for track sampling so the frame loop avoids per-sample allocations. */
internal class TrackSample {
  var latitude: Double = 0.0
  var longitude: Double = 0.0
  var altitude: Double = 0.0
  var segmentIndex: Int = 0

  fun setPoint(point: TrackPoint, segmentIndex: Int) {
    latitude = point.latitude
    longitude = point.longitude
    altitude = point.altitude
    this.segmentIndex = segmentIndex
  }
}

/** Reusable destination for terrain/curvature camera targets (mirrors CameraReactiveTargets). */
internal class MutableCameraReactiveTargets(
  var tiltDegrees: Double = 0.0,
  var rangeMeters: Double = 0.0,
  var headingTauSeconds: Double = 0.0
)

/**
 * Pure JVM geometry, sanitization, and kinematic helpers for the 3D flyover.
 * Kept free of Android/Play Services imports so every crash-critical invariant
 * (vertex deduplication, altitude plausibility, bearing wrap-around, summit detection)
 * can be unit-tested directly on the JVM.
 */
internal object FlyoverMath {
  const val EARTH_RADIUS_METERS = 6_371_000.0
  const val MIN_TRACK_POINT_SPACING_METERS = 0.5
  const val MIN_POLYLINE_VERTEX_SPACING_METERS = 1.0
  const val MAX_PLAUSIBLE_ALTITUDE_SPAN_METERS = 6_000.0
  const val MIN_SUMMIT_PROMINENCE_METERS = 30.0
  const val MIN_SUMMIT_SEPARATION_METERS = 100.0

  data class CameraPanOffset(
    val eastMeters: Double,
    val northMeters: Double
  )

  val ZERO_CAMERA_PAN_OFFSET = CameraPanOffset(eastMeters = 0.0, northMeters = 0.0)

  /** Whole-route framing for the 3D Diorama overview camera. */
  data class DioramaFraming(
    val centerLatitude: Double,
    val centerLongitude: Double,
    val centerAltitudeMeters: Double,
    val rangeMeters: Double,
    val baseHeadingDegrees: Double
  )

  private const val METERS_PER_DEGREE_LATITUDE = 111_320.0
  private const val DIORAMA_RANGE_FACTOR = 2.2
  private const val DIORAMA_MIN_RANGE_METERS = 900.0
  private const val DIORAMA_MAX_RANGE_METERS = 5_000_000.0

  /**
   * Frames the full track as a high-angle 3D overview: bounding-box midpoint,
   * midpoint altitude, a conservative range derived from the projected diagonal
   * and an initial heading that lays the route's long axis across the screen.
   */
  fun computeDioramaFraming(points: List<TrackPoint>): DioramaFraming? {
    if (points.size < 2) return null
    val reference = points.first()
    if (!reference.latitude.isFinite() || !reference.longitude.isFinite()) return null

    var minLatitude = reference.latitude
    var maxLatitude = reference.latitude
    var minLongitudeDelta = 0.0
    var maxLongitudeDelta = 0.0
    var minAltitude = Double.POSITIVE_INFINITY
    var maxAltitude = Double.NEGATIVE_INFINITY
    var hasAltitude = false

    for (point in points) {
      if (!point.latitude.isFinite() || !point.longitude.isFinite()) continue
      minLatitude = min(minLatitude, point.latitude)
      maxLatitude = max(maxLatitude, point.latitude)
      val longitudeDelta = shortestSignedAngularDelta(reference.longitude, point.longitude)
      minLongitudeDelta = min(minLongitudeDelta, longitudeDelta)
      maxLongitudeDelta = max(maxLongitudeDelta, longitudeDelta)
      if (point.altitude.isFinite()) {
        minAltitude = min(minAltitude, point.altitude)
        maxAltitude = max(maxAltitude, point.altitude)
        hasAltitude = true
      }
    }

    val centerLatitude = (minLatitude + maxLatitude) / 2.0
    val centerLongitude = normalizeLongitude(
      reference.longitude + (minLongitudeDelta + maxLongitudeDelta) / 2.0
    )
    val northMeters = (maxLatitude - minLatitude) * METERS_PER_DEGREE_LATITUDE
    val eastMeters = (maxLongitudeDelta - minLongitudeDelta) *
      METERS_PER_DEGREE_LATITUDE *
      kotlin.math.abs(cos(Math.toRadians(centerLatitude)))
    val diagonal = sqrt(eastMeters * eastMeters + northMeters * northMeters)
    val rangeMeters = (diagonal * DIORAMA_RANGE_FACTOR)
      .coerceIn(DIORAMA_MIN_RANGE_METERS, DIORAMA_MAX_RANGE_METERS)
    val baseHeadingDegrees = if (eastMeters >= northMeters) 0.0 else 90.0

    return DioramaFraming(
      centerLatitude = centerLatitude,
      centerLongitude = centerLongitude,
      centerAltitudeMeters = if (hasAltitude) (minAltitude + maxAltitude) / 2.0 else 0.0,
      rangeMeters = rangeMeters,
      baseHeadingDegrees = baseHeadingDegrees
    )
  }

  fun haversineMeters(lat1Deg: Double, lon1Deg: Double, lat2Deg: Double, lon2Deg: Double): Double {
    val lat1 = Math.toRadians(lat1Deg)
    val lat2 = Math.toRadians(lat2Deg)
    val dLat = lat2 - lat1
    val dLon = Math.toRadians(lon2Deg - lon1Deg)
    val sinHalfLat = sin(dLat / 2.0)
    val sinHalfLon = sin(dLon / 2.0)
    val h = sinHalfLat * sinHalfLat + cos(lat1) * cos(lat2) * sinHalfLon * sinHalfLon
    val c = 2.0 * atan2(sqrt(h), sqrt(max(0.0, 1.0 - h)))
    return EARTH_RADIUS_METERS * c
  }

  fun haversineMeters(a: TrackPoint, b: TrackPoint): Double {
    return haversineMeters(a.latitude, a.longitude, b.latitude, b.longitude)
  }

  fun parseTrackPoints(rawCoordinates: List<Map<String, Any?>>): List<TrackPoint> {
    return parseTrackPointsAndDistances(rawCoordinates).first
  }

  /**
   * Single-pass parse producing the deduplicated points, cumulative distances, sanitized
   * polyline indices, and altitude/summit flags. Intended to run on a background thread so
   * the UI thread only installs the finished result.
   */
  fun parseTrackData(rawCoordinates: List<Map<String, Any?>>): ParsedTrack {
    val (points, distances) = parseTrackPointsAndDistances(rawCoordinates)
    return ParsedTrack(
      points = points,
      cumulativeDistances = distances,
      sanitizedIndices = sanitizeTrackIndices(points),
      hasUsableAltitude = detectUsableAltitude(points),
      summitSourceIndex = findSummitSourceIndex(points)
    )
  }

  private fun parseTrackPointsAndDistances(
    rawCoordinates: List<Map<String, Any?>>
  ): Pair<List<TrackPoint>, DoubleArray> {
    val points = ArrayList<TrackPoint>(rawCoordinates.size)
    val distanceBuffer = DoubleArray(rawCoordinates.size)
    var count = 0
    var cumulativeMeters = 0.0
    var lastKept: TrackPoint? = null
    for (entry in rawCoordinates) {
      val lat = (entry["latitude"] as? Number)?.toDouble() ?: continue
      val lon = (entry["longitude"] as? Number)?.toDouble() ?: continue
      if (!lat.isFinite() || !lon.isFinite()) continue
      // Reject out-of-range coordinates before they reach the Maps SDK constructor.
      if (lat < -90.0 || lat > 90.0 || lon < -180.0 || lon > 180.0) continue
      val alt = (entry["altitude"] as? Number)?.toDouble()?.takeIf { it.isFinite() } ?: 0.0
      val point = TrackPoint(latitude = lat, longitude = lon, altitude = alt)
      val prev = lastKept
      if (prev == null) {
        points.add(point)
        distanceBuffer[count++] = 0.0
        lastKept = point
      } else {
        val step = haversineMeters(prev, point)
        if (step >= MIN_TRACK_POINT_SPACING_METERS) {
          cumulativeMeters += step
          points.add(point)
          distanceBuffer[count++] = cumulativeMeters
          lastKept = point
        }
      }
    }
    return points to distanceBuffer.copyOf(count)
  }

  /**
   * For each source point index, how many sanitized polyline vertices are kept at or
   * before that index. Used to slice a pre-sanitized prefix without re-running the filter.
   */
  fun buildSanitizedPrefixCounts(pointCount: Int, sanitizedIndices: IntArray): IntArray {
    val counts = IntArray(pointCount)
    var nextKept = 0
    var keptCount = 0
    for (i in 0 until pointCount) {
      if (nextKept < sanitizedIndices.size && sanitizedIndices[nextKept] == i) {
        keptCount += 1
        nextKept += 1
      }
      counts[i] = keptCount
    }
    return counts
  }

  /**
   * Greedy keep-first indices of polyline vertices spaced at least
   * [MIN_POLYLINE_VERTEX_SPACING_METERS] apart. Mirrors [sanitizePolylineVertices] applied
   * to the full ground-clamped polyline, so a prefix of these indices equals sanitizing the
   * raw prefix directly.
   */
  fun sanitizeTrackIndices(points: List<TrackPoint>): IntArray {
    if (points.size < 2) return IntArray(0)
    val kept = IntArray(points.size)
    var count = 0
    var lastKept: TrackPoint? = null
    for (i in points.indices) {
      val point = points[i]
      if (!point.latitude.isFinite() || !point.longitude.isFinite()) continue
      val prev = lastKept
      if (prev == null ||
        haversineMeters(prev, point) >= MIN_POLYLINE_VERTEX_SPACING_METERS
      ) {
        kept[count++] = i
        lastKept = point
      }
    }
    return if (count >= 2) kept.copyOf(count) else IntArray(0)
  }

  /**
   * Deduplicates consecutive vertices closer than [MIN_POLYLINE_VERTEX_SPACING_METERS] and drops
   * non-finite entries. Prevents Maps3DDynamite's C++ polyline tessellator from aborting with
   * `std::bad_optional_access` on zero-length segments.
   */
  fun <T> sanitizePolylineVertices(
    rawPath: List<T>,
    latOf: (T) -> Double,
    lonOf: (T) -> Double,
    altOf: (T) -> Double
  ): List<T> {
    if (rawPath.size < 2) return emptyList()
    val result = ArrayList<T>(rawPath.size)
    var lastLat = 0.0
    var lastLon = 0.0
    var hasLast = false
    for (pt in rawPath) {
      val lat = latOf(pt)
      val lon = lonOf(pt)
      val alt = altOf(pt)
      if (!lat.isFinite() || !lon.isFinite() || !alt.isFinite()) continue
      if (!hasLast || haversineMeters(lastLat, lastLon, lat, lon) >= MIN_POLYLINE_VERTEX_SPACING_METERS) {
        result.add(pt)
        lastLat = lat
        lastLon = lon
        hasLast = true
      }
    }
    return if (result.size >= 2) result else emptyList()
  }

  fun detectUsableAltitude(points: List<TrackPoint>): Boolean {
    if (points.size < 2) return false
    var nonZero = 0
    var minAlt = Double.POSITIVE_INFINITY
    var maxAlt = Double.NEGATIVE_INFINITY
    for (p in points) {
      if (p.altitude.isFinite() && p.altitude != 0.0) {
        nonZero++
        minAlt = min(minAlt, p.altitude)
        maxAlt = max(maxAlt, p.altitude)
      }
    }
    return nonZero >= points.size * 0.9 && maxAlt - minAlt < MAX_PLAUSIBLE_ALTITUDE_SPAN_METERS
  }

  fun findSummitSourceIndex(points: List<TrackPoint>): Int {
    if (points.size < 3) return -1
    var maxIndex = -1
    var maxAlt = Double.NEGATIVE_INFINITY
    for (i in 1 until points.lastIndex) {
      val alt = points[i].altitude
      if (alt.isFinite() && alt > maxAlt) {
        maxAlt = alt
        maxIndex = i
      }
    }
    if (maxIndex == -1) return -1
    val startAlt = points.first().altitude
    val gainAboveStart = maxAlt - startAlt
    if (gainAboveStart < MIN_SUMMIT_PROMINENCE_METERS) return -1
    val distFromStart = haversineMeters(points.first(), points[maxIndex])
    val distFromFinish = haversineMeters(points.last(), points[maxIndex])
    if (distFromStart < MIN_SUMMIT_SEPARATION_METERS || distFromFinish < MIN_SUMMIT_SEPARATION_METERS) {
      return -1
    }
    return maxIndex
  }

  fun computeBearing(from: TrackPoint, to: TrackPoint): Double {
    return computeBearing(from.latitude, from.longitude, to.latitude, to.longitude)
  }

  fun computeBearing(
    fromLatitude: Double,
    fromLongitude: Double,
    toLatitude: Double,
    toLongitude: Double
  ): Double {
    val lat1 = Math.toRadians(fromLatitude)
    val lat2 = Math.toRadians(toLatitude)
    val dLon = Math.toRadians(toLongitude - fromLongitude)
    val y = sin(dLon) * cos(lat2)
    val x = cos(lat1) * sin(lat2) - sin(lat1) * cos(lat2) * cos(dLon)
    return normalizeBearing(Math.toDegrees(atan2(y, x)))
  }

  /**
   * Measures a camera center as an east/north offset from its route anchor.
   * The geodesic representation remains stable across latitude changes and the antimeridian.
   */
  fun computeCameraPanOffset(
    routeAnchor: TrackPoint,
    cameraLatitude: Double,
    cameraLongitude: Double
  ): CameraPanOffset {
    if (!cameraLatitude.isFinite() || !cameraLongitude.isFinite()) {
      return ZERO_CAMERA_PAN_OFFSET
    }

    val cameraCenter = TrackPoint(cameraLatitude, cameraLongitude, routeAnchor.altitude)
    val distanceMeters = haversineMeters(routeAnchor, cameraCenter)
    if (!distanceMeters.isFinite() || distanceMeters <= 0.0) {
      return ZERO_CAMERA_PAN_OFFSET
    }

    val bearingRadians = Math.toRadians(computeBearing(routeAnchor, cameraCenter))
    return CameraPanOffset(
      eastMeters = distanceMeters * sin(bearingRadians),
      northMeters = distanceMeters * cos(bearingRadians)
    )
  }

  /** Applies a route-relative pan offset to a point using a great-circle destination. */
  fun applyCameraPanOffset(point: TrackPoint, panOffset: CameraPanOffset): TrackPoint {
    val out = DoubleArray(2)
    applyCameraPanOffset(point.latitude, point.longitude, panOffset, out)
    return point.copy(latitude = out[0], longitude = out[1])
  }

  /** Allocation-free variant writing [targetLatitude, targetLongitude] into [out]. */
  fun applyCameraPanOffset(
    latitude: Double,
    longitude: Double,
    panOffset: CameraPanOffset,
    out: DoubleArray
  ) {
    if (!panOffset.eastMeters.isFinite() || !panOffset.northMeters.isFinite()) {
      out[0] = latitude
      out[1] = longitude
      return
    }

    val distanceMeters = sqrt(
      panOffset.eastMeters * panOffset.eastMeters +
        panOffset.northMeters * panOffset.northMeters
    )
    if (distanceMeters <= 0.0) {
      out[0] = latitude
      out[1] = longitude
      return
    }

    val angularDistance = distanceMeters / EARTH_RADIUS_METERS
    val bearingRadians = atan2(panOffset.eastMeters, panOffset.northMeters)
    val startLatitude = Math.toRadians(latitude)
    val startLongitude = Math.toRadians(longitude)
    val targetLatitude = asin(
      (
        sin(startLatitude) * cos(angularDistance) +
          cos(startLatitude) * sin(angularDistance) * cos(bearingRadians)
        ).coerceIn(-1.0, 1.0)
    )
    val targetLongitude = startLongitude + atan2(
      sin(bearingRadians) * sin(angularDistance) * cos(startLatitude),
      cos(angularDistance) - sin(startLatitude) * sin(targetLatitude)
    )

    out[0] = Math.toDegrees(targetLatitude)
    out[1] = normalizeBearing(Math.toDegrees(targetLongitude) + 180.0) - 180.0
  }

  fun normalizeBearing(degrees: Double): Double {
    val mod = degrees % 360.0
    return if (mod < 0.0) mod + 360.0 else mod
  }

  fun shortestSignedAngularDelta(fromDeg: Double, toDeg: Double): Double {
    return ((normalizeBearing(toDeg) - normalizeBearing(fromDeg) + 540.0) % 360.0) - 180.0
  }

  /** Wraps a longitude to [-180, 180). */
  fun normalizeLongitude(longitudeDegrees: Double): Double {
    val wrapped = ((longitudeDegrees + 180.0) % 360.0 + 360.0) % 360.0
    return wrapped - 180.0
  }

  /**
   * Interpolates longitude along the shortest way around the globe, so a segment
   * crossing the antimeridian (e.g. 179.999 -> -179.999) does not sweep through 0°.
   */
  fun interpolateLongitude(fromDeg: Double, toDeg: Double, fraction: Double): Double {
    val delta = shortestSignedAngularDelta(0.0, toDeg - fromDeg)
    return normalizeLongitude(fromDeg + delta * fraction)
  }

  data class CameraReactiveTargets(
    val tiltDegrees: Double,
    val rangeMeters: Double,
    val headingTauSeconds: Double
  )

  const val MIN_REACTIVE_TILT_DEGREES = 32.0
  const val HELI_TILT_REFERENCE_DEGREES = 35.0
  const val TILT_ADAPTATION_SPAN_DEGREES = 30.0
  const val CLIMB_GRADE_START = 0.05
  const val CLIMB_GRADE_SPAN = 0.07
  const val CLIMB_RANGE_BOOST_FRACTION = 0.25
  const val CLIMB_TILT_OFFSET_DEGREES = 5.0
  const val DESCENT_GRADE_START = 0.04
  const val DESCENT_GRADE_SPAN = 0.06
  const val DESCENT_RANGE_TUCK_FRACTION = 0.10
  const val DESCENT_TILT_OFFSET_DEGREES = 10.0
  const val CURVATURE_START_DEGREES = 25.0
  const val CURVATURE_SPAN_DEGREES = 70.0
  const val CURVATURE_TILT_OFFSET_DEGREES = 14.0
  const val CURVATURE_RANGE_TUCK_FRACTION = 0.22
  const val BASE_HEADING_SMOOTHING_TAU_SEC = 1.2
  const val MIN_CURVATURE_HEADING_TAU_SEC = 0.55
  const val SIGHTLINE_MIN_DISTANCE_METERS = 25.0
  const val SIGHTLINE_MIN_OBSTRUCTION_HEIGHT_METERS = 15.0
  const val SIGHTLINE_MAX_MARGIN_METERS = 45.0
  const val SIGHTLINE_MARGIN_DISTANCE_RATIO = 0.12
  const val SIGHTLINE_CORRIDOR_MIN_HALF_WIDTH_METERS = 80.0
  const val SIGHTLINE_CORRIDOR_HALF_WIDTH_RATIO = 0.25
  const val SIGHTLINE_SAMPLE_STEP_METERS = 25.0

  /**
   * Samples the track at [distanceMeters] into a reusable [TrackSample], matching the
   * original binary-search + interpolation behavior (including antimeridian handling).
   */
  fun sampleTrackInto(
    points: List<TrackPoint>,
    trackDistances: DoubleArray,
    totalDistance: Double,
    distanceMeters: Double,
    out: TrackSample
  ) {
    if (points.isEmpty()) {
      out.latitude = 0.0
      out.longitude = 0.0
      out.altitude = 0.0
      out.segmentIndex = 0
      return
    }
    val lastIdx = points.lastIndex
    if (lastIdx <= 0 || totalDistance <= 0.0) {
      out.setPoint(points.first(), 0)
      return
    }
    val clamped = distanceMeters.coerceIn(0.0, totalDistance)
    if (clamped >= totalDistance) {
      out.setPoint(points.last(), lastIdx - 1)
      return
    }

    var low = 0
    var high = lastIdx - 1
    while (low < high) {
      val mid = (low + high + 1) ushr 1
      if (trackDistances[mid] <= clamped) {
        low = mid
      } else {
        high = mid - 1
      }
    }

    val segStart = trackDistances[low]
    val segEnd = trackDistances[low + 1]
    val segLen = segEnd - segStart
    val fraction = if (segLen > 1e-6) ((clamped - segStart) / segLen).coerceIn(0.0, 1.0) else 0.0
    val a = points[low]
    val b = points[low + 1]
    out.latitude = a.latitude + (b.latitude - a.latitude) * fraction
    // Take the shortest way around the globe so antimeridian segments do not sweep via 0°.
    out.longitude = interpolateLongitude(a.longitude, b.longitude, fraction)
    out.altitude = a.altitude + (b.altitude - a.altitude) * fraction
    out.segmentIndex = low
  }

  /**
   * Computes a normalized curvature factor in [0, 1] from the angular turn between
   * the incoming segment (behind -> current) and outgoing segment (current -> ahead).
   */
  fun computeCurvatureFactor(
    behindPoint: TrackPoint,
    currentPoint: TrackPoint,
    aheadPoint: TrackPoint
  ): Double {
    return computeCurvatureFactor(
      behindPoint.latitude,
      behindPoint.longitude,
      currentPoint.latitude,
      currentPoint.longitude,
      aheadPoint.latitude,
      aheadPoint.longitude
    )
  }

  fun computeCurvatureFactor(
    behindLatitude: Double,
    behindLongitude: Double,
    currentLatitude: Double,
    currentLongitude: Double,
    aheadLatitude: Double,
    aheadLongitude: Double
  ): Double {
    val distIn = haversineMeters(behindLatitude, behindLongitude, currentLatitude, currentLongitude)
    val distOut = haversineMeters(currentLatitude, currentLongitude, aheadLatitude, aheadLongitude)
    if (distIn < 20.0 || distOut < 20.0) return 0.0
    val bearingIn = computeBearing(behindLatitude, behindLongitude, currentLatitude, currentLongitude)
    val bearingOut = computeBearing(currentLatitude, currentLongitude, aheadLatitude, aheadLongitude)
    val turnDeg = kotlin.math.abs(shortestSignedAngularDelta(bearingIn, bearingOut))
    return ((turnDeg - CURVATURE_START_DEGREES) / CURVATURE_SPAN_DEGREES).coerceIn(0.0, 1.0)
  }

  /**
   * Computes terrain- and curvature-reactive camera targets (tilt, range, heading lag).
   * Unlike the previous descent rule that pitched flatter into the ridge behind the athlete,
   * both steep climbs and steep descents pitch steeper (lower tilt) to preserve sightlines.
   * High-curvature bends also pull range in and speed up heading tracking to hug the corridor.
   */
  fun computeTerrainAndCurvatureTargets(
    baseTiltDegrees: Double,
    baseRangeMeters: Double,
    grade: Double,
    curvatureFactor: Double,
    minTiltDegrees: Double,
    maxTiltDegrees: Double,
    minRangeMeters: Double,
    maxRangeMeters: Double
  ): CameraReactiveTargets {
    val scratch = MutableCameraReactiveTargets()
    computeTerrainAndCurvatureTargets(
      baseTiltDegrees = baseTiltDegrees,
      baseRangeMeters = baseRangeMeters,
      grade = grade,
      curvatureFactor = curvatureFactor,
      minTiltDegrees = minTiltDegrees,
      maxTiltDegrees = maxTiltDegrees,
      minRangeMeters = minRangeMeters,
      maxRangeMeters = maxRangeMeters,
      out = scratch
    )
    return CameraReactiveTargets(
      tiltDegrees = scratch.tiltDegrees,
      rangeMeters = scratch.rangeMeters,
      headingTauSeconds = scratch.headingTauSeconds
    )
  }

  /** Allocation-free variant writing into [out]. */
  fun computeTerrainAndCurvatureTargets(
    baseTiltDegrees: Double,
    baseRangeMeters: Double,
    grade: Double,
    curvatureFactor: Double,
    minTiltDegrees: Double,
    maxTiltDegrees: Double,
    minRangeMeters: Double,
    maxRangeMeters: Double,
    out: MutableCameraReactiveTargets
  ) {
    val safeGrade = if (grade.isFinite()) grade else 0.0
    val safeCurvature = if (curvatureFactor.isFinite()) curvatureFactor.coerceIn(0.0, 1.0) else 0.0
    // Scale tilt reductions smoothly down to 0 at Helicopter-level tilts (<= 35°)
    // so already steep overview presets stay steady while Drone/Chase get full clearance.
    val tiltAdaptScale = ((baseTiltDegrees - HELI_TILT_REFERENCE_DEGREES) / TILT_ADAPTATION_SPAN_DEGREES)
      .coerceIn(0.0, 1.0)

    var gradeTiltReduction = 0.0
    var gradeRangeScale = 1.0
    when {
      safeGrade > CLIMB_GRADE_START -> {
        val factor = ((safeGrade - CLIMB_GRADE_START) / CLIMB_GRADE_SPAN).coerceIn(0.0, 1.0)
        gradeTiltReduction = CLIMB_TILT_OFFSET_DEGREES * factor * tiltAdaptScale
        gradeRangeScale = 1.0 + CLIMB_RANGE_BOOST_FRACTION * factor
      }
      safeGrade < -DESCENT_GRADE_START -> {
        val factor = ((-safeGrade - DESCENT_GRADE_START) / DESCENT_GRADE_SPAN).coerceIn(0.0, 1.0)
        gradeTiltReduction = DESCENT_TILT_OFFSET_DEGREES * factor * tiltAdaptScale
        gradeRangeScale = 1.0 - DESCENT_RANGE_TUCK_FRACTION * factor
      }
    }

    val curvatureTiltReduction = CURVATURE_TILT_OFFSET_DEGREES * safeCurvature * tiltAdaptScale
    val curvatureRangeScale = 1.0 - CURVATURE_RANGE_TUCK_FRACTION * safeCurvature

    val tiltFloor = min(baseTiltDegrees, max(minTiltDegrees, MIN_REACTIVE_TILT_DEGREES))
    val targetTilt = (baseTiltDegrees - gradeTiltReduction - curvatureTiltReduction)
      .coerceIn(tiltFloor, maxTiltDegrees)
    val targetRange = (baseRangeMeters * gradeRangeScale * curvatureRangeScale)
      .coerceIn(minRangeMeters, maxRangeMeters)
    val headingTau = BASE_HEADING_SMOOTHING_TAU_SEC -
      (BASE_HEADING_SMOOTHING_TAU_SEC - MIN_CURVATURE_HEADING_TAU_SEC) * safeCurvature

    out.tiltDegrees = targetTilt
    out.rangeMeters = targetRange
    out.headingTauSeconds = headingTau
  }

  /**
   * Checks recorded track points behind the current position along the camera's back-ray.
   * Whenever higher track terrain intrudes into the camera-to-target sightline cone, returns
   * a steeper (smaller) tilt so the camera rises over the ridge rather than ducking behind it.
   */
  fun computeSightlineClearanceTilt(
    track: List<TrackPoint>,
    trackDistances: DoubleArray,
    currentSegmentIndex: Int,
    currentDistanceMeters: Double,
    targetPoint: TrackPoint,
    targetAltitudeMeters: Double,
    headingDegrees: Double,
    proposedTiltDegrees: Double,
    rangeMeters: Double
  ): Double {
    return computeSightlineClearanceTilt(
      track = track,
      trackDistances = trackDistances,
      currentSegmentIndex = currentSegmentIndex,
      currentDistanceMeters = currentDistanceMeters,
      targetLatitude = targetPoint.latitude,
      targetLongitude = targetPoint.longitude,
      targetAltitudeMeters = targetAltitudeMeters,
      headingDegrees = headingDegrees,
      proposedTiltDegrees = proposedTiltDegrees,
      rangeMeters = rangeMeters
    )
  }

  /** Allocation-free variant taking the target coordinates directly. */
  fun computeSightlineClearanceTilt(
    track: List<TrackPoint>,
    trackDistances: DoubleArray,
    currentSegmentIndex: Int,
    currentDistanceMeters: Double,
    targetLatitude: Double,
    targetLongitude: Double,
    targetAltitudeMeters: Double,
    headingDegrees: Double,
    proposedTiltDegrees: Double,
    rangeMeters: Double
  ): Double {
    if (!isValidSightlineInput(track, trackDistances, targetAltitudeMeters, proposedTiltDegrees, rangeMeters)) {
      return proposedTiltDegrees
    }

    val eyeHorizontalDist = rangeMeters * sin(Math.toRadians(proposedTiltDegrees.coerceIn(1.0, 89.0)))
    if (eyeHorizontalDist < SIGHTLINE_MIN_DISTANCE_METERS) {
      return proposedTiltDegrees
    }

    val backBearing = normalizeBearing(headingDegrees + 180.0)
    val maxTrackLookBack = max(eyeHorizontalDist * 1.5, 900.0)
    val startIdx = currentSegmentIndex.coerceIn(0, track.lastIndex)

    var bestTilt = proposedTiltDegrees
    var cursor = startIdx

    while (cursor >= 0) {
      val ptDist = trackDistances[cursor]
      val arcBehind = currentDistanceMeters - ptDist
      if (arcBehind > maxTrackLookBack) break
      if (arcBehind < SIGHTLINE_MIN_DISTANCE_METERS) {
        // Jump straight to the first point at least the minimum distance behind the target.
        cursor = lastIndexAtOrBelow(
          trackDistances = trackDistances,
          targetDistance = currentDistanceMeters - SIGHTLINE_MIN_DISTANCE_METERS,
          fromIndex = 0,
          toIndex = cursor
        )
        continue
      }

      val required = evaluateSightlineObstructionTilt(
        candidatePoint = track[cursor],
        targetLatitude = targetLatitude,
        targetLongitude = targetLongitude,
        targetAltitudeMeters = targetAltitudeMeters,
        backBearing = backBearing,
        eyeHorizontalDist = eyeHorizontalDist,
        proposedTiltDegrees = proposedTiltDegrees
      )
      if (required < bestTilt) {
        bestTilt = required
      }

      // Stride by arc distance with a binary search instead of visiting every track point.
      cursor = lastIndexAtOrBelow(
        trackDistances = trackDistances,
        targetDistance = ptDist - SIGHTLINE_SAMPLE_STEP_METERS,
        fromIndex = 0,
        toIndex = cursor - 1
      )
    }

    val floor = min(proposedTiltDegrees, MIN_REACTIVE_TILT_DEGREES)
    return bestTilt.coerceIn(floor, proposedTiltDegrees)
  }

  /** Largest index in [fromIndex, toIndex] whose cumulative distance is <= targetDistance, or -1. */
  private fun lastIndexAtOrBelow(
    trackDistances: DoubleArray,
    targetDistance: Double,
    fromIndex: Int,
    toIndex: Int
  ): Int {
    if (toIndex < fromIndex || fromIndex < 0 || toIndex >= trackDistances.size) return -1
    var low = fromIndex
    var high = toIndex
    var result = -1
    while (low <= high) {
      val mid = (low + high) ushr 1
      if (trackDistances[mid] <= targetDistance) {
        result = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return result
  }

  private fun isValidSightlineInput(
    track: List<TrackPoint>,
    trackDistances: DoubleArray,
    targetAltitudeMeters: Double,
    proposedTiltDegrees: Double,
    rangeMeters: Double
  ): Boolean {
    return track.size >= 2 &&
      trackDistances.size == track.size &&
      targetAltitudeMeters.isFinite() &&
      proposedTiltDegrees.isFinite() &&
      rangeMeters.isFinite() &&
      rangeMeters > 0.0
  }

  private fun evaluateSightlineObstructionTilt(
    candidatePoint: TrackPoint,
    targetLatitude: Double,
    targetLongitude: Double,
    targetAltitudeMeters: Double,
    backBearing: Double,
    eyeHorizontalDist: Double,
    proposedTiltDegrees: Double
  ): Double {
    if (!candidatePoint.altitude.isFinite()) return proposedTiltDegrees
    val heightAboveTarget = candidatePoint.altitude - targetAltitudeMeters
    if (heightAboveTarget <= SIGHTLINE_MIN_OBSTRUCTION_HEIGHT_METERS) return proposedTiltDegrees

    val horizDist = haversineMeters(
      targetLatitude,
      targetLongitude,
      candidatePoint.latitude,
      candidatePoint.longitude
    )
    if (horizDist < SIGHTLINE_MIN_DISTANCE_METERS || horizDist > eyeHorizontalDist + 150.0) {
      return proposedTiltDegrees
    }

    val bearingToPt = computeBearing(
      targetLatitude,
      targetLongitude,
      candidatePoint.latitude,
      candidatePoint.longitude
    )
    val angleOffsetRad = Math.toRadians(kotlin.math.abs(shortestSignedAngularDelta(backBearing, bearingToPt)))
    if (angleOffsetRad >= Math.PI / 2.0) return proposedTiltDegrees

    val alongRay = horizDist * cos(angleOffsetRad)
    if (alongRay < SIGHTLINE_MIN_DISTANCE_METERS || alongRay > eyeHorizontalDist) return proposedTiltDegrees

    val lateralDist = horizDist * sin(angleOffsetRad)
    val corridorHalfWidth = max(
      SIGHTLINE_CORRIDOR_MIN_HALF_WIDTH_METERS,
      alongRay * SIGHTLINE_CORRIDOR_HALF_WIDTH_RATIO
    )
    if (lateralDist >= corridorHalfWidth) return proposedTiltDegrees

    // Smoothstep lateral feathering avoids sudden tilt pops at the cone boundary.
    val edgeRatio = (1.0 - lateralDist / corridorHalfWidth).coerceIn(0.0, 1.0)
    val lateralWeight = edgeRatio * edgeRatio * (3.0 - 2.0 * edgeRatio)

    val margin = min(SIGHTLINE_MAX_MARGIN_METERS, alongRay * SIGHTLINE_MARGIN_DISTANCE_RATIO)
    val requiredElevationDeg = Math.toDegrees(atan2(heightAboveTarget + margin, alongRay))
    val requiredTilt = (90.0 - requiredElevationDeg).coerceIn(MIN_REACTIVE_TILT_DEGREES, proposedTiltDegrees)
    return proposedTiltDegrees - (proposedTiltDegrees - requiredTilt) * lateralWeight
  }
}
