// Tester feedback + micro-survey state. Rules live in @fittrack/core
// (algorithms/feedback.ts); this file is storage + context assembly.
// Context is version/build/platform/route only — never health values.
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import type { FeedbackCategory, FeedbackSource, SurveyState } from '@fittrack/core';
import { getValue, saveValue } from './auth-storage';
import { submitFeedback } from './api';
import { analyticsHeaders } from './analytics';

export const SHAKE_FEEDBACK_KEY = 'shake_feedback_enabled';

export async function isShakeFeedbackEnabled(): Promise<boolean> {
  return (await getValue(SHAKE_FEEDBACK_KEY)) !== 'false'; // default on
}

export async function setShakeFeedbackEnabled(enabled: boolean): Promise<void> {
  await saveValue(SHAKE_FEEDBACK_KEY, String(enabled));
}

export function feedbackContext(screen?: string) {
  const config = Constants.expoConfig;
  return {
    screen,
    platform: Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : 'web',
    appVersion: config?.version,
    buildNumber: Platform.OS === 'ios'
      ? config?.ios?.buildNumber
      : Platform.OS === 'android' && config?.android?.versionCode != null
        ? String(config.android.versionCode)
        : undefined,
  } as const;
}

export async function sendFeedback(input: {
  category: FeedbackCategory;
  message: string;
  source: FeedbackSource;
  screen?: string;
  screenshot?: { image: string; mediaType: 'image/jpeg' | 'image/png' };
}): Promise<{ id: string }> {
  return submitFeedback(
    { ...input, ...feedbackContext(input.screen) },
    await analyticsHeaders(),
  );
}

// ------------------------------------------------------------ survey state
// Per user, so a second account on the same phone gets its own once-only
// survey and its own app-open count.

const stateKey = (userId: string) => `survey_state_${userId}`;

export async function loadSurveyState(userId: string): Promise<SurveyState> {
  try {
    const raw = await getValue(stateKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SurveyState>;
      return {
        done: parsed.done ?? {},
        appOpens: parsed.appOpens ?? 0,
        coachOpened: parsed.coachOpened ?? false,
      };
    }
  } catch { /* corrupt state just starts fresh */ }
  return { done: {}, appOpens: 0, coachOpened: false };
}

export async function saveSurveyState(userId: string, state: SurveyState): Promise<void> {
  await saveValue(stateKey(userId), JSON.stringify(state));
}

export async function recordAppOpen(userId: string): Promise<SurveyState> {
  const state = await loadSurveyState(userId);
  state.appOpens += 1;
  await saveSurveyState(userId, state);
  return state;
}

export async function recordCoachOpened(userId: string): Promise<SurveyState> {
  const state = await loadSurveyState(userId);
  if (!state.coachOpened) {
    state.coachOpened = true;
    await saveSurveyState(userId, state);
  }
  return state;
}

export async function markSurveyDone(
  userId: string,
  surveyId: string,
  how: 'answered' | 'dismissed',
): Promise<SurveyState> {
  const state = await loadSurveyState(userId);
  state.done[surveyId] = how;
  await saveSurveyState(userId, state);
  return state;
}
