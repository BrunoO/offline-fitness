import { useCallback, useMemo, useState } from 'react';
import {
  NEXT_3D_CAMERA_PRESET,
  resolveOptimalCameraPreset,
  type Flyover3DCameraPreset
} from '@/utils/flyover3DConfig';
import type { FlyoverRenderMode } from '../components/FlyoverHeader';

const isSpecialPreset = (preset: Flyover3DCameraPreset): boolean =>
  preset === 'custom' || preset === 'diorama';

export interface Flyover3DCameraSelection {
  cameraPreset3D: Flyover3DCameraPreset;
  lastNonCustomCameraPreset: Flyover3DCameraPreset;
  handleCycleCamera: () => void;
  /** Leave the overview preset and restore the last standard flight preset. */
  exitDioramaToFlight: () => void;
}

/**
 * Derives the 3D camera preset during render (optimal preset for the current track unless
 * the user manually cycled in this activity) and returns the cycle callback.
 */
export function useFlyover3DCameraSelection(
  activityKey: string,
  renderMode: FlyoverRenderMode,
  onCycle25DCamera: () => void,
  trackDistanceMeters: number,
  elevationGainMeters: number
): Flyover3DCameraSelection {
  const [manualPreset, setManualPreset] = useState<{
    activityKey: string;
    preset: Flyover3DCameraPreset;
    fallbackPreset: Flyover3DCameraPreset;
  } | null>(null);

  // Derive the auto preset during render so the first 3D frame already uses the optimal
  // framing; a manual cycle is a keyed override that expires when the activity changes.
  const optimalCameraPreset = useMemo(
    () => resolveOptimalCameraPreset(trackDistanceMeters, elevationGainMeters),
    [trackDistanceMeters, elevationGainMeters]
  );
  const activeManualPreset =
    manualPreset !== null && manualPreset.activityKey === activityKey ? manualPreset : null;
  const cameraPreset3D: Flyover3DCameraPreset = activeManualPreset?.preset ?? optimalCameraPreset;
  const lastNonCustomCameraPreset: Flyover3DCameraPreset = isSpecialPreset(cameraPreset3D)
    ? (activeManualPreset?.fallbackPreset ?? optimalCameraPreset)
    : cameraPreset3D;

  const handleCycleCamera = useCallback(() => {
    if (renderMode === '3d') {
      const nextPreset = NEXT_3D_CAMERA_PRESET[cameraPreset3D];
      const currentFallback = activeManualPreset?.fallbackPreset ?? optimalCameraPreset;
      const standardPreset = isSpecialPreset(cameraPreset3D) ? currentFallback : cameraPreset3D;
      setManualPreset({
        activityKey,
        preset: nextPreset,
        fallbackPreset: isSpecialPreset(nextPreset) ? standardPreset : nextPreset
      });
      return;
    }
    onCycle25DCamera();
  }, [
    renderMode,
    onCycle25DCamera,
    cameraPreset3D,
    activityKey,
    activeManualPreset,
    optimalCameraPreset
  ]);

  const exitDioramaToFlight = useCallback(() => {
    if (cameraPreset3D !== 'diorama') return;
    const fallback = activeManualPreset?.fallbackPreset ?? optimalCameraPreset;
    const standardPreset = isSpecialPreset(fallback) ? optimalCameraPreset : fallback;
    setManualPreset({
      activityKey,
      preset: standardPreset,
      fallbackPreset: standardPreset
    });
  }, [activityKey, activeManualPreset, cameraPreset3D, optimalCameraPreset]);

  return {
    cameraPreset3D,
    lastNonCustomCameraPreset,
    handleCycleCamera,
    exitDioramaToFlight
  };
}
