import React, { useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, StyleSheet } from 'react-native';
import { planReschedule, shiftDate, toDateString, RESCHEDULE_ERRORS, RESCHEDULE_MAX_DAYS } from '@fittrack/core';
import type { WorkoutSession } from '@fittrack/core';
import { Fonts } from '../theme/fonts';
import type { ThemeColors } from '../theme/colors';
import { PillButton } from './ui';

const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const formatDay = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(date + 'T00:00:00').toLocaleDateString('en-US', options);
const longDay = (date: string) => formatDay(date, { weekday: 'short', month: 'short', day: 'numeric' });

// Opens under a workout card. Today and Tomorrow move it in one tap; any other
// day is picked from a calendar and confirmed. Every option says up front what
// happens if that day already has a workout.
export function ReschedulePanel({ session, workouts, colors, movingTo, onMove }: {
  session: WorkoutSession;
  workouts: WorkoutSession[];
  colors: ThemeColors;
  movingTo: string | null; // the day being saved, if any
  onMove: (date: string) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);

  const today = toDateString();
  const tomorrow = shiftDate(today, 1);
  const lastDay = shiftDate(today, RESCHEDULE_MAX_DAYS);
  const busy = movingTo !== null;

  const consequence = (to: string): string => {
    const plan = planReschedule({ sessions: workouts, sessionId: session.sessionId, to, today });
    if (!plan.ok) return RESCHEDULE_ERRORS[plan.reason];
    const names = plan.others.map((s) => s.name).join(' and ');
    if (plan.mode === 'swap') return `Swaps with ${names}, which moves to ${longDay(session.date)}`;
    if (plan.mode === 'stack') return `${names} is already that day, so you'll have both`;
    return 'Nothing else planned';
  };

  const quick = [{ label: 'Today', date: today }, { label: 'Tomorrow', date: tomorrow }].filter((o) => o.date !== session.date);

  const weekStart = shiftDate(today, -new Date(today + 'T00:00:00').getDay());
  const days: string[] = [];
  for (let date = weekStart; date <= lastDay || days.length % 7 !== 0; date = shiftDate(date, 1)) days.push(date);
  const planned = new Set(workouts.filter((w) => w.sessionId !== session.sessionId).map((w) => w.date.slice(0, 10)));

  return (
    <View style={[styles.panel, { backgroundColor: colors.surface, borderColor: colors.hairline }]}>
      {quick.map(({ label, date }) => (
        <TouchableOpacity
          key={label}
          onPress={() => onMove(date)}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={`Move ${session.name} to ${label.toLowerCase()}. ${consequence(date)}`}
          style={[styles.option, { backgroundColor: colors.surfaceInset, opacity: busy && movingTo !== date ? 0.5 : 1 }]}
          activeOpacity={0.7}
        >
          <View style={{ flex: 1 }}>
            <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink }}>{label} · {longDay(date)}</Text>
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>{consequence(date)}</Text>
          </View>
          {movingTo === date && <ActivityIndicator size="small" color={colors.signal} />}
        </TouchableOpacity>
      ))}

      {!picking ? (
        <TouchableOpacity
          onPress={() => setPicking(true)}
          disabled={busy}
          accessibilityRole="button"
          style={[styles.option, { backgroundColor: colors.surfaceInset, opacity: busy ? 0.5 : 1 }]}
          activeOpacity={0.7}
        >
          <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink }}>Pick a date</Text>
        </TouchableOpacity>
      ) : (
        <View style={{ marginTop: 4 }}>
          <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.ink, marginBottom: 8, textAlign: 'center' }}>
            {formatDay(today, { month: 'short', day: 'numeric' })} to {formatDay(lastDay, { month: 'short', day: 'numeric' })}
          </Text>
          <View style={styles.grid}>
            {WEEKDAYS.map((label, i) => (
              <Text key={i} style={[styles.weekday, { color: colors.mutedForeground }]}>{label}</Text>
            ))}
            {days.map((date) => {
              const disabled = busy || date < today || date > lastDay || date === session.date;
              const selected = date === picked;
              return (
                <TouchableOpacity
                  key={date}
                  onPress={() => setPicked(date)}
                  disabled={disabled}
                  accessibilityRole="button"
                  accessibilityState={{ disabled, selected }}
                  accessibilityLabel={`${longDay(date)}${planned.has(date) ? ', has a workout' : ''}`}
                  style={styles.dayCell}
                >
                  <View style={[styles.day, selected && { backgroundColor: colors.signal }]}>
                    <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: selected ? colors.signalForeground : disabled ? colors.faint : colors.ink }}>
                      {Number(date.slice(8))}
                    </Text>
                    <View style={[styles.dot, planned.has(date) && { backgroundColor: selected ? colors.signalForeground : colors.mutedStrong }]} />
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
          <Text style={[styles.hint, { color: colors.mutedForeground, textAlign: 'center', marginVertical: 10 }]}>
            {picked ? consequence(picked) : 'Dots mark days that already have a workout'}
          </Text>
          {picked && (
            <PillButton
              colors={colors}
              onPress={() => onMove(picked)}
              disabled={busy}
              label={movingTo === picked ? 'Moving…' : `Move to ${longDay(picked)}`}
            />
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderWidth: 1, borderRadius: 18, padding: 12, marginTop: 6, gap: 8 },
  option: { flexDirection: 'row', alignItems: 'center', gap: 10, borderRadius: 13, paddingHorizontal: 14, paddingVertical: 12 },
  hint: { fontFamily: Fonts.sans, fontSize: 11.5, lineHeight: 16, marginTop: 2 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  // 14.28, not 14.2857: rounding up would push the seventh day onto the next row.
  weekday: { width: '14.28%', textAlign: 'center', fontFamily: Fonts.sansMedium, fontSize: 11, marginBottom: 4 },
  dayCell: { width: '14.28%', height: 44, alignItems: 'center', justifyContent: 'center' },
  day: { width: 38, height: 40, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 4, height: 4, borderRadius: 2, marginTop: 2 },
});
