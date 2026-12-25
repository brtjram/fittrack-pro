import React, { useState } from 'react';
import { View, Text } from 'react-native';
import { ChevronRight, Flame } from 'lucide-react-native';
import { calculateEnergyBalance, convertWeight, toDateString } from '@fittrack/core';
import type { DailyActivity, EnergyBalance, EnergyDay, FoodLogEntry, UserProfile } from '@fittrack/core';
import { Fonts } from '../theme/fonts';
import type { ThemeColors } from '../theme/colors';
import { DeltaBarChart, SectionLabel, SegmentedControl } from './ui';

export const DEFICIT_MAX_DAYS = 30;
const RANGES = [7, 14, DEFICIT_MAX_DAYS].map((value) => ({ value, label: `${value} days` }));

const kcal = (n: number) => Math.abs(Math.round(n)).toLocaleString();
const side = (n: number) => (n >= 0 ? 'deficit' : 'surplus');
const formatDay = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(date + 'T00:00:00').toLocaleDateString('en-US', options);

function describeDay(day: EnergyDay): string {
  if (day.status === 'unlogged') return 'No food logged, so not counted.';
  if (day.status === 'incomplete') {
    return `Only ${kcal(day.consumed)} kcal logged. That looks incomplete, so it isn't counted.`;
  }
  const burn = day.active !== null
    ? `${kcal(day.burn)} burned (${kcal(day.bmr)} resting + ${kcal(day.active)} active)`
    : `about ${kcal(day.burn)} burned (estimate)`;
  return `${burn} − ${kcal(day.consumed)} eaten = ${kcal(day.deficit ?? 0)} ${side(day.deficit ?? 0)}`;
}

function paceText(balance: EnergyBalance, unit: 'lb' | 'kg'): string | null {
  const signed = (lbs: number) => {
    const value = convertWeight(lbs, unit);
    return `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(1)}`;
  };
  if (balance.weeklyLbs === null) return null;
  const plan = balance.plannedWeeklyLbs !== null ? ` · plan ${signed(balance.plannedWeeklyLbs)}` : '';
  return `Days like these work out to about ${signed(balance.weeklyLbs)} ${unit}/week${plan}`;
}

// Total burn minus calories eaten, per day, with progress toward the planned
// deficit. `compact` is the Today preview: 7 days, no controls of its own, so
// the caller can make the whole card tappable.
export function CalorieDeficitCard({ colors, profile, foodLogs, activities, healthSyncedOn, compact = false }: {
  colors: ThemeColors; profile: UserProfile | undefined;
  foodLogs: FoodLogEntry[]; activities: DailyActivity[]; healthSyncedOn: string | null; compact?: boolean;
}) {
  const [range, setRange] = useState(7);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const small = { fontFamily: Fonts.sans, fontSize: 11.5, lineHeight: 16, color: colors.mutedForeground };
  const balance = profile
    ? calculateEnergyBalance({ profile, foodLogs, activities, today: toDateString(), days: range, healthSyncedOn })
    : null;

  const header = (
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Flame size={12} color={colors.progress} strokeWidth={2.5} />
        <SectionLabel colors={colors}>Calorie deficit</SectionLabel>
      </View>
      {compact
        ? <ChevronRight size={16} color={colors.mutedForeground} />
        : balance && <Text style={small}>{balance.countedDays} of {range} days counted</Text>}
    </View>
  );
  const wrap = (children: React.ReactNode) => (
    <View style={{ backgroundColor: colors.surface, borderRadius: 18, padding: compact ? 18 : 20 }}>
      {header}
      {children}
    </View>
  );

  if (!profile || !balance) {
    return wrap(<Text style={[small, { marginTop: 8 }]}>Complete your profile to see your calorie deficit.</Text>);
  }

  const { days, averageDeficit, countedDays, estimatedDays, goalDeficit, goalTotal, goalProgress, totalDeficit } = balance;
  // Lime is "on track", so on a muscle-gain plan it marks surplus days.
  const surplusIsGoal = goalDeficit < 0;
  const positiveColor = surplusIsGoal ? colors.signal : colors.progress;
  const negativeColor = surplusIsGoal ? colors.progress : colors.signal;

  // Weekday letters for a week; otherwise first, middle and last date.
  const labelled = new Set([0, Math.floor((days.length - 1) / 2), days.length - 1]);
  const bars = days.map((day, i) => ({
    value: day.deficit,
    faded: day.burnSource === 'estimated',
    label: range === 7
      ? formatDay(day.date, { weekday: 'narrow' })
      : labelled.has(i) ? formatDay(day.date, { month: 'short', day: 'numeric' }) : undefined,
    a11y: `${formatDay(day.date, { month: 'long', day: 'numeric' })}. ${describeDay(day)}`,
  }));
  const selectedIndex = days.findIndex((d) => d.date === selectedDate);
  const selected = selectedIndex >= 0 ? days[selectedIndex] : null;

  const notes = [
    'Ends yesterday; today counts once it\'s over.',
    countedDays < days.length ? 'Hollow dots are days with little or no food logged, left out of every number here.' : null,
    estimatedDays > 0 ? 'Faded bars use your activity level to estimate burn, because there\'s no full day of Apple Health data.' : null,
  ].filter(Boolean).join(' ');

  return wrap(
    <>
      {averageDeficit !== null ? (
        <View style={{ flexDirection: 'row', alignItems: 'baseline', marginTop: 8 }}>
          <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: compact ? 28 : 34, letterSpacing: -0.4, color: colors.ink }}>{kcal(averageDeficit)}</Text>
          <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 12.5, color: colors.mutedForeground, marginLeft: 7 }}>kcal/day avg {side(averageDeficit)}</Text>
        </View>
      ) : (
        <Text style={[small, { marginTop: 8 }]}>No fully logged days in the last {range}. Log a full day of food to see your deficit.</Text>
      )}

      {!compact && (
        <View style={{ marginTop: 14 }}>
          <SegmentedControl colors={colors} value={range} onChange={setRange} options={RANGES} />
        </View>
      )}

      {countedDays > 0 && (
        <View style={{ marginTop: 16 }}>
          <DeltaBarChart
            bars={bars} goal={goalDeficit} width={296} height={compact ? 72 : 120}
            positiveColor={positiveColor} negativeColor={negativeColor}
            mutedColor={colors.faint} axisColor={colors.mutedStrong}
            selected={selected ? selectedIndex : undefined}
            onSelect={compact ? undefined : (i) => setSelectedDate((d) => (d === days[i].date ? null : days[i].date))}
          />
        </View>
      )}

      {!compact && countedDays > 0 && (
        <Text style={[small, { marginTop: 10, color: colors.mutedStrong }]}>
          {selected
            ? `${formatDay(selected.date, { weekday: 'short', month: 'short', day: 'numeric' })}: ${describeDay(selected)}`
            : `Above the line is a deficit, below is a surplus.${goalDeficit !== 0 ? ` Dashed line: goal, ${kcal(goalDeficit)} ${side(goalDeficit)}.` : ''} Tap a day for details.`}
        </Text>
      )}

      {goalProgress !== null && (
        <View style={{ marginTop: 14 }}>
          <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.trackMuted, overflow: 'hidden' }}>
            <View style={{ width: `${Math.max(0, Math.min(1, goalProgress)) * 100}%`, height: 6, borderRadius: 3, backgroundColor: colors.progress }} />
          </View>
          <Text style={[small, { marginTop: 7 }]}>
            {goalProgress < 0
              ? `${kcal(totalDeficit)} kcal ${side(totalDeficit)} so far; the goal is a ${kcal(goalTotal)} ${side(goalTotal)}`
              : `${kcal(totalDeficit)} of ${kcal(goalTotal)} kcal ${side(goalTotal)} goal (${Math.round(goalProgress * 100)}%)`}
            {` over ${countedDays} counted ${countedDays === 1 ? 'day' : 'days'}`}
          </Text>
        </View>
      )}

      {compact && countedDays > 0 && (countedDays < days.length || estimatedDays > 0) && (
        <Text style={[small, { marginTop: 4, fontSize: 10.5 }]}>
          {[countedDays < days.length && 'Hollow dot: not fully logged', estimatedDays > 0 && 'Faded: estimated burn'].filter(Boolean).join(' · ')}
        </Text>
      )}

      {!compact && countedDays > 0 && (
        <>
          {paceText(balance, profile.weightUnit ?? 'lb') && (
            <Text style={[small, { marginTop: 4 }]}>{paceText(balance, profile.weightUnit ?? 'lb')}</Text>
          )}
          <Text style={[small, { marginTop: 10, fontSize: 10.5, lineHeight: 15 }]}>{notes}</Text>
        </>
      )}
    </>,
  );
}
