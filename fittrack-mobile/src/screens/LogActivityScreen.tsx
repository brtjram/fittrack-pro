import React, { useState, useCallback } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, ScrollView,
  ActivityIndicator, Alert, StyleSheet,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import { SectionLabel, PillButton } from '../components/ui';
import * as api from '../services/api';
import { track } from '../services/analytics';
import {
  ACTIVITY_LABELS, ACTIVITY_TYPES, activityAnalyticsProps, shiftDate, validateActivityInput,
  type ActivityIntensity, type ActivityType,
} from '@fittrack/core';

function toDateString(d?: Date): string {
  const dt = d ?? new Date();
  const year = dt.getFullYear();
  const month = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const DURATION_CHIPS = [15, 30, 45, 60, 90];
const INTENSITIES: { value: ActivityIntensity; label: string }[] = [
  { value: 'easy', label: 'Easy' },
  { value: 'moderate', label: 'Moderate' },
  { value: 'hard', label: 'Hard' },
];

// Logging exercise that wasn't the planned session — a swim instead of a
// run. It counts toward the week (and stands in for planned cardio that
// day) instead of leaving the plan hanging over the user.
export function LogActivityScreen({ navigation }: { navigation: any }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const today = toDateString();
  const [type, setType] = useState<ActivityType>('swim');
  const [duration, setDuration] = useState('30');
  const [distance, setDistance] = useState('');
  const [intensity, setIntensity] = useState<ActivityIntensity | null>(null);
  const [date, setDate] = useState(today);
  const [time, setTime] = useState(() => {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  });
  const [saving, setSaving] = useState(false);

  const save = useCallback(async () => {
    const startedAt = /^\d{2}:\d{2}$/.test(time)
      ? new Date(`${date}T${time}:00`).toISOString()
      : null;
    const result = validateActivityInput({
      type,
      date,
      durationMin: Number(duration),
      distanceKm: distance.trim() ? Number(distance) : null,
      intensity,
      source: 'manual',
      startedAt,
    }, { today });
    if (!result.ok) {
      Alert.alert('Check that', result.error);
      return;
    }
    setSaving(true);
    try {
      const logged = await api.logActivity(result.value);
      if (!logged.duplicate) {
        track('activity_logged', activityAnalyticsProps(logged.activity, logged.offPlan));
      }
      Alert.alert('Nice work', logged.acknowledgement, [
        { text: 'Done', onPress: () => navigation.goBack() },
      ]);
    } catch (e) {
      Alert.alert('Not saved', e instanceof Error ? e.message : 'Could not log that. Please try again.');
    } finally {
      setSaving(false);
    }
  }, [type, date, time, duration, distance, intensity, today, navigation]);

  const chip = (selected: boolean) => ({
    backgroundColor: selected ? colors.signal : colors.surfaceInset,
    borderColor: selected ? colors.signal : colors.hairline,
  });
  const chipText = (selected: boolean) => ({
    color: selected ? colors.signalForeground : colors.ink,
  });

  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          accessibilityRole="button"
          accessibilityLabel="Back"
          style={styles.backBtn}
        >
          <ChevronLeft size={22} color={colors.ink} />
        </TouchableOpacity>
        <Text style={{ fontFamily: Fonts.serif, fontSize: 24, color: colors.ink }}>Log activity</Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <Text style={{ fontFamily: Fonts.sans, fontSize: 13.5, lineHeight: 19, color: colors.mutedForeground, marginBottom: 20 }}>
          Did something different from the plan? Log it here — it counts toward your week, and cardio stands in for planned cardio that day.
        </Text>

        <SectionLabel colors={colors} style={{ marginBottom: 10 }}>What did you do?</SectionLabel>
        <View style={styles.chipWrap}>
          {ACTIVITY_TYPES.map((t) => (
            <TouchableOpacity
              key={t}
              onPress={() => setType(t)}
              accessibilityRole="button"
              accessibilityState={{ selected: type === t }}
              style={[styles.chip, chip(type === t)]}
            >
              <Text style={[styles.chipLabel, chipText(type === t)]}>{ACTIVITY_LABELS[t]}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <SectionLabel colors={colors} style={{ marginTop: 24, marginBottom: 10 }}>How long?</SectionLabel>
        <View style={styles.chipWrap}>
          {DURATION_CHIPS.map((minutes) => (
            <TouchableOpacity
              key={minutes}
              onPress={() => setDuration(String(minutes))}
              accessibilityRole="button"
              accessibilityState={{ selected: duration === String(minutes) }}
              style={[styles.chip, chip(duration === String(minutes))]}
            >
              <Text style={[styles.chipLabel, chipText(duration === String(minutes))]}>{minutes} min</Text>
            </TouchableOpacity>
          ))}
        </View>
        <View style={styles.inputRow}>
          <TextInput
            value={duration}
            onChangeText={(v) => setDuration(v.replace(/[^0-9]/g, ''))}
            keyboardType="number-pad"
            accessibilityLabel="Duration in minutes"
            style={[styles.input, { backgroundColor: colors.surface, borderColor: colors.hairline, color: colors.ink }]}
          />
          <Text style={{ fontFamily: Fonts.sans, fontSize: 13, color: colors.mutedForeground }}>minutes</Text>
        </View>

        <SectionLabel colors={colors} style={{ marginTop: 24, marginBottom: 10 }}>How hard did it feel? (optional)</SectionLabel>
        <View style={styles.chipWrap}>
          {INTENSITIES.map(({ value, label }) => (
            <TouchableOpacity
              key={value}
              onPress={() => setIntensity(intensity === value ? null : value)}
              accessibilityRole="button"
              accessibilityState={{ selected: intensity === value }}
              style={[styles.chip, chip(intensity === value)]}
            >
              <Text style={[styles.chipLabel, chipText(intensity === value)]}>{label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <SectionLabel colors={colors} style={{ marginTop: 24, marginBottom: 10 }}>Distance (optional)</SectionLabel>
        <View style={styles.inputRow}>
          <TextInput
            value={distance}
            onChangeText={(v) => setDistance(v.replace(/[^0-9.]/g, ''))}
            keyboardType="decimal-pad"
            placeholder="0"
            placeholderTextColor={colors.mutedForeground}
            accessibilityLabel="Distance in kilometres"
            style={[styles.input, { backgroundColor: colors.surface, borderColor: colors.hairline, color: colors.ink }]}
          />
          <Text style={{ fontFamily: Fonts.sans, fontSize: 13, color: colors.mutedForeground }}>km</Text>
        </View>

        <SectionLabel colors={colors} style={{ marginTop: 24, marginBottom: 10 }}>When?</SectionLabel>
        <View style={styles.chipWrap}>
          {[
            { label: 'Today', value: today },
            { label: 'Yesterday', value: shiftDate(today, -1) },
          ].map(({ label, value }) => (
            <TouchableOpacity
              key={label}
              onPress={() => setDate(value)}
              accessibilityRole="button"
              accessibilityState={{ selected: date === value }}
              style={[styles.chip, chip(date === value)]}
            >
              <Text style={[styles.chipLabel, chipText(date === value)]}>{label}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <View style={styles.inputRow}>
          <TextInput
            value={date}
            onChangeText={setDate}
            accessibilityLabel="Date, year month day"
            style={[styles.input, styles.dateInput, { backgroundColor: colors.surface, borderColor: colors.hairline, color: colors.ink }]}
          />
          <TextInput
            value={time}
            onChangeText={setTime}
            accessibilityLabel="Start time"
            style={[styles.input, { backgroundColor: colors.surface, borderColor: colors.hairline, color: colors.ink }]}
          />
        </View>

        <PillButton
          colors={colors}
          style={{ marginTop: 32 }}
          onPress={save}
          disabled={saving}
          label={saving ? 'Saving…' : `Log ${ACTIVITY_LABELS[type].toLowerCase()}`}
          icon={saving ? <ActivityIndicator size="small" color={colors.signalForeground} /> : undefined}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingBottom: 12 },
  backBtn: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center', marginLeft: -8 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 16, paddingVertical: 10 },
  chipLabel: { fontFamily: Fonts.sansSemiBold, fontSize: 14 },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 12 },
  input: {
    borderWidth: 1, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12,
    fontFamily: Fonts.sansSemiBold, fontSize: 15, minWidth: 84, textAlign: 'center',
  },
  dateInput: { minWidth: 128 },
});
