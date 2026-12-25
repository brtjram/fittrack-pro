// Coach scheduling: asking for a new plan really replaces the old one, never
// touches finished or past workouts, and the coach is told what happened.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

process.env.TZ = 'UTC'; // Like the server.
// Wednesday evening in Los Angeles, already Thursday the 17th in UTC.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-17T03:00:00Z') });

// ---- The real services on a fake database ----
let rows, memories, token, nextId, transactions;
const matches = (row, where) => Object.entries(where).every(([key, want]) => {
  if (want === null || typeof want !== 'object') return row[key] === want;
  return Object.entries(want).every(([op, v]) => {
    if (op === 'gte') return row[key] >= v;
    if (op === 'lt') return row[key] < v;
    if (op === 'in') return v.includes(row[key]);
    throw new Error(`fake database has no "${op}" filter`);
  });
});
const prisma = {
  workoutSession: {
    findMany: async ({ where, orderBy, take }) => {
      const dir = orderBy?.date === 'desc' ? -1 : 1;
      return rows.filter((r) => matches(r, where)).sort((a, b) => dir * a.date.localeCompare(b.date)).slice(0, take).map((r) => ({ ...r }));
    },
    create: async ({ data }) => { const row = { id: `new${nextId++}`, cardioLog: null, rating: null, ...data }; rows.push(row); return { ...row }; },
    deleteMany: async ({ where }) => { rows = rows.filter((r) => !matches(r, where)); },
  },
  $transaction: async (ops) => { transactions++; return Promise.all(ops); },
  fitnessProfile: { updateMany: async () => {} },
  mcpReadToken: { findUnique: async () => { if (token instanceof Error) throw token; return token; } },
};

const utils = await loadApp('src/lib/utils.ts', { clsx: { clsx: () => '' }, 'tailwind-merge': { twMerge: () => '' } });
const schedule = await loadApp('src/lib/algorithms/schedule-plan.ts');
const templates = await loadApp('src/lib/data/workout-templates.ts');
const exercises = await loadApp('src/lib/data/exercises.ts');
const overload = await loadApp('src/lib/algorithms/progressive-overload.ts');
const generator = await loadApp('src/lib/algorithms/workout-generator.ts', {
  '@/lib/data/workout-templates': templates, '@/lib/data/exercises': exercises,
  './progressive-overload': overload, '@/lib/utils': utils,
});
const adapter = await loadApp('src/lib/services/fitness-profile-adapter.ts');
const service = await loadApp('src/lib/services/workout-plan-service.ts', {
  '@/lib/prisma': { prisma },
  '@/lib/algorithms/workout-generator': generator,
  '@/lib/algorithms/schedule-plan': schedule,
  '@/lib/mcp/read-tools': { localToday: (timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date()) },
  './fitness-profile-adapter': adapter,
});
const phase = { phase: 1, label: 'Test', targets: { calorieDeficit: 500, steps: 9000, workoutsPerWeek: 5 } };
const coach = await loadApp('src/lib/services/coach-actions-service.ts', {
  '@/lib/algorithms/macro-calculator': { calculateMacroTargets: () => ({ calories: 2000, protein: 150, carbs: 200, fat: 60 }), calculateTDEE: () => 2500 },
  '@/lib/algorithms/challenge-phases': { getChallengePhase: () => phase },
  '@/lib/algorithms/step-target': { computeStepTarget: () => 8000 },
  './workout-plan-service': service,
  './coach-memory-service': { addCoachMemory: async (_user, entry) => { memories.push(entry.content); } },
});
prisma.nutritionAdjustment = { create: async () => {} };

const profile = {
  name: 'T', age: 30, gender: 'male', heightCm: 180, currentWeightLbs: 200, targetWeightLbs: 180, activityLevel: 'moderate',
  goal: 'fat_loss', experienceLevel: 'intermediate', preferredSplit: 'upper_lower', stepTarget: 10000, coachingNotes: null,
  nutritionTargetOverride: null, createdAt: new Date(0), updatedAt: new Date(0),
};
const session = (id, date, over = {}) => ({
  id, userId: 'u', sessionId: `s-${id}`, date, name: `Old ${id}`, splitDay: 'push-a', completed: false,
  exercises: JSON.stringify([{ exerciseId: 'bench-press', sets: [{ setNumber: 1, targetReps: 8, targetWeight: 100, completed: false }] }]),
  duration: null, notes: null, cardioLog: null, rating: null, ...over,
});
const cardioRow = (id, date, over = {}) => session(id, date, { name: 'Run', splitDay: 'cardio', exercises: '[]', duration: 60, ...over });
const ids = () => rows.map((r) => r.id);
const added = () => rows.filter((r) => r.id.startsWith('new')).sort((a, b) => a.date.localeCompare(b.date));
const act = (input = {}, who = profile) => coach.scheduleWorkoutPlanAction('u', who, input);

beforeEach(() => { rows = []; memories = []; token = { timezone: 'America/Los_Angeles' }; nextId = 1; transactions = 0; });

describe(`coach schedule: dates [${TARGET}]`, () => {
  const plan = (today, over = {}) => schedule.planLiftingDays({ today, weeks: 2, offsets: [1, 2, 4, 5], existing: [], replaceIncomplete: true, ...over });

  it('covers the rest of this week and all of next', () => {
    assert.deepEqual(plan('2026-12-16').dates, ['2026-12-17', '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-24', '2026-12-25']);
  });
  it('includes today, and works on Sunday, Saturday and across the new year', () => {
    assert.equal(plan('2026-12-17').dates[0], '2026-12-17');
    assert.equal(plan('2026-12-13').dates.length, 8);
    assert.deepEqual(plan('2026-12-26').dates, ['2026-12-28', '2026-12-29', '2026-12-31', '2027-01-01']);
  });
  it('fills only the empty days of this week by default, past ones included', () => {
    const existing = [session('a', '2026-12-15')];
    const result = schedule.planLiftingDays({ today: '2026-12-16', offsets: [1, 2, 4, 5], existing });
    assert.deepEqual(result.dates, ['2026-12-14', '2026-12-17', '2026-12-18']);
    assert.deepEqual(result.replaceable, []);
  });
});

describe(`coach schedule: replacing a plan [${TARGET}]`, () => {
  it('replaces upcoming sessions, including on days the new split rests', async () => {
    rows = [session('thu', '2026-12-17'), session('sat', '2026-12-19'), session('mon', '2026-12-21')];
    const { resultText, profile: after, changed } = await act({ split: 'full_body' });
    assert.ok(!ids().some((id) => ['thu', 'sat', 'mon'].includes(id)));
    assert.deepEqual(added().map((r) => [r.date, r.splitDay]), [
      ['2026-12-16', 'full-a'], ['2026-12-18', 'full-b'], ['2026-12-21', 'full-c'], ['2026-12-23', 'full-a'], ['2026-12-25', 'full-b']]);
    assert.equal(after.preferredSplit, 'full_body');
    assert.equal(changed, true);
    assert.equal(transactions, 1); // Old out and new in together.
    assert.match(resultText, /Newly scheduled \(5\):\n- Wed 2026-12-16: Full Body A/);
    assert.match(resultText, /Removed and replaced by the new plan \(3\):\n- Thu 2026-12-17: Old thu/);
    assert.match(resultText, /split changed from upper_lower to full_body/);
  });

  it('keeps completed sessions and does not double up on their day', async () => {
    rows = [session('done', '2026-12-17', { completed: true, splitDay: 'upper-a' })];
    const { resultText } = await act();
    assert.ok(ids().includes('done'));
    assert.deepEqual(added().map((r) => r.date), ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-24', '2026-12-25']);
    assert.match(resultText, /Kept, already completed \(1\):\n- Thu 2026-12-17: Old done/);
    assert.equal(added()[0].splitDay, 'lower-a'); // Carries on from it.
  });

  it('keeps past sessions, missed ones too, and adds none in the past', async () => {
    rows = [session('missed', '2026-12-15'), session('before', '2026-12-08'), session('ran', '2026-12-14', { completed: true })];
    const { resultText } = await act();
    assert.deepEqual(ids().filter((id) => !id.startsWith('new')), ['missed', 'before', 'ran']);
    assert.ok(added().every((r) => r.date >= '2026-12-16'));
    assert.doesNotMatch(resultText, /Old missed/);
  });

  it('keeps a workout that is under way', async () => {
    const sets = [{ setNumber: 1, targetReps: 8, targetWeight: 100, completed: true }];
    rows = [session('now', '2026-12-17', { exercises: JSON.stringify([{ exerciseId: 'bench-press', sets }]) })];
    const { resultText } = await act();
    assert.ok(ids().includes('now'));
    assert.ok(!added().some((r) => r.date === '2026-12-17'));
    assert.match(resultText, /Kept, already started \(1\)/);
  });

  it("uses the user's date, or the server's without a timezone", async () => {
    rows = [session('wed', '2026-12-16')];
    await act();
    assert.ok(!ids().includes('wed')); // Still Wednesday for them.
    for (const missing of [null, new Error('no such table')]) {
      rows = [session('wed', '2026-12-16')];
      token = missing;
      const { error } = console;
      console.error = () => {};
      try { await act(); } finally { console.error = error; }
      assert.ok(ids().includes('wed'));
    }
  });

  it('does not stack an intensity change or a deload onto the second week', async () => {
    await act({}, { ...profile, coachingNotes: JSON.stringify({ intensityModifier: 1.1 }) });
    const bench = added().filter((r) => r.splitDay === 'upper-a').map((r) => JSON.parse(r.exercises)[0].sets[0].targetWeight);
    // 145 lb plus 10%, then the same 145 with one deload and one 10%.
    assert.deepEqual(bench, [160, 125]);
    // ISO weeks 51 and 52: only the second is a deload week.
    assert.deepEqual(added().map((r) => r.isDeload), [false, false, true, true, true, true]);
  });
});

describe(`coach schedule: nothing to change [${TARGET}]`, () => {
  it('says so, and leaves the rows and memory alone', async () => {
    await act();
    const before = ids();
    memories = [];
    const { resultText, changed } = await act({ stepTarget: 10000 });
    assert.deepEqual(ids(), before);
    assert.equal(changed, false);
    assert.match(resultText, /^No workouts were changed/);
    assert.match(resultText, /Already scheduled, left as is \(6\)/);
    assert.doesNotMatch(resultText, /Newly scheduled/);
    assert.deepEqual(memories, []);
  });
  it('the chat does not show an "Applied" card for it', () => {
    assert.match(readSource('src/app/api/chat/route.ts'), /if \(result\.changed !== false\) succeededToolResults\.set/);
  });
});

describe(`coach schedule: cardio [${TARGET}]`, () => {
  const run = (over) => ({ dayOffset: 5, name: 'Run', durationMinutes: 60, ...over });
  const cardio = () => rows.filter((r) => r.splitDay === 'cardio').map((r) => [r.date, r.name, r.duration]).sort();

  it('adds one per date and name, however often it is asked for', async () => {
    await act({ cardioSessions: [run(), run({ name: ' run ' })] });
    await act({ cardioSessions: [run()] });
    assert.deepEqual(cardio(), [['2026-12-18', 'Run', 60]]);
    assert.ok(added().some((r) => r.date === '2026-12-18' && r.splitDay !== 'cardio')); // Beside the lift.
  });
  it('changes the length of a planned run, but not a finished one', async () => {
    rows = [cardioRow('a', '2026-12-18'), cardioRow('b', '2026-12-17', { completed: true })];
    const { resultText } = await act({ cardioSessions: [run({ durationMinutes: 30 }), run({ dayOffset: 4, durationMinutes: 30 })] });
    assert.deepEqual(cardio(), [['2026-12-17', 'Run', 60], ['2026-12-18', 'Run', 30]]);
    assert.match(resultText, /replaced by the new plan \(1\):\n- Fri 2026-12-18: Run/);
    assert.match(resultText, /already completed \(1\):\n- Thu 2026-12-17: Run/);
  });
  it('leaves other planned cardio in place, and lists it', async () => {
    rows = [cardioRow('a', '2026-12-20')];
    const { resultText } = await act({ cardioSessions: [run()] });
    assert.deepEqual(cardio().map(([date]) => date), ['2026-12-18', '2026-12-20']);
    assert.match(resultText, /left as is \(1\):\n- Sun 2026-12-20: Run/);
  });
  it('moves a day already past to next week, never into the past', async () => {
    await act({ cardioSessions: [run({ dayOffset: 1 }), run({ dayOffset: 13 })] });
    assert.deepEqual(cardio().map(([date]) => date), ['2026-12-21', '2026-12-26']);
    const oneWeek = schedule.planCardio({ today: '2026-12-16', requests: [run({ dayOffset: 1 })], existing: [] });
    assert.deepEqual([oneWeek.create, oneWeek.skipped], [[], [{ date: '2026-12-14', name: 'Run' }]]);
  });
});

describe(`coach schedule: other callers [${TARGET}]`, () => {
  it('"generate week" only fills empty days of this week', async () => {
    rows = [session('tue', '2026-12-15'), session('fri', '2026-12-18')];
    const result = await service.scheduleUpcomingWeek('u', profile);
    assert.deepEqual(result.map((s) => s.date), ['2026-12-14', '2026-12-15', '2026-12-17', '2026-12-18']);
    assert.ok(ids().includes('tue') && ids().includes('fri'));
    assert.ok(result.every((s) => Array.isArray(s.exercises)));
    assert.match(readSource('src/app/api/fitness/workouts/generate-week/route.ts'), /scheduleUpcomingWeek\(userId, profile\)/);
  });
  it('the weekly challenge update replaces nothing', async () => {
    rows = [session('fri', '2026-12-18')];
    await coach.applyTransformationChallengePhaseAction('u', profile, { currentWeek: 1 });
    assert.ok(ids().includes('fri'));
    assert.ok(rows.every((r) => r.date <= '2026-12-19'));
    assert.equal(rows.filter((r) => r.date === '2026-12-18').length, 1);
  });
});
