// Guided onboarding (item 31): who sees it, step validation, goal/training
// mapping, target computation through the real macro math, skip defaults,
// resume sanitizing, funnel payloads, and the profile route saving the new
// equipment + stated-goal fields.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const core = await loadApp('packages/core/src/algorithms/onboarding.ts');
const analytics = await loadApp('packages/core/src/algorithms/analytics-events.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', {
  '../utils': { movingAverage: (values) => values.reduce((a, b) => a + b, 0) / values.length },
});
const {
  ONBOARDING_STEPS, DEFAULT_ONBOARDING_DRAFT, decideOnboarding,
  nextOnboardingStep, previousOnboardingStep, validateOnboardingStats,
  validateOnboardingTraining, validateOnboardingTargets, canAdvanceOnboarding,
  profileGoalFor, coachGoalTextFor, splitForDays, trainingDaysFor,
  derivedTargetWeightLbs, nutritionOverrideFor, buildOnboardingProfile,
  sanitizeOnboardingDraft, sanitizeOnboardingState,
} = core;

const draft = (patch = {}) => ({ ...DEFAULT_ONBOARDING_DRAFT, ...patch });
const profileFrom = (patch = {}) => ({
  ...buildOnboardingProfile(draft(patch), 'Ada'),
  nutritionTargetOverride: null, createdAt: '', updatedAt: '',
});

describe(`onboarding: trigger [${TARGET}]`, () => {
  it('a brand-new account (no profile) gets the flow', () => {
    assert.equal(decideOnboarding(null, 'missing'), 'show');
  });

  it('existing users never see it', () => {
    assert.equal(decideOnboarding(null, 'exists'), 'hide');
    assert.equal(decideOnboarding('completed', 'exists'), 'hide');
    assert.equal(decideOnboarding('completed', 'missing'), 'hide');
    assert.equal(decideOnboarding('skipped', 'missing'), 'hide');
    assert.equal(decideOnboarding('skipped', 'exists'), 'hide');
  });

  it('an unfinished run resumes even if a profile was already saved', () => {
    assert.equal(decideOnboarding('in_progress', 'exists'), 'show');
    assert.equal(decideOnboarding('in_progress', 'missing'), 'show');
    assert.equal(decideOnboarding('in_progress', 'unknown'), 'show');
  });

  it('a failed profile check defers instead of blocking or guessing', () => {
    assert.equal(decideOnboarding(null, 'unknown'), 'defer');
  });

  it('steps walk in order and clamp at both ends', () => {
    assert.deepEqual(ONBOARDING_STEPS, [
      'welcome', 'goal', 'stats', 'training', 'nutrition', 'plan', 'permissions', 'done',
    ]);
    let step = 'welcome';
    const seen = [step];
    while (step !== 'done') { step = nextOnboardingStep(step); seen.push(step); }
    assert.deepEqual(seen, [...ONBOARDING_STEPS]);
    assert.equal(nextOnboardingStep('done'), 'done');
    assert.equal(previousOnboardingStep('welcome'), 'welcome');
    assert.equal(previousOnboardingStep('goal'), 'welcome');
  });
});

describe(`onboarding: validation [${TARGET}]`, () => {
  it('defaults (every step skipped) are valid and can advance', () => {
    assert.deepEqual(validateOnboardingStats(DEFAULT_ONBOARDING_DRAFT), {});
    assert.deepEqual(validateOnboardingTraining(DEFAULT_ONBOARDING_DRAFT), {});
    for (const step of ONBOARDING_STEPS) {
      assert.equal(canAdvanceOnboarding(step, DEFAULT_ONBOARDING_DRAFT), true, step);
    }
  });

  it('stats reject out-of-range and non-numeric answers', () => {
    for (const patch of [
      { age: 12 }, { age: 101 }, { age: 30.5 }, { age: NaN },
      { heightCm: 99 }, { heightCm: 251 }, { heightCm: NaN },
      { weightLbs: 69 }, { weightLbs: 701 }, { targetWeightLbs: 0 },
    ]) {
      assert.ok(Object.keys(validateOnboardingStats(draft(patch))).length > 0, JSON.stringify(patch));
      assert.equal(canAdvanceOnboarding('stats', draft(patch)), false);
    }
    assert.deepEqual(validateOnboardingStats(draft({ age: 13, heightCm: 100, weightLbs: 70 })), {});
    assert.deepEqual(validateOnboardingStats(draft({ age: 100, heightCm: 250, weightLbs: 700 })), {});
  });

  it('training accepts 2-6 days only', () => {
    for (const daysPerWeek of [2, 3, 4, 5, 6]) {
      assert.deepEqual(validateOnboardingTraining(draft({ daysPerWeek })), {});
    }
    for (const daysPerWeek of [0, 1, 7, 3.5, NaN]) {
      assert.ok(validateOnboardingTraining(draft({ daysPerWeek })).daysPerWeek);
    }
  });

  it('edited targets must stay in sane ranges', () => {
    const ok = { calories: 2200, protein: 180, carbs: 220, fat: 70 };
    assert.deepEqual(validateOnboardingTargets(ok), {});
    assert.equal(canAdvanceOnboarding('nutrition', draft(), ok), true);
    for (const bad of [
      { ...ok, calories: 999 }, { ...ok, calories: 6001 }, { ...ok, calories: NaN },
      { ...ok, protein: -1 }, { ...ok, carbs: 801 }, { ...ok, fat: 301 },
    ]) {
      assert.ok(Object.keys(validateOnboardingTargets(bad)).length > 0, JSON.stringify(bad));
      assert.equal(canAdvanceOnboarding('nutrition', draft(), bad), false);
    }
  });
});

describe(`onboarding: mapping answers to a profile [${TARGET}]`, () => {
  it('goals map onto profile goals, marathon onto coach mode', () => {
    assert.equal(profileGoalFor('fat_loss'), 'fat_loss');
    assert.equal(profileGoalFor('muscle'), 'muscle_gain');
    assert.equal(profileGoalFor('general'), 'maintain');
    assert.equal(profileGoalFor('marathon'), 'ai_coach');
  });

  it('the stated goal is the user words, with a marathon default', () => {
    assert.equal(coachGoalTextFor(draft({ goal: 'fat_loss', goalDetail: ' Down 20 lb ' })), 'Down 20 lb');
    assert.match(coachGoalTextFor(draft({ goal: 'marathon' })), /marathon/i);
    assert.equal(coachGoalTextFor(draft({ goal: 'fat_loss' })), null);
    assert.equal(coachGoalTextFor(draft({ goal: 'general' })), null);
  });

  it('days map to a split and spread weekdays', () => {
    assert.equal(splitForDays(2), 'full_body');
    assert.equal(splitForDays(3), 'full_body');
    assert.equal(splitForDays(4), 'upper_lower');
    assert.equal(splitForDays(5), 'bro_split');
    assert.equal(splitForDays(6), 'ppl');
    for (const days of [2, 3, 4, 5, 6]) {
      const picked = trainingDaysFor(days).split(',').map(Number);
      assert.equal(picked.length, days);
      assert.ok(picked.every((d) => d >= 1 && d <= 7));
      assert.deepEqual(picked, [...picked].sort((a, b) => a - b));
    }
  });

  it('derived target weight follows the goal', () => {
    assert.equal(derivedTargetWeightLbs('fat_loss', 200), 180);
    assert.equal(derivedTargetWeightLbs('muscle', 200), 210);
    assert.equal(derivedTargetWeightLbs('marathon', 200), 200);
    assert.equal(derivedTargetWeightLbs('general', 200), 200);
  });

  it('buildOnboardingProfile saves a complete profile', () => {
    const profile = buildOnboardingProfile(draft({
      goal: 'marathon', goalDetail: 'Chicago in October', age: 34, gender: 'female',
      heightCm: 167.6, weightLbs: 140.4, targetWeightLbs: 138, activityLevel: 'active',
      daysPerWeek: 4, equipment: 'dumbbells', experienceLevel: 'intermediate',
    }), ' Ada ');
    assert.deepEqual(profile, {
      name: 'Ada', age: 34, gender: 'female', heightCm: 168,
      currentWeightLbs: 140, targetWeightLbs: 138, activityLevel: 'active',
      goal: 'ai_coach', experienceLevel: 'intermediate',
      preferredSplit: 'upper_lower', trainingDays: '1,2,4,5', sessionLengthMin: 60,
      equipment: 'dumbbells', aiCoachGoal: 'Chicago in October',
      nutritionTargetOverride: null, weightUnit: 'lb', heightUnit: 'ftin',
    });
  });
});

describe(`onboarding: nutrition targets [${TARGET}]`, () => {
  const stats = { age: 30, gender: 'male', heightCm: 180, weightLbs: 200, activityLevel: 'moderate' };

  it('fat loss targets are a deficit under maintenance, protein from bodyweight', () => {
    const profile = profileFrom({ ...stats, goal: 'fat_loss' });
    const targets = macros.calculateMacroTargets(profile);
    assert.ok(targets.calories < macros.calculateTDEE(profile));
    assert.equal(targets.protein, Math.round(2.2 * 200 * 0.453592));
  });

  it('muscle targets are a surplus, general and marathon start at maintenance', () => {
    const muscle = profileFrom({ ...stats, goal: 'muscle' });
    assert.ok(macros.calculateMacroTargets(muscle).calories > macros.calculateTDEE(muscle));
    for (const goal of ['general', 'marathon']) {
      const profile = profileFrom({ ...stats, goal });
      assert.equal(macros.calculateMacroTargets(profile).calories, macros.calculateTDEE(profile), goal);
    }
  });

  it('unedited targets save no override, so they keep tracking weight', () => {
    assert.equal(nutritionOverrideFor(draft()), null);
    assert.equal(buildOnboardingProfile(draft(), 'Ada').nutritionTargetOverride, null);
  });

  it('edited targets save an override the macro math then honors', () => {
    const edited = { calories: 2100, protein: 190, carbs: 200, fat: 65 };
    const d = draft({ ...stats, goal: 'fat_loss', targetsEdited: true, editedTargets: edited });
    const override = nutritionOverrideFor(d);
    assert.deepEqual(JSON.parse(override), edited);
    const profile = { ...profileFrom({ ...stats, goal: 'fat_loss' }), nutritionTargetOverride: override };
    assert.deepEqual(macros.calculateMacroTargets(profile), edited);
  });

  it('an invalid edited target never becomes an override', () => {
    const d = draft({ targetsEdited: true, editedTargets: { calories: 10, protein: 0, carbs: 0, fat: 0 } });
    assert.equal(nutritionOverrideFor(d), null);
  });
});

describe(`onboarding: skip and resume state [${TARGET}]`, () => {
  it('a saved run round-trips through JSON for resume', () => {
    const state = {
      status: 'in_progress', step: 'nutrition',
      draft: draft({ goal: 'muscle', age: 41, weightLbs: 190, daysPerWeek: 5, planGenerated: false }),
    };
    assert.deepEqual(sanitizeOnboardingState(JSON.parse(JSON.stringify(state))), state);
  });

  it('corrupt or old state falls back field by field, never crashes', () => {
    assert.equal(sanitizeOnboardingState(null), null);
    assert.equal(sanitizeOnboardingState('nope'), null);
    assert.equal(sanitizeOnboardingState({ status: 'done-ish' }), null);
    const state = sanitizeOnboardingState({
      status: 'in_progress', step: 'sideways',
      draft: {
        goal: 'get_huge', age: 999, gender: 'x', heightCm: 'tall', weightLbs: 180,
        activityLevel: 'olympian', daysPerWeek: 9, equipment: 'rocket',
        experienceLevel: 'pro', goalDetail: 42, targetsEdited: true,
        editedTargets: { calories: 5, protein: 0, carbs: 0, fat: 0 }, planGenerated: 'yes',
      },
    });
    assert.equal(state.step, 'welcome');
    assert.equal(state.draft.goal, DEFAULT_ONBOARDING_DRAFT.goal);
    assert.equal(state.draft.age, DEFAULT_ONBOARDING_DRAFT.age);
    assert.equal(state.draft.weightLbs, 180); // the one good field survives
    assert.equal(state.draft.targetsEdited, false);
    assert.equal(state.draft.editedTargets, null);
    assert.equal(state.draft.planGenerated, false);
  });

  it('goal detail is capped, and a resumed draft still builds a valid profile', () => {
    const d = sanitizeOnboardingDraft({ goalDetail: 'x'.repeat(500) });
    assert.equal(d.goalDetail.length, 280);
    assert.deepEqual(validateOnboardingStats(d), {});
  });
});

describe(`onboarding: funnel analytics [${TARGET}]`, () => {
  const { sanitizeAnalyticsProps: sanitize } = analytics;

  it('step names in analytics match the flow steps', () => {
    for (const step of ONBOARDING_STEPS) {
      assert.deepEqual(sanitize('onboarding_step', { step }), { step });
      assert.deepEqual(sanitize('onboarding_skipped', { at_step: step }), { at_step: step });
    }
  });

  it('no answers or health values ride along', () => {
    const privateProps = { weightLbs: 200, calories: 2200, goal: 'fat_loss', goalDetail: 'my knee', age: 30 };
    assert.deepEqual(sanitize('onboarding_started', privateProps), {});
    assert.deepEqual(sanitize('onboarding_completed', privateProps), {});
    assert.deepEqual(sanitize('onboarding_step', { step: 'stats', ...privateProps }), { step: 'stats' });
    assert.deepEqual(sanitize('onboarding_step', { step: 'my weight is 200' }), {});
    assert.deepEqual(sanitize('onboarding_skipped', { at_step: 'nope' }), {});
  });
});

// ---- The profile route saving equipment + stated goal for every goal ----
class NextResponse extends Response {
  static json(data, init) { return new NextResponse(JSON.stringify(data), init); }
}
let upserts;
const route = await loadApp('src/app/api/fitness/profile/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@/lib/api-auth': { getAuthUserId: async () => 'user-1' },
  '@/lib/prisma': {
    prisma: {
      fitnessProfile: {
        findUnique: async () => null,
        upsert: async (args) => { upserts.push(args); return { id: 'p1', ...args.create }; },
      },
    },
  },
  '@/lib/algorithms/step-target': { computeStepTarget: () => 9000 },
});
const put = (body) => route.PUT(new Request('http://x/api/fitness/profile', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}));
const baseBody = {
  name: 'Ada', age: 30, gender: 'female', heightCm: 168, currentWeightLbs: 140,
  targetWeightLbs: 130, activityLevel: 'moderate', goal: 'fat_loss',
  experienceLevel: 'beginner', preferredSplit: 'full_body', trainingDays: '1,3,5',
  sessionLengthMin: 60,
};

describe(`onboarding: profile route [${TARGET}]`, () => {
  it('create saves equipment and the stated goal outside coach mode', async () => {
    upserts = [];
    const res = await put({ ...baseBody, equipment: 'dumbbells', aiCoachGoal: 'Down 10 lb by summer' });
    assert.equal(res.status, 200);
    assert.equal(upserts[0].create.equipment, 'dumbbells');
    assert.equal(upserts[0].create.aiCoachGoal, 'Down 10 lb by summer');
    assert.equal(upserts[0].update.equipment, 'dumbbells');
    assert.equal(upserts[0].update.aiCoachGoal, 'Down 10 lb by summer');
  });

  it('a save that does not mention the stated goal does not clear it', async () => {
    upserts = [];
    await put({ ...baseBody });
    assert.ok(!('aiCoachGoal' in upserts[0].update));
    assert.equal(upserts[0].create.aiCoachGoal, undefined);
    assert.equal(upserts[0].create.equipment, undefined);
  });

  it('marathon (ai_coach) still saves its goal, step target left to the coach', async () => {
    upserts = [];
    await put({ ...baseBody, goal: 'ai_coach', aiCoachGoal: 'Marathon in October', equipment: 'full_gym' });
    assert.equal(upserts[0].create.aiCoachGoal, 'Marathon in October');
    assert.ok(!('stepTarget' in upserts[0].update));
  });
});

describe(`onboarding: wiring [${TARGET}]`, () => {
  it('the app gates on the flow and keeps prompts/notifications out of it', () => {
    const app = readSource('fittrack-mobile/App.tsx');
    assert.match(app, /OnboardingScreen/);
    assert.match(app, /decideOnboarding/);
    assert.match(app, /fetchProfilePresence/);
    assert.match(app, /gate === 'app' \? <FeedbackPrompts/);
    assert.match(app, /useNotifications\(navigationRef, gate === 'app'\)/);
  });

  it('the screen reuses profile save, week generation and permission asks', () => {
    const screen = readSource('fittrack-mobile/src/screens/OnboardingScreen.tsx');
    for (const needle of [
      'saveUserProfile', 'generateWeekWorkouts', 'calculateMacroTargets',
      'requestHealthKitPermissions', 'requestNotificationPermissions',
      "track('onboarding_started')", "track('onboarding_step'",
      "track('onboarding_completed')", "track('onboarding_skipped'",
      'Health Connect', 'Skip this step', 'Skip setup',
    ]) {
      assert.ok(screen.includes(needle), needle);
    }
  });

  it('equipment has a column, a migration and coach visibility', () => {
    assert.match(readSource('prisma/schema.prisma'), /equipment\s+String\?/);
    assert.match(readSource('scripts/migrate-fitness-tables.mjs'), /ADD COLUMN "equipment" TEXT/);
    assert.match(readSource('src/app/api/chat/route.ts'), /buildCoachProfileContext\(profile\)/);
    assert.match(readSource('src/lib/algorithms/coach-context.ts'), /profile\.equipment/);
  });
});
