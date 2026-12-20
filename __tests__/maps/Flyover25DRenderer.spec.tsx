import Flyover25DRenderer from '@/features/maps/components/Flyover25DRenderer';
import { FlyoverPoint, FlyoverTrack } from '@/features/maps/types/flyover.types';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { act, render } from '@testing-library/react-native';
import React from 'react';

jest.mock('@/features/maps/services/googleMapsKey', () => ({
  HAS_GOOGLE_MAPS_KEY: true
}));

jest.mock('@expo/vector-icons', () => ({
  Ionicons: 'Ionicons'
}));

const mockMaps = jest.requireMock('react-native-maps') as {
  __mockAnimateCamera: jest.Mock;
  __mockFitToCoordinates: jest.Mock;
};

const point = (overrides: Partial<FlyoverPoint> = {}): FlyoverPoint => ({
  latitude: 45,
  longitude: 5,
  altitude: 100,
  time: 0,
  distance: 0,
  speed: 5,
  bearing: 90,
  smoothBearing: 90,
  pitch: 60,
  ...overrides
});

const track: FlyoverTrack = {
  points: [
    point(),
    point({
      latitude: 45.01,
      longitude: 5.01,
      time: 10,
      distance: 1400,
      bearing: 45,
      smoothBearing: 45
    })
  ],
  totalDistance: 1400,
  totalDuration: 10,
  minAltitude: 100,
  maxAltitude: 100,
  maxSpeed: 5
};

const stream = {
  coordinates: [
    { latitude: 45, longitude: 5 },
    { latitude: 45.01, longitude: 5.01 }
  ],
  altitude: [100, 100],
  time: [0, 10]
};

const wrap = (ui: React.ReactElement) => <ThemeProvider>{ui}</ThemeProvider>;

describe('Flyover25DRenderer', () => {
  beforeEach(() => {
    mockMaps.__mockAnimateCamera.mockClear();
    mockMaps.__mockFitToCoordinates.mockClear();
  });

  it('throttles follow camera updates and lets forceCameraTick bypass the throttle once', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { getByTestId, rerender } = render(
      wrap(
        <Flyover25DRenderer
          stream={stream}
          track={track}
          currentPoint={track.points[0]}
          traveledCoordinates={stream.coordinates}
          mapType="standard"
          cameraMode="follow"
          active
        />
      )
    );

    act(() => {
      getByTestId('mock-map-view').props.onMapReady();
    });
    // Mount effect + forced onMapReady each animate once.
    expect(mockMaps.__mockAnimateCamera).toHaveBeenCalledTimes(2);

    // Moving the point within the 450 ms throttle window does not animate the camera.
    nowSpy.mockReturnValue(1_000_100);
    rerender(
      wrap(
        <Flyover25DRenderer
          stream={stream}
          track={track}
          currentPoint={track.points[1]}
          traveledCoordinates={stream.coordinates}
          mapType="standard"
          cameraMode="follow"
          active
        />
      )
    );
    expect(mockMaps.__mockAnimateCamera).toHaveBeenCalledTimes(2);

    // A new forceCameraTick forces an update immediately, but only once per tick.
    nowSpy.mockReturnValue(1_000_150);
    rerender(
      wrap(
        <Flyover25DRenderer
          stream={stream}
          track={track}
          currentPoint={track.points[1]}
          traveledCoordinates={stream.coordinates}
          mapType="standard"
          cameraMode="follow"
          active
          forceCameraTick={1}
        />
      )
    );
    expect(mockMaps.__mockAnimateCamera).toHaveBeenCalledTimes(3);

    // Re-rendering with the same tick value does not re-fire the force effect.
    rerender(
      wrap(
        <Flyover25DRenderer
          stream={stream}
          track={track}
          currentPoint={track.points[1]}
          traveledCoordinates={stream.coordinates}
          mapType="standard"
          cameraMode="follow"
          active
          forceCameraTick={1}
        />
      )
    );
    expect(mockMaps.__mockAnimateCamera).toHaveBeenCalledTimes(3);

    // After the throttle window, normal follow updates resume.
    nowSpy.mockReturnValue(1_000_700);
    rerender(
      wrap(
        <Flyover25DRenderer
          stream={stream}
          track={track}
          currentPoint={point({ latitude: 45.02, longitude: 5.02, distance: 3000 })}
          traveledCoordinates={stream.coordinates}
          mapType="standard"
          cameraMode="follow"
          active
          forceCameraTick={1}
        />
      )
    );
    expect(mockMaps.__mockAnimateCamera).toHaveBeenCalledTimes(4);

    nowSpy.mockRestore();
  });

  it('only fits the overview map on force ticks', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { getByTestId, rerender } = render(
      wrap(
        <Flyover25DRenderer
          stream={stream}
          track={track}
          currentPoint={track.points[0]}
          traveledCoordinates={stream.coordinates}
          mapType="standard"
          cameraMode="overview"
          active
        />
      )
    );

    act(() => {
      getByTestId('mock-map-view').props.onMapReady();
    });
    expect(mockMaps.__mockFitToCoordinates).toHaveBeenCalledTimes(1);
    expect(mockMaps.__mockAnimateCamera).not.toHaveBeenCalled();

    rerender(
      wrap(
        <Flyover25DRenderer
          stream={stream}
          track={track}
          currentPoint={track.points[1]}
          traveledCoordinates={stream.coordinates}
          mapType="standard"
          cameraMode="overview"
          active
        />
      )
    );
    expect(mockMaps.__mockFitToCoordinates).toHaveBeenCalledTimes(1);

    nowSpy.mockRestore();
  });
});
