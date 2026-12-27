// The persistent "Finish setup" prompt shown until a FitnessProfile
// exists (audit finding #1): skipping onboarding used to drop users into
// a target-less app with no way back. One component, one copy, wherever
// it appears — Today, Food, Train and the profile sub-screens (Settings
// uses a list row instead). Tapping re-enters the guided flow through
// useFinishSetup, resuming the saved draft. Only render it when the
// profile is confirmed missing (shouldShowSetupPrompt), never on a
// failed fetch.
import React, { useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowRight, ChevronLeft, Sparkles } from 'lucide-react-native';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import { useFinishSetup } from '../hooks/useFinishSetup';
import { track } from '../services/analytics';
import type { SetupPromptSource } from '@fittrack/core';

export function FinishSetupPrompt({
  source,
  body = 'A few questions and we’ll set your daily targets and first week. Until then there are no targets to show — we won’t guess them.',
  style,
}: {
  source: SetupPromptSource;
  body?: string;
  style?: any;
}) {
  const { colors } = useTheme();
  const finishSetup = useFinishSetup();

  // Once per mount: the card is persistent by design, and re-renders or
  // focus reloads must not inflate the funnel.
  const shown = useRef(false);
  useEffect(() => {
    if (shown.current) return;
    shown.current = true;
    track('setup_prompt_shown', { source });
  }, [source]);

  return (
    <TouchableOpacity
      style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.signal }, style]}
      activeOpacity={0.85}
      onPress={() => finishSetup(source)}
      accessibilityRole="button"
      accessibilityLabel="Finish setup"
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View style={[styles.icon, { backgroundColor: colors.signal }]}>
          <Sparkles size={12} color={colors.signalForeground} strokeWidth={2.5} />
        </View>
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 15, color: colors.ink }}>
          Finish setup
        </Text>
      </View>
      <Text style={{ fontFamily: Fonts.sans, fontSize: 12.5, lineHeight: 18, color: colors.mutedStrong, marginTop: 10 }}>
        {body}
      </Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 12 }}>
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 13, color: colors.signal }}>
          Finish setup
        </Text>
        <ArrowRight size={15} color={colors.signal} strokeWidth={2.5} />
      </View>
    </TouchableOpacity>
  );
}

// Full-screen version for profile sub-screens (Units, Split, Coach mode,
// …) opened before setup: their preferences live on the profile row, so
// there is nothing to edit — and nothing may be saved — until setup is
// finished. Replaces the old behaviour of rendering (and on any toggle,
// saving) a fabricated default profile.
export function FinishSetupScreen({
  title,
  body,
  onBack,
}: {
  title: string;
  body: string;
  onBack: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity
          onPress={onBack}
          style={[styles.circleBtn, { backgroundColor: colors.surface }]}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <ChevronLeft size={19} color={colors.ink} />
        </TouchableOpacity>
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink, flex: 1, marginLeft: 12 }}>
          {title}
        </Text>
      </View>
      <View style={{ padding: 16 }}>
        <FinishSetupPrompt source="profile" body={body} />
      </View>
    </View>
  );
}

// The profile fetch failed, so we cannot tell whether setup is done.
// Say that and offer a retry — never the finish-setup prompt (an
// existing user offline is not a new user) and never default values.
export function ProfileLoadErrorScreen({
  title,
  onBack,
  onRetry,
}: {
  title: string;
  onBack: () => void;
  onRetry: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={{ flex: 1, backgroundColor: colors.canvas }}>
      <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity
          onPress={onBack}
          style={[styles.circleBtn, { backgroundColor: colors.surface }]}
          accessibilityRole="button"
          accessibilityLabel="Back"
        >
          <ChevronLeft size={19} color={colors.ink} />
        </TouchableOpacity>
        <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.ink, flex: 1, marginLeft: 12 }}>
          {title}
        </Text>
      </View>
      <View style={{ padding: 16, gap: 14 }}>
        <Text style={{ fontFamily: Fonts.serif, fontSize: 22, lineHeight: 28, color: colors.ink }}>
          Couldn’t load your profile
        </Text>
        <Text style={{ fontFamily: Fonts.sans, fontSize: 13, lineHeight: 19, color: colors.mutedStrong }}>
          Check your connection and try again. Nothing was changed.
        </Text>
        <TouchableOpacity
          onPress={onRetry}
          style={[styles.retryBtn, { backgroundColor: colors.signal }]}
          activeOpacity={0.85}
          accessibilityRole="button"
          accessibilityLabel="Try again"
        >
          <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.signalForeground }}>
            Try again
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 18, padding: 18 },
  icon: { width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  topBar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingBottom: 4, gap: 10 },
  circleBtn: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  retryBtn: { alignItems: 'center', borderRadius: 14, paddingVertical: 14 },
});
