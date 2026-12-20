import FlyoverControls from '@/features/maps/components/FlyoverControls';
import { ThemeProvider } from '@/theme/ThemeProvider';
import type Slider from '@react-native-community/slider';
import { fireEvent, render } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import React from 'react';

jest.mock('@react-native-community/slider', () => {
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return function MockSlider(props: React.ComponentProps<typeof Slider>) {
    return (
      <View
        testID="mock-slider"
        accessibilityValue={props.accessibilityValue}
        style={props.style}
      />
    );
  };
});

jest.mock('@expo/vector-icons', () => ({
  Ionicons: 'Ionicons'
}));

const wrap = (ui: React.ReactElement) => <ThemeProvider>{ui}</ThemeProvider>;

describe('FlyoverControls', () => {
  it('triggers onTogglePlay when play/pause button is pressed', () => {
    const onTogglePlay = jest.fn();
    const { getByLabelText } = render(
      wrap(
        <FlyoverControls
          isPlaying={false}
          progress={0.2}
          speedMultiplier={1}
          onTogglePlay={onTogglePlay}
          onRestart={jest.fn()}
          onSeek={jest.fn()}
          onSetSpeed={jest.fn()}
        />
      )
    );

    const playBtn = getByLabelText('Play flyover');
    fireEvent.press(playBtn);
    expect(onTogglePlay).toHaveBeenCalledTimes(1);
  });

  it('triggers onRestart when restart button is pressed', () => {
    const onRestart = jest.fn();
    const { getByLabelText } = render(
      wrap(
        <FlyoverControls
          isPlaying={true}
          progress={0.5}
          speedMultiplier={1}
          onTogglePlay={jest.fn()}
          onRestart={onRestart}
          onSeek={jest.fn()}
          onSetSpeed={jest.fn()}
        />
      )
    );

    const restartBtn = getByLabelText('Restart flyover from beginning');
    fireEvent.press(restartBtn);
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  it('triggers onSetSpeed when speed pills are pressed', () => {
    const onSetSpeed = jest.fn();
    const { getByLabelText } = render(
      wrap(
        <FlyoverControls
          isPlaying={false}
          progress={0}
          speedMultiplier={1}
          onTogglePlay={jest.fn()}
          onRestart={jest.fn()}
          onSeek={jest.fn()}
          onSetSpeed={onSetSpeed}
        />
      )
    );

    const speed2x = getByLabelText('2 times speed');
    fireEvent.press(speed2x);
    expect(onSetSpeed).toHaveBeenCalledWith(2);

    const speedHalfX = getByLabelText('0.5 times speed');
    fireEvent.press(speedHalfX);
    expect(onSetSpeed).toHaveBeenCalledWith(0.5);
  });

  it('renders elevation profile sparkline as one accessible 44pt scrub strip', () => {
    const onSeek = jest.fn();
    const onSlidingStart = jest.fn();
    const onSlidingComplete = jest.fn();
    const { getByTestId, getByLabelText, queryByLabelText } = render(
      wrap(
        <FlyoverControls
          isPlaying={false}
          progress={0.25}
          speedMultiplier={1}
          elevationProfile={[0.2, 0.5, 0.8, 1.0, 0.6]}
          onTogglePlay={jest.fn()}
          onRestart={jest.fn()}
          onSeek={onSeek}
          onSetSpeed={jest.fn()}
          onSlidingStart={onSlidingStart}
          onSlidingComplete={onSlidingComplete}
        />
      )
    );

    const sparkline = getByTestId('flyover-elevation-sparkline');
    expect(sparkline).toBeTruthy();
    expect(getByTestId('flyover-elevation-bar-2')).toBeTruthy();
    // Individual ~9px bar buttons are gone; the row itself is the touch/accessibility target.
    expect(queryByLabelText('Seek to 50% distance')).toBeNull();
    const accessible = getByLabelText('Elevation profile scrubber');
    expect(accessible.props.accessibilityRole).toBe('adjustable');
    expect(accessible.props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 25,
      text: '25% of route'
    });

    fireEvent(sparkline, 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 327, height: 44 } }
    });
    fireEvent(sparkline, 'responderRelease', { nativeEvent: { locationX: 163.5 } });

    expect(onSlidingStart).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek.mock.calls[0][0]).toBeCloseTo(0.5, 5);
    expect(onSlidingComplete).toHaveBeenCalledTimes(1);
    expect(onSlidingComplete.mock.calls[0][0]).toBeCloseTo(0.5, 5);
  });

  it('supports increment and decrement accessibility actions on the sparkline', () => {
    const onSeek = jest.fn();
    const onSlidingComplete = jest.fn();
    const { getByLabelText } = render(
      wrap(
        <FlyoverControls
          isPlaying={false}
          progress={0.25}
          speedMultiplier={1}
          elevationProfile={[0.2, 0.5, 0.8, 1.0, 0.6]}
          onTogglePlay={jest.fn()}
          onRestart={jest.fn()}
          onSeek={onSeek}
          onSetSpeed={jest.fn()}
          onSlidingComplete={onSlidingComplete}
        />
      )
    );

    const sparkline = getByLabelText('Elevation profile scrubber');
    fireEvent(sparkline, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(onSeek.mock.calls[0][0]).toBeCloseTo(0.3, 5);
    expect(onSlidingComplete.mock.calls[0][0]).toBeCloseTo(0.3, 5);

    fireEvent(sparkline, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    expect(onSeek.mock.calls[1][0]).toBeCloseTo(0.2, 5);
  });

  it('gives speed pills at least 44 pt touch targets', () => {
    const { getByLabelText } = render(
      wrap(
        <FlyoverControls
          isPlaying={false}
          progress={0}
          speedMultiplier={1}
          onTogglePlay={jest.fn()}
          onRestart={jest.fn()}
          onSeek={jest.fn()}
          onSetSpeed={jest.fn()}
        />
      )
    );

    const pillStyle = StyleSheet.flatten(getByLabelText('1 times speed').props.style);
    expect(pillStyle.minHeight).toBeGreaterThanOrEqual(44);
    expect(pillStyle.minWidth).toBeGreaterThanOrEqual(44);
  });

  it('exposes the current route progress value on the slider', () => {
    const { getByTestId } = render(
      wrap(
        <FlyoverControls
          isPlaying={false}
          progress={0.42}
          speedMultiplier={1}
          onTogglePlay={jest.fn()}
          onRestart={jest.fn()}
          onSeek={jest.fn()}
          onSetSpeed={jest.fn()}
        />
      )
    );

    expect(getByTestId('mock-slider').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 42,
      text: '42% of route'
    });
  });
});
