// Every usage event the app and server may send to PostHog, and the only
// properties each may carry. Shared, with no React Native or Next imports, so
// both sides enforce the same rules. See docs/analytics.md.
//
// Privacy: this is an allowlist. A property is sent only if it is listed here
// for that event and its value has the listed shape. Never list a health value
// (weight, calories, macros, food names, body fat, heart rate, sleep, steps),
// text the user wrote, or a name or email.

export type AnalyticsMeal = 'breakfast' | 'lunch' | 'dinner' | 'snack';
export type AnalyticsSuggestion =
  | 'plan_two_weeks' | 'after_workout' | 'strength_plateau' | 'train_hard_today'
  | 'change_split' | 'adjust_pace' | 'explain_numbers';
export type CoachTool =
  | 'save_coaching_instructions' | 'schedule_workout_plan' | 'set_nutrition_targets'
  | 'set_ai_coach_goal' | 'remember_insight' | 'adjust_workout_schedule';
type Outcome = 'success' | 'failure';
export type OnboardingStepName =
  | 'welcome' | 'goal' | 'stats' | 'training' | 'nutrition' | 'plan' | 'permissions' | 'done';
type NoProps = Record<never, never>;

export interface AppAnalyticsEvents {
  app_opened: NoProps;
  screen_viewed: { screen: string };
  // 'tab' retired when the build-40 Coach tab was reverted (five-slot bar);
  // kept in the enum so historical events still validate.
  coach_entry_tapped: { source: 'tab' | 'bubble' | 'today_card' | 'settings' | 'goal_pace' };
  coach_message_sent: { source?: 'typed' | 'suggestion' };
  coach_plan_applied: NoProps;
  coach_suggestion_tapped: { suggestion: AnalyticsSuggestion };
  coach_new_conversation: NoProps;
  food_logged: { method: 'ai' | 'search' | 'barcode' | 'manual'; meal: AnalyticsMeal };
  food_moved: { from_meal: AnalyticsMeal; to_meal: AnalyticsMeal; scope: 'item' | 'meal'; item_count: number };
  workout_completed: NoProps;
  workout_rescheduled: { kind: 'move' | 'swap' | 'stack' };
  // Off-plan exercise logged by hand or newly imported from Apple Health.
  // Type/source/flag only — never duration, distance or intensity.
  // Keep the type list in sync with ACTIVITY_TYPES in off-plan-activity.ts
  // (duplicated so this file stays import-free; the off-plan evals check).
  activity_logged: {
    type: 'swim' | 'run' | 'cycle' | 'row' | 'hike' | 'walk' | 'yoga' | 'sports' | 'strength' | 'other';
    source: 'manual' | 'healthkit';
    off_plan: boolean;
  };
  weigh_in_logged: NoProps;
  healthkit_sync: { result: Outcome; sample_count?: number };
  healthkit_backfill: { result: Outcome; entry_count?: number };
  avatar_updated: { action: 'set' | 'removed' };
  adaptive_plan_applied: NoProps;
  analytics_opt_out_changed: { opted_out: boolean };
  login_started: { method: 'apple' | 'google' | 'email' };
  login_completed: { method: 'apple' | 'google' | 'email'; is_new_user?: boolean };
  login_failed: { method: 'apple' | 'google' | 'email'; reason: 'cancelled' | 'invalid_credentials' | 'account_exists' | 'unavailable' | 'network' | 'unknown' };
  // In-app micro-surveys (local config, not PostHog surveys). Fixed ids/answers
  // only; the optional comment goes through feedback, never analytics.
  // First-run onboarding funnel. Step names only (keep in sync with
  // ONBOARDING_STEPS in onboarding.ts) — never the answers.
  onboarding_started: NoProps;
  onboarding_step: { step: OnboardingStepName };
  onboarding_completed: NoProps;
  onboarding_skipped: { at_step: OnboardingStepName };
  // The persistent "Finish setup" prompt shown until a profile exists
  // (skipped onboarding). Source only — keep in sync with
  // SETUP_PROMPT_SOURCES in setup-state.ts.
  setup_prompt_shown: { source: 'today' | 'settings' | 'food' | 'train' | 'profile' };
  setup_prompt_tapped: { source: 'today' | 'settings' | 'food' | 'train' | 'profile' };
  survey_shown: { survey_id: 'coach_discoverability' };
  survey_answered: { survey_id: 'coach_discoverability'; answer: 'yes' | 'no' };
  survey_dismissed: { survey_id: 'coach_discoverability' };
}

export interface ServerAnalyticsEvents {
  // Sent by the server after feedback is saved, so a failed save never counts.
  // Category/source only — never the message or screenshot.
  feedback_submitted: {
    category: 'bug' | 'idea' | 'other';
    source: 'profile' | 'shake' | 'survey';
    has_screenshot: boolean;
  };
  // Sent by the server just before the account row is deleted. No properties:
  // nothing about the person survives in the event.
  account_deleted: NoProps;
  coach_tool_outcome: {
    tool: CoachTool; result: Outcome;
    added_count?: number; replaced_count?: number; kept_count?: number; moved_count?: number;
  };
}

export type AnalyticsEvents = AppAnalyticsEvents & ServerAnalyticsEvents;
export type AnalyticsProps = Record<string, string | number | boolean>;

type Check<T> = (value: unknown) => value is T;
type Checks = { [E in keyof AnalyticsEvents]: { [P in keyof AnalyticsEvents[E]]-?: Check<NonNullable<AnalyticsEvents[E][P]>> } };

const oneOf = <T extends string>(...allowed: T[]): Check<T> =>
  (value): value is T => (allowed as unknown[]).includes(value);
const isBoolean: Check<boolean> = (value): value is boolean => typeof value === 'boolean';
const isCount: Check<number> = (value): value is number => Number.isInteger(value) && (value as number) >= 0;
// A route name from the navigator. No spaces or punctuation, so not a sentence.
const isRouteName: Check<string> = (value): value is string => typeof value === 'string' && /^[A-Za-z]{1,40}$/.test(value);
const outcome = oneOf('success', 'failure');

export const ANALYTICS_EVENTS: Checks = {
  app_opened: {},
  screen_viewed: { screen: isRouteName },
  coach_entry_tapped: { source: oneOf('tab', 'bubble', 'today_card', 'settings', 'goal_pace') },
  coach_message_sent: { source: oneOf('typed', 'suggestion') },
  coach_plan_applied: {},
  coach_suggestion_tapped: {
    suggestion: oneOf(
      'plan_two_weeks', 'after_workout', 'strength_plateau', 'train_hard_today',
      'change_split', 'adjust_pace', 'explain_numbers',
    ),
  },
  coach_new_conversation: {},
  food_logged: { method: oneOf('ai', 'search', 'barcode', 'manual'), meal: oneOf('breakfast', 'lunch', 'dinner', 'snack') },
  food_moved: {
    from_meal: oneOf('breakfast', 'lunch', 'dinner', 'snack'),
    to_meal: oneOf('breakfast', 'lunch', 'dinner', 'snack'),
    scope: oneOf('item', 'meal'), item_count: isCount,
  },
  workout_completed: {},
  workout_rescheduled: { kind: oneOf('move', 'swap', 'stack') },
  activity_logged: {
    type: oneOf('swim', 'run', 'cycle', 'row', 'hike', 'walk', 'yoga', 'sports', 'strength', 'other'),
    source: oneOf('manual', 'healthkit'),
    off_plan: isBoolean,
  },
  weigh_in_logged: {},
  healthkit_sync: { result: outcome, sample_count: isCount },
  healthkit_backfill: { result: outcome, entry_count: isCount },
  avatar_updated: { action: oneOf('set', 'removed') },
  adaptive_plan_applied: {},
  analytics_opt_out_changed: { opted_out: isBoolean },
  login_started: { method: oneOf('apple', 'google', 'email') },
  login_completed: { method: oneOf('apple', 'google', 'email'), is_new_user: isBoolean },
  login_failed: { method: oneOf('apple', 'google', 'email'), reason: oneOf('cancelled', 'invalid_credentials', 'account_exists', 'unavailable', 'network', 'unknown') },
  onboarding_started: {},
  onboarding_step: {
    step: oneOf('welcome', 'goal', 'stats', 'training', 'nutrition', 'plan', 'permissions', 'done'),
  },
  onboarding_completed: {},
  onboarding_skipped: {
    at_step: oneOf('welcome', 'goal', 'stats', 'training', 'nutrition', 'plan', 'permissions', 'done'),
  },
  setup_prompt_shown: { source: oneOf('today', 'settings', 'food', 'train', 'profile') },
  setup_prompt_tapped: { source: oneOf('today', 'settings', 'food', 'train', 'profile') },
  survey_shown: { survey_id: oneOf('coach_discoverability') },
  survey_answered: { survey_id: oneOf('coach_discoverability'), answer: oneOf('yes', 'no') },
  survey_dismissed: { survey_id: oneOf('coach_discoverability') },
  feedback_submitted: {
    category: oneOf('bug', 'idea', 'other'),
    source: oneOf('profile', 'shake', 'survey'),
    has_screenshot: isBoolean,
  },
  account_deleted: {},
  coach_tool_outcome: {
    tool: oneOf(
      'save_coaching_instructions', 'schedule_workout_plan', 'set_nutrition_targets',
      'set_ai_coach_goal', 'remember_insight', 'adjust_workout_schedule',
    ),
    result: outcome, added_count: isCount, replaced_count: isCount, kept_count: isCount, moved_count: isCount,
  },
};

/** The properties that may be sent, or null if the event itself is unknown. */
export function sanitizeAnalyticsProps(event: string, props?: object | null): AnalyticsProps | null {
  if (!Object.prototype.hasOwnProperty.call(ANALYTICS_EVENTS, event)) return null;
  const checks = ANALYTICS_EVENTS[event as keyof AnalyticsEvents] as Record<string, Check<string | number | boolean>>;
  const clean: AnalyticsProps = {};
  for (const [key, isAllowed] of Object.entries(checks)) {
    const value = (props as Record<string, unknown> | null | undefined)?.[key];
    if (isAllowed(value)) clean[key] = value;
  }
  return clean;
}

/** Sent as "1" with coach requests, so the server stays quiet for someone who opted out in the app. */
export const ANALYTICS_OPT_OUT_HEADER = 'X-Analytics-Opt-Out';
