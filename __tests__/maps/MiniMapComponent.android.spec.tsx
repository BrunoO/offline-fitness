import MiniMapComponent from '@/features/maps/components/MiniMapComponent.android';
import { ActivityStream } from '@/shared';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

jest.mock('@expo/vector-icons', () => ({
  Ionicons: 'Ionicons',
  MaterialCommunityIcons: 'MaterialCommunityIcons'
}));

const mockNavigate = jest.fn();

jest.mock('@react-navigation/native', () => {
  const ReactModule = jest.requireActual<typeof import('react')>('react');
  return {
    useFocusEffect: (cb: () => void) => {
      ReactModule.useEffect(() => {
        cb();
      }, [cb]);
    },
    useNavigation: () => ({
      navigate: mockNavigate
    })
  };
});

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 }
};

const wrap = (ui: React.ReactElement) => (
  <SafeAreaProvider initialMetrics={initialMetrics}>
    <ThemeProvider>{ui}</ThemeProvider>
  </SafeAreaProvider>
);

const sampleStream: ActivityStream = {
  coordinates: [
    { latitude: 45.0, longitude: 5.0 },
    { latitude: 45.001, longitude: 5.001 },
    { latitude: 45.002, longitude: 5.002 }
  ],
  altitude: [100, 150, 200],
  time: [0, 10, 20]
};

describe('MiniMapComponent (Android)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockNavigate.mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('renders map with polylines and shows Flyover pill once map is ready', () => {
    const { getByTestId, queryByText, getByText } = render(
      wrap(<MiniMapComponent stream={sampleStream} title="Mountain Stage" />)
    );

    expect(getByTestId('mock-map-view')).toBeTruthy();
    expect(queryByText('Flyover')).toBeNull();

    act(() => {
      jest.advanceTimersByTime(1100);
    });

    expect(getByText('Flyover')).toBeTruthy();
  });

  it('does not display Flyover pill when allowFlyover is false', () => {
    const { queryByText } = render(
      wrap(<MiniMapComponent stream={sampleStream} title="Mountain Stage" allowFlyover={false} />)
    );

    act(() => {
      jest.advanceTimersByTime(1100);
    });

    expect(queryByText('Flyover')).toBeNull();
  });

  it('does not display Flyover pill when stream has no coordinates', () => {
    const { queryByText } = render(wrap(<MiniMapComponent stream={undefined} title="No Track" />));

    act(() => {
      jest.advanceTimersByTime(1100);
    });

    expect(queryByText('Flyover')).toBeNull();
  });

  it('navigates to Flyover3D screen when Flyover pill is pressed', () => {
    const { getByText } = render(
      wrap(
        <MiniMapComponent
          stream={sampleStream}
          activityId="act-42"
          title="Alpe d'Huez"
          activityType="Ride"
        />
      )
    );

    act(() => {
      jest.advanceTimersByTime(1100);
    });

    const pill = getByText('Flyover');
    fireEvent.press(pill);

    expect(mockNavigate).toHaveBeenCalledWith('Flyover3D', {
      activityId: 'act-42',
      title: "Alpe d'Huez",
      activityType: 'Ride'
    });
  });

  it('renders Option A circular chevron badges for primary and overlay streams and adapts to zoom', () => {
    const overlayStream: ActivityStream = {
      coordinates: [
        { latitude: 45.0, longitude: 5.0 },
        { latitude: 45.002, longitude: 5.002 }
      ],
      altitude: [100, 200],
      time: [0, 20]
    };

    const { getAllByTestId, getByTestId } = render(
      wrap(
        <MiniMapComponent
          stream={sampleStream}
          overlayStream={overlayStream}
          title="Overlay Comparison"
        />
      )
    );

    const primaryBadges = getAllByTestId('direction-arrow-badge-primary');
    const primaryChevrons = getAllByTestId('direction-arrow-chevron-primary');
    const overlayBadges = getAllByTestId('direction-arrow-badge-overlay');
    expect(primaryBadges).toHaveLength(5);
    expect(primaryChevrons).toHaveLength(5);
    expect(overlayBadges.length).toBeGreaterThanOrEqual(4);
    expect(primaryBadges[0].props.style.width).toBe(18);
    expect(primaryBadges[0].props.style.backgroundColor).toBe('#6D28D9');
    expect(primaryBadges[0].props.pointerEvents).toBe('none');
    expect(overlayBadges[0].props.style.width).toBe(16);
    expect(overlayBadges[0].props.style.backgroundColor).toBe('#1976D2');

    // Simulate zooming out via onRegionChangeComplete on MapView
    const mapView = getByTestId('mock-map-view');
    act(() => {
      mapView.props.onRegionChangeComplete({
        latitude: 45.001,
        longitude: 5.001,
        latitudeDelta: 0.05,
        longitudeDelta: 0.05
      });
    });

    const zoomedOutPrimaryBadges = getAllByTestId('direction-arrow-badge-primary');
    expect(zoomedOutPrimaryBadges[0].props.style.width).toBeLessThan(18);
  });

  it('suppresses direction arrows when showDirectionArrows is false', () => {
    const { queryAllByTestId } = render(
      wrap(
        <MiniMapComponent stream={sampleStream} showDirectionArrows={false} title="Trimmer Map" />
      )
    );

    expect(queryAllByTestId('direction-arrow-badge-primary')).toHaveLength(0);
    expect(queryAllByTestId('direction-arrow-badge-overlay')).toHaveLength(0);
  });

  it('renders Fit Route recenter button when showRecenterButton is true and map is ready', () => {
    const { getByText, queryByText } = render(
      wrap(
        <MiniMapComponent stream={sampleStream} showRecenterButton={true} title="Recenter Test" />
      )
    );

    expect(queryByText('Fit Route')).toBeNull();

    act(() => {
      jest.advanceTimersByTime(1100);
    });

    const recenterButton = getByText('Fit Route');
    expect(recenterButton).toBeTruthy();
    fireEvent.press(recenterButton);
  });
});
