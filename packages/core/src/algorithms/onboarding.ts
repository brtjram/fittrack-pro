// Guided first-run onboarding rules: who sees it, what each step accepts,
// and how the answers become a FitnessProfile. Pure and shared (no React
// Native or Next imports) so the app and the evals enforce the same rules.
// The screen itself lives in fittrack-mobile/src/screens/OnboardingScreen.tsx;
// per-user progress is stored on the phone (services/onboarding.ts).
//
// Trigger design: a FitnessProfile row is the "already onboarded" signal —
// every existing user has one, so they never see the flow. A brand-new
// account has none. Local state covers the rest: in_progress resumes where
// the user left off (even after the plan step has saved a profile),
// skipped stays skipped on this phone without saving made-up stats to the
// server, and completed only counts once the profile exists server-side.

import type {
  ActivityLevel, EquipmentAccess, ExperienceLevel, Goal, MacroTargets,
  UserProfile, WorkoutSplit,
} from '../types';

export const ONBOARDING_STEPS = [
  'welcome', 'goal', 'stats', 'training', 'nutrition', 'plan', 'permissions', 'done',
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

// What the user picks, in their words. Mapped onto the profile's Goal below:
// marathon is not a preset goal, it is AI-coach mode with a stated goal, so
// the coach owns the run block, targets and adjustments from there.
export type OnboardingGoal = 'fat_loss' | 'muscle' | 'marathon' | 'general';
export const ONBOARDING_GOALS: OnboardingGoal[] = ['fat_loss', 'muscle', 'marathon', 'general'];

export interface OnboardingDraft {
  goal: OnboardingGoal;
  /** Optional free text ("marathon in October"). Saved as aiCoachGoal. */
  goalDetail: string;
  age: number;
  gender: 'male' | 'female';
  heightCm: number;
  weightLbs: number;
  targetWeightLbs: number;
  activityLevel: ActivityLevel;
  daysPerWeek: number;
  equipment: EquipmentAccess;
  experienceLevel: ExperienceLevel;
  /** True once the user edits the computed targets; only then is an
   *  override saved, so unedited targets keep tracking weight changes. */
  targetsEdited: boolean;
  editedTargets: MacroTargets | null;
  /** The first week has been generated; going back must not generate twice. */
  planGenerated: boolean;
}

// Defaults are what a skipped step falls back to, inside the flow only —
// they are saved only when the user reaches the plan step, never as a
// stand-in profile for a skipped setup (see setup-state.ts). Goal is
// general/maintain (the neutral choice, not fat loss) and experience is
// beginner (a new user is one until they say otherwise).
export const DEFAULT_ONBOARDING_DRAFT: OnboardingDraft = {
  goal: 'general',
  goalDetail: '',
  age: 25,
  gender: 'male',
  heightCm: 175,
  weightLbs: 175,
  targetWeightLbs: 175,
  activityLevel: 'moderate',
  daysPerWeek: 3,
  equipment: 'full_gym',
  experienceLevel: 'beginner',
  targetsEdited: false,
  editedTargets: null,
  planGenerated: false,
};

export type OnboardingStatus = 'in_progress' | 'completed' | 'skipped';

export interface OnboardingState {
  status: OnboardingStatus;
  step: OnboardingStep;
  draft: OnboardingDraft;
}

export type ProfilePresence = 'exists' | 'missing' | 'unknown';

/**
 * Whether the flow should take over after sign-in.
 * - 'show': render onboarding (fresh or resumed).
 * - 'hide': go straight to the app.
 * - 'defer': could not tell (profile fetch failed) and there is no local
 *   state — never block an existing user behind onboarding on a network
 *   error; check again next launch.
 */
export function decideOnboarding(
  localStatus: OnboardingStatus | null,
  profile: ProfilePresence,
): 'show' | 'hide' | 'defer' {
  if (localStatus === 'in_progress') return 'show';
  if (localStatus === 'skipped') return 'hide';
  if (localStatus === 'completed') return 'hide';
  if (profile === 'exists') return 'hide';
  if (profile === 'missing') return 'show';
  return 'defer';
}

export function nextOnboardingStep(step: OnboardingStep): OnboardingStep {
  const i = ONBOARDING_STEPS.indexOf(step);
  return ONBOARDING_STEPS[Math.min(i + 1, ONBOARDING_STEPS.length - 1)];
}

export function previousOnboardingStep(step: OnboardingStep): OnboardingStep {
  const i = ONBOARDING_STEPS.indexOf(step);
  return ONBOARDING_STEPS[Math.max(i - 1, 0)];
}

// ------------------------------------------------------------ validation

export const ONBOARDING_LIMITS = {
  age: { min: 13, max: 100 },
  heightCm: { min: 100, max: 250 },
  weightLbs: { min: 70, max: 700 },
  daysPerWeek: { min: 2, max: 6 },
  calories: { min: 1000, max: 6000 },
  protein: { min: 0, max: 400 },
  carbs: { min: 0, max: 800 },
  fat: { min: 0, max: 300 },
  goalDetailMaxLength: 280,
} as const;

const inRange = (value: unknown, { min, max }: { min: number; max: number }): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

export type OnboardingErrors = Partial<Record<string, string>>;

export function validateOnboardingStats(draft: OnboardingDraft): OnboardingErrors {
  const errors: OnboardingErrors = {};
  if (!inRange(draft.age, ONBOARDING_LIMITS.age) || !Number.isInteger(draft.age)) {
    errors.age = `Enter an age between ${ONBOARDING_LIMITS.age.min} and ${ONBOARDING_LIMITS.age.max}.`;
  }
  if (!inRange(draft.heightCm, ONBOARDING_LIMITS.heightCm)) {
    errors.heightCm = 'Enter a height we can use for the calorie math.';
  }
  if (!inRange(draft.weightLbs, ONBOARDING_LIMITS.weightLbs)) {
    errors.weightLbs = 'Enter your current weight.';
  }
  if (!inRange(draft.targetWeightLbs, ONBOARDING_LIMITS.weightLbs)) {
    errors.targetWeightLbs = 'Enter a target weight.';
  }
  if (draft.goalDetail.length > ONBOARDING_LIMITS.goalDetailMaxLength) {
    errors.goalDetail = 'Keep it under 280 characters.';
  }
  return errors;
}

export function validateOnboardingTraining(draft: OnboardingDraft): OnboardingErrors {
  const errors: OnboardingErrors = {};
  if (!inRange(draft.daysPerWeek, ONBOARDING_LIMITS.daysPerWeek) || !Number.isInteger(draft.daysPerWeek)) {
    errors.daysPerWeek = 'Pick between 2 and 6 days a week.';
  }
  return errors;
}

export function validateOnboardingTargets(targets: MacroTargets): OnboardingErrors {
  const errors: OnboardingErrors = {};
  if (!inRange(targets.calories, ONBOARDING_LIMITS.calories)) {
    errors.calories = `Daily calories between ${ONBOARDING_LIMITS.calories.min} and ${ONBOARDING_LIMITS.calories.max}.`;
  }
  if (!inRange(targets.protein, ONBOARDING_LIMITS.protein)) errors.protein = 'Protein looks off.';
  if (!inRange(targets.carbs, ONBOARDING_LIMITS.carbs)) errors.carbs = 'Carbs look off.';
  if (!inRange(targets.fat, ONBOARDING_LIMITS.fat)) errors.fat = 'Fat looks off.';
  return errors;
}

/** Whether Continue may advance. `targets` is the nutrition step's current
 *  (computed or edited) numbers. Skipping never needs this — it applies
 *  the defaults for that step instead. */
export function canAdvanceOnboarding(
  step: OnboardingStep,
  draft: OnboardingDraft,
  targets?: MacroTargets,
): boolean {
  switch (step) {
    case 'stats': return Object.keys(validateOnboardingStats(draft)).length === 0;
    case 'training': return Object.keys(validateOnboardingTraining(draft)).length === 0;
    case 'nutrition': return !targets || Object.keys(validateOnboardingTargets(targets)).length === 0;
    default: return true;
  }
}

// ------------------------------------------------------------ mapping

export function profileGoalFor(goal: OnboardingGoal): Goal {
  switch (goal) {
    case 'fat_loss': return 'fat_loss';
    case 'muscle': return 'muscle_gain';
    case 'marathon': return 'ai_coach';
    case 'general': return 'maintain';
  }
}

/** The goal text saved to aiCoachGoal: the user's own words when they gave
 *  them, a concrete default for marathon (coach mode needs a stated goal to
 *  build from), otherwise nothing. */
export function coachGoalTextFor(draft: OnboardingDraft): string | null {
  const detail = draft.goalDetail.trim();
  if (detail) return detail;
  if (draft.goal === 'marathon') {
    return 'Train for a marathon while keeping my strength. Build my running block, weekly plan and nutrition targets, and adjust them as I progress.';
  }
  return null;
}

export function splitForDays(daysPerWeek: number): WorkoutSplit {
  if (daysPerWeek <= 3) return 'full_body';
  if (daysPerWeek === 4) return 'upper_lower';
  if (daysPerWeek === 5) return 'bro_split';
  return 'ppl';
}

/** Weekdays (Mon=1..Sun=7, the trainingDays format) spread across the week. */
export function trainingDaysFor(daysPerWeek: number): string {
  const byCount: Record<number, number[]> = {
    2: [1, 4],
    3: [1, 3, 5],
    4: [1, 2, 4, 5],
    5: [1, 2, 3, 5, 6],
    6: [1, 2, 3, 4, 5, 6],
  };
  return (byCount[daysPerWeek] ?? byCount[3]).join(',');
}

/** Starting target weight when the user has not set one: -10% for fat loss,
 *  +5% for muscle, current weight otherwise. Editable on the stats step. */
export function derivedTargetWeightLbs(goal: OnboardingGoal, weightLbs: number): number {
  if (goal === 'fat_loss') return Math.round(weightLbs * 0.9);
  if (goal === 'muscle') return Math.round(weightLbs * 1.05);
  return Math.round(weightLbs);
}

export function nutritionOverrideFor(draft: OnboardingDraft): string | null {
  if (!draft.targetsEdited || !draft.editedTargets) return null;
  if (Object.keys(validateOnboardingTargets(draft.editedTargets)).length > 0) return null;
  const { calories, protein, carbs, fat } = draft.editedTargets;
  return JSON.stringify({
    calories: Math.round(calories), protein: Math.round(protein),
    carbs: Math.round(carbs), fat: Math.round(fat),
  });
}

/** The profile to save through PUT /api/fitness/profile when the user
 *  reaches the plan step. Height/weight units match how onboarding asks
 *  (ft/in + lb); changeable later in Profile → Units. */
export function buildOnboardingProfile(
  draft: OnboardingDraft,
  name: string,
): Partial<UserProfile> {
  return {
    name: name.trim(),
    age: Math.round(draft.age),
    gender: draft.gender,
    heightCm: Math.round(draft.heightCm),
    currentWeightLbs: Math.round(draft.weightLbs),
    targetWeightLbs: Math.round(draft.targetWeightLbs),
    activityLevel: draft.activityLevel,
    goal: profileGoalFor(draft.goal),
    experienceLevel: draft.experienceLevel,
    preferredSplit: splitForDays(draft.daysPerWeek),
    trainingDays: trainingDaysFor(draft.daysPerWeek),
    sessionLengthMin: 60,
    equipment: draft.equipment,
    aiCoachGoal: coachGoalTextFor(draft),
    nutritionTargetOverride: nutritionOverrideFor(draft),
    weightUnit: 'lb',
    heightUnit: 'ftin',
  };
}

// ------------------------------------------------------------ resume state

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  (allowed as readonly unknown[]).includes(value) ? (value as T) : fallback;

const numberOr = (
  value: unknown,
  limits: { min: number; max: number },
  fallback: number,
): number => (inRange(value, limits) ? value : fallback);

function sanitizeTargets(raw: unknown): MacroTargets | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  const targets = {
    calories: t.calories, protein: t.protein, carbs: t.carbs, fat: t.fat,
  } as MacroTargets;
  return Object.keys(validateOnboardingTargets(targets)).length === 0 ? targets : null;
}

/** A stored draft, field by field: anything missing, mistyped or out of
 *  range falls back to the default, so a corrupt or old draft resumes as a
 *  usable one instead of crashing or saving nonsense. */
export function sanitizeOnboardingDraft(raw: unknown): OnboardingDraft {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const editedTargets = sanitizeTargets(d.editedTargets);
  return {
    goal: oneOf(d.goal, ONBOARDING_GOALS, DEFAULT_ONBOARDING_DRAFT.goal),
    goalDetail: typeof d.goalDetail === 'string'
      ? d.goalDetail.slice(0, ONBOARDING_LIMITS.goalDetailMaxLength)
      : '',
    age: numberOr(d.age, ONBOARDING_LIMITS.age, DEFAULT_ONBOARDING_DRAFT.age),
    gender: oneOf(d.gender, ['male', 'female'] as const, DEFAULT_ONBOARDING_DRAFT.gender),
    heightCm: numberOr(d.heightCm, ONBOARDING_LIMITS.heightCm, DEFAULT_ONBOARDING_DRAFT.heightCm),
    weightLbs: numberOr(d.weightLbs, ONBOARDING_LIMITS.weightLbs, DEFAULT_ONBOARDING_DRAFT.weightLbs),
    targetWeightLbs: numberOr(
      d.targetWeightLbs, ONBOARDING_LIMITS.weightLbs, DEFAULT_ONBOARDING_DRAFT.targetWeightLbs,
    ),
    activityLevel: oneOf(
      d.activityLevel,
      ['sedentary', 'light', 'moderate', 'active', 'very_active'] as const,
      DEFAULT_ONBOARDING_DRAFT.activityLevel,
    ),
    daysPerWeek: numberOr(
      d.daysPerWeek, ONBOARDING_LIMITS.daysPerWeek, DEFAULT_ONBOARDING_DRAFT.daysPerWeek,
    ),
    equipment: oneOf(
      d.equipment,
      ['full_gym', 'dumbbells', 'bodyweight', 'minimal'] as const,
      DEFAULT_ONBOARDING_DRAFT.equipment,
    ),
    experienceLevel: oneOf(
      d.experienceLevel,
      ['beginner', 'intermediate', 'advanced'] as const,
      DEFAULT_ONBOARDING_DRAFT.experienceLevel,
    ),
    targetsEdited: d.targetsEdited === true && editedTargets !== null,
    editedTargets,
    planGenerated: d.planGenerated === true,
  };
}

export function sanitizeOnboardingState(raw: unknown): OnboardingState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (s.status !== 'in_progress' && s.status !== 'completed' && s.status !== 'skipped') {
    return null;
  }
  return {
    status: s.status,
    step: oneOf(s.step, ONBOARDING_STEPS, 'welcome'),
    draft: sanitizeOnboardingDraft(s.draft),
  };
}
