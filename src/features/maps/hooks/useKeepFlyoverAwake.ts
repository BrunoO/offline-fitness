import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useEffect } from 'react';

/**
 * Keeps the device display awake while a flyover screen or modal is active so
 * long playback sessions do not dim or lock the screen.
 */
export function useKeepFlyoverAwake(active: boolean): void {
  useEffect(() => {
    if (!active) {
      void deactivateKeepAwake();
      return;
    }
    let cancelled = false;
    // If the screen blurs before activation resolves, release the lock immediately
    // instead of leaving it held with no further cleanup.
    void activateKeepAwakeAsync().then(
      () => {
        if (cancelled) {
          void deactivateKeepAwake();
        }
      },
      () => {}
    );
    return () => {
      cancelled = true;
      void deactivateKeepAwake();
    };
  }, [active]);
}
