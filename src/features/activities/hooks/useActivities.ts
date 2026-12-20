import { discardSessionForActivity } from '@/features/recording';
import { Activity, compareActivitiesByUtcDesc, simpleLogger } from '@/shared';
import * as Storage from '@/shared/services/storage';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { deleteOriginalAltitudeBackup } from '../services/altitudeBackup';

/**
 * A hook for managing activities.
 * @returns An object with activities data and functions.
 */
export function useActivities() {
  const [globalActivities, setGlobalActivities] = useState<Activity[]>([]);
  const [totalActivitiesStored, setTotalActivitiesStored] = useState(0);
  const [fetchingData, setFetchingData] = useState(true);
  const [lastBackupSync, setLastBackupSync] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    const loadLastSync = async () => {
      try {
        const syncedAt = await Storage.retrieveStringValue(Storage.BACKUP_LAST_SYNC_KEY);
        if (isMounted && syncedAt) {
          setLastBackupSync(syncedAt);
        }
      } catch {
        // Storage unavailable or empty
      }
    };
    void loadLastSync();
    return () => {
      isMounted = false;
    };
  }, []);

  const recordBackupSync = useCallback((timestamp: string) => {
    setLastBackupSync(timestamp);
  }, []);

  // Derived from globalActivities (always sorted descending by true UTC instant) so
  // it stays correct after any setGlobalActivities call without a separate state.
  // Cheap access: the React Compiler memoises this per-component.
  const mostRecentActivity = globalActivities[0];

  const myActivitiesDiscovered = useMemo(() => {
    const discovered = new Set<string>();
    globalActivities.forEach(a => discovered.add(a.type));
    return discovered;
  }, [globalActivities]);

  /**
   * Reloads activities from local storage only, without touching the network.
   * This is the only way activities enter the app: they come from a Strava
   * archive import, which writes the same local records the API used to write.
   */
  const reloadActivitiesFromLocalStorage = useCallback(async (): Promise<void> => {
    try {
      const keys = await Storage.getAllActivitiesKeys();
      simpleLogger.log('Total activities found in local storage ' + keys.length);
      setTotalActivitiesStored(keys.length);
      const loadedActivities = await Storage.loadAllActivities(keys);
      // Sort activities by true UTC instant in descending order (most recent first)
      const sortedActivities = [...loadedActivities].sort(compareActivitiesByUtcDesc);
      setGlobalActivities(sortedActivities as Activity[]);
      setFetchingData(false);
    } catch (error) {
      simpleLogger.error('Failed to load local activities', {
        message: error instanceof Error ? error.message : String(error)
      });
      setFetchingData(false);
    }
  }, []);

  const refreshActivities = useCallback((): Promise<void> => {
    setFetchingData(true);
    return reloadActivitiesFromLocalStorage();
  }, [reloadActivitiesFromLocalStorage]);

  /**
   * Deletes an activity.
   * @param activity The activity to delete.
   */
  /**
   * Adds a manually entered activity. The next backup push uploads it as an
   * unknown md5 — no tombstone or sync-state work needed here. Throws when the
   * write fails so the entry sheet can report it instead of closing.
   * @param activity The activity to add.
   */
  async function addActivity(activity: Activity): Promise<void> {
    simpleLogger.log('APP LEVEL - addActivity', {
      activityId: activity.id,
      activityType: activity.type,
      currentGlobalActivitiesLength: globalActivities.length
    });
    try {
      await Storage.storeActivity(activity);
    } catch (error) {
      simpleLogger.error('Failed to store activity:', error);
      throw error;
    }
    setGlobalActivities(prev => {
      // Maintain sorted order after insertion
      const next = [...prev, activity].sort(compareActivitiesByUtcDesc);
      simpleLogger.log('setGlobalActivities', {
        prevLength: prev.length,
        newLength: next.length
      });
      return next;
    });
    setTotalActivitiesStored(prev => prev + 1);
  }

  /**
   * Updates an existing activity (e.g. its optional name) in local storage and
   * in the in-memory list. The next backup push re-uploads the changed file
   * (its md5 differs). Throws when the write fails.
   * @param activity The activity to update.
   * @param patch The fields to overwrite.
   */
  async function updateActivity(activity: Activity, patch: Partial<Activity>): Promise<void> {
    const updated: Activity = { ...activity, ...patch };
    simpleLogger.log('APP LEVEL - updateActivity', {
      activityId: activity.id,
      patch
    });
    try {
      await Storage.storeActivity(updated);
    } catch (error) {
      simpleLogger.error('Failed to store updated activity:', error);
      throw error;
    }
    setGlobalActivities(prev => {
      const next = prev
        .map(a => (a.id === activity.id ? updated : a))
        .sort(compareActivitiesByUtcDesc);
      return next;
    });
  }

  /**
   * Deletes an activity.
   * @param activity The activity to delete.
   */
  async function deleteActivity(activity: Activity): Promise<boolean> {
    simpleLogger.log('APP LEVEL - deleteActivity', {
      activityToDelete: activity,
      currentGlobalActivitiesLength: globalActivities.length
    });
    // WebDAV backup tombstone: recorded BEFORE removing the local copy so a
    // failed tombstone write keeps the activity locally (retryable) instead of
    // leaving no deletion record that would let the next pull resurrect it.
    try {
      await Storage.addActivityTombstone(String(activity.id));
    } catch (e) {
      simpleLogger.error('Could not record backup tombstone, aborting delete: ' + e);
      return false;
    }
    try {
      await Storage.removeActivity(activity);
    } catch (error) {
      simpleLogger.error('Failed to remove activity from storage:', error);
      return false;
    }
    simpleLogger.log('Storage.removeActivity completed');
    try {
      await discardSessionForActivity(String(activity.id));
    } catch (e) {
      simpleLogger.error('Could not discard recording session log: ' + e);
    }
    deleteOriginalAltitudeBackup(String(activity.id));
    setGlobalActivities(prev => {
      // Maintain sorted order after deletion
      const next = prev.filter(a => a.id !== activity.id).sort(compareActivitiesByUtcDesc);
      simpleLogger.log('setGlobalActivities', {
        prevLength: prev.length,
        newLength: next.length
      });
      return next;
    });
    setTotalActivitiesStored(prev => prev - 1);
    return true;
  }

  return {
    globalActivities,
    mostRecentActivity,
    totalActivitiesStored,
    fetchingData,
    refreshActivities,
    reloadActivitiesFromLocalStorage,
    addActivity,
    updateActivity,
    deleteActivity,
    myActivitiesDiscovered,
    setGlobalActivities,
    setTotalActivitiesStored,
    lastBackupSync,
    recordBackupSync
  };
}
