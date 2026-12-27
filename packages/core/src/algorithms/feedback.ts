// Tester feedback + micro-survey rules, shared by the app and the server so
// both enforce the same limits. No React Native or Next imports.
//
// Privacy: feedback context is app version/build, platform and route name
// only — never health values. The message/screenshot are what the user
// chose to send; analytics events about feedback carry category only.

export type FeedbackCategory = 'bug' | 'idea' | 'other';
export type FeedbackSource = 'profile' | 'shake' | 'survey';
export type FeedbackPlatform = 'ios' | 'android' | 'web';

export const FEEDBACK_CATEGORIES: FeedbackCategory[] = ['bug', 'idea', 'other'];
export const FEEDBACK_MESSAGE_MAX = 2000;
// ~1.5MB decoded, same cap as the avatar upload. The app downscales first.
export const FEEDBACK_SCREENSHOT_MAX_BASE64 = 2_000_000;
export const FEEDBACK_SCREENSHOT_TYPES = ['image/jpeg', 'image/png'] as const;
// Generous for a tester, bounded for a script. Attempts count, like AI quotas.
export const FEEDBACK_LIMITS = { perDay: 20, perMinute: 5 } as const;

export interface FeedbackInput {
  category: FeedbackCategory;
  message: string;
  source: FeedbackSource;
  screen?: string;
  platform?: FeedbackPlatform;
  appVersion?: string;
  buildNumber?: string;
  screenshot?: { image: string; mediaType: 'image/jpeg' | 'image/png' };
}

export type FeedbackValidation =
  | { ok: true; value: FeedbackInput }
  | { ok: false; error: string; status: 400 | 413 };

const ROUTE_NAME = /^[A-Za-z]{1,40}$/;
// Version/build strings from Constants: digits, dots, dashes — not sentences.
const VERSION_TEXT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function optionalText(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/** Validate + normalize a feedback submission. Unknown fields are dropped. */
export function validateFeedbackInput(body: unknown): FeedbackValidation {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!FEEDBACK_CATEGORIES.includes(b.category as FeedbackCategory)) {
    return { ok: false, error: 'Pick a category: bug, idea, or other.', status: 400 };
  }
  const message = typeof b.message === 'string' ? b.message.trim() : '';
  if (!message) return { ok: false, error: 'Write a short message first.', status: 400 };
  if (message.length > FEEDBACK_MESSAGE_MAX) {
    return { ok: false, error: `Keep it under ${FEEDBACK_MESSAGE_MAX} characters.`, status: 400 };
  }

  let screenshot: FeedbackInput['screenshot'];
  if (b.screenshot != null) {
    const s = b.screenshot as Record<string, unknown>;
    if (typeof s.image !== 'string' || !s.image
      || !FEEDBACK_SCREENSHOT_TYPES.includes(s.mediaType as 'image/jpeg')) {
      return { ok: false, error: 'Screenshot must be a JPEG or PNG image.', status: 400 };
    }
    if (s.image.length > FEEDBACK_SCREENSHOT_MAX_BASE64) {
      return { ok: false, error: 'Screenshot is too large. Please use a smaller image.', status: 413 };
    }
    screenshot = { image: s.image, mediaType: s.mediaType as 'image/jpeg' | 'image/png' };
  }

  return {
    ok: true,
    value: {
      category: b.category as FeedbackCategory,
      message,
      source: (['profile', 'shake', 'survey'].includes(b.source as string)
        ? b.source : 'profile') as FeedbackSource,
      screen: optionalText(b.screen, ROUTE_NAME),
      platform: (['ios', 'android', 'web'].includes(b.platform as string)
        ? b.platform : undefined) as FeedbackPlatform | undefined,
      appVersion: optionalText(b.appVersion, VERSION_TEXT),
      buildNumber: optionalText(b.buildNumber, VERSION_TEXT),
      screenshot,
    },
  };
}

/** UTC buckets, same shape as the AI quota counters they share a table with. */
export function feedbackBuckets(now: Date): { day: string; minute: string } {
  const iso = now.toISOString();
  return { day: `day:${iso.slice(0, 10)}`, minute: `min:${iso.slice(0, 16)}` };
}

// ---------------------------------------------------------------- surveys

export interface SurveyDefinition {
  id: string;
  question: string;
  answers: readonly string[];
}

// PostHog's RN SDK surveys are disabled in this app (see analytics.ts), so
// surveys are local config + survey_shown/survey_answered events. Answers are
// fixed words; the optional comment goes through feedback, never analytics.
export const SURVEYS: SurveyDefinition[] = [
  {
    id: 'coach_discoverability',
    question: 'Did you find the AI coach easily?',
    answers: ['yes', 'no'],
  },
];

export interface SurveyState {
  /** survey id -> 'answered' | 'dismissed' */
  done: Record<string, string>;
  appOpens: number;
  coachOpened: boolean;
}

// Never interrupt a workout or a logging flow with a survey (or a shake).
export const SURVEY_BLOCKED_SCREENS = [
  'WorkoutSession', 'WorkoutSummary', 'LogFood', 'LogFoodMain', 'AIFoodReview',
  'FoodSearch', 'WeighIn', 'ProgressPhotoCapture', 'Feedback', 'Coach',
] as const;

export function shouldShowSurvey(
  survey: SurveyDefinition,
  state: SurveyState,
  context: { signedIn: boolean; analyticsOptedOut: boolean; screen?: string },
): boolean {
  if (!context.signedIn || context.analyticsOptedOut) return false;
  if (state.done[survey.id]) return false;
  if (context.screen && (SURVEY_BLOCKED_SCREENS as readonly string[]).includes(context.screen)) return false;
  // First coach open proves they found it; otherwise ask from the 2nd open.
  return state.coachOpened || state.appOpens >= 2;
}

export function nextSurvey(
  state: SurveyState,
  context: { signedIn: boolean; analyticsOptedOut: boolean; screen?: string },
): SurveyDefinition | null {
  return SURVEYS.find((s) => shouldShowSurvey(s, state, context)) ?? null;
}

// ------------------------------------------------------------------- shake

export interface ShakeSample { x: number; y: number; z: number; at: number }

// Deliberate shake only: 3 hard peaks (>2.4g total, gravity alone is 1g)
// inside 900ms, peaks at least 120ms apart, then a 30s cooldown. Walking,
// lifting and pocket movement stay well under this.
export const SHAKE = {
  thresholdG: 2.4,
  peaksNeeded: 3,
  windowMs: 900,
  minPeakGapMs: 120,
  cooldownMs: 30_000,
} as const;

export function shakeMagnitude(s: { x: number; y: number; z: number }): number {
  return Math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z);
}

/**
 * Feed samples in; returns true exactly when a shake completes. Pure: the
 * caller keeps `peaks` (recent peak timestamps) and `lastTriggeredAt`.
 */
export function detectShake(
  sample: ShakeSample,
  peaks: number[],
  lastTriggeredAt: number,
): { triggered: boolean; peaks: number[] } {
  const now = sample.at;
  if (now - lastTriggeredAt < SHAKE.cooldownMs) return { triggered: false, peaks: [] };
  const recent = peaks.filter((t) => now - t <= SHAKE.windowMs);
  if (shakeMagnitude(sample) < SHAKE.thresholdG) return { triggered: false, peaks: recent };
  if (recent.length && now - recent[recent.length - 1] < SHAKE.minPeakGapMs) {
    return { triggered: false, peaks: recent };
  }
  const next = [...recent, now];
  return next.length >= SHAKE.peaksNeeded
    ? { triggered: true, peaks: [] }
    : { triggered: false, peaks: next };
}

export function shakeBlockedOnScreen(screen?: string): boolean {
  return !!screen && (SURVEY_BLOCKED_SCREENS as readonly string[]).includes(screen);
}
