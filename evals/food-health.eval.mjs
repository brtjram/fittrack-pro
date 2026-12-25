// Logged food written to Apple Health: one set of samples per entry, whatever
// is edited, deleted or backfilled, and never in the way of logging food.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

process.env.TZ = 'America/Los_Angeles';
const NOW = new Date(2026, 11, 25, 14); // Christmas Day, 2pm local.
mock.timers.enable({ apis: ['Date'], now: NOW });

const core = await loadApp('packages/core/src/algorithms/health-food.ts');
const { foodEntryToHealthSamples, planFoodBackfill, FOOD_BACKFILL_DAYS } = core;

const food = (over = {}) => ({
  id: 'a', date: '2026-12-24', foodItemId: 'f', foodName: 'Oats', servings: 1, servingSizeG: 100,
  meal: 'breakfast', calories: 389, protein: 16.9, carbs: 66.3, fat: 6.9, ...over,
});
const values = (samples) => Object.fromEntries(samples.map((s) => [s.type, s.value]));

describe(`food health: mapping [${TARGET}]`, () => {
  const at = (over) => foodEntryToHealthSamples(food(over), NOW)[0]?.date;

  it('gives energy and macros, tagged with the entry id', () => {
    const samples = foodEntryToHealthSamples(food(), NOW);
    assert.deepEqual(values(samples), { energy: 389, protein: 16.9, carbs: 66.3, fat: 6.9 });
    assert.ok(samples.every((s) => s.entryId === 'a' && s.foodName === 'Oats'));
  });

  it('leaves out zero, missing and invalid nutrients', () => {
    assert.deepEqual(values(foodEntryToHealthSamples(food({ protein: 0, carbs: undefined, fat: NaN }), NOW)), { energy: 389 });
    assert.deepEqual(foodEntryToHealthSamples(food({ calories: 0, protein: 0, carbs: -1, fat: null }), NOW), []);
  });

  it('puts each meal on its own local day', () => {
    assert.equal(at({ meal: 'breakfast' }), new Date(2026, 11, 24, 8).getTime());
    assert.equal(at({ meal: 'dinner' }), new Date(2026, 11, 24, 19).getTime());
    assert.equal(at({ meal: 'dinner', date: '2026-11-01' }), new Date(2026, 10, 1, 19).getTime()); // Clocks go back.
  });

  it('never uses a time in the future', () => {
    assert.equal(at({ meal: 'dinner', date: '2026-12-25' }), NOW.getTime());
    assert.equal(at({ date: '2026-12-26' }), undefined);
  });

  it('skips entries without an id or a valid date', () => {
    assert.equal(at({ id: undefined }), undefined);
    assert.equal(at({ date: 'Invalid Date' }), undefined);
  });
});

describe(`food health: backfill plan [${TARGET}]`, () => {
  it('has each entry once, the last version winning', () => {
    const plan = planFoodBackfill([food({ calories: 1 }), food({ id: 'b' }), food({ calories: 2 }), food({ id: undefined })], NOW);
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0].entryIds, ['a', 'b']);
    assert.deepEqual(plan[0].samples.filter((s) => s.type === 'energy').map((s) => [s.entryId, s.value]), [['a', 2], ['b', 389]]);
  });

  it('splits into batches without losing or splitting an entry', () => {
    const plan = planFoodBackfill(Array.from({ length: 5 }, (_, i) => food({ id: `e${i}` })), NOW, 2);
    assert.deepEqual(plan.map((b) => b.entryIds), [['e0', 'e1'], ['e2', 'e3'], ['e4']]);
    for (const b of plan) assert.deepEqual([...new Set(b.samples.map((s) => s.entryId))], b.entryIds);
    assert.deepEqual(planFoodBackfill([], NOW), []);
  });
});

// Fakes: Apple Health, the server's food log and the phone's storage.
const ALL = ['energy', 'protein', 'carbs', 'fat'];
let health, writable, granted, server, stored, enabled, nativeError, apiError, asked;
const FoodHealth = {
  getWritableTypes: () => writable,
  // Same contract as FoodHealthModule.swift.
  replaceEntries: async (ids, samples) => {
    if (nativeError) throw nativeError;
    health = health.filter((s) => !(ids.includes(s.entryId) && writable.includes(s.type)));
    const saved = samples.filter((s) => writable.includes(s.type));
    health.push(...saved);
    return saved.length;
  },
};
const platform = { OS: 'ios' };
const check = () => { if (apiError) throw apiError; };
const utils = await loadApp('packages/core/src/utils.ts');
const foodLog = await loadApp('fittrack-mobile/src/services/food-log.ts', {
  'react-native': { Platform: platform },
  '@fittrack/core': {
    ...core,
    toDateString: utils.toDateString,
    shiftDate: (date, days) => {
      const [y, m, d] = date.split('-').map(Number);
      return utils.toDateString(new Date(y, m - 1, d + days));
    },
  },
  '../../modules/food-health': { FoodHealth },
  './api': {
    addFoodLogEntry: async (e) => { check(); const saved = { ...e, id: `s${server.length}` }; server.push(saved); return saved; },
    updateFoodLogEntry: async (id, patch) => { check(); server = server.map((e) => (e.id === id ? { ...e, ...patch } : e)); },
    deleteFoodLogEntry: async (id) => { check(); server = server.filter((e) => e.id !== id); },
    getFoodLogByDateRangeOrThrow: async (from, to) => { check(); asked = [from, to]; return server.filter((e) => e.date >= from && e.date <= to); },
  },
  './auth-storage': {
    getValue: async (k) => stored.get(k) ?? null,
    saveValue: async (k, v) => { stored.set(k, v); },
    removeValue: async (k) => { stored.delete(k); },
  },
  './healthkit': {
    getHealthKitStatus: async () => ({ available: true, enabled, lastSync: null }),
    requestHealthKitPermissions: async () => { writable = granted; return true; },
  },
});
const settle = () => new Promise((resolve) => { setImmediate(resolve); });
const newFood = (over) => { const { id, ...rest } = food(over); return rest; };
const calories = () => health.filter((s) => s.type === 'energy').map((s) => [s.entryId, s.value]);

describe(`food health: log, edit, delete [${TARGET}]`, () => {
  beforeEach(() => {
    health = []; server = []; stored = new Map(); writable = ALL; granted = ALL;
    enabled = true; nativeError = null; apiError = null; asked = null;
    mock.method(console, 'warn', () => {});
  });

  it('logging adds the entry, under the id the server gave it', async () => {
    await foodLog.addFoodLogEntry(newFood());
    await settle();
    assert.equal(health.length, 4);
    assert.deepEqual(calories(), [['s0', 389]]);
  });

  it('editing replaces, and drops a nutrient that is now zero', async () => {
    await foodLog.addFoodLogEntry(newFood());
    await foodLog.updateFoodLogEntry(server[0], { calories: 100, fat: 0 });
    await settle();
    assert.deepEqual(values(health), { energy: 100, protein: 16.9, carbs: 66.3 });
    assert.equal(health.length, 3);
  });

  it('deleting removes only that entry, also right after an edit', async () => {
    await foodLog.addFoodLogEntry(newFood());
    await foodLog.addFoodLogEntry(newFood({ calories: 50 }));
    await foodLog.updateFoodLogEntry(server[0], { calories: 100 });
    await foodLog.deleteFoodLogEntry('s0');
    await settle();
    assert.deepEqual(calories(), [['s1', 50]]);
  });

  it('a Health failure never reaches the caller, and later writes still work', async () => {
    nativeError = new Error('database locked');
    await foodLog.addFoodLogEntry(newFood());
    await foodLog.updateFoodLogEntry(server[0], { calories: 100 });
    await foodLog.deleteFoodLogEntry('s0');
    await settle();
    assert.deepEqual([health, server], [[], []]);
    nativeError = null;
    await foodLog.addFoodLogEntry(newFood());
    await settle();
    assert.equal(health.length, 4);
  });

  it('a server failure still reaches the caller and changes nothing in Health', async () => {
    await foodLog.addFoodLogEntry(newFood());
    await settle();
    apiError = new Error('offline');
    await assert.rejects(foodLog.addFoodLogEntry(newFood()), /offline/);
    await assert.rejects(foodLog.updateFoodLogEntry(server[0], { calories: 1 }), /offline/);
    await assert.rejects(foodLog.deleteFoodLogEntry('s0'), /offline/);
    await settle();
    assert.deepEqual(calories(), [['s0', 389]]);
  });

  it('writes what is allowed, and nothing if denied, disconnected or switched off', async () => {
    writable = ['energy'];
    await foodLog.addFoodLogEntry(newFood());
    await settle();
    assert.deepEqual(values(health), { energy: 389 });

    health = [];
    writable = [];
    await foodLog.addFoodLogEntry(newFood());
    writable = ALL;
    enabled = false;
    await settle();
    await foodLog.addFoodLogEntry(newFood());
    await settle();
    enabled = true;
    await foodLog.setFoodWriteEnabled(false);
    await foodLog.addFoodLogEntry(newFood());
    await settle();
    assert.equal(server.length, 4);
    assert.deepEqual(health, []);
  });

  it('switched off, a delete still removes what was written before', async () => {
    await foodLog.addFoodLogEntry(newFood());
    await settle();
    await foodLog.setFoodWriteEnabled(false);
    await foodLog.deleteFoodLogEntry('s0');
    await settle();
    assert.deepEqual(health, []);
  });

  it('the switch only turns on with permission', async () => {
    writable = []; granted = [];
    assert.equal(await foodLog.setFoodWriteEnabled(true), false);
    granted = ['energy'];
    assert.equal(await foodLog.setFoodWriteEnabled(true), true);
  });

  it('backfill covers 30 days including today, and repeating it adds nothing', async () => {
    server = [food({ id: 'old', date: '2026-11-25' }), food({ id: 'first', date: '2026-11-26' }), food({ id: 'today', date: '2026-12-25' })];
    await foodLog.updateFoodLogEntry(server[2], { calories: 100 }); // Already in Health.
    assert.equal(await foodLog.backfillFoodToHealth(), 2);
    assert.equal(await foodLog.backfillFoodToHealth(), 2);
    assert.equal(FOOD_BACKFILL_DAYS, 30);
    assert.deepEqual(asked, ['2026-11-26', '2026-12-25']);
    assert.deepEqual(calories(), [['first', 389], ['today', 100]]);
  });

  it('an entry deleted during a backfill does not come back', async () => {
    server = [food()];
    const backfill = foodLog.backfillFoodToHealth();
    await foodLog.deleteFoodLogEntry('a');
    await backfill;
    await settle();
    assert.deepEqual(health, []);
  });

  it('does nothing on Android, where logging still works', async () => {
    platform.OS = 'android';
    try {
      await foodLog.addFoodLogEntry(newFood());
      await foodLog.updateFoodLogEntry(server[0], { calories: 1 });
      await foodLog.addFoodLogEntry(newFood());
      await foodLog.deleteFoodLogEntry('s1');
      await settle();
      assert.equal(server.length, 1);
      assert.deepEqual(health, []);
      assert.equal(await foodLog.isFoodWriteEnabled(), false);
      await assert.rejects(foodLog.backfillFoodToHealth(), /off/);
    } finally {
      platform.OS = 'ios';
    }
  });

  it('backfill reports a failure instead of "nothing to add"', async () => {
    apiError = new Error('offline');
    await assert.rejects(foodLog.backfillFoodToHealth(), /offline/);
    apiError = null;
    writable = [];
    await assert.rejects(foodLog.backfillFoodToHealth(), /off/);
  });
});

describe(`food health: app wiring (static) [${TARGET}]`, () => {
  it('Apple Health offers food write-back but no workout sync', () => {
    const screen = readSource('fittrack-mobile/src/screens/AppleHealthScreen.tsx');
    assert.match(screen, /title="Nutrition"[\s\S]*?onValueChange=\{handleFoodWriteToggle\}/);
    assert.doesNotMatch(screen, /title="Workouts"|notBuilt/);
  });

  const mobile = (file) => readSource(`fittrack-mobile/${file}`);

  it('every screen that changes the food log goes through food-log.ts', () => {
    for (const name of ['AIFoodReviewScreen', 'FoodSearchScreen', 'LogFoodScreen', 'NutritionScreen']) {
      const screen = mobile(`src/screens/${name}.tsx`);
      assert.match(screen, /foodLog\.(add|update)FoodLogEntry\(/, name);
      assert.doesNotMatch(screen, /\bapi\.(add|update|delete)FoodLogEntry/, name);
    }
    assert.match(mobile('src/screens/NutritionScreen.tsx'), /foodLog\.deleteFoodLogEntry\(id\)/);
  });

  it('asks to write food and nothing else', () => {
    const write = mobile('src/services/healthkit.ts').match(/write: \[([\s\S]*?)\]/)[1];
    assert.deepEqual([...write.matchAll(/Permissions\.(\w+)/g)].map((m) => m[1]).sort(), ['Carbohydrates', 'EnergyConsumed', 'FatTotal', 'Protein']);
  });

  it('git keeps the native module', () => {
    assert.doesNotMatch(mobile('.gitignore'), /^ios\/$/m);
  });
});
