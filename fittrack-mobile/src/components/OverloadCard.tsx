import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { ChevronRight } from 'lucide-react-native';
import type { OverloadReadout, OverloadStatus } from '@fittrack/core';
import { Fonts } from '../theme/fonts';
import type { ThemeColors } from '../theme/colors';
import { SectionLabel } from './ui';

const STATUS: Record<OverloadStatus, { label: string; color: keyof ThemeColors }> = {
  progressing: { label: 'Progressing', color: 'progress' },
  plateau: { label: 'Plateau', color: 'signal' },
  regressing: { label: 'Regressing', color: 'danger' },
  insufficient: { label: 'Not enough data', color: 'mutedForeground' },
};

export function OverloadBadge({ status, colors }: { status: OverloadStatus; colors: ThemeColors }) {
  return (
    <View style={[styles.badge, { backgroundColor: colors.surfaceInset }]}>
      <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 11, color: colors[STATUS[status].color] }}>{STATUS[status].label}</Text>
    </View>
  );
}

function headline(readouts: OverloadReadout[]): string {
  const judged = readouts.filter((r) => r.status !== 'insufficient');
  if (judged.length === 0) return 'Not enough sessions yet to say.';
  const up = judged.filter((r) => r.status === 'progressing').length;
  if (up === judged.length) return judged.length === 1 ? 'Yes, on the one lift with enough data.' : `Yes, on all ${up} lifts with enough data.`;
  if (up === 0) return 'Not right now. No lift is moving up.';
  return `On ${up} of ${judged.length} lifts.`;
}

// "Am I progressively overloading?" Main lifts first; the rest on request.
export function OverloadCard({ readouts, recovery, colors, onOpen }: {
  readouts: OverloadReadout[]; recovery: string; colors: ThemeColors; onOpen: (readout: OverloadReadout) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const main = readouts.filter((r) => r.isMainLift);
  const summary = main.length > 0 ? main : readouts;
  const shown = showAll ? readouts : summary;
  const stalled = shown.some((r) => r.status === 'plateau' || r.status === 'regressing');

  return (
    <View style={{ backgroundColor: colors.surface, borderRadius: 18, padding: 20 }}>
      <SectionLabel colors={colors}>Am I progressively overloading?</SectionLabel>
      <Text style={{ fontFamily: Fonts.serif, fontSize: 21, lineHeight: 27, color: colors.ink, marginTop: 8 }}>{headline(shown)}</Text>
      {stalled && <Text style={[styles.body, { color: colors.mutedStrong, marginTop: 6 }]}>{recovery}</Text>}

      {shown.map((r) => (
        <TouchableOpacity
          key={r.exerciseId}
          onPress={() => onOpen(r)}
          activeOpacity={0.6}
          accessibilityRole="button"
          accessibilityLabel={`${r.exerciseName}, ${STATUS[r.status].label}. ${r.reason} Next: ${r.nextStep}`}
          style={[styles.row, { borderTopColor: colors.hairline }]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={{ flex: 1, fontFamily: Fonts.sansSemiBold, fontSize: 15, color: colors.ink }}>{r.exerciseName}</Text>
            <OverloadBadge status={r.status} colors={colors} />
            <ChevronRight size={16} color={colors.mutedForeground} />
          </View>
          <Text style={[styles.body, { color: colors.mutedForeground, marginTop: 5 }]}>{r.reason}</Text>
          <Text style={[styles.body, { fontFamily: Fonts.sansSemiBold, color: colors.ink, marginTop: 3 }]}>{r.nextStep}</Text>
        </TouchableOpacity>
      ))}

      {readouts.length > summary.length && (
        <TouchableOpacity onPress={() => setShowAll((v) => !v)} accessibilityRole="button" style={[styles.row, { borderTopColor: colors.hairline, paddingBottom: 0 }]}>
          <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 12.5, color: colors.signal, textAlign: 'center' }}>
            {showAll ? 'Show main lifts only' : `Show all ${readouts.length} exercises`}
          </Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  badge: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 99 },
  body: { fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 18 },
  row: { borderTopWidth: 1, marginTop: 14, paddingTop: 14 },
});
