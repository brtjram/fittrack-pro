// Moving logged food between meal slots, same day (item 26): one item or a
// whole meal, through the real route + mobile api + food-log service, with an
// in-memory database and a fake Apple Health.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

process.env.TZ = 'America/Los_Angeles';
mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 26, 21) }); // Dec 26, 9pm local.

const moveMeal = await loadApp('packages/core/src/algorithms/move-meal.ts');
const healthFood = await loadApp('packages/core/src/algorithms/health-food.ts');
const analytics = await loadApp('packages/core/src/algorithms/analytics-events.ts');

class NextResponse extends Response {
  static json(data, init) { return new NextResponse(JSON.stringify(data), init); }
}
let rows, signedInAs, failUpdate;
const matches = (row, where) => Object.entries(where).every(([key, value]) =>
  value && typeof value === 'object' && 'in' in value ? value.in.includes(row[key]) : row[key] === value);
const foodLogEntry = {
  findFirst: async ({ where }) => rows.find((r) => matches(r, where)) ?? null,
  findMany: async ({ where }) => rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
  updateMany: async ({ where, data }) => {
    if (failUpdate) throw new Error('db down');
    let count = 0;
    for (const row of rows) if (matches(row, where)) { Object.assign(row, data); count++; }
    return { count };
  },
};
const prisma = {
  foodLogEntry,
  $transaction: async (fn) => {
    const snapshot = structuredClone(rows);
    try { return await fn({ foodLogEntry }); } catch (err) { rows = snapshot; throw err; }
  },
};
const utils = await loadApp('packages/core/src/utils.ts').catch(() => ({}));
const coreMock = {
  ...moveMeal, ...healthFood,
  shiftDate: utils.shiftDate ?? ((d) => d), toDateString: utils.toDateString ?? (() => '2026-12-26'),
};
const route = await loadApp('src/app/api/fitness/food-log/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@/lib/api-auth': { getAuthUserId: async () => signedInAs ?? NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) },
  '@/lib/prisma': { prisma },
  '@fittrack/core': coreMock,
});
globalThis.__DEV__ = true;
globalThis.fetch = (url, init) => route[init?.method ?? 'GET'](new Request(url, init));
const api = await loadApp('fittrack-mobile/src/services/api.ts', {
  './auth-storage': {
    getToken: async () => 'token',
    getValue: async () => null, removeValue: async () => {}, saveValue: async () => {},
  },
  './avatar': { avatarImagePath: String, avatarUploadBody: String },
});

let health, writeEnabled;
const FoodHealth = {
  getWritableTypes: () => ['energy', 'protein', 'carbs', 'fat'],
  replaceEntries: async (ids, samples) => { health.push({ ids, samples }); return samples.length; },
};
const foodLog = await loadApp('fittrack-mobile/src/services/food-log.ts', {
  'react-native': { Platform: { OS: 'ios' } },
  '@fittrack/core': coreMock,
  '../../modules/food-health': { FoodHealth },
  './api': { ...api },
  './auth-storage': { getValue: async () => null, removeValue: async () => {}, saveValue: async () => {} },
  './healthkit': {
    getHealthKitStatus: async () => ({ enabled: writeEnabled }),
    requestHealthKitPermissions: async () => {},
  },
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

const entry = (id, meal, over = {}) => ({
  id, userId: 'u', date: '2026-12-26', foodItemId: 'f', foodName: id, servings: 2, servingSizeG: 100,
  meal, calories: 300, protein: 20, carbs: 30, fat: 10, fiber: 5, ...over,
});
const mealsOf = () => Object.fromEntries(rows.map((r) => [r.id, r.meal]));
const dayTotals = () => rows.filter((r) => r.userId === 'u')
  .reduce((a, r) => a + r.calories + r.protein, 0);

beforeEach(() => {
  rows = [entry('a', 'breakfast'), entry('b', 'breakfast'), entry('c', 'lunch'),
    entry('d', 'breakfast', { date: '2026-12-25' }), entry('e', 'breakfast', { userId: 'other' })];
  signedInAs = 'u'; failUpdate = false; health = []; writeEnabled = true;
});

describe(`move meals: rules [${TARGET}]`, () => {
  it('targets exclude the current slot; invalid slots rejected', () => {
    assert.deepEqual(moveMeal.moveTargets('breakfast'), ['lunch', 'dinner', 'snack']);
    assert.equal(moveMeal.isMealSlot('brunch'), false);
    assert.equal(moveMeal.isMealSlot('snack'), true);
  });

  it('applyMealMove preserves day totals and shifts slot totals', () => {
    const before = rows.filter((r) => r.date === '2026-12-26' && r.userId === 'u');
    const after = moveMeal.applyMealMove(before, { fromMeal: 'breakfast', date: '2026-12-26', toMeal: 'dinner' });
    const sum = (list) => list.reduce((a, e) => a + e.calories, 0);
    assert.equal(sum(after), sum(before));
    assert.equal(sum(after.filter((e) => e.meal === 'dinner')), 600);
    assert.equal(sum(after.filter((e) => e.meal === 'breakfast')), 0);
    assert.ok(after.every((e) => e.servings === 2 && e.date === '2026-12-26'));
  });
});

describe(`move meals: server [${TARGET}]`, () => {
  it('moves one item, both directions, preserving everything else', async () => {
    assert.deepEqual(await api.moveFoodLogEntries({ entryId: 'a', toMeal: 'dinner' }), { moved: 1, fromMeal: 'breakfast', toMeal: 'dinner' });
    assert.equal(mealsOf().a, 'dinner');
    await api.moveFoodLogEntries({ entryId: 'a', toMeal: 'breakfast' });
    assert.equal(mealsOf().a, 'breakfast');
    assert.deepEqual(rows.find((r) => r.id === 'a'), entry('a', 'breakfast'));
  });

  it('moves a whole meal same-day only, transactionally', async () => {
    const totals = dayTotals();
    assert.deepEqual(
      await api.moveFoodLogEntries({ fromMeal: 'breakfast', date: '2026-12-26', toMeal: 'lunch' }),
      { moved: 2, fromMeal: 'breakfast', toMeal: 'lunch' },
    );
    assert.deepEqual(mealsOf(), { a: 'lunch', b: 'lunch', c: 'lunch', d: 'breakfast', e: 'breakfast' });
    assert.equal(dayTotals(), totals);
    failUpdate = true;
    await assert.rejects(api.moveFoodLogEntries({ fromMeal: 'lunch', date: '2026-12-26', toMeal: 'dinner' }));
    assert.deepEqual(mealsOf(), { a: 'lunch', b: 'lunch', c: 'lunch', d: 'breakfast', e: 'breakfast' });
  });

  it('same-slot and empty-meal moves are no-ops', async () => {
    assert.equal((await api.moveFoodLogEntries({ entryId: 'a', toMeal: 'breakfast' })).moved, 0);
    assert.equal((await api.moveFoodLogEntries({ fromMeal: 'breakfast', date: '2026-12-26', toMeal: 'breakfast' })).moved, 0);
    assert.equal((await api.moveFoodLogEntries({ fromMeal: 'dinner', date: '2026-12-26', toMeal: 'snack' })).moved, 0);
    assert.deepEqual(mealsOf(), { a: 'breakfast', b: 'breakfast', c: 'lunch', d: 'breakfast', e: 'breakfast' });
  });

  it('refuses invalid slot, bad scope, other users entries, signed out', async () => {
    const patch = (body) => route.PATCH(new Request('http://x/api/fitness/food-log', { method: 'PATCH', body: JSON.stringify(body) }));
    assert.equal((await patch({ entryId: 'a', toMeal: 'brunch' })).status, 400);
    assert.equal((await patch({ entryId: 'a', fromMeal: 'breakfast', toMeal: 'lunch' })).status, 400);
    assert.equal((await patch({ fromMeal: 'breakfast', date: '26-12-2026', toMeal: 'lunch' })).status, 400);
    assert.equal((await patch({ entryId: 'e', toMeal: 'lunch' })).status, 404);
    assert.equal((await patch({ entryId: 'missing', toMeal: 'lunch' })).status, 404);
    signedInAs = null;
    assert.equal((await patch({ entryId: 'a', toMeal: 'lunch' })).status, 401);
    assert.deepEqual(mealsOf(), { a: 'breakfast', b: 'breakfast', c: 'lunch', d: 'breakfast', e: 'breakfast' });
  });
});

describe(`move meals: Apple Health + analytics [${TARGET}]`, () => {
  it('rewrites Health samples at the new meal time after a move', async () => {
    const moving = rows.filter((r) => ['a', 'b'].includes(r.id));
    assert.equal(await foodLog.moveFoodLogEntries(moving, 'dinner'), 2);
    await flush();
    assert.equal(health.length, 1);
    assert.deepEqual(health[0].ids, ['a', 'b']);
    const dinnerTime = new Date(2026, 11, 26, 19).getTime();
    assert.ok(health[0].samples.length > 0 && health[0].samples.every((s) => s.date === dinnerTime));
  });

  it('skips Health when write-back is off; same-slot never calls the server', async () => {
    writeEnabled = false;
    assert.equal(await foodLog.moveFoodLogEntries([rows[0]], 'lunch'), 1);
    await flush();
    assert.deepEqual(health, []);
    assert.equal(await foodLog.moveFoodLogEntries([{ ...rows[1] }], 'breakfast'), 0);
    assert.equal(await foodLog.moveFoodLogEntries([], 'lunch'), 0);
  });

  it('food_moved payload passes the sanitizer; private props dropped', () => {
    assert.deepEqual(
      analytics.sanitizeAnalyticsProps('food_moved', {
        from_meal: 'breakfast', to_meal: 'dinner', scope: 'meal', item_count: 2, foodName: 'Oats', calories: 300,
      }),
      { from_meal: 'breakfast', to_meal: 'dinner', scope: 'meal', item_count: 2 },
    );
    assert.deepEqual(analytics.sanitizeAnalyticsProps('food_moved', { scope: 'day', item_count: -1 }), {});
  });

  it('Food tab wires item + meal move actions to the picker', () => {
    const screen = readSource('fittrack-mobile/src/screens/NutritionScreen.tsx');
    assert.match(screen, /promptMove\(mealEntries, 'meal'\)/);
    assert.match(screen, /promptMove\(\[entry\], 'item'\)/);
    assert.match(screen, /track\('food_moved'/);
    assert.match(screen, /mealEntries\.length > 0/);
  });
});
