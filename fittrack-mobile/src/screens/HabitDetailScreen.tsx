import React, { useState, useCallback } from 'react';
import { View, Text, ScrollView, TouchableOpacity, RefreshControl, ActivityIndicator, StyleSheet, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect } from '@react-navigation/native';
import { ChevronLeft } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import type { ThemeColors } from '../theme/colors';
import { DeltaBarChart, SectionLabel, SegmentedControl } from '../components/ui';
import * as api from '../services/api';
import { getLastHealthSyncDate } from '../services/healthkit';
import { calculateHabitStats, shiftDate, toDateString, HABIT_HISTORY_DAYS, HABIT_MAX_DAYS } from '@fittrack/core';
import type { DailyActivity, FoodLogEntry, HabitDay, HabitId, UserProfile } from '@fittrack/core';

const RANGES = [7, 14, HABIT_MAX_DAYS].map((value) => ({ value, label: `${value} days` }));

const whole = (n: number) => Math.round(n).toLocaleString();
const oneDecimal = (n: number) => `${Math.round(n * 10) / 10}`;

const HABITS: Record<HabitId, {
  title: string; unit: string; per: string; color: 'info' | 'signal'; format: (n: number) => string;
  bestLabel: string; goalText: (target: string) => string; missing: string; partial: string; empty: string; note: string;
}> = {
  steps: {
    title: 'Steps', unit: 'steps', per: 'day', color: 'info', format: whole,
    bestLabel: 'Best day',
    goalText: (t) => `${t} steps a day`,
    missing: 'no steps recorded', partial: 'synced part-way through the day, so not counted',
    empty: 'Sync Apple Health to see your steps here.',
    note: 'Ends yesterday; today counts once it\'s over.',
  },
  sleep: {
    title: 'Sleep', unit: 'hr', per: 'night', color: 'info', format: oneDecimal,
    bestLabel: 'Longest night',
    goalText: (t) => `${t} hr a night, a general recommendation for adults`,
    missing: 'no sleep recorded', partial: 'not counted',
    empty: 'Sync Apple Health to see your sleep here.',
    note: 'Each night belongs to the day you woke up.',
  },
  diet: {
    title: 'Diet adherence', unit: 'kcal', per: 'day', color: 'signal', format: whole,
    bestLabel: 'Closest to goal',
    goalText: (t) => `${t} kcal a day; within 10% either side counts`,
    missing: 'no food logged', partial: 'logged, which looks incomplete, so not counted',
    empty: 'Log a full day of food to see it here.',
    note: 'Ends yesterday; today counts once it\'s over.',
  },
};

const formatDay = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(date + 'T00:00:00').toLocaleDateString('en-US', options);
const shortDate = (date: string) => formatDay(date, { month: 'short', day: 'numeric' });

export function HabitDetailScreen({ route, navigation }: { route: any; navigation: any }) {
  const { habit } = route.params as { habit: HabitId };
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const [range, setRange] = useState(7);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [profile, setProfile] = useState<UserProfile | undefined>();
  const [activities, setActivities] = useState<DailyActivity[]>([]);
  const [foodLogs, setFoodLogs] = useState<FoodLogEntry[]>([]);
  const [healthSyncedOn, setHealthSyncedOn] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      const today = toDateString();
      const [p, a, f, syncedOn] = await Promise.all([
        api.getUserProfile(),
        // One row per day; +1 for today's.
        habit === 'diet' ? [] : api.getDailyActivities(HABIT_HISTORY_DAYS + 1),
        habit === 'diet' ? api.getFoodLogByDateRange(shiftDate(today, -HABIT_HISTORY_DAYS), today) : [],
        getLastHealthSyncDate(),
      ]);
      setProfile(p);
      setActivities(a);
      setFoodLogs(f);
      setHealthSyncedOn(syncedOn);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [habit]);

  useFocusEffect(useCallback(() => { loadData(); }, [loadData]));
  const onRefresh = useCallback(() => { setRefreshing(true); loadData(); }, [loadData]);

  if (loading) {
    return (
      <View style={[styles.centered, { backgroundColor: colors.canvas }]}>
        <ActivityIndicator size="large" color={colors.signal} />
      </View>
    );
  }

  const info = HABITS[habit];
  const color = colors[info.color];
  const small = { fontFamily: Fonts.sans, fontSize: 11.5, lineHeight: 16, color: colors.mutedForeground };
  const stats = calculateHabitStats({ habit, profile, activities, foodLogs, today: toDateString(), days: range, healthSyncedOn });
  const { target, days, countedDays, average, best, goalDays, currentStreak, change, previousAverage, previousCountedDays } = stats;
  const lastDay = days[days.length - 1];

  const describeDay = (day: HabitDay): string => {
    if (day.value === null) return info.missing;
    const value = `${info.format(day.value)} ${info.unit}`;
    if (day.status === 'partial') return `${value} ${info.partial}`;
    return target === null ? value : `${value}, ${day.metGoal ? 'goal met' : 'goal not met'}`;
  };

  // Weekday letters for a week; otherwise first, middle and last date.
  const labelled = new Set([0, Math.floor((days.length - 1) / 2), days.length - 1]);
  const bars = days.map((day, i) => ({
    value: day.status === 'counted' ? day.value : null,
    color: target === null || day.metGoal ? color : colors.faint,
    label: range === 7
      ? formatDay(day.date, { weekday: 'narrow' })
      : labelled.has(i) ? shortDate(day.date) : undefined,
    a11y: `${formatDay(day.date, { month: 'long', day: 'numeric' })}. ${describeDay(day)}`,
  }));
  const selectedIndex = days.findIndex((d) => d.date === selectedDate);
  const selected = selectedIndex >= 0 ? days[selectedIndex] : null;

  let trend = `Not enough data yet to compare with the previous ${range} days.`;
  if (change !== null && previousAverage !== null) {
    const size = info.format(Math.abs(change));
    const direction = size === '0' ? 'About the same as' : `${change > 0 ? 'Up' : 'Down'} ${size} ${info.unit}/${info.per} from`;
    trend = `${direction} the previous ${range} days (${info.format(previousAverage)} avg, ${previousCountedDays} of ${range} days counted).`;
  }

  const notes = [
    info.note,
    countedDays < days.length ? 'Hollow dots are days without full data, left out of the average.' : null,
    target !== null ? 'Past days are compared with your current goal.' : null,
  ].filter(Boolean).join(' ');

  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          style={[styles.circleBtn, { backgroundColor: colors.surface }]}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <ChevronLeft size={19} color={colors.ink} />
        </TouchableOpacity>
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink, flex: 1, marginLeft: 12 }}>{info.title}</Text>
      </View>

      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 20, paddingBottom: 32 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.signal} />}
      >
        <SegmentedControl colors={colors} value={range} onChange={setRange} options={RANGES} />
        {failed && (
          <Text style={[small, { color: colors.danger, marginTop: 12 }]}>Couldn't load the latest data. Pull down to try again.</Text>
        )}

        <View style={[styles.card, { backgroundColor: colors.surface, marginTop: 16 }]}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <SectionLabel colors={colors}>Average</SectionLabel>
            <Text style={small}>{countedDays} of {range} days counted</Text>
          </View>
          {average !== null ? (
            <>
              <View style={{ flexDirection: 'row', alignItems: 'baseline', marginTop: 8 }}>
                <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 42, letterSpacing: -0.6, color: colors.ink }}>{info.format(average)}</Text>
                <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 15, color: colors.mutedForeground, marginLeft: 8 }}>{info.unit}/{info.per}</Text>
              </View>
              <Text style={[small, { marginTop: 4 }]}>{trend}</Text>
              <View style={{ marginTop: 20 }}>
                <DeltaBarChart
                  bars={bars} goal={target} width={windowWidth - 72} height={220}
                  positiveColor={color} negativeColor={color}
                  mutedColor={colors.faint} axisColor={colors.mutedStrong}
                  formatY={info.format}
                  selected={selected ? selectedIndex : undefined}
                  onSelect={(i) => setSelectedDate((d) => (d === days[i].date ? null : days[i].date))}
                />
              </View>
              <Text style={[small, { marginTop: 10, color: colors.mutedStrong }]}>
                {selected
                  ? `${formatDay(selected.date, { weekday: 'short', month: 'short', day: 'numeric' })}: ${describeDay(selected)}`
                  : `${target !== null ? `Dashed line: ${info.goalText(info.format(target))}. ` : ''}Tap a day for details.`}
              </Text>
            </>
          ) : (
            <Text style={[small, { marginTop: 8 }]}>No full days of data in the last {range}. {info.empty}</Text>
          )}
          {habit === 'diet' && target === null && (
            <Text style={[small, { marginTop: 8 }]}>Complete your profile to see a calorie target.</Text>
          )}
        </View>

        {average !== null && (
          <>
            <View style={styles.tileRow}>
              {best && (
                <StatTile colors={colors} label={info.bestLabel} value={info.format(best.value ?? 0)} sub={`${info.unit} · ${shortDate(best.date)}`} />
              )}
              {goalDays !== null && (
                <StatTile colors={colors} label="Goal met" value={`${goalDays}/${countedDays}`} sub={`counted ${countedDays === 1 ? 'day' : 'days'}`} />
              )}
              {target !== null && (
                <StatTile
                  colors={colors} label="Streak"
                  value={currentStreak === null ? '--' : `${currentStreak}${currentStreak === HABIT_HISTORY_DAYS ? '+' : ''}`}
                  sub={currentStreak === null
                    ? `no full data ${shortDate(lastDay.date)}`
                    : `${currentStreak === 1 ? 'day' : 'days'} to ${shortDate(lastDay.date)}`}
                />
              )}
            </View>
            <Text style={[small, { marginTop: 14, marginHorizontal: 4, fontSize: 10.5, lineHeight: 15 }]}>{notes}</Text>
          </>
        )}
      </ScrollView>
    </View>
  );
}

function StatTile({ colors, label, value, sub }: { colors: ThemeColors; label: string; value: string; sub: string }) {
  return (
    <View style={[styles.tile, { backgroundColor: colors.surface }]}>
      <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 10.5, color: colors.mutedForeground }}>{label}</Text>
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 20, letterSpacing: -0.3, color: colors.ink, marginTop: 5 }}>{value}</Text>
      <Text style={{ fontFamily: Fonts.sans, fontSize: 10, color: colors.mutedForeground, marginTop: 3 }}>{sub}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  topBar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20 },
  circleBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  card: { borderRadius: 18, padding: 20 },
  tileRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
  tile: { flex: 1, borderRadius: 16, paddingVertical: 15, paddingHorizontal: 12 },
});
