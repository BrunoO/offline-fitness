import type { Ref } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';

export type Map3DModeType = 'HYBRID' | 'SATELLITE';

export interface Map3DCoordinate {
  latitude: number;
  longitude: number;
  altitude?: number;
}

export interface FlyoverProgressEventPayload {
  progress: number;
}

export interface Map3DErrorEventPayload {
  message: string;
}

export interface NativeSyntheticEvent<T> {
  nativeEvent: T;
}

export interface GoogleMaps3DViewRef {
  restartFlyover: () => Promise<void>;
  seekTo: (progress: number) => Promise<void>;
}

export interface GoogleMaps3DNativeViewProps {
  ref?: Ref<GoogleMaps3DViewRef>;
  coordinates: Map3DCoordinate[];
  strokeColor?: string;
  strokeWidth?: number;
  isPlaying?: boolean;
  speedMultiplier?: number;
  baseSpeedMps?: number;
  cameraTilt?: number;
  cameraRange?: number;
  customCameraMode?: boolean;
  /** Whole-route high-angle overview with slow orbit. */
  dioramaMode?: boolean;
  /** Stable per-screen key used to retain custom framing across 3D view remounts. */
  customPoseKey?: string;
  mapMode?: Map3DModeType;
  initialProgress?: number;
  onMapReady?: () => void;
  onMapError?: (event: NativeSyntheticEvent<Map3DErrorEventPayload>) => void;
  onFlyoverProgress?: (event: NativeSyntheticEvent<FlyoverProgressEventPayload>) => void;
  onFlyoverComplete?: () => void;
  onUserInteraction?: () => void;
  style?: StyleProp<ViewStyle>;
}
