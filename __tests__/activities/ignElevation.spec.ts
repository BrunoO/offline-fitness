import {
  computeCumulativeDistances,
  correctStreamElevationWithIgn,
  IGN_ELEVATION_ENDPOINT,
  IGN_RESOURCE,
  interpolateElevations,
  selectSampleIndices,
  smoothSampledElevations
} from '@/features/activities/services/ignElevation';
import type { StreamSet } from '@/features/activities/types/stravaActivityStream.model';

function createMockResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn().mockResolvedValue(body)
  } as unknown as Response;
}

const sampleStream: StreamSet = {
  latlng: {
    data: [
      [45.18, 5.72],
      [45.18005, 5.72],
      [45.18025, 5.72],
      [45.1805, 5.72],
      [45.18075, 5.72]
    ],
    series_type: 'distance',
    original_size: 5,
    resolution: 'high'
  },
  altitude: {
    data: [210, 218, 211, 222, 213],
    series_type: 'distance',
    original_size: 5,
    resolution: 'high'
  },
  time: {
    data: [0, 5, 25, 50, 75],
    series_type: 'distance',
    original_size: 5,
    resolution: 'high'
  }
};

describe('ignElevation service', () => {
  it('selects distance-spaced sample indices always including start and end', () => {
    const distances = [0, 5, 12, 22, 30, 45, 50];
    expect(selectSampleIndices(distances, 20)).toEqual([0, 3, 5, 6]);
    expect(selectSampleIndices([0], 20)).toEqual([0]);
    expect(selectSampleIndices([], 20)).toEqual([]);
  });

  it('smooths interior valid elevations while preserving endpoints and nulls', () => {
    expect(smoothSampledElevations([100, 104, 100])).toEqual([100, 102, 100]);
    expect(smoothSampledElevations([100, null, 100])).toEqual([100, null, 100]);
    expect(smoothSampledElevations([100, 102])).toEqual([100, 102]);
  });

  it('interpolates sampled elevations along cumulative distance and falls back outside coverage', () => {
    const distances = [0, 10, 20, 30, 40];
    const { altitude, outsideCoverageCount } = interpolateElevations(
      distances,
      [0, 2, 4],
      [200, 210, null],
      [199, 201, 209, 215, 216]
    );
    expect(altitude).toEqual([200, 205, 210, 215, 216]);
    expect(outsideCoverageCount).toBe(2);
  });

  it('fetches IGN RGE ALTI batches via POST, corrects stream altitude, and recomputes gain', async () => {
    const mockFetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(createMockResponse({ elevations: [212.0, 212.2, 212.4, 212.6] }));

    const result = await correctStreamElevationWithIgn(sampleStream, {
      fetchFn: mockFetch,
      spacingMeters: 20,
      rateLimitDelayMs: 0
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(IGN_ELEVATION_ENDPOINT);
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    expect(body.resource).toBe(IGN_RESOURCE);
    expect(body.zonly).toBe('true');
    expect(body.delimiter).toBe('|');

    expect(result.altitude).toHaveLength(5);
    expect(result.totalElevationGainM).toBe(0);
    expect(result.elevLow).toBeCloseTo(212, 1);
    expect(result.elevHigh).toBeCloseTo(212.6, 1);
    expect(result.outsideCoverageCount).toBe(0);
    expect(result.encodableStream.altitude?.data).toEqual(result.altitude);
    expect(result.encodableStream.latlng?.data).toEqual(sampleStream.latlng?.data);
  });

  it('chunks large tracks across multiple POST batches', async () => {
    const distances = computeCumulativeDistances(sampleStream.latlng!.data);
    expect(distances.at(-1)).toBeGreaterThan(60);

    const mockFetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(createMockResponse({ elevations: [100, 105] }))
      .mockResolvedValueOnce(createMockResponse({ elevations: [110, 115] }));

    const result = await correctStreamElevationWithIgn(sampleStream, {
      fetchFn: mockFetch,
      spacingMeters: 20,
      batchSize: 2,
      rateLimitDelayMs: 0
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.totalElevationGainM).toBe(15);
    expect(result.elevLow).toBe(100);
    expect(result.elevHigh).toBe(115);
  });

  it('throws a clear error when all points are outside France coverage (-99999)', async () => {
    const mockFetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(createMockResponse({ elevations: [-99999, -99999, -99999, -99999] }));

    await expect(
      correctStreamElevationWithIgn(sampleStream, {
        fetchFn: mockFetch,
        spacingMeters: 20,
        rateLimitDelayMs: 0
      })
    ).rejects.toThrow('outside France coverage');
  });

  it('throws a clear error on HTTP 429 rate limiting', async () => {
    const mockFetch = jest
      .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
      .mockResolvedValueOnce(createMockResponse({}, 429));

    await expect(
      correctStreamElevationWithIgn(sampleStream, {
        fetchFn: mockFetch,
        spacingMeters: 20,
        rateLimitDelayMs: 0
      })
    ).rejects.toThrow('rate limit');
  });

  it('rejects streams without a GPS track', async () => {
    await expect(correctStreamElevationWithIgn({})).rejects.toThrow('no GPS track');
  });
});
