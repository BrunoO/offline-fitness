import { useEffect, useState } from 'react';
import { Activity, ActivityWithStream, simpleLogger } from '@/shared';
import { getActivityStreams } from '../services/fetchAndStoreStreams';

/**
 * Loads the stream for a single activity, cancelling stale requests on
 * unmount or when `item` changes. Extracted from `ActivityAnalysisView` to
 * keep the component focused on presentation.
 */
export function useLoadedStream(
  item: Activity,
  enabled: boolean = true
): {
  loadedStream: ActivityWithStream | undefined;
  isResolved: boolean;
} {
  const [resolution, setResolution] = useState<{
    id: string;
    stream: ActivityWithStream | undefined;
  } | null>(null);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    let isMounted = true;

    const loadStream = async () => {
      try {
        const streams = await getActivityStreams([item]);
        if (!isMounted) {
          return;
        }

        if (streams.length > 0) {
          setResolution({ id: item.id, stream: streams[0] });
        } else {
          simpleLogger.warn('No stream found for activity in ActivityAnalysisView', {
            activityId: item.id
          });
          setResolution({ id: item.id, stream: undefined });
        }
      } catch (error) {
        if (!isMounted) {
          return;
        }
        simpleLogger.error('Error loading stream for ActivityAnalysisView:', error);
        setResolution({ id: item.id, stream: undefined });
      }
    };

    void loadStream();

    return () => {
      isMounted = false;
    };
  }, [item, enabled]);

  const isResolved = enabled && resolution?.id === item.id;
  return { loadedStream: isResolved ? resolution?.stream : undefined, isResolved };
}
