// Shake-to-report listener + one-question micro-survey card (queue item 30).
// Mounted once in App.tsx for signed-in users. Rules (thresholds, triggers,
// blocked screens, once-only) live in @fittrack/core algorithms/feedback.ts.
import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, TextInput, StyleSheet, Alert } from 'react-native';
import { Accelerometer } from 'expo-sensors';
import { X } from 'lucide-react-native';
import {
  detectShake, nextSurvey, shakeBlockedOnScreen,
  type SurveyDefinition, type SurveyState,
} from '@fittrack/core';
import { useTheme } from '../theme/useTheme';
import { Fonts } from '../theme/fonts';
import { isAnalyticsOptedOut, track } from '../services/analytics';
import {
  isShakeFeedbackEnabled, loadSurveyState, markSurveyDone,
  recordAppOpen, recordCoachOpened, sendFeedback,
} from '../services/feedback';

export function FeedbackPrompts({
  userId, screen, navigationRef,
}: {
  userId?: string;
  screen?: string;
  navigationRef: React.RefObject<any>;
}) {
  const { colors } = useTheme();
  const [survey, setSurvey] = useState<SurveyDefinition | null>(null);
  const [answer, setAnswer] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [sendingComment, setSendingComment] = useState(false);
  const stateRef = useRef<SurveyState | null>(null);
  const shownRef = useRef<string | null>(null);
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const openedForRef = useRef<string | null>(null);
  const refreshShakeRef = useRef<(() => void) | null>(null);

  // Count this launch once per signed-in user, then see if a survey is due.
  useEffect(() => {
    if (!userId || openedForRef.current === userId) return;
    openedForRef.current = userId;
    let cancelled = false;
    (async () => {
      stateRef.current = await recordAppOpen(userId);
      if (!cancelled) void maybeShow(userId);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // Opening the coach is the other trigger; the card itself waits until the
  // user is back on a non-blocked screen (Coach is blocked).
  useEffect(() => {
    if (!userId || screen !== 'Coach') return;
    void recordCoachOpened(userId).then((s) => { stateRef.current = s; });
  }, [userId, screen]);

  useEffect(() => {
    refreshShakeRef.current?.();
    if (userId && !survey) void maybeShow(userId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, screen]);

  async function maybeShow(uid: string) {
    if (shownRef.current) return;
    const state = stateRef.current ?? await loadSurveyState(uid);
    stateRef.current = state;
    const due = nextSurvey(state, {
      signedIn: true,
      analyticsOptedOut: await isAnalyticsOptedOut(),
      screen: screenRef.current,
    });
    if (!due || shownRef.current) return;
    shownRef.current = due.id;
    setSurvey(due);
    track('survey_shown', { survey_id: due.id as 'coach_discoverability' });
  }

  // Shake to report. Deliberate-shake thresholds + cooldown in core; never on
  // workout/logging screens; can be turned off in Profile -> About.
  useEffect(() => {
    if (!userId) return;
    let peaks: number[] = [];
    let lastTriggeredAt = 0;
    let enabled = true;
    const refreshEnabled = () => { void isShakeFeedbackEnabled().then((v) => { enabled = v; }); };
    refreshEnabled();
    refreshShakeRef.current = refreshEnabled;
    Accelerometer.setUpdateInterval(100);
    const sub = Accelerometer.addListener((sample) => {
      if (!enabled || shakeBlockedOnScreen(screenRef.current)) return;
      const result = detectShake({ ...sample, at: Date.now() }, peaks, lastTriggeredAt);
      peaks = result.peaks;
      if (result.triggered) {
        lastTriggeredAt = Date.now();
        navigationRef.current?.navigate('Feedback', {
          source: 'shake', originScreen: screenRef.current,
        });
      }
    });
    return () => { refreshShakeRef.current = null; sub.remove(); };
  }, [userId, navigationRef]);

  if (!userId || !survey) return null;

  const dismiss = async () => {
    track('survey_dismissed', { survey_id: survey.id as 'coach_discoverability' });
    stateRef.current = await markSurveyDone(userId, survey.id, 'dismissed');
    setSurvey(null);
  };

  const choose = async (value: string) => {
    setAnswer(value);
    track('survey_answered', {
      survey_id: survey.id as 'coach_discoverability',
      answer: value as 'yes' | 'no',
    });
    stateRef.current = await markSurveyDone(userId, survey.id, 'answered');
  };

  const finish = async (withComment: boolean) => {
    if (withComment && comment.trim()) {
      setSendingComment(true);
      try {
        await sendFeedback({
          category: 'other',
          message: `Survey ${survey.id} (${answer}): ${comment.trim()}`,
          source: 'survey',
          screen: screenRef.current,
        });
      } catch (err) {
        setSendingComment(false);
        Alert.alert('Could not send', err instanceof Error ? err.message : 'Please try again.');
        return;
      }
      setSendingComment(false);
    }
    setSurvey(null);
  };

  return (
    <View style={[styles.wrap, { backgroundColor: colors.surface, borderColor: colors.hairline, shadowColor: colors.signal }]}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
        <Text style={{ flex: 1, fontFamily: Fonts.sansSemiBold, fontSize: 15, lineHeight: 20, color: colors.ink }}>
          {survey.question}
        </Text>
        <TouchableOpacity onPress={dismiss} accessibilityRole="button" accessibilityLabel="Dismiss survey" hitSlop={8}>
          <X size={18} color={colors.mutedStrong} />
        </TouchableOpacity>
      </View>

      {!answer ? (
        <View style={styles.answerRow}>
          {survey.answers.map((a) => (
            <TouchableOpacity
              key={a}
              onPress={() => choose(a)}
              accessibilityRole="button"
              style={[styles.answerBtn, { backgroundColor: colors.signal }]}
            >
              <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.signalForeground }}>
                {a === 'yes' ? 'Yes' : a === 'no' ? 'No' : a}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : (
        <View>
          <Text style={{ fontFamily: Fonts.sans, fontSize: 13, color: colors.mutedForeground, marginTop: 8 }}>
            Thanks! Anything else? (optional)
          </Text>
          <TextInput
            value={comment}
            onChangeText={setComment}
            placeholder="One line is plenty"
            placeholderTextColor={colors.mutedForeground}
            accessibilityLabel="Survey comment"
            style={[styles.comment, { backgroundColor: colors.surfaceInset, color: colors.ink }]}
          />
          <View style={styles.answerRow}>
            <TouchableOpacity
              onPress={() => finish(true)}
              disabled={sendingComment}
              accessibilityRole="button"
              style={[styles.answerBtn, { backgroundColor: colors.signal, opacity: sendingComment ? 0.5 : 1 }]}
            >
              <Text style={{ fontFamily: Fonts.sansSemiBold, fontSize: 14, color: colors.signalForeground }}>
                {comment.trim() ? 'Send' : 'Done'}
              </Text>
            </TouchableOpacity>
            {!!comment.trim() && (
              <TouchableOpacity onPress={() => finish(false)} accessibilityRole="button" style={styles.skipBtn}>
                <Text style={{ fontFamily: Fonts.sansMedium, fontSize: 14, color: colors.mutedStrong }}>Skip</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute', left: 16, right: 16, bottom: 104, zIndex: 30,
    borderRadius: 16, borderWidth: 1, padding: 16,
    shadowOffset: { width: 0, height: 6 }, shadowOpacity: 0.18, shadowRadius: 16, elevation: 8,
  },
  answerRow: { flexDirection: 'row', gap: 10, marginTop: 14 },
  answerBtn: { paddingHorizontal: 22, paddingVertical: 10, borderRadius: 99 },
  skipBtn: { paddingHorizontal: 14, paddingVertical: 10 },
  comment: { borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, marginTop: 10 },
});
