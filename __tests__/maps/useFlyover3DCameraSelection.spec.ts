import { useFlyover3DCameraSelection } from '@/features/maps/hooks/useFlyover3DCameraSelection';
import { act, renderHook } from '@testing-library/react-native';

describe('useFlyover3DCameraSelection', () => {
  it('derives the optimal preset for the track and cycles presets in 3D', () => {
    const onCycle25D = jest.fn();
    const { result } = renderHook(() =>
      useFlyover3DCameraSelection('activity-1', '3d', onCycle25D, 2000, 80)
    );

    // Short low-elevation hike -> drone auto preset.
    expect(result.current.cameraPreset3D).toBe('drone');
    expect(result.current.lastNonCustomCameraPreset).toBe('drone');

    act(() => {
      result.current.handleCycleCamera();
    });
    expect(result.current.cameraPreset3D).toBe('helicopter');
    expect(onCycle25D).not.toHaveBeenCalled();

    act(() => {
      result.current.handleCycleCamera();
    });
    expect(result.current.cameraPreset3D).toBe('chase');

    act(() => {
      result.current.handleCycleCamera();
    });
    expect(result.current.cameraPreset3D).toBe('diorama');
    // Diorama keeps the last standard preset as the fallback for Custom.
    expect(result.current.lastNonCustomCameraPreset).toBe('chase');

    act(() => {
      result.current.exitDioramaToFlight();
    });
    expect(result.current.cameraPreset3D).toBe('chase');
    expect(result.current.lastNonCustomCameraPreset).toBe('chase');

    // Re-enter Diorama through the cycle to verify Custom fallback remains standard.
    act(() => {
      result.current.handleCycleCamera();
    });
    expect(result.current.cameraPreset3D).toBe('diorama');
    act(() => {
      result.current.handleCycleCamera();
    });
    expect(result.current.cameraPreset3D).toBe('custom');
    // The non-custom preset remembers what was active before Custom/Diorama.
    expect(result.current.lastNonCustomCameraPreset).toBe('chase');

    act(() => {
      result.current.handleCycleCamera();
    });
    expect(result.current.cameraPreset3D).toBe('drone');
  });

  it('only exits Diorama when it is the active preset', () => {
    const { result } = renderHook(() =>
      useFlyover3DCameraSelection('activity-1', '3d', jest.fn(), 2000, 80)
    );

    act(() => {
      result.current.exitDioramaToFlight();
    });
    expect(result.current.cameraPreset3D).toBe('drone');
  });

  it('expires a manual override when the activity key changes', () => {
    const { result, rerender } = renderHook(
      ({ key }: { key: string }) => useFlyover3DCameraSelection(key, '3d', jest.fn(), 2000, 80),
      { initialProps: { key: 'activity-1' } }
    );

    act(() => {
      result.current.handleCycleCamera();
    });
    expect(result.current.cameraPreset3D).toBe('helicopter');

    rerender({ key: 'activity-2' });
    expect(result.current.cameraPreset3D).toBe('drone');
  });

  it('delegates cycling to 2.5D when not in 3D mode', () => {
    const onCycle25D = jest.fn();
    const { result } = renderHook(() =>
      useFlyover3DCameraSelection('activity-1', '2.5d', onCycle25D, 2000, 80)
    );

    act(() => {
      result.current.handleCycleCamera();
    });

    expect(onCycle25D).toHaveBeenCalledTimes(1);
    expect(result.current.cameraPreset3D).toBe('drone');
  });
});
