import { render } from '@testing-library/react-native';

import { ActivityCalendarPeriod } from '@/features/home/components/ActivityCalendarPeriod';
import { resolveThemeById } from '@/theme';
import { makeTestActivity } from '../helpers/testActivities';

interface CapturedCalendarProps {
  markedDates?: Record<
    string,
    {
      color?: string;
      textColor?: string;
      startingDay?: boolean;
      endingDay?: boolean;
      today?: boolean;
      marked?: boolean;
      dotColor?: string;
      selected?: boolean;
      customContainerStyle?: {
        backgroundColor?: string;
        borderWidth?: number;
        borderColor?: string;
      };
    }
  >;
}

let capturedCalendarProps: CapturedCalendarProps = {};
let mockTheme = resolveThemeById('alpine', 'light');
let mockWeeklyGoal = 'sum("elapsed_time") >= 3600';

jest.mock('react-native-calendars', () => ({
  Calendar: (props: CapturedCalendarProps) => {
    capturedCalendarProps = props;
    return null;
  }
}));

jest.mock('@/theme', () => ({
  ...jest.requireActual('@/theme'),
  useTheme: () => mockTheme
}));

jest.mock('@/features/stats/StatsTabSettingsContext', () => ({
  useSettings: () => ({
    weeklyGoal: mockWeeklyGoal
  })
}));

jest.mock('@/shared/utils/activityDates', () => ({
  ...jest.requireActual('@/shared/utils/activityDates'),
  deviceTodayLocalDateString: () => '2026-06-11'
}));

describe('ActivityCalendarPeriod', () => {
  beforeEach(() => {
    capturedCalendarProps = {};
    mockTheme = resolveThemeById('alpine', 'light');
    mockWeeklyGoal = 'sum("elapsed_time") >= 3600';
  });

  it('marks activity days with solid primary/success fills and onPrimary text', () => {
    const activities = [
      // Week 24 (2026-06-08..14): 2 activities totalling 5400s -> goal met
      makeTestActivity({
        id: 'a1',
        start_date_utc: '2026-06-10T08:00:00Z',
        moving_time: 2700,
        elapsed_time: 2700
      }),
      makeTestActivity({
        id: 'a2',
        start_date_utc: '2026-06-11T08:00:00Z',
        moving_time: 2700,
        elapsed_time: 2700
      }),
      // Week 25 (2026-06-15..21): 1 activity of 1800s -> goal not met
      makeTestActivity({
        id: 'a3',
        start_date_utc: '2026-06-17T08:00:00Z',
        moving_time: 1800,
        elapsed_time: 1800
      })
    ];

    render(
      <ActivityCalendarPeriod
        activities={activities}
        onDayPress={jest.fn()}
        selectedDate="2026-06-20"
      />
    );

    const marks = capturedCalendarProps.markedDates ?? {};

    // Goal-met streak uses solid theme.success (not successSoft) with onPrimary text
    expect(marks['2026-06-10']).toMatchObject({
      color: mockTheme.success,
      textColor: mockTheme.onPrimary,
      startingDay: true,
      endingDay: false
    });

    // Today with an activity keeps solid fill, uses onPrimary dot, and preserves fill in container style
    expect(marks['2026-06-11']).toMatchObject({
      color: mockTheme.success,
      textColor: mockTheme.onPrimary,
      startingDay: false,
      endingDay: true,
      today: true,
      marked: true,
      dotColor: mockTheme.onPrimary,
      customContainerStyle: {
        backgroundColor: mockTheme.success
      }
    });

    // Goal-not-met isolated day uses solid theme.primary (not primarySoft) as a rounded pill
    expect(marks['2026-06-17']).toMatchObject({
      color: mockTheme.primary,
      textColor: mockTheme.onPrimary,
      startingDay: true,
      endingDay: true
    });

    // Empty selected date keeps readable textStrong with a primary selection border
    expect(marks['2026-06-20']).toMatchObject({
      selected: true,
      textColor: mockTheme.textStrong,
      customContainerStyle: {
        borderWidth: 2,
        borderColor: mockTheme.primary
      }
    });
  });

  it('adds a high-contrast border when selectedDate is an activity day in Twilight dark mode', () => {
    mockTheme = resolveThemeById('twilight', 'dark');
    const activities = [
      makeTestActivity({
        id: 'b1',
        start_date_utc: '2026-06-17T08:00:00Z',
        moving_time: 1800,
        elapsed_time: 1800
      })
    ];

    render(
      <ActivityCalendarPeriod
        activities={activities}
        onDayPress={jest.fn()}
        selectedDate="2026-06-17"
      />
    );

    const marks = capturedCalendarProps.markedDates ?? {};
    expect(marks['2026-06-17']).toMatchObject({
      color: mockTheme.primary,
      textColor: mockTheme.onPrimary,
      selected: true,
      customContainerStyle: {
        borderWidth: 2,
        borderColor: mockTheme.textStrong
      }
    });
  });
});
