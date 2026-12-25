// Expanded habit graphs: each graph on Progress > Habits opens its own page.
// Days without full data must never count as zeros or as missed goals.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const utils = await loadApp('packages/core/src/utils.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...utils } });
// Refs without the feature don't have this file; fail each eval, not the whole run.
const core = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...macros } })
  .then((plan) => loadApp('packages/core/src/algorithms/energy-balance.ts', { './adaptive-plan': { ...plan } }))
  .then((energy) => loadApp('packages/core/src/algorithms/habit-stats.ts', { './energy-balance': { ...energy } }))
  .catch((err) => new Proxy({}, { get: (_, name) => name === 'then' ? undefined : () => { throw new Error(`${name}() is not available in ${TARGET}: ${err.message}`); } }));

const TODAY = '2026-12-25';
const ago = (n) => new Date(Date.parse(TODAY) - n * 86400000).toISOString().slice(0, 10);

// Resting burn 1780, calorie target 2000.
const profile = (over = {}) => ({
  age: 30, gender: 'male', heightCm: 180, currentWeightLbs: 80 / 0.453592, targetWeightLbs: 160,
  activityLevel: 'moderate', goal: 'fat_loss', stepTarget: 8000,
  nutritionTargetOverride: JSON.stringify({ calories: 2000 }), ...over,
});
// { daysAgo: value } -> rows
const steps = (byDay, source = 'healthkit') => Object.entries(byDay).map(([n, v]) => ({ date: ago(n), steps: v, source }));
const sleep = (byDay) => Object.entries(byDay).map(([n, v]) => ({ date: ago(n), steps: 0, sleepHours: v, source: 'healthkit' }));
const food = (byDay) => Object.entries(byDay).map(([n, v]) => ({ date: ago(n), calories: v }));
const daily = (from, to, value) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, value]));
const run = (habit, rows, over = {}) => core.calculateHabitStats({
  habit, profile: profile(), activities: habit === 'diet' ? [] : rows, foodLogs: habit === 'diet' ? rows : [],
  today: TODAY, days: 7, ...over,
});
const on = (stats, n) => stats.days.find((d) => d.date === ago(n));

describe(`habits: empty and sparse [${TARGET}]`, () => {
  for (const habit of ['steps', 'sleep', 'diet']) {
    it(`${habit}, no data: nulls, not zeros or NaN`, () => {
      const s = run(habit, []);
      assert.equal(s.days.length, 7);
      assert.ok(s.days.every((d) => d.status === 'missing' && d.value === null && !d.metGoal));
      assert.equal(s.countedDays, 0);
      assert.equal(s.goalDays, 0);
      for (const key of ['average', 'best', 'currentStreak', 'previousAverage', 'change']) assert.equal(s[key], null, key);
    });
  }

  it('averages the days with data, not the whole range', () => {
    const s = run('steps', steps({ 1: 9000, 4: 6000 }));
    assert.equal(s.countedDays, 2);
    assert.equal(s.average, 7500);
    assert.equal(s.goalDays, 1);
  });

  it('a stored 0, or a row without sleep, is missing data', () => {
    const s = run('steps', steps({ 1: 9000, 2: 0 }));
    assert.equal(on(s, 2).status, 'missing');
    assert.equal(s.average, 9000);
    assert.equal(run('sleep', [...sleep({ 1: 7 }), ...steps({ 2: 9000 }), ...sleep({ 3: null })]).countedDays, 1);
  });

  it('half-logged food is not counted; the limit is half of resting burn', () => {
    const s = run('diet', food({ 1: 889, 2: 890, 3: 2000 }));
    assert.equal(on(s, 1).status, 'partial');
    assert.equal(on(s, 2).status, 'counted');
    assert.equal(s.average, 1445);
  });

  it('steps from a day synced part-way through are not counted; manual ones are', () => {
    const rows = steps({ 1: 3000, 2: 9000 });
    const s = run('steps', rows, { healthSyncedOn: ago(1) });
    assert.equal(on(s, 1).status, 'partial');
    assert.equal(s.average, 9000);
    assert.equal(run('steps', rows, { healthSyncedOn: TODAY }).average, 6000);
    assert.equal(run('steps', steps({ 1: 3000, 2: 9000 }, 'manual'), { healthSyncedOn: ago(1) }).average, 6000);
  });
});

describe(`habits: averages, best and goal [${TARGET}]`, () => {
  it('diet adds up the day\'s entries, and is on goal within 10% either side', () => {
    const s = run('diet', [...food({ 1: 1000 }), ...food({ 1: 1200 }), ...food({ 2: 1800, 3: 2201, 4: 1799 })]);
    assert.equal(on(s, 1).value, 2200);
    assert.deepEqual([1, 2, 3, 4].map((n) => on(s, n).metGoal), [true, true, false, false]);
    assert.equal(s.goalDays, 2);
  });

  it('best is the highest for steps and sleep, the closest to target for diet', () => {
    assert.equal(run('steps', steps({ 1: 7000, 3: 12000, 5: 9000 })).best.date, ago(3));
    assert.equal(run('sleep', sleep({ 1: 7.5, 2: 8.2 })).best.value, 8.2);
    assert.equal(run('diet', food({ 1: 3500, 2: 1900, 3: 2300 })).best.value, 1900);
  });

  it('a tie for best goes to the most recent day', () => {
    assert.equal(run('steps', steps({ 2: 9000, 5: 9000 })).best.date, ago(2));
  });

  it('targets: the profile\'s, else 10,000 steps and 8 hours; exactly on it counts', () => {
    assert.equal(run('steps', steps({ 1: 8000 })).goalDays, 1);
    assert.equal(core.habitTarget('steps', undefined), 10000);
    assert.equal(core.habitTarget('sleep', profile()), 8);
    assert.equal(run('sleep', sleep({ 1: 8, 2: 7.9 })).goalDays, 1);
  });

  it('diet without a profile: an average, but no goal, best or streak', () => {
    const s = run('diet', food({ 1: 2000, 2: 1800 }), { profile: undefined });
    assert.equal(s.average, 1900);
    for (const key of ['target', 'goalDays', 'best', 'currentStreak']) assert.equal(s[key], null, key);
  });
});

describe(`habits: streak [${TARGET}]`, () => {
  it('counts goal days back from yesterday; a miss ends it', () => {
    assert.equal(run('steps', steps({ 1: 9000, 2: 8000, 3: 7999, 4: 9000 })).currentStreak, 2);
    assert.equal(run('steps', steps({ 1: 5000, 2: 9000 })).currentStreak, 0);
  });

  it('a day without data ends it', () => {
    assert.equal(run('steps', steps({ 1: 9000, 3: 9000, 4: 9000 })).currentStreak, 1);
  });

  it('is unknown, not 0, when the last day has no full data', () => {
    assert.equal(run('steps', steps({ 2: 9000, 3: 9000 })).currentStreak, null);
    assert.equal(run('diet', food({ 1: 300, 2: 2000 })).currentStreak, null);
  });

  it('is the same in every range, and stops at the history loaded', () => {
    for (const days of [7, 14, 30]) assert.equal(run('steps', steps(daily(1, 20, 9000)), { days }).currentStreak, 20);
    assert.equal(run('steps', steps(daily(1, 90, 9000))).currentStreak, core.HABIT_HISTORY_DAYS);
  });

  it('works for diet, on its 10% band', () => {
    assert.equal(run('diet', food({ 1: 2100, 2: 1900, 3: 2600, 4: 2000 })).currentStreak, 2);
  });
});

describe(`habits: trend vs the previous period [${TARGET}]`, () => {
  it('compares with the same number of days just before, for every range', () => {
    for (const days of [7, 14, 30]) {
      const s = run('steps', steps({ ...daily(1, days, 9000), ...daily(days + 1, days * 2, 8000), [days * 2 + 1]: 99999 }), { days });
      assert.equal(s.previousAverage, 8000);
      assert.equal(s.previousCountedDays, days);
      assert.equal(s.change, 1000);
    }
  });

  it('is negative when the average fell', () => {
    assert.equal(run('sleep', sleep({ ...daily(1, 7, 6), ...daily(8, 14, 7.5) })).change, -1.5);
  });

  it('needs 40% of the days in both periods', () => {
    const change = (now, before, days = 7) =>
      run('steps', steps({ ...daily(1, now, 9000), ...daily(days + 1, days + before, 8000) }), { days }).change;
    assert.equal(change(3, 3), 1000);
    assert.equal(change(7, 2), null);
    assert.equal(change(2, 7), null);
    assert.equal(change(30, 11, 30), null);
    assert.equal(change(30, 12, 30), 1000);
  });
});

describe(`habits: range [${TARGET}]`, () => {
  it('steps and diet end yesterday: today is not over', () => {
    for (const s of [run('steps', steps({ 0: 20000, 1: 9000 })), run('diet', food({ 0: 2000, 1: 1900 }))]) {
      assert.equal(s.days.at(-1).date, ago(1));
      assert.equal(s.countedDays, 1);
    }
  });

  it('sleep includes last night once recorded, and otherwise ends yesterday', () => {
    const recorded = run('sleep', sleep({ 0: 8.5, 1: 8 }));
    assert.equal(recorded.days.at(-1).date, TODAY);
    assert.equal(recorded.currentStreak, 2);
    const notYet = run('sleep', sleep({ 1: 8 }));
    assert.equal(notYet.days.at(-1).date, ago(1));
    assert.equal(notYet.currentStreak, 1);
  });

  it('has the right number of days in order, with none skipped across clock changes', () => {
    for (const today of ['2026-11-10', '2026-03-20', '2027-01-05']) {
      const dates = run('steps', [], { days: 30, today }).days.map((d) => d.date);
      assert.equal(dates.length, 30);
      dates.slice(1).forEach((d, i) => assert.equal(Date.parse(d) - Date.parse(dates[i]), 86400000));
    }
  });
});

const read = (file) => {
  try {
    return readSource(`fittrack-mobile/src/${file}`);
  } catch {
    return ''; // Missing in this ref: let the assertions report it.
  }
};
const navigator = read('navigation/AppNavigator.tsx');
const progress = read('screens/AnalyticsScreen.tsx');
const detail = read('screens/HabitDetailScreen.tsx');
const progressRoutes = [...navigator.matchAll(/<ProgressStack\.Screen name="(\w+)" component=\{(\w+)\}/g)];

describe(`habits: page (static) [${TARGET}]`, () => {
  it('HabitDetail is a page on the Progress stack, next to StrengthDetail', () => {
    assert.deepEqual(progressRoutes.map((m) => [m[1], m[2]]), [
      ['ProgressOverview', 'AnalyticsScreen'], ['StrengthDetail', 'StrengthDetailScreen'], ['HabitDetail', 'HabitDetailScreen'],
    ]);
  });

  it('every graph in the Habits view is inside a card that opens its own habit', () => {
    const habits = progress.slice(progress.indexOf("{tab === 'habits' && ("), progress.indexOf('</ScrollView>'));
    const cards = habits.match(/<HabitCard [\s\S]*?<\/HabitCard>/g) ?? [];
    assert.deepEqual(cards.map((c) => c.match(/habit="(\w+)"/)[1]), ['steps', 'sleep', 'diet']);
    for (const card of cards) assert.equal(card.match(/<TargetBarChart/g)?.length, 1);
    assert.equal(habits.match(/<TargetBarChart/g).length, cards.length);
    assert.match(progress, /function HabitCard\([\s\S]*?<TouchableOpacity[\s\S]*?onPress=\{\(\) => navigation\.navigate\('HabitDetail', \{ habit \}\)\}/);
  });

  it('has a back button, a 7/14/30 toggle and a goal line, and no modal', () => {
    assert.match(detail, /onPress=\{\(\) => navigation\.goBack\(\)\}/);
    assert.match(detail, /RANGES = \[7, 14, HABIT_MAX_DAYS\]/);
    assert.match(detail, /<SegmentedControl [^>]*options=\{RANGES\}/);
    assert.match(detail, /goal=\{target\}/);
    assert.doesNotMatch(detail, /<Modal\b|pageSheet|formSheet/);
  });

  it('loads enough history for the longest range and the period before it', () => {
    assert.equal(core.HABIT_HISTORY_DAYS, core.HABIT_MAX_DAYS * 2);
    assert.match(detail, /getDailyActivities\(HABIT_HISTORY_DAYS \+ 1\)/);
    assert.match(detail, /getFoodLogByDateRange\(shiftDate\(today, -HABIT_HISTORY_DAYS\), today\)/);
  });
});

const routersUrl = new URL('../fittrack-mobile/node_modules/@react-navigation/routers/lib/module/index.js', import.meta.url);
const skip = existsSync(routersUrl) ? false : 'fittrack-mobile/node_modules is not installed';

describe(`habits: navigation through the real StackRouter [${TARGET}]`, { skip }, async () => {
  if (skip) return;
  const { StackRouter, CommonActions } = await import(routersUrl.href);
  const options = { routeNames: progressRoutes.map((m) => m[1]), routeParamList: {}, routeGetIdList: {} };
  const router = StackRouter({});
  const go = (state, action) => {
    const next = router.getStateForAction(state, action, options);
    assert.ok(next, `${action.type} was not handled`);
    return router.getRehydratedState(next, options);
  };

  for (const habit of ['steps', 'sleep', 'diet']) {
    it(`${habit}: opens over Progress, a double tap opens it once, back returns`, () => {
      const start = router.getInitialState(options);
      const open = CommonActions.navigate('HabitDetail', { habit });
      const opened = go(go(start, open), open);
      assert.deepEqual(opened.routes.map((r) => r.name), ['ProgressOverview', 'HabitDetail']);
      assert.deepEqual(opened.routes[1].params, { habit });
      const back = go(opened, CommonActions.goBack());
      assert.deepEqual(back.routes.map((r) => r.key), [start.routes[0].key]);
    });
  }
});
