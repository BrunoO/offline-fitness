import { ResolvedTheme, useTheme } from '@/theme';
import { TAB_ROUTES } from '@/constants';
import { evaluateGoal } from '@/features/stats/services/GoalService';
import { useSettings } from '@/features/stats/StatsTabSettingsContext';
import { Activity } from '@/shared';
import {
  activityLocalDate,
  deviceTodayLocalDateString,
  localDateToDayNumber
} from '@/shared/utils/activityDates';
import { activityIsoWeekKey, isoWeekKeyFromDateString } from '@/shared/utils/isoWeek';
import { getISOWeekNumber } from '@/shared/utils/utils';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Calendar, DateData } from 'react-native-calendars';

/**
 * Props for the ActivityCalendarPeriod component.
 */
interface ActivityCalendarPeriodProps {
  /**
   * An array of activities to display on the calendar.
   */
  activities: Activity[];
  /**
   * A function to call when a day with an activity is pressed.
   */
  onDayPress: (activity: Activity) => void;
  /**
   * A function to call when a day without activities is pressed. Opens the
   * same day sheet (with an empty list) so manual entry works on free days.
   */
  onEmptyDayPress?: (date: string) => void;
  /**
   * The currently selected date in 'YYYY-MM-DD' format.
   */
  selectedDate: string;
  /**
   * Navigation prop for navigating to other screens.
   */
  navigation?: { navigate: (route: string, params?: unknown) => void };
}

/**
 * Calendar component using period marking to show activity streaks and ranges.
 * @param {ActivityCalendarPeriodProps} props The component props.
 * @returns A React component.
 */
export function ActivityCalendarPeriod({
  activities,
  onDayPress,
  onEmptyDayPress,
  selectedDate,
  navigation
}: Readonly<ActivityCalendarPeriodProps>): React.JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { weeklyGoal } = useSettings();

  // Get the current week number for the selected date - memoized for performance
  const currentWeekNumber = getISOWeekNumber(selectedDate);

  // Handle week number press to navigate to RecentWeeksScreen - memoized for performance
  const handleWeekNumberPress = useCallback(() => {
    if (navigation) {
      navigation.navigate(TAB_ROUTES.Stats);
    }
  }, [navigation]);

  // Track the device-local "today" so a calendar left mounted overnight rolls over at
  // local midnight instead of keeping yesterday's highlight and today ring.
  const [today, setToday] = useState<string>(() => deviceTodayLocalDateString());
  useEffect(() => {
    const refreshToday = () => setToday(deviceTodayLocalDateString());
    refreshToday();
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const delayMs = Math.max(1000, nextMidnight.getTime() - now.getTime());
    const timer = setTimeout(refreshToday, delayMs);
    return () => clearTimeout(timer);
  }, [today]);

  // Heavy calendar marking (activity grouping, streak detection, goal evaluation)
  // is O(n log n) over activities; memoize so it only re-runs when its inputs
  // change instead of every render (the React Compiler cannot see across the
  // mutable Map/Set accumulators used below).
  const baseMarkedDates = useMemo(() => {
    // Pre-calculate week activities for all unique ISO weeks to avoid repeated calculations
    const weekActivitiesMap = new Map<string, Activity[]>();
    activities.forEach(activity => {
      const weekKey = activityIsoWeekKey(activity);

      if (!weekActivitiesMap.has(weekKey)) {
        weekActivitiesMap.set(weekKey, []);
      }
      weekActivitiesMap.get(weekKey)!.push(activity);
    });

    interface PeriodMarking {
      color?: string;
      textColor?: string;
      startingDay?: boolean;
      endingDay?: boolean;
      today?: boolean;
      marked?: boolean;
      dotColor?: string;
      selected?: boolean;
      selectedColor?: string;
      selectedTextColor?: string;
      customContainerStyle?: {
        backgroundColor?: string;
        borderWidth?: number;
        borderColor?: string;
      };
    }

    const marks: Record<string, PeriodMarking> = {};

    // Pre-process activities by athlete-local date
    const activitiesByDate: { [key: string]: Activity[] } = {};
    const dateCache = new Map<string, string>(); // Cache parsed dates

    activities.forEach(activity => {
      // Cache the date parsing to avoid repeated string operations
      let date = dateCache.get(activity.id);
      if (!date) {
        date = activityLocalDate(activity);
        dateCache.set(activity.id, date);
      }

      if (!activitiesByDate[date]) {
        activitiesByDate[date] = [];
      }
      activitiesByDate[date].push(activity);
    });

    // Create period marks for activity streaks with optimized processing
    const sortedDates = Object.keys(activitiesByDate).sort((a, b) => a.localeCompare(b));
    const streaks: string[][] = [];
    let currentStreak: string[] = [];

    // Build streaks array (DST-safe whole-day math on athlete-local dates)
    sortedDates.forEach((date, index) => {
      const prevDate = index > 0 ? sortedDates[index - 1] : null;
      const isConsecutive =
        prevDate && localDateToDayNumber(date) - localDateToDayNumber(prevDate) === 1;

      if (isConsecutive) {
        currentStreak.push(date);
      } else {
        if (currentStreak.length > 0) {
          streaks.push([...currentStreak]);
        }
        currentStreak = [date];
      }
    });

    // Add the last streak
    if (currentStreak.length > 0) {
      streaks.push(currentStreak);
    }

    // Cache goal evaluation per ISO weekKey (at most once per week, not once per day)
    const goalAchievementCache = new Map<string, boolean>();
    const getGoalAchievement = (date: string): boolean => {
      const weekKey = isoWeekKeyFromDateString(`${date}T12:00:00`);
      const cached = goalAchievementCache.get(weekKey);
      if (cached !== undefined) {
        return cached;
      }
      const weekActivities = weekActivitiesMap.get(weekKey) || [];
      let result = false;
      try {
        result = evaluateGoal(weeklyGoal, { activities: weekActivities });
      } catch {
        result = false;
      }
      goalAchievementCache.set(weekKey, result);
      return result;
    };

    // Process all streaks in a single pass - with weekly goal color coding.
    // Solid primary/success fills guarantee >= 3:1 visibility against surfaceAlt
    // and >= 4.5:1 text contrast with onPrimary across all palettes and schemes.
    streaks.forEach(streak => {
      streak.forEach((streakDate, index) => {
        const goalAchieved = getGoalAchievement(streakDate);
        const streakColor = goalAchieved ? theme.success : theme.primary;
        marks[streakDate] = {
          color: streakColor,
          textColor: theme.onPrimary,
          startingDay: index === 0,
          endingDay: index === streak.length - 1
        };
      });
    });

    // Add today indicator
    if (marks[today]?.color) {
      marks[today] = {
        ...marks[today],
        today: true,
        marked: true,
        dotColor: theme.onPrimary,
        // Preserve the activity fill so PeriodDay's todayBackgroundColor does not
        // paint surfaceMuted behind onPrimary text on middle streak days.
        customContainerStyle: {
          ...marks[today].customContainerStyle,
          backgroundColor: marks[today].color
        }
      };
    } else {
      marks[today] = {
        today: true,
        marked: true,
        dotColor: theme.primary
      };
    }

    return marks;
  }, [activities, theme, weeklyGoal, today]);

  // O(1) selected-date overlay so tapping a day never recomputes historical streaks/goals.
  const markedDates = useMemo(() => {
    const existing = baseMarkedDates[selectedDate];
    const selectedMark = existing?.color
      ? {
          ...existing,
          selected: true,
          customContainerStyle: {
            ...existing.customContainerStyle,
            borderWidth: 2,
            borderColor: theme.textStrong
          }
        }
      : {
          ...existing,
          selected: true,
          textColor: theme.textStrong,
          customContainerStyle: {
            ...existing?.customContainerStyle,
            borderWidth: 2,
            borderColor: theme.primary
          }
        };
    return {
      ...baseMarkedDates,
      [selectedDate]: selectedMark
    };
  }, [baseMarkedDates, selectedDate, theme.textStrong, theme.primary]);

  /**
   * Handles the press event on a day in the calendar.
   */
  const handleDayPress = useCallback(
    (day: DateData) => {
      const dayActivities = activities.filter(a => activityLocalDate(a) === day.dateString);
      if (dayActivities.length > 0) {
        onDayPress(dayActivities[0]);
      } else {
        onEmptyDayPress?.(day.dateString);
      }
    },
    [activities, onDayPress, onEmptyDayPress]
  );

  return (
    <Calendar
      current={selectedDate}
      markedDates={markedDates}
      onDayPress={handleDayPress}
      monthFormat={'yyyy MMMM'}
      markingType="period"
      firstDay={1}
      theme={{
        todayTextColor: theme.textStrong,
        arrowColor: theme.primary,
        calendarBackground: 'transparent',
        textSectionTitleColor: theme.textStrong,
        dayTextColor: theme.textStrong,
        monthTextColor: theme.textStrong,
        indicatorColor: theme.primary,
        selectedDayBackgroundColor: theme.primary,
        selectedDayTextColor: theme.onPrimary,
        todayBackgroundColor: theme.surfaceMuted //theme.primary + '40'
      }}
      hideExtraDays={false}
      showWeekNumbers={false}
      disableMonthChange={false}
      enableSwipeMonths={true}
      renderHeader={date => (
        <View style={styles.calendarHeader}>
          <Text style={styles.monthText}>{date.toString('MMMM yyyy')}</Text>
          <TouchableOpacity
            style={styles.weekNumberContainer}
            onPress={handleWeekNumberPress}
            disabled={!navigation}
          >
            <Text style={styles.weekNumberLabel}>W{currentWeekNumber}</Text>
          </TouchableOpacity>
        </View>
      )}
    />
  );
}

const createStyles = (theme: ResolvedTheme) =>
  StyleSheet.create({
    calendarHeader: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      paddingHorizontal: 8,
      paddingVertical: 8,
      backgroundColor: 'transparent'
    },
    monthText: {
      fontSize: 16,
      fontWeight: '600',
      color: theme.textStrong
    },
    weekNumberContainer: {
      backgroundColor: theme.primary,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 8,
      marginLeft: 8
    },
    weekNumberLabel: {
      fontSize: 12,
      fontWeight: '600',
      color: theme.onPrimary
    }
  });
