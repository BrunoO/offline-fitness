import FlyoverHeader from '@/features/maps/components/FlyoverHeader';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { render } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import React from 'react';

jest.mock('@expo/vector-icons', () => ({
  Ionicons: 'Ionicons'
}));

const wrap = (ui: React.ReactElement) => <ThemeProvider>{ui}</ThemeProvider>;

describe('FlyoverHeader', () => {
  const baseProps = {
    title: 'Walk 09:00',
    mapType: 'hybrid' as const,
    renderMode: '3d' as const,
    cameraMode: 'follow' as const,
    onClose: jest.fn(),
    onCycleMapType: jest.fn(),
    onCycleCameraMode: jest.fn(),
    onToggleRenderMode: jest.fn(),
    onToggleTheaterMode: jest.fn(),
    topInset: 24
  };

  it('does not render the activity title in the crowded action row', () => {
    const { queryByText } = render(wrap(<FlyoverHeader {...baseProps} />));

    expect(queryByText('Walk 09:00')).toBeNull();
  });

  it('labels the Diorama 3D camera mode', () => {
    const { getByLabelText } = render(wrap(<FlyoverHeader {...baseProps} cameraMode="diorama" />));

    expect(getByLabelText('Camera mode: Diorama. Tap to change.')).toBeTruthy();
  });

  it('keeps the activity title announced on the close button accessibility label', () => {
    const { getByLabelText } = render(wrap(<FlyoverHeader {...baseProps} />));

    expect(getByLabelText('Close flyover: Walk 09:00')).toBeTruthy();
    expect(getByLabelText('Flyover mode: 3D. Tap to switch to 2.5D.')).toBeTruthy();
    expect(getByLabelText('Camera mode: Follow. Tap to change.')).toBeTruthy();
    expect(getByLabelText('Map type: hybrid. Tap to change.')).toBeTruthy();
  });

  it('gives icon buttons and header action pills at least 44 pt touch targets', () => {
    const { getByLabelText } = render(wrap(<FlyoverHeader {...baseProps} />));

    const closeStyle = StyleSheet.flatten(getByLabelText('Close flyover: Walk 09:00').props.style);
    const theaterStyle = StyleSheet.flatten(
      getByLabelText('Hide controls for theater mode').props.style
    );
    const modePillStyle = StyleSheet.flatten(
      getByLabelText('Flyover mode: 3D. Tap to switch to 2.5D.').props.style
    );

    expect(closeStyle.width).toBeGreaterThanOrEqual(44);
    expect(closeStyle.height).toBeGreaterThanOrEqual(44);
    expect(theaterStyle.width).toBeGreaterThanOrEqual(44);
    expect(theaterStyle.height).toBeGreaterThanOrEqual(44);
    expect(modePillStyle.minHeight).toBeGreaterThanOrEqual(44);
  });
});
