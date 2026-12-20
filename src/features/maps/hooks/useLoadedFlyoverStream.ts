import { useActivitiesContext, loadStreamForActivity } from '@/features/activities';
import { ActivityStream } from '@/shared';
import { flyoverCoordinatesToStream } from '@/utils/activityTrack';
import type { Map3DCoordinate } from '../../../components/GoogleMap3DFlyover';
import { useEffect, useMemo, useRef, useState } from 'react';

export interface LoadedFlyoverStream {
  stream: ActivityStream | null;
  isLoading: boolean;
  activityType: string | undefined;
}

/**
 * Loads the flyover stream for an activity id (or derives one from bare route coordinates
 * when no id is supplied). Loads are deduplicated per activity id, stale responses are
 * discarded, and an empty activity list is treated as still-loading on cold start.
 */
export function useLoadedFlyoverStream(
  activityId: string | undefined,
  routeCoordinates: Map3DCoordinate[] | undefined
): LoadedFlyoverStream {
  const { globalActivities } = useActivitiesContext();
  const [loadedStream, setLoadedStream] = useState<ActivityStream | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(Boolean(activityId));

  const activity = activityId ? globalActivities.find(a => a.id === activityId) : undefined;
  const generationRef = useRef(0);
  const inFlightActivityIdRef = useRef<string | null>(null);
  const loadedActivityIdRef = useRef<string | null>(null);

  // Invalidate any in-flight load when the requested activity changes or the screen unmounts.
  useEffect(() => {
    return () => {
      generationRef.current += 1;
    };
  }, [activityId]);

  useEffect(() => {
    if (!activityId) {
      inFlightActivityIdRef.current = null;
      loadedActivityIdRef.current = null;
      setLoadedStream(null);
      setIsLoading(false);
      return;
    }
    if (!activity) {
      if (globalActivities.length === 0) {
        // Activities are still loading from storage on a cold open: stay in the loading
        // state instead of flashing "No GPS Track Data".
        setIsLoading(true);
        return;
      }
      inFlightActivityIdRef.current = null;
      loadedActivityIdRef.current = null;
      setLoadedStream(null);
      setIsLoading(false);
      return;
    }
    if (
      loadedActivityIdRef.current === activityId ||
      inFlightActivityIdRef.current === activityId
    ) {
      return;
    }
    inFlightActivityIdRef.current = activityId;
    const generation = generationRef.current;
    setIsLoading(true);
    void loadStreamForActivity(activity)
      .then(result => {
        if (generationRef.current !== generation) return;
        inFlightActivityIdRef.current = null;
        loadedActivityIdRef.current = activityId;
        setLoadedStream(result ?? null);
        setIsLoading(false);
      })
      .catch(() => {
        if (generationRef.current !== generation) return;
        inFlightActivityIdRef.current = null;
        loadedActivityIdRef.current = activityId;
        setLoadedStream(null);
        setIsLoading(false);
      });
  }, [activityId, activity, globalActivities.length]);

  const fallbackStream = useMemo(() => {
    if (activityId || !routeCoordinates || routeCoordinates.length < 2) return null;
    const stream = flyoverCoordinatesToStream(routeCoordinates);
    return stream.coordinates.length >= 2 ? stream : null;
  }, [activityId, routeCoordinates]);

  return {
    stream: loadedStream ?? fallbackStream,
    isLoading,
    activityType: activity?.type
  };
}
