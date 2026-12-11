import type { EncodableStreamSet } from '@/shared/services/streamCodec';
import type { StreamSet } from '../types/stravaActivityStream.model';
import { computeElevationHysteresisGain } from './activityTrimmer';

export const IGN_ELEVATION_ENDPOINT =
  'https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json';
export const IGN_RESOURCE = 'ign_rge_alti_wld';
export const IGN_BATCH_SIZE = 500;
export const IGN_NODATA_THRESHOLD = -9999;
export const IGN_SAMPLE_SPACING_M = 20;
export const IGN_RATE_LIMIT_DELAY_MS = 220;
export const IGN_REQUEST_TIMEOUT_MS = 15_000;

const EARTH_RADIUS_M = 6_371_000;

export interface IgnElevationCorrectionOptions {
  fetchFn?: typeof fetch;
  spacingMeters?: number;
  batchSize?: number;
  rateLimitDelayMs?: number;
}

export interface IgnElevationCorrectionResult {
  altitude: number[];
  totalElevationGainM: number;
  elevHigh: number;
  elevLow: number;
  sampledPointCount: number;
  outsideCoverageCount: number;
  correctedStream: StreamSet;
  encodableStream: EncodableStreamSet;
}

interface IgnElevationResponse {
  elevations?: unknown;
}

function roundDecimetre(value: number): number {
  return Math.round(value * 10) / 10;
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const clamped = Math.min(1, Math.max(0, a));
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));
}

export function computeCumulativeDistances(latlng: readonly [number, number][]): number[] {
  if (latlng.length === 0) return [];
  const distances = new Array<number>(latlng.length);
  distances[0] = 0;
  for (let i = 1; i < latlng.length; i++) {
    const [lat1, lon1] = latlng[i - 1];
    const [lat2, lon2] = latlng[i];
    distances[i] = distances[i - 1] + haversineMeters(lat1, lon1, lat2, lon2);
  }
  return distances;
}

/**
 * Selects distance-spaced sample indices along a track so 1 m DTM queries stay
 * compact and avoid amplifying horizontal GPS wobble on steep embankments.
 */
export function selectSampleIndices(
  distances: readonly number[],
  spacingMeters: number = IGN_SAMPLE_SPACING_M
): number[] {
  const count = distances.length;
  if (count === 0) return [];
  if (count === 1) return [0];

  const indices: number[] = [0];
  let lastDist = distances[0];

  for (let i = 1; i < count - 1; i++) {
    if (distances[i] - lastDist >= spacingMeters) {
      indices.push(i);
      lastDist = distances[i];
    }
  }

  indices.push(count - 1);
  return indices;
}

/**
 * Applies a light 3-point weighted kernel [0.25, 0.5, 0.25] across valid sampled
 * DTM elevations to suppress isolated 1 m embankment or bridge micro-spikes.
 */
export function smoothSampledElevations(elevations: readonly (number | null)[]): (number | null)[] {
  if (elevations.length < 3) {
    return [...elevations];
  }
  return elevations.map((curr, idx) => {
    if (curr === null || idx === 0 || idx === elevations.length - 1) {
      return curr;
    }
    const prev = elevations[idx - 1];
    const next = elevations[idx + 1];
    if (prev === null || next === null) {
      return curr;
    }
    return 0.25 * prev + 0.5 * curr + 0.25 * next;
  });
}

function findNearestValidElevation(
  sampleElevations: readonly (number | null)[],
  segmentIdx: number
): number | null {
  for (let offset = 0; offset < sampleElevations.length; offset++) {
    const left = segmentIdx - offset;
    if (left >= 0 && sampleElevations[left] !== null) {
      return sampleElevations[left];
    }
    const right = segmentIdx + 1 + offset;
    if (right < sampleElevations.length && sampleElevations[right] !== null) {
      return sampleElevations[right];
    }
  }
  return null;
}

interface InterpolatedValueParams {
  index: number;
  leftIdx: number;
  rightIdx: number;
  distance: number;
  leftDist: number;
  rightDist: number;
  leftEle: number | null;
  rightEle: number | null;
  fallback: number | undefined;
  nearestValid: number | null;
}

function resolveInterpolatedValue({
  index,
  leftIdx,
  rightIdx,
  distance,
  leftDist,
  rightDist,
  leftEle,
  rightEle,
  fallback,
  nearestValid
}: InterpolatedValueParams): { value: number; isOutside: boolean } {
  if (index === leftIdx && leftEle !== null) {
    return { value: leftEle, isOutside: false };
  }
  if (index === rightIdx && rightEle !== null) {
    return { value: rightEle, isOutside: false };
  }
  if (leftEle !== null && rightEle !== null) {
    const span = rightDist - leftDist;
    const ratio = span > 0 ? Math.max(0, Math.min(1, (distance - leftDist) / span)) : 0;
    return { value: leftEle + ratio * (rightEle - leftEle), isOutside: false };
  }
  if (fallback !== undefined && Number.isFinite(fallback)) {
    return { value: fallback, isOutside: true };
  }
  const resolved = leftEle ?? rightEle ?? nearestValid ?? 0;
  return { value: resolved, isOutside: true };
}

/**
 * Reconstructs a full-resolution altitude array aligned 1:1 with the original
 * GPS track by linearly interpolating sampled DTM elevations along cumulative distance.
 */
export function interpolateElevations(
  distances: readonly number[],
  sampleIndices: readonly number[],
  sampleElevations: readonly (number | null)[],
  fallbackAltitude?: readonly number[]
): { altitude: number[]; outsideCoverageCount: number } {
  const n = distances.length;
  const altitude = new Array<number>(n);
  let outsideCoverageCount = 0;
  let seg = 0;

  for (let i = 0; i < n; i++) {
    while (seg < sampleIndices.length - 2 && i >= sampleIndices[seg + 1]) {
      seg += 1;
    }
    const leftIdx = sampleIndices[seg];
    const rightIdx = sampleIndices[Math.min(seg + 1, sampleIndices.length - 1)];
    const leftEle = sampleElevations[seg] ?? null;
    const rightEle = sampleElevations[Math.min(seg + 1, sampleElevations.length - 1)] ?? null;
    const nearestValid =
      leftEle === null || rightEle === null
        ? findNearestValidElevation(sampleElevations, seg)
        : null;

    const { value, isOutside } = resolveInterpolatedValue({
      index: i,
      leftIdx,
      rightIdx,
      distance: distances[i],
      leftDist: distances[leftIdx],
      rightDist: distances[rightIdx],
      leftEle,
      rightEle,
      fallback: fallbackAltitude?.[i],
      nearestValid
    });
    if (isOutside) {
      outsideCoverageCount += 1;
    }
    altitude[i] = roundDecimetre(value);
  }

  return { altitude, outsideCoverageCount };
}

function parseIgnResponse(payload: unknown, expectedCount: number): (number | null)[] {
  const raw = (payload as IgnElevationResponse | null)?.elevations;
  if (!Array.isArray(raw) || raw.length !== expectedCount) {
    throw new Error('Unexpected response format from IGN RGE ALTI service.');
  }
  return raw.map(entry => {
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry <= IGN_NODATA_THRESHOLD) {
      return null;
    }
    return entry;
  });
}

export async function fetchIgnElevationBatch(
  points: readonly [number, number][],
  fetchFn: typeof fetch = fetch
): Promise<(number | null)[]> {
  if (points.length === 0) return [];

  const lon = points.map(([, longitude]) => longitude.toFixed(6)).join('|');
  const lat = points.map(([latitude]) => latitude.toFixed(6)).join('|');

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), IGN_REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchFn(IGN_ELEVATION_ENDPOINT, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        lon,
        lat,
        resource: IGN_RESOURCE,
        delimiter: '|',
        indent: 'false',
        measures: 'false',
        zonly: 'true'
      }),
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('IGN RGE ALTI request timed out. Check your internet connection.');
    }
    throw new Error('Could not reach IGN RGE ALTI service. Check your internet connection.');
  }
  clearTimeout(timeoutId);

  if (response.status === 429) {
    throw new Error('IGN RGE ALTI rate limit reached. Please wait a moment and try again.');
  }
  if (!response.ok) {
    throw new Error(`IGN RGE ALTI service returned HTTP ${response.status}.`);
  }

  const json: unknown = await response.json();
  return parseIgnResponse(json, points.length);
}

function delayMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

function copyStreamSeries<T>(
  series:
    | { data: T[]; series_type?: string; original_size?: number; resolution?: string }
    | undefined
): { data: T[]; series_type: string; original_size: number; resolution: string } | undefined {
  if (!series?.data || series.data.length === 0) {
    return undefined;
  }
  return {
    data: series.data,
    series_type: series.series_type ?? 'distance',
    original_size: series.data.length,
    resolution: series.resolution ?? 'high'
  };
}

function buildUpdatedStreams(
  rawStream: StreamSet,
  correctedAltitude: number[]
): { correctedStream: StreamSet; encodableStream: EncodableStreamSet } {
  const altitudeSeries = {
    data: correctedAltitude,
    series_type: 'distance',
    original_size: correctedAltitude.length,
    resolution: 'high'
  };

  const correctedStream: StreamSet = {
    ...rawStream,
    altitude: altitudeSeries
  };

  const encodableStream: EncodableStreamSet = {
    altitude: altitudeSeries,
    latlng: copyStreamSeries(rawStream.latlng),
    time: copyStreamSeries(rawStream.time),
    heartrate: copyStreamSeries(rawStream.heartrate)
  };

  return { correctedStream, encodableStream };
}

function findMinMax(values: readonly number[]): { elevHigh: number; elevLow: number } {
  if (values.length === 0) {
    return { elevHigh: 0, elevLow: 0 };
  }
  let elevHigh = values[0];
  let elevLow = values[0];
  for (let i = 1; i < values.length; i++) {
    if (values[i] > elevHigh) elevHigh = values[i];
    if (values[i] < elevLow) elevLow = values[i];
  }
  return { elevHigh, elevLow };
}

/**
 * Fetches 1 m orthometric DTM elevations from IGN Géoplateforme RGE ALTI® for
 * the track's GPS coordinates, interpolates back to all stream points, and
 * recomputes elevation gain, min, and max.
 */
export async function correctStreamElevationWithIgn(
  rawStream: StreamSet,
  options: Readonly<IgnElevationCorrectionOptions> = {}
): Promise<IgnElevationCorrectionResult> {
  const latlng = rawStream.latlng?.data ?? [];
  if (latlng.length < 2) {
    throw new Error('This activity has no GPS track to look up elevation.');
  }

  const fetchFn = options.fetchFn ?? fetch;
  const spacingMeters = options.spacingMeters ?? IGN_SAMPLE_SPACING_M;
  const batchSize = Math.max(1, options.batchSize ?? IGN_BATCH_SIZE);
  const rateLimitDelayMs = options.rateLimitDelayMs ?? IGN_RATE_LIMIT_DELAY_MS;

  const distances = computeCumulativeDistances(latlng);
  const sampleIndices = selectSampleIndices(distances, spacingMeters);
  const samplePoints = sampleIndices.map(idx => latlng[idx]);

  const rawSampleElevations: (number | null)[] = [];
  for (let offset = 0; offset < samplePoints.length; offset += batchSize) {
    if (offset > 0 && rateLimitDelayMs > 0) {
      // eslint-disable-next-line no-await-in-loop -- sequential delay respects IGN Géoplateforme 5 req/s IP rate limit
      await delayMs(rateLimitDelayMs); // NOSONAR
    }
    const batch = samplePoints.slice(offset, offset + batchSize);
    // eslint-disable-next-line no-await-in-loop -- sequential batches respect IGN Géoplateforme 5 req/s IP rate limit
    const batchElevations = await fetchIgnElevationBatch(batch, fetchFn); // NOSONAR
    rawSampleElevations.push(...batchElevations);
  }

  const validCount = rawSampleElevations.filter(v => v !== null).length;
  if (validCount === 0) {
    throw new Error('No IGN RGE ALTI data available for this track (outside France coverage).');
  }

  const smoothedSamples = smoothSampledElevations(rawSampleElevations);
  const { altitude, outsideCoverageCount } = interpolateElevations(
    distances,
    sampleIndices,
    smoothedSamples,
    rawStream.altitude?.data
  );

  const totalElevationGainM = computeElevationHysteresisGain(altitude);
  const { elevHigh, elevLow } = findMinMax(altitude);
  const { correctedStream, encodableStream } = buildUpdatedStreams(rawStream, altitude);

  return {
    altitude,
    totalElevationGainM,
    elevHigh,
    elevLow,
    sampledPointCount: sampleIndices.length,
    outsideCoverageCount,
    correctedStream,
    encodableStream
  };
}
