// Moving a planned workout to another day. The app's real api.ts talks to the
// real workouts route through a fake fetch; the database is an in-memory fake
// whose transactions roll back like the real ones.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

process.env.TZ = 'UTC'; // Like the server.
const TODAY = '2026-12-25'; // A Friday.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-25T18:00:00Z') });

const utils = await loadApp('packages/core/src/utils.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...utils } });
const adaptive = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...macros } });
const energy = await loadApp('packages/core/src/algorithms/energy-balance.ts', { './adaptive-plan': { ...adaptive } });
const rules = await loadApp('packages/core/src/algorithms/reschedule.ts', { './energy-balance': { ...energy } });

class NextResponse extends Response {
  static json(data, init) { return new NextResponse(JSON.stringify(data), init); }
}
let rows, signedInAs, beforeWrite, writes;
const prisma = {
  workoutSession: {
    findMany: async ({ where: { userId, OR: [bySession, byDate] } }) => rows
      .filter((r) => r.userId === userId
        && (r.sessionId === bySession.sessionId || (r.date >= byDate.date.gte && r.date < byDate.date.lt)))
      .map((r) => ({ ...r })),
    // Like Prisma, nothing runs until the transaction does.
    update: ({ where, data }) => () => {
      const row = rows.find((r) => Object.entries(where).every(([key, value]) => r[key] === value));
      if (!row) throw Object.assign(new Error('No record found'), { code: 'P2025' });
      Object.assign(row, data);
      writes++;
    },
  },
  $transaction: async (operations) => {
    beforeWrite?.();
    const snapshot = structuredClone(rows);
    try { operations.forEach((run) => run()); } catch (err) { rows = snapshot; throw err; }
  },
};
const route = await loadApp('src/app/api/fitness/workouts/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@/lib/api-auth': { getAuthUserId: async () => signedInAs ?? NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) },
  '@/lib/prisma': { prisma },
  '@/lib/utils': await loadApp('src/lib/utils.ts', { clsx: { clsx: String }, 'tailwind-merge': { twMerge: String } }),
  '@fittrack/core': { ...energy, ...rules },
});
globalThis.__DEV__ = true;
globalThis.fetch = (url, init) => route[init?.method ?? 'GET'](new Request(url, init));
const api = await loadApp('fittrack-mobile/src/services/api.ts', {
  './auth-storage': { getToken: async () => 'token' },
  './avatar': { avatarImagePath: String, avatarUploadBody: String },
});

const sets = (over) => JSON.stringify([{ exerciseId: 'squat', sets: [{ setNumber: 1, targetReps: 5, targetWeight: 200, completed: false, ...over }] }]);
const session = (sessionId, date, over = {}) =>
  ({ userId: 'u', sessionId, date, name: sessionId, splitDay: 'push-a', completed: false, exercises: sets(), weekNumber: 1, ...over });
const plan = (sessions, to, over = {}) => rules.planReschedule({ sessions, sessionId: 'a', to, today: TODAY, ...over });
const dates = () => Object.fromEntries(rows.map((r) => [r.sessionId, r.date]));
const move = (to, today = TODAY) => api.rescheduleWorkout('a', to, today);

beforeEach(() => { rows = []; signedInAs = 'u'; beforeWrite = null; writes = 0; });

describe(`reschedule: rules [${TARGET}]`, () => {
  it('moves to an empty day', () => {
    const result = plan([session('a', TODAY)], '2026-12-26');
    assert.equal(result.mode, 'move');
    assert.deepEqual(result.moves, [{ sessionId: 'a', from: TODAY, to: '2026-12-26' }]);
  });

  it('today to a taken day stacks: a swap would fill the day you can\'t train', () => {
    const result = plan([session('a', TODAY), session('b', '2026-12-26')], '2026-12-26');
    assert.equal(result.mode, 'stack');
    assert.deepEqual(result.moves.map((m) => m.sessionId), ['a']);
    assert.deepEqual(result.others.map((s) => s.sessionId), ['b']);
  });

  it('a missed workout stacks too: a swap would send the other one into the past', () => {
    assert.equal(plan([session('a', '2026-12-23'), session('b', TODAY)], TODAY).mode, 'stack');
  });

  it('two workouts planned for later days swap, in either direction', () => {
    const later = plan([session('a', '2026-12-28'), session('b', '2026-12-30')], '2026-12-30');
    assert.equal(later.mode, 'swap');
    assert.deepEqual(later.moves[1], { sessionId: 'b', from: '2026-12-30', to: '2026-12-28' });
    assert.equal(plan([session('a', '2026-12-28'), session('b', TODAY)], TODAY).mode, 'swap');
  });

  it('never swaps out a finished or started workout, or picks one of several', () => {
    for (const over of [{ completed: true }, { exercises: sets({ completed: true }) }, { exercises: sets({ actualReps: 5 }) },
      { exercises: JSON.stringify(sets({ actualWeight: 200 })) }, { exercises: '{broken' }]) {
      assert.equal(plan([session('a', '2026-12-28'), session('b', TODAY, over)], TODAY).mode, 'stack', JSON.stringify(over));
    }
    assert.equal(plan([session('a', '2026-12-28'), session('b', '2026-12-30'), session('c', '2026-12-30')], '2026-12-30').mode, 'stack');
  });

  it('cardio never causes a swap and is never swapped out', () => {
    const cardio = { splitDay: 'cardio', exercises: '[]' };
    assert.equal(plan([session('a', '2026-12-28', cardio), session('b', '2026-12-30')], '2026-12-30').mode, 'move');
    assert.equal(plan([session('a', '2026-12-28'), session('b', '2026-12-30', cardio)], '2026-12-30').mode, 'move');
  });

  it('a started but unfinished workout can still move', () => {
    assert.equal(plan([session('a', TODAY, { exercises: sets({ completed: true }) })], '2026-12-26').ok, true);
  });

  it('refuses finished and unknown workouts, past, far and impossible dates', () => {
    const reason = (over, to) => plan([session('a', TODAY, over)], to).reason;
    assert.equal(reason({ completed: true }, '2026-12-26'), 'completed');
    assert.equal(plan([], '2026-12-26').reason, 'not_found');
    assert.equal(reason({}, '2026-12-24'), 'past_date');
    assert.equal(reason({}, '2027-01-23'), 'too_far');
    assert.equal(plan([session('a', TODAY)], '2027-01-22').ok, true); // Exactly 28 days.
    for (const date of ['2026-02-30', '2026-13-01', '12/26/2026', '', null, undefined, 5]) assert.equal(reason({}, date), 'invalid_date');
  });

  it('the day it is already on changes nothing', () => {
    assert.deepEqual(plan([session('a', TODAY)], TODAY), { ok: true, mode: 'unchanged', moves: [], others: [] });
  });
});

describe(`reschedule: app to server [${TARGET}]`, () => {
  it('saves the new date and its week, and nothing else', async () => {
    rows = [session('a', TODAY, { notes: 'keep' })];
    assert.equal((await move('2027-01-04')).mode, 'move');
    assert.deepEqual(rows, [session('a', '2027-01-04', { notes: 'keep', weekNumber: 1 })]);
    await move('2026-12-28');
    assert.equal(rows[0].weekNumber, 53);
  });

  it('a repeated request (the app retries lost replies) doesn\'t swap back', async () => {
    rows = [session('a', '2026-12-28'), session('b', '2026-12-30')];
    assert.equal((await move('2026-12-30')).mode, 'swap');
    assert.deepEqual(await move('2026-12-30'), { mode: 'unchanged', moves: [] });
    assert.deepEqual(dates(), { a: '2026-12-30', b: '2026-12-28' });
    assert.equal(writes, 2);
  });

  it('a swap is all or nothing if the other workout is finished meanwhile', async () => {
    rows = [session('a', '2026-12-28'), session('b', '2026-12-30')];
    beforeWrite = () => { rows[1].completed = true; };
    await assert.rejects(move('2026-12-30'), /just changed/);
    assert.deepEqual(dates(), { a: '2026-12-28', b: '2026-12-30' });
  });

  it('refuses a finished workout and explains why', async () => {
    rows = [session('a', TODAY, { completed: true })];
    await assert.rejects(move('2026-12-26'), /finished/);
    assert.deepEqual(dates(), { a: TODAY });
  });

  it('needs sign-in, and never sees or moves another user\'s workouts', async () => {
    rows = [session('a', TODAY, { userId: 'other' })];
    await assert.rejects(move('2026-12-26'), /no longer exists/);
    signedInAs = null;
    await assert.rejects(move('2026-12-26'), /Unauthorized/);
    assert.deepEqual(dates(), { a: TODAY });
    signedInAs = 'u';
    rows = [session('a', '2026-12-28'), session('theirs', '2026-12-30', { userId: 'other' })];
    assert.equal((await move('2026-12-30')).mode, 'move');
  });

  it('uses the phone\'s date when it is a day off the server\'s, and ignores nonsense', async () => {
    rows = [session('a', '2026-12-26')];
    await move('2026-12-24', '2026-12-24'); // Still the 24th on the phone.
    assert.deepEqual(dates(), { a: '2026-12-24' });
    await assert.rejects(move('2026-12-20', '2026-12-01'), /today or a later day/);
  });

  it('answers a malformed request with 400', async () => {
    for (const body of ['nope', '{}', 'null', '{"sessionId":"a","date":"2026-02-30"}', '{"sessionId":{"not":""},"date":"2026-12-26"}']) {
      const res = await route.PATCH(new Request('http://x/api/fitness/workouts', { method: 'PATCH', body }));
      assert.equal(res.status, 400, body);
    }
  });
});

describe(`reschedule: Train tab (static) [${TARGET}]`, () => {
  const screen = readSource('fittrack-mobile/src/screens/WorkoutsScreen.tsx');
  const panel = readSource('fittrack-mobile/src/components/ReschedulePanel.tsx');

  it('only incomplete workouts get the button and the panel', () => {
    assert.match(screen, /\{!session\.completed && \(\s*<TouchableOpacity\s+onPress=\{\(\) => setReschedulingId/);
    assert.match(screen, /\{rescheduling && !session\.completed && \(\s*<ReschedulePanel/);
  });
  it('offers Tomorrow and a date picker, and previews with the shared rules', () => {
    assert.match(panel, /label: 'Tomorrow', date: tomorrow/);
    assert.match(panel, /Pick a date/);
    assert.match(panel, /planReschedule\(/);
  });
  it('is inline, not a modal', () => assert.doesNotMatch(panel, /<Modal\b/));
});
