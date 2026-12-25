// Calorie deficit graph: burn minus eaten. Unlogged and half-logged days must
// never show up as big deficits.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const utils = await loadApp('packages/core/src/utils.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...utils } });
// Refs without the feature don't have this file; fail each eval, not the whole run.
const energy = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...macros } })
  .then((plan) => loadApp('packages/core/src/algorithms/energy-balance.ts', { './adaptive-plan': { ...plan } }))
  .catch((err) => new Proxy({}, { get: (_, name) => name === 'then' ? undefined : () => { throw new Error(`${name}() is not available in ${TARGET}: ${err.message}`); } }));

// Resting burn 1780 (10*80 + 6.25*180 - 5*30 + 5), TDEE 2759.
const BMR = 1780;
const TDEE = 2759;
const profile = (over = {}, plan = { calories: 2259, pace: 1 }) => ({
  name: 'Test', age: 30, gender: 'male', heightCm: 180, currentWeightLbs: 80 / 0.453592, targetWeightLbs: 160,
  activityLevel: 'moderate', goal: 'fat_loss', experienceLevel: 'intermediate', preferredSplit: 'ppl',
  nutritionTargetOverride: plan && JSON.stringify(plan), createdAt: '', updatedAt: '', ...over,
});

const TODAY = '2026-12-25';
const ate = (date, ...calories) => calories.map((c) => ({ date, calories: c }));
const active = (date, activeCalories, source = 'healthkit') => ({ date, activeCalories, source });
const run = ({ foodLogs = [], activities = [], days = 7, today = TODAY, p = profile(), healthSyncedOn } = {}) =>
  energy.calculateEnergyBalance({ profile: p, foodLogs, activities, today, days, healthSyncedOn });
const on = (balance, date) => balance.days.find((d) => d.date === date);

describe(`deficit: one day [${TARGET}]`, () => {
  it('logged: (resting + active) - eaten, summed over the day\'s entries', () => {
    const day = on(run({ foodLogs: ate('2026-12-24', 500, 700.4, 800), activities: [active('2026-12-24', 720)] }), '2026-12-24');
    assert.deepEqual(day, {
      date: '2026-12-24', status: 'counted', consumed: 2000, bmr: BMR, active: 720,
      burn: 2500, burnSource: 'measured', deficit: 500,
    });
  });

  it('surplus: negative, and it reduces the total', () => {
    const balance = run({
      foodLogs: [...ate('2026-12-23', 2000), ...ate('2026-12-24', 3000)],
      activities: [active('2026-12-23', 720), active('2026-12-24', 720)],
    });
    assert.equal(on(balance, '2026-12-24').deficit, -500);
    assert.equal(balance.totalDeficit, 0);
    assert.equal(balance.averageDeficit, 0);
  });

  it('unlogged: no deficit, even with activity or zero-calorie entries', () => {
    const balance = run({ foodLogs: ate('2026-12-23', 0), activities: [active('2026-12-23', 720), active('2026-12-24', 900)] });
    for (const date of ['2026-12-23', '2026-12-24']) {
      assert.equal(on(balance, date).status, 'unlogged');
      assert.equal(on(balance, date).deficit, null);
    }
  });

  it('partial: under half of resting burn is not counted; at half it is', () => {
    const balance = run({ foodLogs: [...ate('2026-12-23', BMR / 2 - 1), ...ate('2026-12-24', BMR / 2)] });
    assert.equal(on(balance, '2026-12-23').status, 'incomplete');
    assert.equal(on(balance, '2026-12-23').deficit, null);
    assert.equal(on(balance, '2026-12-23').consumed, BMR / 2 - 1);
    assert.equal(on(balance, '2026-12-24').status, 'counted');
  });
});

describe(`deficit: burn source [${TARGET}]`, () => {
  const burnFor = (activities, healthSyncedOn) =>
    on(run({ foodLogs: ate('2026-12-24', 2000), activities, healthSyncedOn }), '2026-12-24');

  it('no reading, or a stored 0, uses the profile estimate, not resting burn alone', () => {
    for (const activities of [[], [active('2026-12-24', 0)]]) {
      const day = burnFor(activities);
      assert.equal(day.burnSource, 'estimated');
      assert.equal(day.burn, TDEE);
      assert.equal(day.active, null);
    }
  });

  it('a manual row (maybe one cardio session) is not taken as the whole day', () => {
    assert.equal(burnFor([active('2026-12-24', 300, 'manual')]).burnSource, 'estimated');
  });

  it('a day last synced part-way through is estimated until a later sync', () => {
    const activities = [active('2026-12-24', 90)];
    assert.equal(burnFor(activities, '2026-12-24').burnSource, 'estimated');
    assert.equal(burnFor(activities, '2026-12-25').burn, BMR + 90);
    assert.equal(burnFor(activities, null).burnSource, 'measured');
  });
});

describe(`deficit: totals and goal [${TARGET}]`, () => {
  const mixed = () => run({
    foodLogs: [
      ...ate('2026-12-20', 2100), ...ate('2026-12-21', 2000), ...ate('2026-12-22', 200), ...ate('2026-12-24', 2200),
    ],
    activities: ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'].map((d) => active(d, 720)),
  });

  it('unlogged and partial days affect neither the totals nor the goal', () => {
    const balance = mixed();
    assert.equal(balance.countedDays, 3);
    assert.equal(balance.totalDeficit, 400 + 500 + 300);
    assert.equal(balance.averageDeficit, 400);
    assert.equal(balance.goalDeficit, 500);
    assert.equal(balance.goalTotal, 1500);
    assert.equal(balance.goalProgress, 0.8);
  });

  it('weekly pace is signed, comes from the average, and needs 3 counted days', () => {
    const balance = mixed();
    assert.ok(Math.abs(balance.weeklyLbs + 0.8) < 1e-9, `got ${balance.weeklyLbs}`);
    assert.equal(balance.plannedWeeklyLbs, -1);
    assert.equal(run({ foodLogs: [...ate('2026-12-23', 2000), ...ate('2026-12-24', 2000)] }).weeklyLbs, null);
  });

  it('nothing logged: nulls, not zeros or NaN', () => {
    const balance = run({ activities: [active('2026-12-24', 720)] });
    assert.equal(balance.countedDays, 0);
    assert.equal(balance.averageDeficit, null);
    assert.equal(balance.goalProgress, null);
    assert.equal(balance.weeklyLbs, null);
  });

  it('counts how many days rest on an estimate', () => {
    const balance = run({ foodLogs: [...ate('2026-12-23', 2000), ...ate('2026-12-24', 2000)], activities: [active('2026-12-24', 720)] });
    assert.equal(balance.estimatedDays, 1);
  });

  it('muscle gain: the goal is a surplus, and a surplus is progress', () => {
    const balance = run({ p: profile({ goal: 'muscle_gain' }, { calories: 3009, pace: 0.5 }), foodLogs: ate('2026-12-24', TDEE + 250) });
    assert.equal(balance.goalDeficit, -250);
    assert.equal(balance.goalProgress, 1);
    assert.equal(balance.plannedWeeklyLbs, 0.5);
  });

  it('a surplus on a fat-loss plan is negative progress', () => {
    assert.ok(run({ foodLogs: ate('2026-12-24', TDEE + 250) }).goalProgress < 0);
  });

  it('no saved pace: goal is the estimate minus the calorie target; maintenance has none', () => {
    const noPlan = profile({}, null);
    assert.equal(energy.plannedDailyDeficit(noPlan), TDEE - macros.calculateMacroTargets(noPlan).calories);
    const balance = run({ p: profile({ goal: 'maintain' }, null), foodLogs: ate('2026-12-24', 2000) });
    assert.equal(balance.goalDeficit, 0);
    assert.equal(balance.goalProgress, null);
  });
});

describe(`deficit: range [${TARGET}]`, () => {
  it('covers the full days before today, oldest first', () => {
    for (const days of [7, 14, 30]) {
      const balance = run({ days, foodLogs: ate(TODAY, 2000) });
      assert.equal(balance.days.length, days);
      assert.equal(balance.days.at(-1).date, '2026-12-24');
      assert.equal(balance.countedDays, 0, 'today must not count');
    }
    assert.equal(run({ days: 7 }).days[0].date, '2026-12-18');
  });

  it('has no skipped or repeated dates across clock changes and new year', () => {
    for (const today of ['2026-11-10', '2026-03-20', '2027-01-05']) {
      const dates = run({ days: 30, today }).days.map((d) => d.date);
      assert.equal(new Set(dates).size, 30);
      dates.slice(1).forEach((d, i) => assert.equal(Date.parse(d) - Date.parse(dates[i]), 86400000));
    }
  });

  it('a profile without usable numbers gives null', () => {
    assert.equal(run({ p: profile({ heightCm: undefined }) }), null);
  });
});

describe(`deficit: screens (static) [${TARGET}]`, () => {
  const screen = (name) => readSource(`fittrack-mobile/src/screens/${name}.tsx`);

  it('Progress and Today both use the shared card', () => {
    assert.match(screen('AnalyticsScreen'), /<CalorieDeficitCard colors=/);
    assert.match(screen('DashboardScreen'), /<CalorieDeficitCard compact /);
  });

  it('no screen works out its own deficit', () => {
    for (const name of ['AnalyticsScreen', 'DashboardScreen']) {
      assert.doesNotMatch(screen(name), /avgDeficit|caloriesOutSeries|calculateBMR/, name);
    }
  });

  it('Progress loads enough food history for the longest range', () => {
    assert.match(screen('AnalyticsScreen'), /getFoodLogByDateRange\(shiftDate\(todayStr, -DEFICIT_MAX_DAYS\), todayStr\)/);
  });
});
