package com.offlinefitness.maps3d

import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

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
    val result = ArrayList<TrackPoint>(rawCoordinates.size)
    var lastKept: TrackPoint? = null
    for (entry in rawCoordinates) {
      val lat = (entry["latitude"] as? Number)?.toDouble() ?: continue
      val lon = (entry["longitude"] as? Number)?.toDouble() ?: continue
      if (!lat.isFinite() || !lon.isFinite()) continue
      val alt = (entry["altitude"] as? Number)?.toDouble()?.takeIf { it.isFinite() } ?: 0.0
      val point = TrackPoint(latitude = lat, longitude = lon, altitude = alt)
      val prev = lastKept
      if (prev == null || haversineMeters(prev, point) >= MIN_TRACK_POINT_SPACING_METERS) {
        result.add(point)
        lastKept = point
      }
    }
    return result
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
    val lat1 = Math.toRadians(from.latitude)
    val lat2 = Math.toRadians(to.latitude)
    val dLon = Math.toRadians(to.longitude - from.longitude)
    val y = sin(dLon) * cos(lat2)
    val x = cos(lat1) * sin(lat2) - sin(lat1) * cos(lat2) * cos(dLon)
    return normalizeBearing(Math.toDegrees(atan2(y, x)))
  }

  fun normalizeBearing(degrees: Double): Double {
    val mod = degrees % 360.0
    return if (mod < 0.0) mod + 360.0 else mod
  }

  fun shortestSignedAngularDelta(fromDeg: Double, toDeg: Double): Double {
    return ((normalizeBearing(toDeg) - normalizeBearing(fromDeg) + 540.0) % 360.0) - 180.0
  }
}
