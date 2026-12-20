import AsyncStorage from '@react-native-async-storage/async-storage';
import { renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SettingsProvider, useSettings } from '@/features/stats/StatsTabSettingsContext';

jest.mock('@/shared', () => ({
  simpleLogger: { error: jest.fn(), warn: jest.fn(), log: jest.fn() }
}));

describe('StatsTabSettingsContext', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(AsyncStorage.setItem).mockResolvedValue(undefined);
  });

  it('keeps loading later settings when an earlier stored value is corrupt', async () => {
    const stored: Record<string, string> = {
      numberRecentWeeks: '{corrupt',
      numberRecentMonths: '9',
      useElapsedTime: 'false',
      mergeSimilarActivities: 'false',
      userWeeklyGoal: 'sum("distance") >= 10000'
    };
    jest.mocked(AsyncStorage.getItem).mockImplementation(async key => stored[key] ?? null);

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <SettingsProvider>{children}</SettingsProvider>
    );
    const { result } = renderHook(() => useSettings(), { wrapper });

    await waitFor(() => {
      expect(result.current.numberRecentMonths).toBe(9);
    });
    expect(result.current.numberRecentWeeks).toBe(12);
    expect(result.current.useElapsedTime).toBe(false);
    expect(result.current.mergeSimilarActivities).toBe(false);
    expect(result.current.weeklyGoal).toBe('sum("distance") >= 10000');
  });
});
