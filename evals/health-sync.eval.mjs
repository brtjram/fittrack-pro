// Apple Health sync: a night of Apple Watch stages was split at midnight, because
// each stage counted toward the day it ended. Also the 60-day re-sync.
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

process.env.TZ = 'America/Los_Angeles';
// Christmas Day, 9am local.
mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 25, 9) });

let sleepSamples = [];
let stepSamples = [];
let asked = {};
const answer = (name, rows) => (options, cb) => {
  asked[name] = options;
  // Like the native query: only samples that start inside the range.
  cb(null, rows().filter((r) => r.startDate >= options.startDate && r.startDate < options.endDate));
};
const fakeHealthKit = {
  getDailyStepCountSamples: answer('steps', () => stepSamples),
  getActiveEnergyBurned: answer('calories', () => []),
  getHeartRateSamples: answer('heartRate', () => []),
  getSleepSamples: answer('sleep', () => sleepSamples),
  getLatestWeight: (_o, cb) => cb(null, null),
  getLatestBodyFatPercentage: (_o, cb) => cb(null, null),
};
// healthkit.ts loads the native module with require(), which ES modules lack.
globalThis.require = (name) => {
  assert.equal(name, 'react-native-health');
  return fakeHealthKit;
};

const healthkit = await loadApp('fittrack-mobile/src/services/healthkit.ts', {
  'react-native': { Platform: { OS: 'ios' } },
  './auth-storage': { saveValue: async () => {}, getValue: async () => null, removeValue: async () => {} },
  // Workout-type mapping is covered by off-plan-workouts.eval.mjs.
  '@fittrack/core': { mapHealthKitActivity: () => 'other' },
});
const utils = await loadApp('packages/core/src/utils.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...utils } });
const plan = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...macros } });
const energy = await loadApp('packages/core/src/algorithms/energy-balance.ts', { './adaptive-plan': { ...plan } });
const { calculateHabitStats } = await loadApp('packages/core/src/algorithms/habit-stats.ts', { './energy-balance': { ...energy } });

const iso = (month, day, hour, minute = 0) => new Date(2026, month - 1, day, hour, minute).toISOString();
const stage = (from, to, value = 'CORE') => ({ startDate: iso(...from), endDate: iso(...to), value });
// Stages from 10pm on `day - 1` to 6:30am on `day`: 8.5 hours, 2 before midnight.
const night = (month, day) => [
  stage([month, day - 1, 22], [month, day - 1, 23, 10]),
  stage([month, day - 1, 23, 10], [month, day, 0], 'DEEP'),
  stage([month, day, 0], [month, day, 3], 'REM'),
  stage([month, day, 3], [month, day, 6, 30]),
];

// Syncs into an in-memory copy of the server's table. As on the server, a field
// that isn't sent keeps its value.
async function sync(days, rows = {}) {
  asked = {};
  await healthkit.syncHealthKitToServer(async (d) => { rows[d.date] = { ...rows[d.date], ...d }; }, async () => {}, days);
  return rows;
}

describe(`health sync: sleep across midnight [${TARGET}]`, () => {
  it('a night counts toward the wake-up day, and the sleep graph shows it whole', async () => {
    sleepSamples = [23, 24, 25].flatMap((day) => night(12, day));
    stepSamples = [];
    const rows = await sync(7);
    assert.deepEqual(Object.values(rows).map((r) => [r.date, r.sleepHours]),
      [['2026-12-23', 8.5], ['2026-12-24', 8.5], ['2026-12-25', 8.5]]);

    const stats = calculateHabitStats({ habit: 'sleep', activities: Object.values(rows), foodLogs: [], today: '2026-12-25', days: 7 });
    assert.equal(stats.countedDays, 3);
    assert.equal(stats.average, 8.5);
    assert.equal(stats.currentStreak, 3);
  });

  it('the night the clocks go back has its extra hour, on one day', async () => {
    sleepSamples = night(11, 1);
    stepSamples = [];
    const rows = await sync(60);
    assert.deepEqual(Object.values(rows).map((r) => [r.date, r.sleepHours]), [['2026-11-01', 9.5]]);
  });

  it('a sync repairs days saved with the old split', async () => {
    sleepSamples = night(12, 24);
    stepSamples = [22, 23, 24].map((day) => ({ startDate: iso(12, day, 0), value: 5000 }));
    const rows = await sync(7, {
      '2026-12-22': { sleepHours: 7 }, // Health has no sleep here: kept.
      '2026-12-23': { sleepHours: 1.2 }, // The start of the next night: cleared.
      '2026-12-24': { sleepHours: 7.3 },
    });
    assert.deepEqual(['22', '23', '24'].map((d) => rows[`2026-12-${d}`].sleepHours), [7, null, 8.5]);
  });
});

describe(`health sync: range [${TARGET}]`, () => {
  it('7 days by default and 60 for a re-sync, from local midnight', async () => {
    await sync(undefined);
    assert.equal(asked.steps.startDate, iso(12, 18, 0));
    assert.equal(healthkit.RESYNC_DAYS, 60);
    await sync(healthkit.RESYNC_DAYS);
    // Across the end of daylight saving time.
    for (const name of ['steps', 'calories', 'heartRate']) assert.equal(asked[name].startDate, iso(10, 26, 0), name);
    assert.equal(asked.sleep.startDate, iso(10, 25, 0));
  });
});

describe(`health sync: screen (static) [${TARGET}]`, () => {
  const screen = readSource('fittrack-mobile/src/screens/AppleHealthScreen.tsx');
  const resync = screen.slice(screen.indexOf('const handleResync'), screen.indexOf('const handleFoodWriteToggle'));

  it('"Sync now" still syncs 7 days', () => {
    assert.match(screen, /const handleSync = \(\) => runSync\(7\);/);
    assert.match(screen, /onPress=\{handleSync\} disabled=\{syncing\}/);
  });

  it('the re-sync button is disabled during any sync and shows progress', () => {
    const button = screen.match(/<TouchableOpacity\s+onPress=\{handleResync\}[\s\S]*?<\/TouchableOpacity>/)?.[0] ?? '';
    assert.match(button, /disabled=\{syncing\}/);
    assert.match(button, /Re-sync last \$\{RESYNC_DAYS\} days/);
    assert.match(button, /progress\.done \+ 1\} of \$\{progress\.total\}/);
  });

  it('asks before replacing manual entries, and changes nothing if it can\'t check', () => {
    assert.match(resync, /getDailyActivitiesByDateRange\(shiftDate\(today, -RESYNC_DAYS\), today\)/);
    assert.match(resync, /catch \{[^}]*return;\s*\}/);
    assert.match(resync, /if \(manualDays === 0\) \{\s*await runSync\(RESYNC_DAYS\);\s*return;\s*\}[\s\S]*style: 'cancel'[\s\S]*onPress: \(\) => \{ runSync\(RESYNC_DAYS\); \}/);
    assert.equal(resync.match(/runSync\(/g).length, 2);
  });
});
