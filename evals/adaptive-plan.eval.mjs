// Adaptive plan: weigh-in counts stood in for days, the same weigh-ins could cut
// calories again and again with no floor, and Goal & pace edits undid changes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const utils = await loadApp('packages/core/src/utils.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...utils } });
// Refs without the fix don't have this file; fail each eval, not the whole run.
const plan = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...macros } })
  .catch((err) => new Proxy({}, { get: (_, name) => name === 'then' ? undefined : () => { throw new Error(`${name}() is not available in ${TARGET}: ${err.message}`); } }));

// Day 0 is Oct 1 2026. Ranges cross the Nov 1 US clock change.
const date = (day) => new Date(Date.UTC(2026, 9, 1 + day)).toISOString().slice(0, 10);
const weighIns = (...points) => points.map(([day, weightLbs]) => ({ date: date(day), weightLbs }));
// Every `step` days from `from` to `to`, moving at `perWeek` lb/week.
const trend = (from, to, perWeek, { start = 261, step = 1 } = {}) => {
  const points = [];
  for (let day = from; day <= to; day += step) points.push([day, start + ((day - from) * perWeek) / 7]);
  return weighIns(...points);
};

const LONG_AGO = date(-60);
const profile = (over = {}, stored = {}) => ({
  name: 'Test', age: 35, gender: 'male', heightCm: 180, currentWeightLbs: 261, targetWeightLbs: 210,
  activityLevel: 'moderate', goal: 'fat_loss', experienceLevel: 'intermediate', preferredSplit: 'upper_lower',
  nutritionTargetOverride: stored && JSON.stringify({
    calories: 2600, protein: 220, carbs: 260, fat: 75, reason: 'Goal & pace: 0.8 lb/week', setAt: LONG_AGO, ...stored,
  }),
  createdAt: '', updatedAt: '', ...over,
});
const suggest = (p, entries, day) => plan.calculateAdaptiveAdjustment(p, entries, date(day));
const accept = (p, entries, day) => ({
  ...p, nutritionTargetOverride: plan.applyAdaptiveAdjustment(p, suggest(p, entries, day), date(day)),
});
const saved = (p) => JSON.parse(p.nutritionTargetOverride);

describe(`adaptive: trend from real dates [${TARGET}]`, () => {
  it('weekly weigh-ins: 0.8 lb/week over 3 weeks is on track', () => {
    const result = suggest(profile(), trend(0, 21, -0.8, { step: 7 }), 21);
    assert.equal(result.status, 'on_track');
    assert.ok(Math.abs(result.weeklyRate + 0.8) < 1e-6, `got ${result.weeklyRate}`);
  });

  it('14 sparse weigh-ins 5 days apart: a 0.8 lb/week loss is not "too fast"', () => {
    // By entry count this read as 4 lb/week.
    const result = suggest(profile(), trend(0, 65, -0.8, { step: 5 }), 65);
    assert.equal(result.status, 'on_track');
  });

  it('no suggestion from too few, too short, too old or lopsided weigh-ins', () => {
    const cases = {
      none: [[], 21],
      'three over three weeks': [weighIns([0, 261], [10, 261], [21, 261]), 21],
      'daily for 13 days': [trend(0, 13, 0), 13],
      'last one 8 days ago': [trend(0, 21, 0), 29],
      'a single early reading': [weighIns([0, 265], [18, 261], [19, 261], [20, 261], [21, 261]), 21],
    };
    for (const [name, [entries, day]] of Object.entries(cases)) {
      const result = suggest(profile(), entries, day);
      assert.equal(result.status, 'insufficient_data', name);
      assert.equal(result.shouldAdjust, false, name);
    }
  });

  it('ignores progress from before the 3-week window', () => {
    const entries = [...trend(0, 30, -3), ...trend(31, 55, 0, { start: 248 })];
    assert.equal(suggest(profile(), entries, 55).adjustment, -200);
  });

  it('entry order does not matter and the input is not modified', () => {
    const entries = trend(0, 21, 0).reverse();
    const before = structuredClone(entries);
    assert.equal(suggest(profile(), entries, 21).adjustment, -200);
    assert.deepEqual(entries, before);
  });
});

describe(`adaptive: suggestions [${TARGET}]`, () => {
  const change = (p, perWeek) => suggest(p, trend(0, 21, perWeek), 21).adjustment;

  it('fat loss: stall, slow, on track, too fast', () => {
    assert.equal(change(profile(), 0), -200);
    assert.equal(change(profile(), 0.5), -200);
    assert.equal(change(profile(), -0.4), -100);
    assert.equal(change(profile(), -0.8), 0);
    assert.equal(change(profile(), -3), 150);
  });

  it('judges against the planned pace: 0.5 lb/week is fine at 0.5, slow at 1.2', () => {
    assert.equal(change(profile({}, { pace: 0.5 }), -0.5), 0);
    assert.equal(change(profile({}, { pace: 1.2 }), -0.5), -100);
  });

  it('muscle gain: stall, on track, too fast, and a planned 1.2 is not too fast', () => {
    const gaining = (pace) => profile({ goal: 'muscle_gain', targetWeightLbs: 280 }, { pace });
    assert.equal(change(gaining(0.8), 0), 150);
    assert.equal(change(gaining(0.8), 0.8), 0);
    assert.equal(change(gaining(0.8), 2), -100);
    assert.equal(change(gaining(1.2), 1.2), 0);
  });

  it('works with no saved plan', () => {
    const result = suggest(profile({}, null), trend(0, 21, 0), 21);
    assert.equal(result.adjustment, -200);
    assert.ok(!result.reason.includes('planned -'));
  });

  it('does not cut further once target weight is reached', () => {
    assert.equal(suggest(profile({ targetWeightLbs: 261 }), trend(0, 21, 0), 21).status, 'target_reached');
  });

  it('never changes coach, challenge, recomp or maintain calories', () => {
    for (const goal of ['ai_coach', 'challenge', 'recomp', 'maintain']) {
      const p = profile({ goal });
      assert.equal(suggest(p, trend(0, 21, 0), 21).shouldAdjust, false, goal);
      assert.equal(accept(p, trend(0, 21, 0), 21).nutritionTargetOverride, p.nutritionTargetOverride, goal);
    }
  });
});

describe(`adaptive: cooldown [${TARGET}]`, () => {
  const stall = trend(0, 60, 0);
  const upTo = (day) => stall.filter((e) => e.date <= date(day));

  it('the same weigh-ins cannot cut calories twice', () => {
    const once = accept(profile(), upTo(21), 21);
    assert.equal(saved(once).calories, 2400);
    assert.equal(suggest(once, upTo(21), 21).status, 'cooldown');
    assert.deepEqual(accept(once, upTo(21), 21), once);
  });

  it('daily weigh-ins: no new suggestion for two weeks, then one from new data', () => {
    const once = accept(profile(), upTo(21), 21);
    for (let day = 22; day <= 35; day++) assert.equal(suggest(once, upTo(day), day).status, 'cooldown', `day ${day}`);
    assert.equal(suggest(once, upTo(36), 36).newCalories, 2200);
  });

  it('time alone is not enough: old weigh-ins stay unusable after two weeks', () => {
    const once = accept(profile(), upTo(21), 21);
    assert.equal(suggest(once, upTo(21), 40).status, 'insufficient_data');
  });

  it('a target just set on Goal & pace or by the coach also gets two weeks', () => {
    assert.equal(suggest(profile({}, { setAt: date(20) }), upTo(21), 21).status, 'cooldown');
  });
});

describe(`adaptive: calorie floor [${TARGET}]`, () => {
  const stall = trend(0, 21, 0);

  it('shrinks a cut that would cross resting burn', () => {
    const p = profile();
    const floor = plan.calorieFloor(p);
    assert.ok(floor >= macros.calculateBMR(p));
    const near = profile({}, { calories: floor + 120 });
    assert.equal(suggest(near, stall, 21).newCalories, floor);
  });

  it('suggests no cut at or below the floor', () => {
    const floor = plan.calorieFloor(profile());
    for (const calories of [floor + 20, floor, floor - 300]) {
      const result = suggest(profile({}, { calories }), stall, 21);
      assert.equal(result.status, 'at_floor');
      assert.equal(result.newCalories, calories);
    }
  });

  it('repeated stalls never go below it', () => {
    const long = trend(0, 400, 0);
    let p = profile();
    for (let day = 21; day <= 400; day++) p = accept(p, long.filter((e) => e.date <= date(day)), day);
    const { calories } = saved(p);
    const floor = plan.calorieFloor(p);
    assert.ok(calories >= floor && calories < floor + 50, `${calories} vs floor ${floor}`);
  });

  it('uses 1200/1500 kcal when resting burn is lower', () => {
    const small = { age: 60, heightCm: 150, currentWeightLbs: 105 };
    assert.equal(plan.calorieFloor(profile({ ...small, gender: 'female' })), 1200);
    assert.equal(plan.calorieFloor(profile({ ...small, gender: 'male' })), 1500);
  });
});

describe(`adaptive: planned pace survives [${TARGET}]`, () => {
  const stall = trend(0, 21, 0);
  const applied = () => accept(profile(), stall, 21);
  const edit = (p, patch, pace, day = 22) => plan.planAfterGoalEdit(p, patch, pace, 0.8, date(day));

  it('Apply keeps the pace, protein and calorie/macro balance, and records its basis', () => {
    const result = saved(applied());
    assert.equal(result.pace, 0.8);
    assert.equal(plan.plannedPace(applied()), 0.8);
    assert.match(result.reason, /Goal & pace: 0\.8 lb\/week/); // older app versions parse this
    assert.equal(result.protein, 220);
    assert.equal(result.carbs, 210);
    assert.equal(result.setAt, date(21));
    assert.deepEqual(result.adaptive, { offset: -200, date: date(21), previousCalories: 2600, weeklyRate: 0 });
  });

  it('takes the cut from fat once carbs reach 50 g', () => {
    const result = saved(accept(profile({}, { carbs: 60, fat: 100 }), stall, 21));
    assert.equal(result.carbs, 50);
    assert.equal(result.fat, 82);
  });

  it('editing target weight or re-tapping the same pace or goal leaves the plan alone', () => {
    const p = applied();
    assert.equal(edit(p, { targetWeightLbs: 209 }), p.nutritionTargetOverride);
    assert.equal(edit(p, {}, 0.8), p.nutritionTargetOverride);
    assert.equal(edit(p, { goal: 'fat_loss' }), p.nutritionTargetOverride);
  });

  it('changing pace carries the adjustment over and restarts the cooldown', () => {
    const p = applied();
    const next = JSON.parse(edit(p, {}, 0.5));
    const unadjusted = plan.caloriesForPace({ ...p, nutritionTargetOverride: null }, 0.5);
    assert.equal(next.calories, unadjusted - 200);
    assert.equal(next.pace, 0.5);
    assert.equal(next.adaptive.offset, -200);
    assert.equal(next.setAt, date(22));
  });

  it('a carried adjustment cannot push a new pace below the floor', () => {
    const p = profile({ activityLevel: 'sedentary' }, { adaptive: { offset: -600 } });
    const plain = plan.caloriesForPace({ ...p, nutritionTargetOverride: null }, 0.5);
    assert.ok(plain - 600 < plan.calorieFloor(p));
    assert.equal(plan.caloriesForPace(p, 0.5), Math.min(plain, plan.calorieFloor(p)));
  });

  it('changing goal starts fresh; goals without a pace clear the plan', () => {
    const gain = JSON.parse(edit(applied(), { goal: 'muscle_gain' }));
    assert.equal(gain.pace, 0.8);
    assert.equal(gain.adaptive, undefined);
    assert.equal(edit(applied(), { goal: 'maintain' }), null);
  });

  it('unreadable saved plans are treated as no plan', () => {
    for (const nutritionTargetOverride of ['{', '"x"', '{}', null, undefined]) {
      assert.equal(plan.readStoredPlan({ nutritionTargetOverride }), null);
    }
  });
});

describe(`adaptive: screens (static) [${TARGET}]`, () => {
  it('the plan card offers Apply and re-checks fresh data before saving', () => {
    const source = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
    assert.match(source, /onPress=\{\(\) => applySuggestion\(suggestion\.newCalories\)\}/);
    assert.match(source, /calculateAdaptiveAdjustment\(p, w, today\)/);
    assert.match(source, /applyAdaptiveAdjustment\(p, fresh, today\)/);
  });

  it('Goal & pace saves through planAfterGoalEdit', () => {
    assert.match(readSource('fittrack-mobile/src/screens/GoalPaceScreen.tsx'), /planAfterGoalEdit\(profile, /);
  });

  it('nutrition screens show the saved target, not an unapplied suggestion', () => {
    // Mobile reads through macroTargetsOrNull (the same calculateMacroTargets
    // math, null when no profile exists yet — audit finding #1); web direct.
    const mobile = readSource('fittrack-mobile/src/screens/NutritionScreen.tsx');
    assert.match(mobile, /setTargets\(macroTargetsOrNull\(profileState\.profile\)\)/);
    assert.doesNotMatch(mobile, /newCalories/);
    const web = readSource('src/app/nutrition/page.tsx');
    assert.match(web, /setTargets\(calculateMacroTargets\(profile\)\)/);
    assert.doesNotMatch(web, /newCalories/);
  });
});
