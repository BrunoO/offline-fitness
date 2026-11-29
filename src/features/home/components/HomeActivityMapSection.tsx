import MiniMapComponent from '@/features/maps/components/MiniMapComponent';
import { ActivityStream } from '@/shared';
import React from 'react';
import { Text, View } from 'react-native';
import { createStyles } from '../screens/HomeScreen.styles';

export type HomeActivityMapProps = {
  stream: ActivityStream | undefined;
  isLoading: boolean;
  mapRefreshKey: number;
  activityId?: string;
  activityTitle: string;
  activityType?: string;
  isScreenFocused?: boolean;
  styles: ReturnType<typeof createStyles>;
};

export function HomeActivityMapSection({
  stream,
  isLoading,
  mapRefreshKey,
  activityId,
  activityTitle,
  activityType,
  isScreenFocused = true,
  styles
}: Readonly<HomeActivityMapProps>) {
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeaderRow}>
        <Text style={styles.sectionTitle}>Activity Map</Text>
      </View>
      <View style={styles.mapContainer}>
        {isLoading ? (
          <View style={styles.loadingContainer}>
            <Text style={styles.loadingText}>Loading map...</Text>
          </View>
        ) : null}
        {!isLoading && stream && isScreenFocused ? (
          <MiniMapComponent
            key={mapRefreshKey}
            stream={stream}
            activityId={activityId}
            title={activityTitle}
            activityType={activityType}
          />
        ) : null}
        {!isLoading && !stream ? (
          <View style={styles.noDataContainer}>
            <Text style={styles.noDataText}>No map data available</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
}
