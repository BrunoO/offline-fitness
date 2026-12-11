import { getActivityStreams } from '@/features/activities/services/fetchAndStoreStreams';
import {
  computeHeartRateZoneDistribution,
  HeartRateZoneDistribution,
  HeartRateZonesCard,
  resolveMaxHeartRate
} from '@/features/heart-rate';
import MiniMapComponent from '@/features/maps/components/MiniMapComponent';
import { useUserProfile } from '@/features/profile';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import Slider from '@react-native-community/slider';
import * as Haptics from 'expo-haptics';
import React, { JSX, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Button,
  Modal,
  Pressable,
  ScrollView,
  Text,
  TouchableOpacity,
  View
} from 'react-native';
// Reverted: no gesture handler for chart zoom
import {
  Activity,
  activityUtcMs,
  compareActivitiesByUtcAsc,
  formatActivityLocalDateTime,
  calculatePaceMinPerKm,
  calculateSpeedKmh,
  calculateTrendLine,
  findSimilarActivities,
  formatActivityRate,
  formatPace,
  getDefaultIoUThreshold,
  isPaceSport,
  ActivityStream,
  getActivityIcon,
  LatLng,
  seconds_to_label,
  simpleLogger
} from '@/shared';
import { haversineDistance } from '@/features/maps/services/flyoverInterpolator';
import { exportData } from '@/shared/services/exportData';
import { findSimilarActivitiesByTrack } from '@/shared/services/trackComparison';
import { createChartTheme, useTheme } from '@/theme';
import { createStyles } from './ActivityAnalysisView.styles';
import { useLoadedStream } from '../hooks/useLoadedStream';
import { computeStreamSplits, StreamSplit } from '../services/computeStreamSplits';
import {
  LineSegment,
  VictoryAxis,
  VictoryChart,
  VictoryCursorContainer,
  VictoryLine,
  VictoryScatter,
  VictoryZoomContainer
} from 'victory-native';

/**
 * Formats a time value in hours to a string in the format "h:mm".
 * @param tick The time value in hours.
 * @returns The formatted time string.
 */
const formatTime = (tick: number) => {
  const hours = Math.floor(tick);
  const minutes = Math.floor((tick - hours) * 60);
  return `${hours}:${minutes}`;
};

/**
 * Component for displaying similar activities with icons and controls
 */
function SimilarActivitiesHeader({
  similarActivities,
  trackSimilarCount,
  trackReverseCount,
  trackSimilarityThreshold,
  onOpenSettings,
  onExport
}: Readonly<{
  similarActivities: Activity[];
  trackSimilarCount: number;
  trackReverseCount: number;
  trackSimilarityThreshold: number;
  onOpenSettings: () => void;
  onExport: () => void;
}>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const filterPercentage = Math.round(trackSimilarityThreshold * 100);

  return (
    <View
      style={{
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: 8
      }}
    >
      <View style={styles.headerBadgeRow}>
        <View style={styles.headerBadgeArea}>
          <MaterialCommunityIcons name="map-marker-outline" size={14} color={theme.textMuted} />
          <Text style={styles.headerBadgeText}>{`${similarActivities.length} area`}</Text>
        </View>
        <View style={styles.headerBadgeTrack}>
          <MaterialCommunityIcons name="routes" size={14} color={theme.success} />
          <Text style={styles.headerBadgeTrackText}>{`${trackSimilarCount} route`}</Text>
        </View>
        {trackReverseCount > 0 ? (
          <View style={styles.headerBadgeReverse}>
            <MaterialCommunityIcons name="swap-horizontal" size={15} color={theme.chartReverse} />
            <Text style={styles.headerBadgeReverseText}>{`${trackReverseCount} rev`}</Text>
          </View>
        ) : null}
      </View>

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <TouchableOpacity
          onPress={onOpenSettings}
          accessibilityRole="button"
          accessibilityLabel={`Matching sensitivity filters, current threshold ${filterPercentage} percent`}
          style={styles.filterPill}
        >
          <MaterialCommunityIcons name="tune-variant" size={14} color={theme.primary} />
          <Text style={styles.filterPillText}>{`Filter (${filterPercentage}%)`}</Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={onExport}
          accessibilityRole="button"
          accessibilityLabel="Export similar activities"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={{ padding: 4 }}
        >
          <MaterialCommunityIcons name="application-export" size={22} color={theme.textMuted} />
        </TouchableOpacity>
      </View>
    </View>
  );
}

/**
 * Component for displaying the list of similar activities
 */
function SimilarActivitiesList({
  similarActivities,
  similarActivitiesByTrack,
  trackSimilarityThreshold,
  selectedActivityId,
  comparisonColor,
  onActivityPress
}: Readonly<{
  similarActivities: Activity[];
  similarActivitiesByTrack: { activity: Activity; similarity: number; reversed: boolean }[];
  trackSimilarityThreshold: number;
  selectedActivityId?: string | null;
  comparisonColor?: string;
  onActivityPress: (activity: Activity) => void;
}>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const activeColor = comparisonColor ?? theme.info;
  // Index track-similarity results by activity id once (O(n)) instead of an
  // O(n) .find() inside the render loop (O(n^2) for large similar sets).
  const trackSimilarityById = useMemo(() => {
    const map = new Map<string, { activity: Activity; similarity: number; reversed: boolean }>();
    similarActivitiesByTrack.forEach(entry => {
      map.set(entry.activity.id, entry);
    });
    return map;
  }, [similarActivitiesByTrack]);
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ width: '100%' }}
      contentContainerStyle={{ paddingHorizontal: 10 }}
    >
      {similarActivities.map(activity => {
        const isSelected = selectedActivityId === activity.id;
        const similarByTrackInfo = trackSimilarityById.get(activity.id);
        const isSimilar =
          !!similarByTrackInfo && similarByTrackInfo.similarity >= trackSimilarityThreshold;
        const isReversed = isSimilar && similarByTrackInfo.reversed;
        const isSameDirection = isSimilar && !similarByTrackInfo.reversed;

        let cardStyle = null;
        if (isSameDirection) {
          cardStyle = styles.similarActivityItemTrackMatch;
        } else if (isReversed) {
          cardStyle = styles.similarActivityItemTrackReverseMatch;
        }

        return (
          <Pressable
            key={activity.id}
            accessibilityRole="button"
            accessibilityState={{ selected: isSelected }}
            accessibilityLabel={`${activity.name}, ${isSelected ? 'selected for comparison, tap to deselect' : 'tap to compare'}`}
            onPress={() => onActivityPress(activity)}
          >
            <View
              style={[
                styles.similarActivityItem,
                cardStyle,
                isSelected
                  ? [styles.similarActivityItemSelected, { borderColor: activeColor }]
                  : null
              ]}
            >
              <View style={styles.similarActivityItemHeaderRow}>
                <Text selectable style={styles.similarActivityItemTitle}>
                  {activity.name}
                </Text>
                {isSelected ? (
                  <View style={[styles.similarActivityItemBadge, { backgroundColor: activeColor }]}>
                    <Text style={styles.similarActivityItemBadgeText}>Comparing</Text>
                  </View>
                ) : null}
              </View>
              <Text selectable style={styles.similarActivityItemText}>
                Date: {formatActivityLocalDateTime(activity)}
              </Text>
              <Text selectable style={styles.similarActivityItemText}>
                Distance: {(activity.distance / 1000).toFixed(1)} km
              </Text>
              {similarByTrackInfo ? (
                <Text selectable style={styles.similarActivityItemText}>
                  Similarity: {similarByTrackInfo.similarity.toFixed(2)}
                  {isReversed ? ' (⇄ reverse)' : ''}
                </Text>
              ) : null}
              <Text selectable style={styles.similarActivityItemText}>
                {isPaceSport(activity.type) ? 'Average Pace' : 'Average Speed'}:{' '}
                {formatActivityRate(
                  activity.distance,
                  activity.moving_time || activity.elapsed_time,
                  activity.type
                )}
              </Text>
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/**
 * Component for displaying the speed trend chart
 */
function SpeedTrendChart({
  item,
  similarActivities,
  similarActivitiesByTrack,
  trackSimilarityThreshold,
  trackTrendLineData,
  mapWidth
}: Readonly<{
  item: Activity;
  similarActivities: Activity[];
  similarActivitiesByTrack: { activity: Activity; similarity: number; reversed: boolean }[];
  trackSimilarityThreshold: number;
  trackTrendLineData: { x: Date; y: number }[];
  mapWidth: number;
}>): JSX.Element {
  const theme = useTheme();
  const chartTheme = useMemo(() => createChartTheme(theme), [theme]);
  const paceSport = isPaceSport(item.type);

  // Scatter data is a sort+map over activities; memoize so VictoryScatter keeps
  // a stable data reference (the compiler can't see through the chained calls).
  const scatterData = useMemo(
    () =>
      [item, ...similarActivities]
        .sort(compareActivitiesByUtcAsc)
        .map(a => ({
          x: new Date(activityUtcMs(a)),
          y: paceSport
            ? calculatePaceMinPerKm(a.distance, a.moving_time || a.elapsed_time)
            : calculateSpeedKmh(a.distance, a.moving_time || a.elapsed_time),
          activity: a
        }))
        .filter(point => point.y > 0),
    [item, similarActivities, paceSport]
  );

  // Precompute qualifying track classifications so the per-point fill check is O(1)
  const { qualifyingTrackIds, qualifyingReverseTrackIds } = useMemo(() => {
    const sameDir = new Set<string>();
    const revDir = new Set<string>();
    for (const entry of similarActivitiesByTrack) {
      if (entry.similarity >= trackSimilarityThreshold) {
        if (entry.reversed) {
          revDir.add(entry.activity.id);
        } else {
          sameDir.add(entry.activity.id);
        }
      }
    }
    return { qualifyingTrackIds: sameDir, qualifyingReverseTrackIds: revDir };
  }, [similarActivitiesByTrack, trackSimilarityThreshold]);

  if (similarActivities.length === 0) return <></>;

  return (
    <VictoryChart
      theme={chartTheme}
      width={mapWidth}
      minDomain={paceSport ? undefined : { y: 0 }}
      containerComponent={<VictoryZoomContainer zoomDimension="x" allowZoom allowPan />}
    >
      <VictoryAxis
        label="Date"
        tickFormat={x => new Date(x).toLocaleDateString()}
        style={{
          axisLabel: { padding: 30 },
          tickLabels: { angle: -45, textAnchor: 'end' }
        }}
      />
      <VictoryAxis
        dependentAxis
        label={paceSport ? 'Avg Pace (min/km)' : 'Avg Speed (km/h)'}
        tickFormat={paceSport ? (y: number) => formatPace(y) : undefined}
        style={{
          axisLabel: { padding: 40 }
        }}
      />
      <VictoryScatter
        data={scatterData}
        style={{
          data: {
            fill: ({ datum }) => {
              if (datum.activity.id === item.id) {
                return theme.danger;
              }
              if (qualifyingTrackIds.has(datum.activity.id)) {
                return theme.success;
              }
              if (qualifyingReverseTrackIds.has(datum.activity.id)) {
                return theme.chartReverse;
              }
              return theme.info;
            }
          }
        }}
      />
      {trackTrendLineData.length > 0 ? (
        <VictoryLine
          data={trackTrendLineData}
          style={{
            data: { stroke: theme.success, strokeWidth: 2, strokeDasharray: '2' }
          }}
        />
      ) : null}
    </VictoryChart>
  );
}

/**
 * Component for displaying altitude chart
 */
function AltitudeChart({
  altitudeDataXY,
  mapWidth,
  hasDistanceAxis = false,
  scrubX,
  onScrubChange
}: Readonly<{
  altitudeDataXY: { x: number; y: number }[] | undefined;
  mapWidth: number;
  hasDistanceAxis?: boolean;
  scrubX?: number | null;
  onScrubChange?: (x: number | null) => void;
}>): JSX.Element {
  const theme = useTheme();
  const chartTheme = useMemo(() => createChartTheme(theme), [theme]);
  if (!altitudeDataXY || altitudeDataXY.length === 0) {
    return <Text style={{ color: theme.textMuted, padding: 10 }}>No altitude data available</Text>;
  }

  const xAxisLabel = hasDistanceAxis ? 'Distance (km)' : 'Time (h:min)';
  const tickFormatter = hasDistanceAxis ? (d: number) => d.toFixed(1) : formatTime;

  const containerComponent = onScrubChange ? (
    <VictoryCursorContainer
      cursorDimension="x"
      defaultCursorValue={scrubX ?? undefined}
      cursorComponent={
        <LineSegment
          style={{
            stroke: theme.primary,
            strokeWidth: 2,
            strokeDasharray: '4, 4'
          }}
        />
      }
      onCursorChange={value => {
        if (typeof value === 'number') {
          onScrubChange(value);
        } else if (
          value &&
          typeof value === 'object' &&
          'x' in value &&
          typeof (value as { x: unknown }).x === 'number'
        ) {
          onScrubChange((value as { x: number }).x);
        } else {
          onScrubChange(null);
        }
      }}
    />
  ) : undefined;

  return (
    <VictoryChart theme={chartTheme} width={mapWidth} containerComponent={containerComponent}>
      <VictoryAxis
        label={xAxisLabel}
        tickFormat={tickFormatter}
        style={{
          axisLabel: { padding: 30 }
        }}
      />
      <VictoryAxis
        dependentAxis
        label="Altitude (m)"
        style={{
          axisLabel: { padding: 40 }
        }}
      />
      <VictoryLine
        data={altitudeDataXY}
        style={{
          data: { stroke: theme.danger }
        }}
      />
    </VictoryChart>
  );
}

/**
 * Maps the heart-rate series onto hours-since-start.
 *
 * The series is aligned with `time` and carries `null` for points without a
 * reading, so gaps are skipped instead of being drawn as 0 bpm (which would
 * collapse the chart's y-domain).
 */
function buildHeartRateXY(
  heartRateData: (number | null)[],
  timeData: number[]
): { x: number; y: number }[] {
  const hasTime = Array.isArray(timeData) && timeData.length > 0;
  const pointCount = heartRateData.length;
  const points: { x: number; y: number }[] = [];
  for (let i = 0; i < pointCount; i++) {
    const bpm = heartRateData[i];
    if (bpm === null) {
      continue;
    }
    // Fall back to the sample index when no time series is available, so
    // heart-rate-only activities still get a chart.
    const x = hasTime && timeData[i] !== undefined ? timeData[i] / 3600 : i;
    points.push({ x, y: bpm });
  }
  return points;
}

/**
 * Component for displaying heart-rate chart
 */
function HeartRateChart({
  heartRateDataXY,
  mapWidth,
  hasTimeAxis = true
}: Readonly<{
  heartRateDataXY: { x: number; y: number }[];
  mapWidth: number;
  hasTimeAxis?: boolean;
}>): JSX.Element | null {
  const theme = useTheme();
  const chartTheme = useMemo(() => createChartTheme(theme), [theme]);
  if (!heartRateDataXY || heartRateDataXY.length === 0) {
    return null;
  }

  return (
    <VictoryChart theme={chartTheme} width={mapWidth}>
      <VictoryAxis
        label={hasTimeAxis ? 'Time (h:min)' : 'Sample'}
        tickFormat={hasTimeAxis ? formatTime : (t: number) => String(Math.round(t))}
        style={{
          axisLabel: { padding: 30 }
        }}
      />
      <VictoryAxis
        dependentAxis
        label="Heart rate (bpm)"
        style={{
          axisLabel: { padding: 40 }
        }}
      />
      <VictoryLine
        data={heartRateDataXY}
        style={{
          data: { stroke: theme.danger }
        }}
      />
    </VictoryChart>
  );
}

/**
 * Component for displaying elevation gain chart
 */
function ElevationGainChart({
  elevationGain,
  mapWidth,
  hasDistanceAxis = false
}: Readonly<{
  elevationGain: { x: number; y: number }[] | undefined;
  mapWidth: number;
  hasDistanceAxis?: boolean;
}>): JSX.Element {
  const theme = useTheme();
  const chartTheme = useMemo(() => createChartTheme(theme), [theme]);
  if (!elevationGain || elevationGain.length === 0) {
    return (
      <Text style={{ color: theme.textMuted, padding: 10 }}>No elevation gain data available</Text>
    );
  }

  const xAxisLabel = hasDistanceAxis ? 'Distance (km)' : 'Time (h:min)';
  const tickFormatter = hasDistanceAxis ? (d: number) => d.toFixed(1) : formatTime;

  return (
    <VictoryChart theme={chartTheme} width={mapWidth}>
      <VictoryAxis
        label={xAxisLabel}
        tickFormat={tickFormatter}
        style={{
          axisLabel: { padding: 30 }
        }}
      />
      <VictoryAxis
        dependentAxis
        label="Gain (m)"
        style={{
          axisLabel: { padding: 40 }
        }}
      />
      <VictoryLine
        data={elevationGain}
        style={{
          data: { stroke: theme.info }
        }}
      />
    </VictoryChart>
  );
}

type AnalysisTab = 'overview' | 'charts' | 'routes';

interface AnalysisTabBarProps {
  activeTab: AnalysisTab;
  onSelectTab: (tab: AnalysisTab) => void;
  similarCount: number;
}

function AnalysisTabBar({
  activeTab,
  onSelectTab,
  similarCount
}: Readonly<AnalysisTabBarProps>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const tabs: { key: AnalysisTab; label: string }[] = [
    { key: 'routes', label: similarCount > 0 ? `Matches (${similarCount})` : 'Matches' },
    { key: 'overview', label: 'Overview' },
    { key: 'charts', label: 'Telemetry' }
  ];

  return (
    <View style={styles.tabBarContainer}>
      <View style={styles.tabBarTrack}>
        {tabs.map(tab => {
          const isActive = tab.key === activeTab;
          return (
            <Pressable
              key={tab.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: isActive }}
              accessibilityLabel={`${tab.label} section`}
              style={[styles.tabButton, isActive ? styles.tabButtonActive : null]}
              onPress={() => {
                if (!isActive) {
                  void Haptics.selectionAsync().catch(() => undefined);
                  onSelectTab(tab.key);
                }
              }}
            >
              <Text style={[styles.tabLabel, isActive ? styles.tabLabelActive : null]}>
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/**
 * Binary searches the closest data point in a monotonic or semi-monotonic series.
 */
function findNearestProfileIndex(series: { x: number; y: number }[], targetX: number): number {
  if (series.length === 0) return -1;
  let low = 0;
  let high = series.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const midX = series[mid].x;
    if (midX < targetX) {
      low = mid + 1;
    } else if (midX > targetX) {
      high = mid - 1;
    } else {
      return mid;
    }
  }
  const clampLow = Math.max(0, Math.min(series.length - 1, low));
  const clampHigh = Math.max(0, Math.min(series.length - 1, high));
  const distLow = Math.abs(series[clampLow].x - targetX);
  const distHigh = Math.abs(series[clampHigh].x - targetX);
  return distLow < distHigh ? clampLow : clampHigh;
}

/**
 * Calculates cumulative X values for profile charts: cumulative km if coordinates are valid,
 * otherwise elapsed time in hours.
 */
function buildProfileXValues(
  n: number,
  coordinates?: LatLng[],
  timeData?: number[]
): { xValues: number[]; hasDistanceAxis: boolean } {
  const canUseDistance = Array.isArray(coordinates) && coordinates.length === n && n > 1;
  const xValues: number[] = new Array(n);

  if (canUseDistance) {
    let cumMeters = 0;
    xValues[0] = 0;
    for (let i = 1; i < n; i++) {
      cumMeters += haversineDistance(coordinates[i - 1], coordinates[i]);
      xValues[i] = cumMeters / 1000;
    }
  } else {
    for (let i = 0; i < n; i++) {
      xValues[i] = (timeData?.[i] ?? i) / 3600;
    }
  }

  return { xValues, hasDistanceAxis: canUseDistance };
}

/**
 * Calculates cumulative elevation gain series using deadband hysteresis.
 */
function buildElevationGainSeries(
  altitudeData: number[],
  xValues: number[],
  totalGain: number
): { x: number; y: number }[] {
  const n = altitudeData.length;
  const elGain: { x: number; y: number }[] = [];

  if (totalGain === 0) {
    for (let i = 0; i < n; i++) {
      elGain.push({ x: xValues[i], y: 0 });
    }
    return elGain;
  }

  let sumGain = 0;
  const HYSTERESIS_THRESHOLD = 1.5;
  let anchor: number | null = null;

  for (let i = 0; i < n; i++) {
    const y = altitudeData[i];
    if (i === 0) {
      anchor = y;
      elGain.push({ x: xValues[i], y: 0 });
    } else if (anchor !== null) {
      const delta = y - anchor;
      if (delta >= HYSTERESIS_THRESHOLD) {
        sumGain += delta;
        anchor = y;
      } else if (delta <= -HYSTERESIS_THRESHOLD) {
        anchor = y;
      }
      elGain.push({ x: xValues[i], y: Math.round(sumGain * 10) / 10 });
    }
  }

  return elGain;
}

function computeDistanceDelta(displayMeters: number, baseMeters: number): string | null {
  const deltaDistKm = (displayMeters - baseMeters) / 1000;
  if (Math.abs(deltaDistKm) < 0.01) {
    return null;
  }
  return deltaDistKm > 0 ? `+${deltaDistKm.toFixed(2)} km` : `${deltaDistKm.toFixed(2)} km`;
}

function computeDurationDelta(
  durationSec: number,
  baseDurationSec: number
): { diffText: string | null; isFaster: boolean } {
  const deltaDurationSec = durationSec - baseDurationSec;
  if (Math.abs(deltaDurationSec) < 1) {
    return { diffText: null, isFaster: false };
  }
  const isFaster = deltaDurationSec < 0;
  const diffText =
    deltaDurationSec > 0
      ? `+${seconds_to_label(deltaDurationSec)}`
      : `-${seconds_to_label(Math.abs(deltaDurationSec))}`;
  return { diffText, isFaster };
}

function computeRateDelta(
  displayItem: Activity,
  baseItem: Activity,
  paceSport: boolean,
  durationSec: number,
  baseDurationSec: number
): { diffText: string | null; isBetter: boolean } {
  if (paceSport) {
    const basePace = calculatePaceMinPerKm(baseItem.distance, baseDurationSec);
    const compPace = calculatePaceMinPerKm(displayItem.distance, durationSec);
    if (basePace <= 0 || compPace <= 0) {
      return { diffText: null, isBetter: false };
    }
    const deltaSecPerKm = Math.round((compPace - basePace) * 60);
    if (Math.abs(deltaSecPerKm) < 1) {
      return { diffText: null, isBetter: false };
    }
    const isBetter = deltaSecPerKm < 0;
    const diffText =
      deltaSecPerKm < 0 ? `-${Math.abs(deltaSecPerKm)}s/km` : `+${deltaSecPerKm}s/km`;
    return { diffText, isBetter };
  }

  const baseSpeed = calculateSpeedKmh(baseItem.distance, baseDurationSec);
  const compSpeed = calculateSpeedKmh(displayItem.distance, durationSec);
  if (baseSpeed <= 0 || compSpeed <= 0) {
    return { diffText: null, isBetter: false };
  }
  const deltaSpeed = compSpeed - baseSpeed;
  if (Math.abs(deltaSpeed) < 0.1) {
    return { diffText: null, isBetter: false };
  }
  const isBetter = deltaSpeed > 0;
  const diffText =
    deltaSpeed > 0 ? `+${deltaSpeed.toFixed(1)} km/h` : `${deltaSpeed.toFixed(1)} km/h`;
  return { diffText, isBetter };
}

function computeElevationDelta(elevationGain: number, baseElevationGain: number): string | null {
  const deltaGain = elevationGain - baseElevationGain;
  if (Math.abs(deltaGain) < 1) {
    return null;
  }
  return deltaGain > 0 ? `+${deltaGain} m` : `${deltaGain} m`;
}

function HeroMetricItem({
  value,
  diffText,
  diffHighlight,
  label,
  baseReference,
  baseColor
}: Readonly<{
  value: string;
  diffText?: string | null;
  diffHighlight?: 'better' | 'worse';
  label: string;
  baseReference?: string | null;
  baseColor?: string;
}>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  let highlightStyle = null;
  if (diffHighlight === 'better') {
    highlightStyle = styles.heroMetricDiffBetter;
  } else if (diffHighlight === 'worse') {
    highlightStyle = styles.heroMetricDiffWorse;
  }

  return (
    <View style={styles.heroMetricItem}>
      <View style={styles.heroMetricValueRow}>
        <Text selectable style={styles.heroMetricValue}>
          {value}
        </Text>
        {diffText ? <Text style={[styles.heroMetricDiff, highlightStyle]}>{diffText}</Text> : null}
      </View>
      <Text style={styles.heroMetricLabel} numberOfLines={1}>
        {label}
        {baseReference ? (
          <Text style={[styles.heroMetricBaseReference, { color: baseColor ?? theme.primary }]}>
            {` (${baseReference})`}
          </Text>
        ) : null}
      </Text>
    </View>
  );
}

function buildHeroLabels(
  isComparing: boolean,
  paceSport: boolean,
  item: Activity,
  baseDurationSec: number,
  baseElevationGain: number
) {
  const baseDistanceKm = (item.distance / 1000).toFixed(2);
  const basePaceOrSpeedValue = formatActivityRate(item.distance, baseDurationSec, item.type);
  const paceOrSpeedLabel = paceSport ? 'Avg Pace' : 'Avg Speed';

  return {
    distanceLabel: 'Distance',
    distanceBaseRef: isComparing ? `Base: ${baseDistanceKm} km` : null,
    durationLabelFull: 'Moving Time',
    durationBaseRef: isComparing ? `Base: ${seconds_to_label(baseDurationSec)}` : null,
    rateLabelFull: paceOrSpeedLabel,
    rateBaseRef: isComparing ? `Base: ${basePaceOrSpeedValue}` : null,
    elevationLabel: 'Elevation Gain',
    elevationBaseRef: isComparing ? `Base: +${baseElevationGain} m` : null
  };
}

function buildHeroMetrics(item: Activity, comparedItem?: Activity | null) {
  const displayItem = comparedItem ?? item;
  const isComparing = !!comparedItem;

  const distanceKm = (displayItem.distance / 1000).toFixed(2);
  const durationSec = displayItem.moving_time || displayItem.elapsed_time || 0;
  const paceSport = isPaceSport(displayItem.type);
  const paceOrSpeedValue = formatActivityRate(displayItem.distance, durationSec, displayItem.type);
  const elevationGain = Math.round(displayItem.total_elevation_gain || 0);

  const baseDurationSec = item.moving_time || item.elapsed_time || 0;
  const baseElevationGain = Math.round(item.total_elevation_gain || 0);

  const distanceDiffText = isComparing
    ? computeDistanceDelta(displayItem.distance, item.distance)
    : null;
  const { diffText: durationDiffText, isFaster: durationIsFaster } = isComparing
    ? computeDurationDelta(durationSec, baseDurationSec)
    : { diffText: null, isFaster: false };
  const { diffText: rateDiffText, isBetter: rateIsBetter } = isComparing
    ? computeRateDelta(displayItem, item, paceSport, durationSec, baseDurationSec)
    : { diffText: null, isBetter: false };
  const elevationDiffText = isComparing
    ? computeElevationDelta(elevationGain, baseElevationGain)
    : null;

  const labels = buildHeroLabels(isComparing, paceSport, item, baseDurationSec, baseElevationGain);

  return {
    displayItem,
    isComparing,
    distanceKm,
    durationLabel: seconds_to_label(durationSec),
    paceOrSpeedValue,
    elevationGain,
    distanceDiffText,
    durationDiffText,
    durationIsFaster,
    rateDiffText,
    rateIsBetter,
    elevationDiffText,
    ...labels
  };
}

/**
 * Hero summary card displaying primary metrics (Distance, Time, Pace/Speed, Elevation).
 * When comparedItem is provided, displays the similar activity's metrics with comparison
 * deltas against the base activity without altering the card's dimensions or position.
 */
function ActivityHeroSummary({
  item,
  comparedItem,
  comparisonColor
}: Readonly<{
  item: Activity;
  comparedItem?: Activity | null;
  comparisonColor?: string;
}>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const m = buildHeroMetrics(item, comparedItem);
  const title = m.displayItem.name || m.displayItem.type;
  const activeComparisonColor = comparisonColor ?? theme.info;

  return (
    <View
      style={[
        styles.heroCard,
        m.isComparing ? [styles.heroCardComparing, { borderColor: activeComparisonColor }] : null
      ]}
    >
      <View style={styles.heroHeader}>
        <View
          style={[
            styles.heroIconContainer,
            m.isComparing
              ? [styles.heroIconContainerComparing, { borderColor: activeComparisonColor }]
              : null
          ]}
        >
          <Text style={styles.heroIcon}>{getActivityIcon(m.displayItem.type)}</Text>
        </View>
        <View style={styles.heroHeaderText}>
          <View style={styles.heroTitleRow}>
            {m.isComparing ? (
              <View
                testID="hero-comparison-dot"
                style={[styles.heroTitleDot, { backgroundColor: activeComparisonColor }]}
              />
            ) : null}
            <Text testID="hero-title" selectable style={styles.heroTitle} numberOfLines={1}>
              {title}
            </Text>
          </View>
          <Text selectable style={styles.heroSubtitle}>
            {formatActivityLocalDateTime(m.displayItem)}
          </Text>
        </View>
      </View>

      <View style={styles.heroGrid}>
        <HeroMetricItem
          value={`${m.distanceKm} km`}
          diffText={m.distanceDiffText}
          label={m.distanceLabel}
          baseReference={m.distanceBaseRef}
          baseColor={theme.primary}
        />
        <HeroMetricItem
          value={m.durationLabel}
          diffText={m.durationDiffText}
          diffHighlight={m.durationIsFaster ? 'better' : 'worse'}
          label={m.durationLabelFull}
          baseReference={m.durationBaseRef}
          baseColor={theme.primary}
        />
        <HeroMetricItem
          value={m.paceOrSpeedValue}
          diffText={m.rateDiffText}
          diffHighlight={m.rateIsBetter ? 'better' : 'worse'}
          label={m.rateLabelFull}
          baseReference={m.rateBaseRef}
          baseColor={theme.primary}
        />
        <HeroMetricItem
          value={`+${m.elevationGain} m`}
          diffText={m.elevationDiffText}
          label={m.elevationLabel}
          baseReference={m.elevationBaseRef}
          baseColor={theme.primary}
        />
      </View>
    </View>
  );
}

const CLEAN_PRESENTED_KEYS = new Set([
  'name',
  'type',
  'distance',
  'moving_time',
  'elapsed_time',
  'total_elevation_gain',
  'elev_high',
  'elev_low',
  'average_speed',
  'average_heartrate',
  'max_heartrate',
  'timezone',
  'start_date_local',
  'local_date',
  'local_time'
]);

function RawMetadataSection({
  rawEntries
}: Readonly<{
  rawEntries: [string, unknown][];
}>): JSX.Element | null {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [showRaw, setShowRaw] = useState(false);

  if (rawEntries.length === 0) return null;

  return (
    <>
      <TouchableOpacity
        style={styles.rawToggleBtn}
        onPress={() => setShowRaw(!showRaw)}
        accessibilityRole="button"
        accessibilityLabel="Toggle raw activity properties"
      >
        <Text style={styles.rawToggleText}>
          {showRaw ? 'Hide Raw Metadata' : 'Show Raw Metadata'}
        </Text>
        <MaterialCommunityIcons
          name={showRaw ? 'chevron-up' : 'chevron-down'}
          size={20}
          color={theme.primary}
        />
      </TouchableOpacity>

      {showRaw ? (
        <View style={styles.rawContainer}>
          {rawEntries.map(([key, value]) => {
            const valueString =
              typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
            return (
              <View key={key} style={styles.detailRow}>
                <Text selectable style={styles.detailLabel}>
                  {key}
                </Text>
                <Text selectable style={styles.detailValue}>
                  {valueString}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </>
  );
}

/**
 * Clean, structured display of activity properties with collapsible raw metadata.
 */
function ActivityDetails({ item }: Readonly<{ item: Activity }>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const activeTimeSec = item.moving_time || item.elapsed_time;
  const avgSpeedKmh = calculateSpeedKmh(item.distance, activeTimeSec).toFixed(1);
  const rawEntries = Object.entries(item).filter(([k]) => !CLEAN_PRESENTED_KEYS.has(k));
  const hasMinMaxElev = item.elev_high !== undefined || item.elev_low !== undefined;

  return (
    <View style={styles.sectionCard}>
      <Text style={styles.sectionTitle}>Activity Summary</Text>

      <View style={styles.detailRow}>
        <Text style={styles.detailLabel}>Sport Type</Text>
        <Text selectable style={styles.detailValue}>
          {item.type}
        </Text>
      </View>

      <View style={styles.detailRow}>
        <Text style={styles.detailLabel}>Elapsed Time</Text>
        <Text selectable style={styles.detailValue}>
          {seconds_to_label(item.elapsed_time || 0)}
        </Text>
      </View>

      {isPaceSport(item.type) && item.distance > 0 ? (
        <View style={styles.detailRow}>
          <Text style={styles.detailLabel}>Average Pace</Text>
          <Text selectable style={styles.detailValue}>
            {formatActivityRate(item.distance, activeTimeSec, item.type)}
          </Text>
        </View>
      ) : null}

      <View style={styles.detailRow}>
        <Text style={styles.detailLabel}>Average Speed</Text>
        <Text selectable style={styles.detailValue}>
          {avgSpeedKmh} km/h
        </Text>
      </View>

      {hasMinMaxElev ? (
        <View style={styles.detailRow}>
          <Text style={styles.detailLabel}>Elevation (Min / Max)</Text>
          <Text selectable style={styles.detailValue}>
            {Math.round(item.elev_low || 0)} m / {Math.round(item.elev_high || 0)} m
          </Text>
        </View>
      ) : null}

      {item.average_heartrate ? (
        <View style={styles.detailRow}>
          <Text style={styles.detailLabel}>Average Heart Rate</Text>
          <Text selectable style={styles.detailValue}>
            {Math.round(item.average_heartrate)} bpm
          </Text>
        </View>
      ) : null}

      {item.max_heartrate ? (
        <View style={styles.detailRow}>
          <Text style={styles.detailLabel}>Max Heart Rate</Text>
          <Text selectable style={styles.detailValue}>
            {Math.round(item.max_heartrate)} bpm
          </Text>
        </View>
      ) : null}

      {item.timezone ? (
        <View style={[styles.detailRow, styles.detailRowLast]}>
          <Text style={styles.detailLabel}>Timezone</Text>
          <Text selectable style={styles.detailValue} numberOfLines={1}>
            {item.timezone}
          </Text>
        </View>
      ) : null}

      <RawMetadataSection rawEntries={rawEntries} />
    </View>
  );
}

interface MatchSettingsModalProps {
  isVisible: boolean;
  activity: Activity;
  similarActivitiesCount: number;
  trackSimilarCount: number;
  trackReverseCount: number;
  iouThreshold: number;
  trackSimilarityThreshold: number;
  onClose: () => void;
  onTrackSimilarityChange: (value: number) => void;
  onIoUChange: (value: number) => void;
  onResetDefaults: () => void;
}

/**
 * Unified modal sheet for tuning route similarity and area tolerance.
 */
function MatchSettingsModal({
  isVisible,
  activity,
  similarActivitiesCount,
  trackSimilarCount,
  trackReverseCount,
  iouThreshold,
  trackSimilarityThreshold,
  onClose,
  onTrackSimilarityChange,
  onIoUChange,
  onResetDefaults
}: Readonly<MatchSettingsModalProps>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const [displayTrack, setDisplayTrack] = useState(trackSimilarityThreshold);
  const [displayIoU, setDisplayIoU] = useState(iouThreshold);

  useEffect(() => {
    if (isVisible) {
      setDisplayTrack(trackSimilarityThreshold);
      setDisplayIoU(iouThreshold);
    }
  }, [isVisible, trackSimilarityThreshold, iouThreshold]);

  const defaultIoU = useMemo(() => getDefaultIoUThreshold(activity), [activity]);
  const reverseSuffix = trackReverseCount > 0 ? ` (⇄ ${trackReverseCount})` : '';

  return (
    <Modal transparent animationType="slide" visible={isVisible} onRequestClose={onClose}>
      <Pressable style={styles.modalBackdrop} onPress={onClose}>
        <Pressable style={styles.modalCard} onPress={() => {}}>
          {/* Header */}
          <View style={styles.modalRow}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 16, fontWeight: 'bold', color: theme.textStrong }}>
                Matching Sensitivity
              </Text>
              <Text style={styles.modalSubtitle}>
                Tune how strictly matching routes are detected
              </Text>
            </View>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <View style={styles.headerBadgeArea}>
                <Text style={styles.headerBadgeText}>{`${similarActivitiesCount} in area`}</Text>
              </View>
              <View style={styles.headerBadgeTrack}>
                <Text style={styles.headerBadgeTrackText}>
                  {`${trackSimilarCount} matched${reverseSuffix}`}
                </Text>
              </View>
            </View>
          </View>

          {/* Slider 1: Route Similarity (Primary) */}
          <View style={styles.modalSection}>
            <View style={styles.modalSectionHeader}>
              <View>
                <Text style={styles.modalSectionTitle}>Route Match</Text>
                <Text style={styles.modalSectionCaption}>
                  How closely the GPS path must overlap this route
                </Text>
              </View>
              <Text style={styles.modalValueBadge}>{`${Math.round(displayTrack * 100)}%`}</Text>
            </View>
            <Slider
              minimumValue={0}
              maximumValue={1}
              step={0.05}
              value={displayTrack}
              minimumTrackTintColor={theme.primary}
              maximumTrackTintColor={theme.surfaceMuted}
              thumbTintColor={theme.primaryPressed}
              onValueChange={setDisplayTrack}
              onSlidingComplete={onTrackSimilarityChange}
              accessibilityLabel="Route similarity threshold slider"
            />
            <View style={styles.modalScaleLegend}>
              <Text style={styles.modalScaleLabel}>Loose (0%)</Text>
              <Text style={styles.modalScaleLabel}>Recommended (70%)</Text>
              <Text style={styles.modalScaleLabel}>Exact (100%)</Text>
            </View>
          </View>

          <View style={styles.modalDivider} />

          {/* Slider 2: Geographic Area Tolerance */}
          <View style={styles.modalSection}>
            <View style={styles.modalSectionHeader}>
              <View>
                <Text style={styles.modalSectionTitle}>Area Tolerance</Text>
                <Text style={styles.modalSectionCaption}>Coarse location bounding-box overlap</Text>
              </View>
              <Text style={styles.modalValueBadge}>{`${Math.round(displayIoU * 100)}%`}</Text>
            </View>
            <Slider
              minimumValue={0.05}
              maximumValue={0.95}
              step={0.05}
              value={displayIoU}
              minimumTrackTintColor={theme.primary}
              maximumTrackTintColor={theme.surfaceMuted}
              thumbTintColor={theme.primaryPressed}
              onValueChange={setDisplayIoU}
              onSlidingComplete={onIoUChange}
              accessibilityLabel="Area tolerance threshold slider"
            />
            <View style={styles.modalScaleLegend}>
              <Text style={styles.modalScaleLabel}>5% (Swims / Loops)</Text>
              <Text
                style={styles.modalScaleLabel}
              >{`Default (${Math.round(defaultIoU * 100)}%)`}</Text>
              <Text style={styles.modalScaleLabel}>95% (Strict)</Text>
            </View>
          </View>

          {/* Footer actions */}
          <View style={styles.modalFooter}>
            <TouchableOpacity
              onPress={() => {
                onResetDefaults();
                setDisplayTrack(0.7);
                setDisplayIoU(defaultIoU);
              }}
              accessibilityRole="button"
              accessibilityLabel="Reset sensitivity thresholds to defaults"
            >
              <Text style={styles.modalResetText}>Reset to Defaults</Text>
            </TouchableOpacity>
            <Button title="Done" onPress={onClose} />
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

interface AltitudeProfileCardProps {
  subtitle: string;
  hasDistanceAxis: boolean;
  scrubDetails: { x: number; altitude: number } | null | undefined;
  onClearScrub: () => void;
  altitudeDataXY: { x: number; y: number }[] | undefined;
  mapWidth: number;
  scrubX?: number | null;
  onScrubChange?: (x: number | null) => void;
}

function AltitudeProfileCard({
  subtitle,
  hasDistanceAxis,
  scrubDetails,
  onClearScrub,
  altitudeDataXY,
  mapWidth,
  scrubX,
  onScrubChange
}: Readonly<AltitudeProfileCardProps>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  return (
    <View style={styles.chartSectionCard}>
      <View style={styles.chartHeaderRow}>
        <View style={{ flex: 1 }}>
          <Text style={styles.chartSectionTitle}>Altitude Profile</Text>
          <Text style={styles.chartSectionSubtitle}>{subtitle}</Text>
        </View>
        {scrubDetails ? (
          <View style={styles.scrubPill}>
            <Text style={styles.scrubPillText}>
              {hasDistanceAxis
                ? `${scrubDetails.x.toFixed(2)} km • ${scrubDetails.altitude} m`
                : `${formatTime(scrubDetails.x)} • ${scrubDetails.altitude} m`}
            </Text>
            <TouchableOpacity
              onPress={onClearScrub}
              accessibilityRole="button"
              accessibilityLabel="Clear scrub cursor"
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <MaterialCommunityIcons name="close-circle" size={16} color={theme.textMuted} />
            </TouchableOpacity>
          </View>
        ) : null}
      </View>
      <AltitudeChart
        altitudeDataXY={altitudeDataXY}
        mapWidth={mapWidth}
        hasDistanceAxis={hasDistanceAxis}
        scrubX={scrubX}
        onScrubChange={onScrubChange}
      />
    </View>
  );
}

function SectionLoadingPlaceholder({
  message = 'Loading data, please wait...'
}: Readonly<{ message?: string }>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  return (
    <View style={styles.sectionLoadingCard}>
      <ActivityIndicator size="small" color={theme.primary} />
      <Text style={styles.loadingPlaceholderText}>{message}</Text>
    </View>
  );
}

interface TelemetryChartsProps {
  isLoading: boolean;
  altitudeDataXY: { x: number; y: number }[] | undefined;
  elevationGain: { x: number; y: number }[] | undefined;
  heartRateDataXY: { x: number; y: number }[] | undefined;
  heartRateSummary: { avg: number; max: number } | null;
  hrZoneDistribution: HeartRateZoneDistribution | null;
  hasDistanceAxis: boolean;
  hasTimeAxis: boolean;
  mapWidth: number;
  scrubX?: number | null;
  scrubDetails?: { x: number; altitude: number } | null;
  onScrubChange?: (x: number | null) => void;
}

function TelemetryChartsSection({
  isLoading,
  altitudeDataXY,
  elevationGain,
  heartRateDataXY,
  heartRateSummary,
  hrZoneDistribution,
  hasDistanceAxis,
  hasTimeAxis,
  mapWidth,
  scrubX,
  scrubDetails,
  onScrubChange
}: Readonly<TelemetryChartsProps>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  if (isLoading) {
    return <SectionLoadingPlaceholder />;
  }

  return (
    <>
      <AltitudeProfileCard
        subtitle={
          hasDistanceAxis ? 'Drag or tap to inspect location on map' : 'Elevation along time'
        }
        hasDistanceAxis={hasDistanceAxis}
        scrubDetails={scrubDetails}
        onClearScrub={() => onScrubChange?.(null)}
        altitudeDataXY={altitudeDataXY}
        mapWidth={mapWidth}
        scrubX={scrubX}
        onScrubChange={onScrubChange}
      />

      <View style={styles.chartSectionCard}>
        <View style={styles.chartHeaderRow}>
          <Text style={styles.chartSectionTitle}>Cumulative Elevation Gain</Text>
          <Text style={styles.chartSectionSubtitle}>
            Filtered gain with 1.5m deadband hysteresis
          </Text>
        </View>
        <ElevationGainChart
          elevationGain={elevationGain}
          mapWidth={mapWidth}
          hasDistanceAxis={hasDistanceAxis}
        />
      </View>

      {heartRateDataXY && heartRateDataXY.length > 0 ? (
        <View style={styles.chartSectionCard}>
          <View style={styles.chartHeaderRow}>
            <Text style={styles.chartSectionTitle}>Heart Rate</Text>
            {heartRateSummary ? (
              <Text style={styles.chartSectionSubtitle}>
                Avg: {heartRateSummary.avg} bpm • Max: {heartRateSummary.max} bpm
              </Text>
            ) : null}
          </View>
          <HeartRateChart
            heartRateDataXY={heartRateDataXY}
            mapWidth={mapWidth}
            hasTimeAxis={hasTimeAxis}
          />
          {hrZoneDistribution ? (
            <HeartRateZonesCard distribution={hrZoneDistribution} embedded />
          ) : null}
        </View>
      ) : null}
    </>
  );
}

interface RouteMatchesSectionProps {
  item: Activity;
  isLoading: boolean;
  similarActivities: Activity[];
  similarActivitiesByTrack: { activity: Activity; similarity: number; reversed: boolean }[];
  trackSimilarCount: number;
  trackReverseCount: number;
  trackSimilarityThreshold: number;
  exportProgress: number;
  trackTrendLineData: { x: Date; y: number }[];
  mapWidth: number;
  selectedActivityId?: string | null;
  comparisonColor?: string;
  onOpenSettings: () => void;
  onExport: () => void;
  onActivityPress: (activity: Activity) => void;
}

function extractSplitRate(split: StreamSplit, paceSport: boolean): number {
  if (paceSport) {
    return split.paceMinPerKm > 0 ? 1 / split.paceMinPerKm : 0;
  }
  return split.speedKmh;
}

function computeSplitBarWidthPercent(
  split: StreamSplit,
  splits: readonly StreamSplit[],
  paceSport: boolean
): number {
  const rates = splits.map(s => extractSplitRate(s, paceSport)).filter(r => r > 0);
  if (rates.length === 0) return 50;
  const minRate = Math.min(...rates);
  const maxRate = Math.max(...rates);
  const currentRate = extractSplitRate(split, paceSport);
  if (maxRate <= minRate) return 85;
  const normalized = (currentRate - minRate) / (maxRate - minRate);
  return Math.round(38 + normalized * 62);
}

function formatSplitElevation(delta: number | null): string {
  if (delta === null) return '—';
  if (delta > 0) return `+${delta} m`;
  return `${delta} m`;
}

function SplitsSection({
  splits,
  activityType
}: Readonly<{
  splits: readonly StreamSplit[];
  activityType: string;
}>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const paceSport = isPaceSport(activityType);
  const hasElevation = splits.some(s => s.elevationDeltaM !== null);
  const hasHeartRate = splits.some(s => s.avgHeartRateBpm !== null);

  return (
    <View style={styles.sectionCard}>
      <Text style={styles.sectionTitle}>Splits (1 km)</Text>
      <View style={styles.splitsHeaderRow}>
        <Text style={[styles.splitsHeaderCell, { width: 44 }]}>Km</Text>
        <Text style={[styles.splitsHeaderCell, { flex: 1 }]}>
          {paceSport ? 'Pace (/km)' : 'Speed (km/h)'}
        </Text>
        {hasElevation ? (
          <Text style={[styles.splitsHeaderCell, { width: 56, textAlign: 'right' }]}>Elev</Text>
        ) : null}
        {hasHeartRate ? (
          <Text style={[styles.splitsHeaderCell, { width: 56, textAlign: 'right' }]}>HR</Text>
        ) : null}
      </View>
      {splits.map((split, idx) => {
        const isLast = idx === splits.length - 1;
        const kmLabel = split.isPartial
          ? `${(split.distanceMeters / 1000).toFixed(1)}`
          : `${split.splitNumber}`;
        const rateLabel = paceSport
          ? formatPace(split.paceMinPerKm)
          : `${split.speedKmh.toFixed(1)}`;
        const widthPct = computeSplitBarWidthPercent(split, splits, paceSport);

        return (
          <View
            key={split.splitNumber}
            style={[styles.splitRow, isLast ? styles.splitRowLast : null]}
          >
            <Text selectable style={styles.splitKmCell}>
              {kmLabel}
            </Text>
            <View style={styles.splitPaceBarTrack}>
              <View
                style={[
                  styles.splitPaceBarFill,
                  split.isFastest ? styles.splitPaceBarFillFastest : null,
                  { width: `${widthPct}%` }
                ]}
              />
              <View style={styles.splitPaceTextRow}>
                <Text selectable style={styles.splitPaceText}>
                  {rateLabel}
                </Text>
                {split.isFastest ? <Text style={styles.splitFastestBadge}>Fastest</Text> : null}
              </View>
            </View>
            {hasElevation ? (
              <Text selectable style={styles.splitMetaCell}>
                {formatSplitElevation(split.elevationDeltaM)}
              </Text>
            ) : null}
            {hasHeartRate ? (
              <Text selectable style={styles.splitMetaCell}>
                {split.avgHeartRateBpm !== null ? `${split.avgHeartRateBpm}` : '—'}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

interface OverviewSectionProps {
  item: Activity;
  isLoading: boolean;
  splits: readonly StreamSplit[];
  hrZoneDistribution: HeartRateZoneDistribution | null;
  altitudeDataXY: { x: number; y: number }[] | undefined;
  mapWidth: number;
  hasDistanceAxis: boolean;
  scrubX: number | null;
  scrubDetails: { x: number; altitude: number } | null;
  onScrubChange: (x: number | null) => void;
}

function OverviewSection({
  item,
  isLoading,
  splits,
  hrZoneDistribution,
  altitudeDataXY,
  mapWidth,
  hasDistanceAxis,
  scrubX,
  scrubDetails,
  onScrubChange
}: Readonly<OverviewSectionProps>): JSX.Element {
  return (
    <>
      <ActivityDetails item={item} />
      {isLoading ? (
        <SectionLoadingPlaceholder />
      ) : (
        <>
          {splits.length > 0 ? <SplitsSection splits={splits} activityType={item.type} /> : null}
          {hrZoneDistribution ? <HeartRateZonesCard distribution={hrZoneDistribution} /> : null}
          {altitudeDataXY && altitudeDataXY.length > 0 ? (
            <AltitudeProfileCard
              subtitle={hasDistanceAxis ? 'Elevation over distance' : 'Elevation over time'}
              hasDistanceAxis={hasDistanceAxis}
              scrubDetails={scrubDetails}
              onClearScrub={() => onScrubChange(null)}
              altitudeDataXY={altitudeDataXY}
              mapWidth={mapWidth}
              scrubX={scrubX}
              onScrubChange={onScrubChange}
            />
          ) : null}
        </>
      )}
    </>
  );
}

function RouteMatchesSection({
  item,
  isLoading,
  similarActivities,
  similarActivitiesByTrack,
  trackSimilarCount,
  trackReverseCount,
  trackSimilarityThreshold,
  exportProgress,
  trackTrendLineData,
  mapWidth,
  selectedActivityId,
  comparisonColor,
  onOpenSettings,
  onExport,
  onActivityPress
}: Readonly<RouteMatchesSectionProps>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  if (isLoading) {
    return <SectionLoadingPlaceholder />;
  }

  return (
    <View style={styles.similarActivitiesContainer}>
      <SimilarActivitiesHeader
        similarActivities={similarActivities}
        trackSimilarCount={trackSimilarCount}
        trackReverseCount={trackReverseCount}
        trackSimilarityThreshold={trackSimilarityThreshold}
        onOpenSettings={onOpenSettings}
        onExport={onExport}
      />
      {exportProgress > 0 && exportProgress < 1 ? (
        <Text style={{ color: theme.textMuted, marginVertical: 4 }}>
          Exporting... {Math.round(exportProgress * 100)}%
        </Text>
      ) : null}
      <SimilarActivitiesList
        similarActivities={similarActivities}
        similarActivitiesByTrack={similarActivitiesByTrack}
        trackSimilarityThreshold={trackSimilarityThreshold}
        selectedActivityId={selectedActivityId}
        comparisonColor={comparisonColor}
        onActivityPress={onActivityPress}
      />
      <SpeedTrendChart
        item={item}
        similarActivities={similarActivities}
        similarActivitiesByTrack={similarActivitiesByTrack}
        trackSimilarityThreshold={trackSimilarityThreshold}
        trackTrendLineData={trackTrendLineData}
        mapWidth={mapWidth}
      />
    </View>
  );
}

function checkIsSelectedReversed(
  selectedSimilarActivity: Activity | null,
  similarActivitiesByTrack: { activity: Activity; similarity: number; reversed: boolean }[]
): boolean {
  if (!selectedSimilarActivity) return false;
  const match = similarActivitiesByTrack.find(
    entry => entry.activity.id === selectedSimilarActivity.id
  );
  return Boolean(match?.reversed);
}

function computeHeartRateSummary(
  heartRateData?: (number | null)[]
): { avg: number; max: number } | null {
  if (!heartRateData) return null;
  let count = 0;
  let sum = 0;
  let max = -Infinity;
  for (const v of heartRateData) {
    if (v !== null) {
      count += 1;
      sum += v;
      if (v > max) max = v;
    }
  }
  if (count === 0) return null;
  return { avg: Math.round(sum / count), max };
}

function useSimilarTrackMatches(
  item: Activity,
  allActivities: Activity[],
  iouThreshold: number,
  trackSimilarityThreshold: number,
  isStreamResolved: boolean,
  baseStreamSet: ActivityStream | undefined
) {
  const [similarActivities, setSimilarActivities] = useState<Activity[]>([]);
  const [similarActivitiesByTrack, setSimilarActivitiesByTrack] = useState<
    { activity: Activity; similarity: number; reversed: boolean }[]
  >([]);
  const [isLoadingTracks, setIsLoadingTracks] = useState<boolean>(false);

  // Heavy effect: re-runs only when item, activities, IoU threshold, or the
  // loaded base stream changes. trackSimilarityThreshold intentionally excluded —
  // it only filters the already-computed byTrack results, so changing it should
  // not re-trigger findSimilarActivitiesByTrack (async file I/O against all
  // similar activities). Gated on isStreamResolved so we can pass the already
  // loaded base stream and avoid a duplicate disk read.
  useEffect(() => {
    if (!item) return;
    if (!isStreamResolved) {
      setSimilarActivities([]);
      setSimilarActivitiesByTrack([]);
      setIsLoadingTracks(false);
      return;
    }
    let cancelled = false;
    const similar = findSimilarActivities(item, allActivities, iouThreshold);
    setSimilarActivities(similar);
    if (similar.length > 0) {
      setIsLoadingTracks(true);
      findSimilarActivitiesByTrack(item, similar, baseStreamSet)
        .then(byTrack => {
          if (!cancelled) {
            setSimilarActivitiesByTrack(byTrack);
            setIsLoadingTracks(false);
          }
        })
        .catch(error => {
          if (!cancelled) {
            simpleLogger.error('Error finding similar activities by track:', error);
            setSimilarActivitiesByTrack([]);
            setIsLoadingTracks(false);
          }
        });
    } else {
      setSimilarActivitiesByTrack([]);
      setIsLoadingTracks(false);
    }
    return () => {
      cancelled = true;
    };
  }, [item, allActivities, iouThreshold, isStreamResolved, baseStreamSet]);

  const trackTrendLineData = useMemo(() => {
    const trackSimilarActivities = similarActivitiesByTrack
      .filter(a => a.similarity >= trackSimilarityThreshold && !a.reversed)
      .map(a => a.activity);
    if (trackSimilarActivities.length === 0) return [];
    const paceSport = isPaceSport(item.type);
    const valueExtractor = paceSport
      ? (a: Activity) => calculatePaceMinPerKm(a.distance, a.moving_time || a.elapsed_time)
      : (a: Activity) => calculateSpeedKmh(a.distance, a.moving_time || a.elapsed_time);
    return calculateTrendLine([item, ...trackSimilarActivities], valueExtractor);
  }, [item, similarActivitiesByTrack, trackSimilarityThreshold]);

  return {
    similarActivities,
    similarActivitiesByTrack,
    trackTrendLineData,
    isLoadingMatches: !isStreamResolved || isLoadingTracks
  };
}

function useDeferredMount(): boolean {
  const [isReady, setIsReady] = useState<boolean>(false);

  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const frameId = requestAnimationFrame(() => {
      timerId = setTimeout(() => {
        setIsReady(true);
      }, 0);
    });
    return () => {
      cancelAnimationFrame(frameId);
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, []);

  return isReady;
}

interface ActivityAnalysisSectionsProps {
  activeTab: AnalysisTab;
  item: Activity;
  isLoadingMatches: boolean;
  similarActivities: Activity[];
  similarActivitiesByTrack: { activity: Activity; similarity: number; reversed: boolean }[];
  trackSimilarCount: number;
  trackReverseCount: number;
  trackSimilarityThreshold: number;
  exportProgress: number;
  trackTrendLineData: { x: Date; y: number }[];
  mapWidth: number;
  selectedActivityId?: string | null;
  comparisonColor: string;
  onOpenSettings: () => void;
  onExport: () => void;
  onActivityPress: (activity: Activity) => void;
  isStreamResolved: boolean;
  splits: readonly StreamSplit[];
  hrZoneDistribution: HeartRateZoneDistribution | null;
  altitudeDataXY: { x: number; y: number }[] | undefined;
  elevationGain: { x: number; y: number }[] | undefined;
  heartRateDataXY: { x: number; y: number }[] | undefined;
  heartRateSummary: { avg: number; max: number } | null;
  hasDistanceAxis: boolean;
  hasTimeAxis: boolean;
  scrubX: number | null;
  scrubDetails: { x: number; altitude: number } | null;
  onScrubChange: (x: number | null) => void;
}

function ActivityAnalysisSections({
  activeTab,
  item,
  isLoadingMatches,
  similarActivities,
  similarActivitiesByTrack,
  trackSimilarCount,
  trackReverseCount,
  trackSimilarityThreshold,
  exportProgress,
  trackTrendLineData,
  mapWidth,
  selectedActivityId,
  comparisonColor,
  onOpenSettings,
  onExport,
  onActivityPress,
  isStreamResolved,
  splits,
  hrZoneDistribution,
  altitudeDataXY,
  elevationGain,
  heartRateDataXY,
  heartRateSummary,
  hasDistanceAxis,
  hasTimeAxis,
  scrubX,
  scrubDetails,
  onScrubChange
}: Readonly<ActivityAnalysisSectionsProps>): JSX.Element {
  return (
    <>
      {activeTab === 'routes' ? (
        <RouteMatchesSection
          item={item}
          isLoading={isLoadingMatches}
          similarActivities={similarActivities}
          similarActivitiesByTrack={similarActivitiesByTrack}
          trackSimilarCount={trackSimilarCount}
          trackReverseCount={trackReverseCount}
          trackSimilarityThreshold={trackSimilarityThreshold}
          exportProgress={exportProgress}
          trackTrendLineData={trackTrendLineData}
          mapWidth={mapWidth}
          selectedActivityId={selectedActivityId}
          comparisonColor={comparisonColor}
          onOpenSettings={onOpenSettings}
          onExport={onExport}
          onActivityPress={onActivityPress}
        />
      ) : null}
      {activeTab === 'overview' ? (
        <OverviewSection
          item={item}
          isLoading={!isStreamResolved}
          splits={splits}
          hrZoneDistribution={hrZoneDistribution}
          altitudeDataXY={altitudeDataXY}
          mapWidth={mapWidth}
          hasDistanceAxis={hasDistanceAxis}
          scrubX={scrubX}
          scrubDetails={scrubDetails}
          onScrubChange={onScrubChange}
        />
      ) : null}
      {activeTab === 'charts' ? (
        <TelemetryChartsSection
          isLoading={!isStreamResolved}
          altitudeDataXY={altitudeDataXY}
          elevationGain={elevationGain}
          heartRateDataXY={heartRateDataXY}
          heartRateSummary={heartRateSummary}
          hrZoneDistribution={hrZoneDistribution}
          hasDistanceAxis={hasDistanceAxis}
          hasTimeAxis={hasTimeAxis}
          mapWidth={mapWidth}
          scrubX={scrubX}
          scrubDetails={scrubDetails}
          onScrubChange={onScrubChange}
        />
      ) : null}
    </>
  );
}

interface ActivityMapSectionProps {
  isReadyToMount: boolean;
  stream: ActivityStream | undefined;
  overlayStream: ActivityStream | undefined;
  overlayColor: string;
  item: Activity;
  highlightCoordinate: LatLng | null | undefined;
  onWidthChange: (width: number) => void;
}

function ActivityMapSection({
  isReadyToMount,
  stream,
  overlayStream,
  overlayColor,
  item,
  highlightCoordinate,
  onWidthChange
}: Readonly<ActivityMapSectionProps>): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  return (
    <View
      onLayout={event => {
        onWidthChange(event.nativeEvent.layout.width);
      }}
    >
      {isReadyToMount ? (
        <MiniMapComponent
          stream={stream}
          overlayStream={overlayStream}
          overlayColor={overlayColor}
          activityId={item.id}
          title={item.name}
          activityType={item.type}
          highlightCoordinate={highlightCoordinate}
        />
      ) : (
        <View testID="map-loading-placeholder" style={styles.mapLoadingPlaceholder}>
          <ActivityIndicator size="small" color={theme.primary} />
          <Text style={styles.loadingPlaceholderText}>Loading data, please wait...</Text>
        </View>
      )}
    </View>
  );
}

/**
 * A comprehensive component for displaying activity analysis including map, similar activities, charts, and detailed information.
 * @param item The activity to display.
 * @param allActivities An array of all activities.
 * @returns A React component.
 */
export function ActivityAnalysisView({
  item,
  allActivities
}: Readonly<{
  item: Activity;
  allActivities: Activity[];
}>): JSX.Element {
  const [trackSimilarityThreshold, setTrackSimilarityThreshold] = useState<number>(0.7);
  const [iouThreshold, setIouThreshold] = useState<number>(() => getDefaultIoUThreshold(item));
  const [activeTab, setActiveTab] = useState<AnalysisTab>('routes');
  const [scrubX, setScrubX] = useState<number | null>(null);
  const [isMatchSettingsVisible, setIsMatchSettingsVisible] = useState<boolean>(false);
  const [mapWidth, setMapWidth] = useState<number>(0);
  const isTransitionComplete = useDeferredMount();

  const { loadedStream, isResolved: isStreamResolved } = useLoadedStream(
    item,
    isTransitionComplete
  );
  const [overlayStream, setOverlayStream] = useState<ActivityStream | undefined>();
  const [selectedSimilarActivity, setSelectedSimilarActivity] = useState<Activity | null>(null);
  const streamLoadingIdRef = useRef<string | null>(null);
  const [exportProgress, setExportProgress] = useState(0);
  const userProfile = useUserProfile();
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const { similarActivities, similarActivitiesByTrack, trackTrendLineData, isLoadingMatches } =
    useSimilarTrackMatches(
      item,
      allActivities,
      iouThreshold,
      trackSimilarityThreshold,
      isStreamResolved,
      loadedStream?.streamSet
    );

  const trackSimilarCount = similarActivitiesByTrack.filter(
    a => a.similarity >= trackSimilarityThreshold && !a.reversed
  ).length;
  const trackReverseCount = similarActivitiesByTrack.filter(
    a => a.similarity >= trackSimilarityThreshold && a.reversed
  ).length;

  // Reset scrub position when activity or active tab changes
  useEffect(() => {
    setScrubX(null);
  }, [item.id, activeTab]);

  // Reset comparison overlay when the base activity changes
  useEffect(() => {
    setSelectedSimilarActivity(null);
    setOverlayStream(undefined);
    streamLoadingIdRef.current = null;
  }, [item.id]);

  // Sync default IoU threshold when activity changes
  useEffect(() => {
    setIouThreshold(getDefaultIoUThreshold(item));
  }, [item]);

  const coordinates = loadedStream?.streamSet.coordinates;
  const timeData = loadedStream?.streamSet.time;
  const splits = useMemo(
    () => (item.type === 'Swim' ? [] : computeStreamSplits(loadedStream?.streamSet)),
    [item.type, loadedStream?.streamSet]
  );

  // workaround for Strava swimming activities (altitude data is not good enough)
  const altitudeData = item.type === 'Swim' ? undefined : loadedStream?.streamSet.altitude;
  const heartRateData = loadedStream?.streamSet.heartrate;
  const { altitudeDataXY, elevationGain, heartRateDataXY, hasDistanceAxis } = computeData();
  const scrubDetails = useMemo(() => {
    if (scrubX === null || !altitudeDataXY || altitudeDataXY.length === 0) {
      return null;
    }
    const bestIdx = findNearestProfileIndex(altitudeDataXY, scrubX);
    if (bestIdx < 0) return null;
    const point = altitudeDataXY[bestIdx];
    const coord = coordinates?.length === altitudeDataXY.length ? coordinates[bestIdx] : null;
    return {
      index: bestIdx,
      x: point.x,
      altitude: Math.round(point.y),
      coordinate: coord
    };
  }, [scrubX, altitudeDataXY, coordinates]);

  const heartRateSummary = useMemo(() => computeHeartRateSummary(heartRateData), [heartRateData]);

  const hrZoneDistribution = useMemo(() => {
    if (!heartRateData || heartRateData.length === 0) return null;
    const maxHrResolution = resolveMaxHeartRate({
      profile: userProfile,
      activities: allActivities,
      activityMaxHr: heartRateSummary?.max ?? item.max_heartrate
    });
    return computeHeartRateZoneDistribution({
      heartrate: heartRateData,
      time: timeData,
      maxHrResolution,
      fallbackDurationSeconds: item.moving_time || item.elapsed_time
    });
  }, [
    heartRateData,
    timeData,
    userProfile,
    allActivities,
    heartRateSummary?.max,
    item.max_heartrate,
    item.moving_time,
    item.elapsed_time
  ]);

  const handleActivityPress = async (activity: Activity) => {
    if (selectedSimilarActivity?.id === activity.id) {
      streamLoadingIdRef.current = null;
      setSelectedSimilarActivity(null);
      setOverlayStream(undefined);
      return;
    }

    setSelectedSimilarActivity(activity);
    streamLoadingIdRef.current = activity.id;

    try {
      const streams = await getActivityStreams([activity]);
      if (streamLoadingIdRef.current === activity.id) {
        if (streams.length > 0) {
          setOverlayStream(streams[0].streamSet);
        } else {
          setOverlayStream(undefined);
        }
      }
    } catch (error) {
      simpleLogger.error('Failed to load overlay stream:', error);
      if (streamLoadingIdRef.current === activity.id) {
        setOverlayStream(undefined);
      }
    }
  };

  const handleExport = () => {
    // exportData wraps its whole body in try/catch and logs internally; it never rejects.
    void exportData(setExportProgress, [item, ...similarActivities]);
  };

  const comparisonColor = useMemo(
    () =>
      checkIsSelectedReversed(selectedSimilarActivity, similarActivitiesByTrack)
        ? theme.chartReverse
        : theme.info,
    [selectedSimilarActivity, similarActivitiesByTrack, theme.chartReverse, theme.info]
  );

  const isMapReadyToMount = isTransitionComplete && isStreamResolved;

  return (
    <View style={styles.container}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator
      >
        <ActivityHeroSummary
          item={item}
          comparedItem={selectedSimilarActivity}
          comparisonColor={comparisonColor}
        />
        <ActivityMapSection
          isReadyToMount={isMapReadyToMount}
          stream={loadedStream?.streamSet}
          overlayStream={overlayStream}
          overlayColor={comparisonColor}
          item={item}
          highlightCoordinate={scrubDetails?.coordinate}
          onWidthChange={setMapWidth}
        />

        <AnalysisTabBar
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          similarCount={similarActivities.length}
        />

        <ActivityAnalysisSections
          activeTab={activeTab}
          item={item}
          isLoadingMatches={isLoadingMatches}
          similarActivities={similarActivities}
          similarActivitiesByTrack={similarActivitiesByTrack}
          trackSimilarCount={trackSimilarCount}
          trackReverseCount={trackReverseCount}
          trackSimilarityThreshold={trackSimilarityThreshold}
          exportProgress={exportProgress}
          trackTrendLineData={trackTrendLineData}
          mapWidth={mapWidth}
          selectedActivityId={selectedSimilarActivity?.id}
          comparisonColor={comparisonColor}
          onOpenSettings={() => setIsMatchSettingsVisible(true)}
          onExport={handleExport}
          onActivityPress={handleActivityPress}
          isStreamResolved={isStreamResolved}
          splits={splits}
          hrZoneDistribution={hrZoneDistribution}
          altitudeDataXY={altitudeDataXY}
          elevationGain={elevationGain}
          heartRateDataXY={heartRateDataXY}
          heartRateSummary={heartRateSummary}
          hasDistanceAxis={hasDistanceAxis}
          hasTimeAxis={Boolean(timeData?.length)}
          scrubX={scrubX}
          scrubDetails={scrubDetails}
          onScrubChange={setScrubX}
        />
      </ScrollView>
      {isMatchSettingsVisible ? (
        <MatchSettingsModal
          isVisible={isMatchSettingsVisible}
          activity={item}
          similarActivitiesCount={similarActivities.length}
          trackSimilarCount={trackSimilarCount}
          trackReverseCount={trackReverseCount}
          iouThreshold={iouThreshold}
          trackSimilarityThreshold={trackSimilarityThreshold}
          onClose={() => setIsMatchSettingsVisible(false)}
          onTrackSimilarityChange={setTrackSimilarityThreshold}
          onIoUChange={setIouThreshold}
          onResetDefaults={() => {
            setTrackSimilarityThreshold(0.7);
            setIouThreshold(getDefaultIoUThreshold(item));
          }}
        />
      ) : null}
    </View>
  );

  /**
   * Computes the data for the altitude and elevation gain charts.
   * If coordinates are present with matching length, uses cumulative distance (km)
   * for the X-axis; otherwise falls back to elapsed time in hours.
   * Uses deadband hysteresis so microscopic sensor noise is not accumulated
   * into phantom elevation gain.
   * @returns An object with the data for the charts.
   */
  function computeData() {
    const hrXY = heartRateData ? buildHeartRateXY(heartRateData, timeData ?? []) : undefined;

    if (!altitudeData || (!timeData && !coordinates)) {
      return {
        altitudeDataXY: undefined,
        elevationGain: undefined,
        heartRateDataXY: hrXY,
        hasDistanceAxis: false
      };
    }

    const { xValues, hasDistanceAxis: isDistance } = buildProfileXValues(
      altitudeData.length,
      coordinates,
      timeData
    );

    const altXY = altitudeData.map((y, i) => ({ x: xValues[i], y }));
    const elGain = buildElevationGainSeries(altitudeData, xValues, item.total_elevation_gain);

    return {
      altitudeDataXY: altXY,
      elevationGain: elGain,
      heartRateDataXY: hrXY,
      hasDistanceAxis: isDistance
    };
  }
}
