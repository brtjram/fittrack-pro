// Audit findings #1 and #10 (the skip-setup trap): skipping onboarding
// used to save nothing and never return — Today showed 0/0 targets and
// "You're on track", Food invented 2000/180, Generate dead-ended, and
// any Profile sub-screen toggle silently created a fictional default
// profile that suppressed onboarding for good. These evals pin the fix:
// one shared no-profile state in @fittrack/core (setup-state), a
// persistent finish-setup prompt that re-enters the flow, consistent
// targets (null without a profile), and sub-screen saves that can only
// update a profile that already exists.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', {
  '../utils': { movingAverage: (values) => values.reduce((a, b) => a + b, 0) / values.length },
});
const onboarding = await loadApp('packages/core/src/algorithms/onboarding.ts');
const setup = await loadApp('packages/core/src/algorithms/setup-state.ts', {
  './macro-calculator': macros,
});
const analytics = await loadApp('packages/core/src/algorithms/analytics-events.ts');

const {
  SETUP_PROMPT_SOURCES, shouldShowSetupPrompt, macroTargetsOrNull,
  canUpdateExistingProfile, resumeStateForSetup,
} = setup;
const { DEFAULT_ONBOARDING_DRAFT, buildOnboardingProfile } = onboarding;
const { sanitizeAnalyticsProps } = analytics;

const realProfile = {
  id: 'profile-1',
  ...buildOnboardingProfile({ ...DEFAULT_ONBOARDING_DRAFT, goal: 'fat_loss' }, 'Ada'),
  nutritionTargetOverride: null, createdAt: '', updatedAt: '',
};

describe(`skip trap: when the finish-setup prompt shows [${TARGET}]`, () => {
  it('only a confirmed-missing profile prompts', () => {
    assert.equal(shouldShowSetupPrompt('missing'), true);
    assert.equal(shouldShowSetupPrompt('exists'), false);
  });

  it('a failed profile check never prompts (offline is not a new user)', () => {
    assert.equal(shouldShowSetupPrompt('unknown'), false);
  });
});

describe(`skip trap: one consistent no-profile target state [${TARGET}]`, () => {
  it('no profile means no targets — not 0/0, not invented 2000/180', () => {
    assert.equal(macroTargetsOrNull(null), null);
    assert.equal(macroTargetsOrNull(undefined), null);
  });

  it('with a profile, targets are exactly the shared macro math', () => {
    assert.deepEqual(
      macroTargetsOrNull(realProfile),
      macros.calculateMacroTargets(realProfile),
    );
  });

  it('Today and Food read targets through the same helper', () => {
    for (const screen of ['DashboardScreen', 'NutritionScreen']) {
      const source = readSource(`fittrack-mobile/src/screens/${screen}.tsx`);
      assert.match(source, /macroTargetsOrNull\(/, screen);
      assert.match(source, /getUserProfileState\(\)/, screen);
    }
  });

  it('Food no longer seeds fake targets and Today no longer seeds 0/0', () => {
    const food = readSource('fittrack-mobile/src/screens/NutritionScreen.tsx');
    assert.doesNotMatch(food, /calories: 2000, protein: 180/);
    assert.match(food, /useState<MacroTargets \| null>\(null\)/);
    const today = readSource('fittrack-mobile/src/screens/DashboardScreen.tsx');
    assert.doesNotMatch(today, /target: 0/);
    assert.match(today, /useState<MacroTargets \| null>\(null\)/);
    assert.match(today, /kcal logged/);
    assert.match(food, /calories logged/);
  });

  it('Today never claims "on track" without targets', () => {
    const today = readSource('fittrack-mobile/src/screens/DashboardScreen.tsx');
    // The verdict is gated on targets existing; the no-profile branch
    // leads into setup instead.
    assert.match(today, /needsSetup\s*\n?\s*\? 'Finish setup and I’ll build your targets and first week\.'/);
    assert.match(today, /: targets\s*\n?\s*\? 'You’re on track/);
  });
});

describe(`skip trap: sub-screens cannot fabricate a profile [${TARGET}]`, () => {
  it('only a server profile (with an id) may be updated', () => {
    assert.equal(canUpdateExistingProfile(realProfile), true);
    assert.equal(canUpdateExistingProfile(null), false);
    assert.equal(canUpdateExistingProfile(undefined), false);
    // A locally assembled stand-in has no id and must not save.
    const { id, ...standIn } = realProfile;
    assert.equal(canUpdateExistingProfile(standIn), false);
  });

  it('there is no default profile left to fall back to', () => {
    const api = readSource('fittrack-mobile/src/services/api.ts');
    assert.doesNotMatch(api, /DEFAULT_PROFILE/);
    assert.match(api, /export async function saveExistingProfile\(/);
    assert.match(api, /if \(!profile\?\.id\) \{/);
    assert.match(api, /export async function getUserProfileState\(\)/);
    // Missing and unknown stay distinct: a null body is missing, a
    // failed fetch is unknown.
    assert.match(api, /if \(data === null\) return \{ presence: 'missing'/);
    assert.match(api, /if \(!res\.ok\) return \{ presence: 'unknown'/);
  });

  const subScreens = [
    'UnitsScreen', 'SplitScheduleScreen', 'CoachModeScreen',
    'GoalPaceScreen', 'MeasurementsScreen', 'EditProfileScreen',
  ];
  for (const screen of subScreens) {
    it(`${screen} prompts before setup and saves existing profiles only`, () => {
      const source = readSource(`fittrack-mobile/src/screens/${screen}.tsx`);
      assert.doesNotMatch(source, /DEFAULT_PROFILE/, screen);
      assert.doesNotMatch(source, /api\.saveUserProfile\(/, screen);
      assert.match(source, /api\.saveExistingProfile\(/, screen);
      assert.match(source, /canUpdateExistingProfile\(profile\)/, screen);
      assert.match(source, /getUserProfileState\(\)/, screen);
      assert.match(source, /presence === 'missing'/, screen);
      assert.match(source, /FinishSetup(Screen|Prompt)/, screen);
    });
  }

  it('onboarding is the only profile-creating save left in the app', () => {
    const onboardingScreen = readSource('fittrack-mobile/src/screens/OnboardingScreen.tsx');
    assert.match(onboardingScreen, /api\.saveUserProfile\(buildOnboardingProfile\(/);
    const settings = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
    assert.doesNotMatch(settings, /api\.saveUserProfile\(/);
    assert.match(settings, /api\.saveExistingProfile\(p, updated\)/);
  });
});

describe(`skip trap: finish setup re-enters onboarding [${TARGET}]`, () => {
  it('a skipped or unfinished run resumes where it was left', () => {
    const skipped = { status: 'skipped', step: 'stats', draft: DEFAULT_ONBOARDING_DRAFT };
    assert.equal(resumeStateForSetup(skipped), skipped);
    const inProgress = { status: 'in_progress', step: 'training', draft: DEFAULT_ONBOARDING_DRAFT };
    assert.equal(resumeStateForSetup(inProgress), inProgress);
  });

  it('a completed run (or none) starts fresh, never at done with a stale draft', () => {
    assert.equal(resumeStateForSetup(null), null);
    assert.equal(
      resumeStateForSetup({ status: 'completed', step: 'done', draft: DEFAULT_ONBOARDING_DRAFT }),
      null,
    );
    assert.equal(
      resumeStateForSetup({ status: 'skipped', step: 'done', draft: DEFAULT_ONBOARDING_DRAFT }),
      null,
    );
  });

  it('the app gate re-checks presence before re-entering, and resumes the draft', () => {
    const app = readSource('fittrack-mobile/App.tsx');
    assert.match(app, /FinishSetupContext\.Provider value=\{requestFinishSetup\}/);
    assert.match(app, /const presence = await fetchProfilePresence\(\);/);
    assert.match(app, /if \(presence === 'exists'\)/);
    assert.match(app, /if \(presence === 'unknown'\)/);
    assert.match(app, /setOnboardingState\(resumeStateForSetup\(local\)\);/);
    assert.match(app, /setGate\('onboarding'\);/);
  });

  it('Today, Food, Train and Settings all carry the prompt', () => {
    const today = readSource('fittrack-mobile/src/screens/DashboardScreen.tsx');
    assert.match(today, /<FinishSetupPrompt source="today"/);
    assert.match(today, /needsSetup && \(/);
    const food = readSource('fittrack-mobile/src/screens/NutritionScreen.tsx');
    assert.match(food, /<FinishSetupPrompt\s+source="food"/);
    const train = readSource('fittrack-mobile/src/screens/WorkoutsScreen.tsx');
    assert.match(train, /<FinishSetupPrompt\s+source="train"/);
    const settings = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
    assert.match(settings, /title="Finish setup"/);
    assert.match(settings, /onPress=\{\(\) => finishSetup\('settings'\)\}/);
    for (const source of [today, food, train, settings]) {
      assert.match(source, /shouldShowSetupPrompt\(/);
    }
  });

  it('generate dead-ends route into setup with a CTA, not a bare alert', () => {
    const today = readSource('fittrack-mobile/src/screens/DashboardScreen.tsx');
    assert.match(today, /'Finish setup to get your plan'/);
    assert.match(today, /\{ text: 'Finish setup', onPress: \(\) => finishSetup\('today'\) \}/);
    const train = readSource('fittrack-mobile/src/screens/WorkoutsScreen.tsx');
    assert.match(train, /\{ text: 'Finish setup', onPress: \(\) => finishSetup\('train'\) \}/);
    assert.doesNotMatch(train, /Complete your profile in Settings/);
    assert.doesNotMatch(today, /Complete your profile before generating/);
  });
});

describe(`skip trap: setup prompt analytics [${TARGET}]`, () => {
  it('shown/tapped carry only the fixed source, for every surface', () => {
    assert.deepEqual([...SETUP_PROMPT_SOURCES], ['today', 'settings', 'food', 'train', 'profile']);
    for (const source of SETUP_PROMPT_SOURCES) {
      assert.deepEqual(sanitizeAnalyticsProps('setup_prompt_shown', { source }), { source });
      assert.deepEqual(sanitizeAnalyticsProps('setup_prompt_tapped', { source }), { source });
    }
  });

  it('health values and made-up sources are dropped', () => {
    assert.deepEqual(
      sanitizeAnalyticsProps('setup_prompt_tapped', { source: 'today', calories: 640, weight: 201.4 }),
      { source: 'today' },
    );
    assert.deepEqual(sanitizeAnalyticsProps('setup_prompt_shown', { source: 'Pizza' }), {});
    assert.deepEqual(sanitizeAnalyticsProps('setup_prompt_shown', {}), {});
  });

  it('the prompt tracks shown once and taps go through the app handler', () => {
    const prompt = readSource('fittrack-mobile/src/components/FinishSetupPrompt.tsx');
    assert.match(prompt, /track\('setup_prompt_shown', \{ source \}\)/);
    assert.match(prompt, /shown\.current/);
    assert.match(prompt, /onPress=\{\(\) => finishSetup\(source\)\}/);
    const app = readSource('fittrack-mobile/App.tsx');
    assert.match(app, /track\('setup_prompt_tapped', \{ source \}\)/);
    const settings = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
    assert.match(settings, /track\('setup_prompt_shown', \{ source: 'settings' \}\)/);
  });
});
