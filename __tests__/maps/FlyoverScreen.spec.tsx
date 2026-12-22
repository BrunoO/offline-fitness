import { FlyoverScreen } from '@/screens/FlyoverScreen';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

jest.mock('react-native/Libraries/Utilities/Platform', () => ({
  __esModule: true,
  default: {
    OS: 'android',
    select: (options: Record<string, unknown>) => options.android ?? options.default
  }
}));

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ canGoBack: () => true, goBack: jest.fn() }),
  useRoute: () => ({
    key: 'flyover-route-key',
    params: {
      activityId: 'activity-1',
      title: 'Morning Walk',
      activityType: 'Walk',
      initialMode: '3d'
    }
  }),
  useIsFocused: () => true,
  useFocusEffect: (callback: React.EffectCallback) => {
    const ReactModule = require('react');
    ReactModule.useEffect(callback, [callback]);
  }
}));

const sampleStream = {
  coordinates: [
    { latitude: 45, longitude: 5 },
    { latitude: 45.001, longitude: 5.001 },
    { latitude: 45.002, longitude: 5.002 }
  ],
  altitude: [100, 104, 108],
  time: [0, 10, 20]
};

jest.mock('@/features/activities', () => ({
  computeElevationHysteresisGain: (altitudes: readonly number[]) => {
    let gain = 0;
    let reference: number | null = null;
    for (const altitude of altitudes) {
      if (!Number.isFinite(altitude)) continue;
      if (reference === null) {
        reference = altitude;
      } else if (altitude - reference >= 1.5) {
        gain += altitude - reference;
        reference = altitude;
      } else if (reference - altitude >= 1.5) {
        reference = altitude;
      }
    }
    return gain;
  }
}));

jest.mock('@/features/maps/hooks/useLoadedFlyoverStream', () => ({
  useLoadedFlyoverStream: () => ({
    stream: sampleStream,
    isLoading: false,
    activityType: 'Walk'
  })
}));

jest.mock('@/features/maps', () => {
  const ReactModule = require('react');
  const { Text, TouchableOpacity, View } = require('react-native');
  const actual = jest.requireActual('@/features/maps');
  return {
    ...actual,
    HAS_GOOGLE_MAPS_KEY: true,
    useKeepFlyoverAwake: jest.fn(),
    FlyoverHeader: (props: {
      cameraMode: string;
      renderMode?: string;
      onCycleCameraMode: () => void;
      onToggleRenderMode?: () => void;
    }) =>
      ReactModule.createElement(
        View,
        { testID: 'mock-flyover-header' },
        ReactModule.createElement(Text, { testID: 'camera-mode-label' }, props.cameraMode),
        ReactModule.createElement(Text, { testID: 'render-mode-label' }, props.renderMode),
        ReactModule.createElement(TouchableOpacity, {
          testID: 'cycle-camera',
          onPress: props.onCycleCameraMode
        }),
        ReactModule.createElement(TouchableOpacity, {
          testID: 'toggle-render-mode',
          onPress: props.onToggleRenderMode
        })
      ),
    FlyoverHud: () => ReactModule.createElement(View, { testID: 'mock-flyover-hud' }),
    FlyoverControls: (props: { onTogglePlay: () => void }) =>
      ReactModule.createElement(
        View,
        { testID: 'mock-flyover-controls' },
        ReactModule.createElement(TouchableOpacity, {
          testID: 'mock-toggle-play',
          onPress: props.onTogglePlay
        })
      ),
    Flyover25DRenderer: (props: { cameraMode: string }) =>
      ReactModule.createElement(View, { testID: 'mock-flyover-25d', cameraMode: props.cameraMode })
  };
});

const mockFlyover3DProps = jest.fn();

jest.mock('../../src/components/GoogleMap3DFlyover', () => {
  const ReactModule = require('react');
  const { View } = require('react-native');
  const MockFlyover3D = ReactModule.forwardRef((props: Record<string, unknown>, ref: unknown) => {
    mockFlyover3DProps(props);
    ReactModule.useImperativeHandle(ref, () => ({
      seekTo: jest.fn().mockResolvedValue(undefined),
      restartFlyover: jest.fn().mockResolvedValue(undefined)
    }));
    return ReactModule.createElement(View, {
      testID: 'mock-flyover-3d',
      customCameraMode: props.customCameraMode,
      dioramaMode: props.dioramaMode,
      customPoseKey: props.customPoseKey
    });
  });
  MockFlyover3D.displayName = 'MockFlyover3D';
  return {
    GoogleMap3DFlyover: MockFlyover3D,
    GoogleMaps3DViewRef: {},
    Map3DCoordinate: {},
    Map3DModeType: {}
  };
});

jest.mock('@expo/vector-icons', () => ({
  Ionicons: 'Ionicons'
}));

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 }
};

const wrap = (ui: React.ReactElement) => (
  <SafeAreaProvider initialMetrics={initialMetrics}>
    <ThemeProvider>{ui}</ThemeProvider>
  </SafeAreaProvider>
);

describe('FlyoverScreen', () => {
  beforeEach(() => {
    mockFlyover3DProps.mockClear();
  });

  it('renders 3D on Android and passes the route key as the custom pose key', () => {
    const { getByTestId } = render(wrap(<FlyoverScreen />));

    const map3D = getByTestId('mock-flyover-3d');
    expect(map3D.props.customPoseKey).toBe('flyover-route-key');
    expect(map3D.props.customCameraMode).toBe(false);
    expect(getByTestId('camera-mode-label').props.children).not.toBe('custom');

    // Cycle the derived camera preset until Custom and verify the native prop updates.
    for (let step = 0; step < 4; step += 1) {
      fireEvent.press(getByTestId('cycle-camera'));
      if (getByTestId('camera-mode-label').props.children === 'custom') break;
    }
    expect(getByTestId('camera-mode-label').props.children).toBe('custom');
    expect(getByTestId('mock-flyover-3d').props.customCameraMode).toBe(true);
    expect(getByTestId('mock-flyover-3d').props.customPoseKey).toBe('flyover-route-key');
  });

  it('selects Diorama mode and forwards it to the native 3D map', () => {
    const { getByTestId } = render(wrap(<FlyoverScreen />));

    for (let step = 0; step < 5; step += 1) {
      fireEvent.press(getByTestId('cycle-camera'));
      if (getByTestId('camera-mode-label').props.children === 'diorama') break;
    }

    expect(getByTestId('camera-mode-label').props.children).toBe('diorama');
    expect(getByTestId('mock-flyover-3d').props.dioramaMode).toBe(true);
    expect(getByTestId('mock-flyover-3d').props.customCameraMode).toBe(false);

    fireEvent.press(getByTestId('cycle-camera'));
    expect(getByTestId('camera-mode-label').props.children).toBe('custom');
    expect(getByTestId('mock-flyover-3d').props.dioramaMode).toBe(false);
    expect(getByTestId('mock-flyover-3d').props.customCameraMode).toBe(true);
  });

  it('exits Diorama to the previous flight camera and starts playback on Play', () => {
    const { getByTestId } = render(wrap(<FlyoverScreen />));

    for (let step = 0; step < 5; step += 1) {
      fireEvent.press(getByTestId('cycle-camera'));
      if (getByTestId('camera-mode-label').props.children === 'diorama') break;
    }
    expect(getByTestId('mock-flyover-3d').props.dioramaMode).toBe(true);

    fireEvent.press(getByTestId('mock-toggle-play'));

    expect(getByTestId('camera-mode-label').props.children).not.toBe('diorama');
    expect(getByTestId('mock-flyover-3d').props.dioramaMode).toBe(false);
    const latestNativeProps = mockFlyover3DProps.mock.calls.at(-1)?.[0] as
      | { isPlaying?: boolean; dioramaMode?: boolean }
      | undefined;
    expect(latestNativeProps?.isPlaying).toBe(true);
    expect(latestNativeProps?.dioramaMode).toBe(false);
  });

  it('keeps Diorama when pausing during playback', () => {
    const { getByTestId } = render(wrap(<FlyoverScreen />));

    // Start playback in a flight preset, then cycle into Diorama while playing.
    fireEvent.press(getByTestId('mock-toggle-play'));
    for (let step = 0; step < 5; step += 1) {
      fireEvent.press(getByTestId('cycle-camera'));
      if (getByTestId('camera-mode-label').props.children === 'diorama') break;
    }
    expect(getByTestId('mock-flyover-3d').props.dioramaMode).toBe(true);

    fireEvent.press(getByTestId('mock-toggle-play'));

    expect(getByTestId('camera-mode-label').props.children).toBe('diorama');
    expect(getByTestId('mock-flyover-3d').props.dioramaMode).toBe(true);
    const latestNativeProps = mockFlyover3DProps.mock.calls.at(-1)?.[0] as
      | { isPlaying?: boolean; dioramaMode?: boolean }
      | undefined;
    expect(latestNativeProps?.isPlaying).toBe(false);
    expect(latestNativeProps?.dioramaMode).toBe(true);
  });

  it('switches to the 2.5D renderer without the custom mode and back to 3D', () => {
    const { getByTestId, queryByTestId } = render(wrap(<FlyoverScreen />));

    expect(getByTestId('mock-flyover-3d')).toBeTruthy();
    expect(queryByTestId('mock-flyover-25d')).toBeNull();

    fireEvent.press(getByTestId('toggle-render-mode'));
    expect(getByTestId('mock-flyover-25d').props.cameraMode).toBe('follow');
    expect(queryByTestId('mock-flyover-3d')).toBeNull();

    fireEvent.press(getByTestId('toggle-render-mode'));
    expect(getByTestId('mock-flyover-3d').props.customPoseKey).toBe('flyover-route-key');
  });
});
