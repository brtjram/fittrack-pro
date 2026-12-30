// Coach schedule adjustment + personal-trainer context: flu shift/pause,
// single move, completed/started never move, target guardrails, metrics the
// coach sees, and the chat route actually offering the tool on illness
// phrasing (the Dec 30 "I don't have working scheduling tool" failure).
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { loadApp, readSource } from './lib/source.mjs';

process.env.TZ = 'UTC';
const TODAY = '2026-12-30'; // Wednesday

let rows, memories, beforeTx;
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
    findMany: async ({ where }) => rows.filter((r) => matches(r, where))
      .sort((a, b) => a.date.localeCompare(b.date)).map((r) => ({ ...r })),
    update: async ({ where, data }) => {
      const row = rows.find((r) => matches(r, where));
      Object.assign(row, data);
      return { ...row };
    },
  },
  fitnessProfile: { updateMany: async () => {} },
  nutritionAdjustment: { create: async () => {} },
  mcpReadToken: { findUnique: async () => null },
  $transaction: async (work) => {
    beforeTx?.(); // What changed on the phone while the coach was replying.
    const snapshot = rows.map((r) => ({ ...r }));
    try { return await work(prisma); } catch (err) { rows = snapshot; throw err; }
  },
};

const utils = await loadApp('src/lib/utils.ts', { clsx: { clsx: () => '' }, 'tailwind-merge': { twMerge: () => '' } });
const schedule = await loadApp('src/lib/algorithms/schedule-plan.ts');
const coreUtils = await loadApp('packages/core/src/utils.ts');
const coreMacros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...coreUtils } });
const adaptive = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...coreMacros } });
const energy = await loadApp('packages/core/src/algorithms/energy-balance.ts', { './adaptive-plan': { ...adaptive } });
const reschedule = await loadApp('packages/core/src/algorithms/reschedule.ts', { './energy-balance': { ...energy } });

const coach = await loadApp('src/lib/services/coach-actions-service.ts', {
  '@/lib/prisma': { prisma },
  '@/lib/algorithms/macro-calculator': {
    calculateMacroTargets: () => ({ calories: 2350, protein: 220, carbs: 220, fat: 70 }),
    calculateTDEE: () => 2643,
  },
  '@/lib/algorithms/challenge-phases': { getChallengePhase: () => ({ phase: 1, label: 'Test', targets: { calorieDeficit: 500, steps: 9000, workoutsPerWeek: 5 } }) },
  '@/lib/algorithms/step-target': { computeStepTarget: () => 8000 },
  '@/lib/data/workout-templates': { getWorkoutPlan: () => ({}) },
  '@/lib/algorithms/schedule-plan': schedule,
  '@/lib/utils': utils,
  '@fittrack/core': { ...reschedule, calorieFloor: () => 1800 },
  './workout-plan-service': {
    getUserToday: async () => TODAY,
    getTrainingOffsets: () => [1, 2, 4, 5],
    scheduleWorkouts: async () => { throw new Error('not used here'); },
    scheduleCardioSessions: async () => { throw new Error('not used here'); },
  },
  './fitness-profile-adapter': { toCalcUserProfile: (row) => row },
  './coach-memory-service': { addCoachMemory: async (_user, entry) => { memories.push(entry.content); } },
});

const metrics = await loadApp('src/lib/services/coach-metrics-context.ts', {
  '@/lib/prisma': { prisma },
  '@/lib/mcp/read-tools': { READ_TOOLS: [] },
});

const profile = {
  name: 'T', age: 30, gender: 'male', heightCm: 180, currentWeightLbs: 261, targetWeightLbs: 210,
  activityLevel: 'sedentary', goal: 'ai_coach', experienceLevel: 'intermediate', preferredSplit: 'upper_lower',
  stepTarget: 10000, coachingNotes: null, nutritionTargetOverride: null,
  createdAt: new Date(0), updatedAt: new Date(0),
};
const session = (id, date, over = {}) => ({
  id, userId: 'u', sessionId: `s-${id}`, date, name: `Workout ${id}`, splitDay: 'upper-a', completed: false,
  exercises: JSON.stringify([{ exerciseId: 'bench-press', sets: [{ setNumber: 1, targetReps: 8, targetWeight: 100, completed: false }] }]),
  duration: null, notes: null, cardioLog: null, rating: null, weekNumber: 1, isDeload: false, ...over,
});
const started = (id, date) => session(id, date, {
  exercises: JSON.stringify([{ exerciseId: 'bench-press', sets: [{ setNumber: 1, completed: true, actualReps: 8, actualWeight: 100 }] }]),
});
const dates = () => Object.fromEntries(rows.map((r) => [r.id, r.date]));

beforeEach(() => { rows = []; memories = []; beforeTx = null; });

describe('planScheduleShift (pure)', () => {
  const existing = [
    session('a', '2026-12-30'), session('b', '2027-01-01'), session('c', '2027-01-04'),
  ];
  it('shifts every upcoming session, spacing preserved', () => {
    const plan = schedule.planScheduleShift({ today: TODAY, existing, shiftDays: 5 });
    assert.equal(plan.deltaDays, 5);
    assert.deepEqual(plan.moves.map((m) => m.to), ['2027-01-04', '2027-01-06', '2027-01-09']);
  });
  it('pauseUntil lands the next session on the return date', () => {
    const plan = schedule.planScheduleShift({ today: TODAY, existing, pauseUntil: '2027-01-04' });
    assert.equal(plan.deltaDays, 5);
    assert.equal(plan.moves[0].to, '2027-01-04');
  });
  it('pauseUntil already satisfied moves nothing', () => {
    const plan = schedule.planScheduleShift({ today: TODAY, existing, pauseUntil: '2026-12-30' });
    assert.equal(plan.moves.length, 0);
    assert.match(plan.reason, /already on or after/);
  });
  it('refuses absurd shifts', () => {
    const plan = schedule.planScheduleShift({ today: TODAY, existing, shiftDays: 60 });
    assert.equal(plan.moves.length, 0);
    assert.match(plan.reason, /most I can shift/);
  });
  it('bumps a shifted lift off a kept lift instead of stacking', () => {
    const withKept = [...existing, session('done', '2027-01-04', { completed: true })];
    const plan = schedule.planScheduleShift({ today: TODAY, existing: withKept, shiftDays: 5 });
    // a: Dec 30 -> Jan 4 taken by completed lift -> Jan 5; c: Jan 4 -> Jan 9.
    assert.deepEqual(plan.moves.map((m) => m.to), ['2027-01-05', '2027-01-06', '2027-01-09']);
    assert.deepEqual(plan.kept.map((s) => s.id), ['done']);
  });
});

describe('adjustWorkoutScheduleAction', () => {
  it('flu: shifts the plan out 5 days, completed/started/past untouched', async () => {
    rows = [
      session('past', '2026-12-29'),
      session('done', '2026-12-30', { completed: true }),
      started('started', '2026-12-31'),
      session('a', '2026-12-31'), session('b', '2027-01-02'), session('c', '2027-01-05'),
    ];
    const result = await coach.adjustWorkoutScheduleAction('u', profile, { shiftDays: 5, reason: 'flu, out 4-5 days' });
    assert.equal(result.changed, true);
    assert.equal(result.counts.moved, 3);
    assert.deepEqual(dates(), {
      past: '2026-12-29', done: '2026-12-30', started: '2026-12-31',
      a: '2027-01-05', b: '2027-01-07', c: '2027-01-10',
    });
    assert.match(result.resultText, /Nothing is scheduled before 2027-01-05/);
    assert.match(result.resultText, /already completed/);
    assert.match(memories[0], /Shifted 3 upcoming workout\(s\) out by 5/);
  });

  it('flu shift moves a scheduled lighter week out with the plan', async () => {
    rows = [
      session('a', '2026-12-31'), session('b', '2027-01-02'),
      session('light', '2027-01-04', { isDeload: true, name: 'Upper A (lighter week)' }),
    ];
    const result = await coach.adjustWorkoutScheduleAction('u', profile, { shiftDays: 5, reason: 'flu' });
    assert.equal(result.changed, true);
    const light = rows.find((r) => r.id === 'light');
    assert.equal(light.date, '2027-01-09', 'lighter week slides 5 days, not left on the calendar');
    assert.equal(light.isDeload, true);
    assert.match(light.name, /lighter week/);
  });

  it('pause until a return date', async () => {
    rows = [session('a', '2026-12-31'), session('b', '2027-01-02')];
    const result = await coach.adjustWorkoutScheduleAction('u', profile, { pauseUntil: '2027-01-05' });
    assert.deepEqual(dates(), { a: '2027-01-05', b: '2027-01-07' });
    assert.equal(result.counts.moved, 2);
  });

  it('a workout started while the coach replied is skipped, not moved', async () => {
    rows = [session('a', '2026-12-31'), session('b', '2027-01-02')];
    beforeTx = () => { rows.find((r) => r.id === 'a').exercises = started('x', '2026-12-31').exercises; };
    const result = await coach.adjustWorkoutScheduleAction('u', profile, { shiftDays: 4 });
    assert.deepEqual(dates(), { a: '2026-12-31', b: '2027-01-06' });
    assert.match(result.resultText, /just changed, left as is/);
  });

  it('nothing upcoming: honest no-op', async () => {
    rows = [session('done', '2026-12-30', { completed: true })];
    const result = await coach.adjustWorkoutScheduleAction('u', profile, { shiftDays: 5 });
    assert.equal(result.changed, false);
    assert.match(result.resultText, /no upcoming unstarted workouts/);
  });

  it('moves a single workout to another day', async () => {
    rows = [session('a', '2026-12-31'), session('b', '2027-01-02')];
    const result = await coach.adjustWorkoutScheduleAction('u', profile,
      { moveFromDate: '2026-12-31', moveToDate: '2027-01-01' });
    assert.deepEqual(dates(), { a: '2027-01-01', b: '2027-01-02' });
    assert.equal(result.counts.moved, 1);
  });

  it('single move onto a taken future day swaps, like the Train tab', async () => {
    rows = [session('a', '2027-01-02'), session('b', '2027-01-04')];
    const result = await coach.adjustWorkoutScheduleAction('u', profile,
      { moveFromDate: '2027-01-02', moveToDate: '2027-01-04' });
    assert.deepEqual(dates(), { a: '2027-01-04', b: '2027-01-02' });
    assert.match(result.resultText, /swapped/);
  });

  it('refuses to move a started or missing workout', async () => {
    rows = [started('a', '2026-12-31')];
    const startedResult = await coach.adjustWorkoutScheduleAction('u', profile,
      { moveFromDate: '2026-12-31', moveToDate: '2027-01-02' });
    assert.equal(startedResult.changed, false);
    assert.match(startedResult.resultText, /already been started/);
    const missing = await coach.adjustWorkoutScheduleAction('u', profile,
      { moveFromDate: '2027-01-03', moveToDate: '2027-01-04' });
    assert.match(missing.resultText, /no workout scheduled on 2027-01-03/);
  });
});

describe('change guardrails', () => {
  it('calorie targets never go below the safe floor', async () => {
    const result = await coach.setNutritionTargetsAction('u', profile, { calories: 900, reason: 'test' });
    assert.match(result.resultText, /1800 kcal/);
    assert.match(result.resultText, /below the safe minimum/);
    const ok = await coach.setNutritionTargetsAction('u', profile, { calories: 2200, reason: 'test' });
    assert.match(ok.resultText, /2200 kcal/);
    assert.doesNotMatch(ok.resultText, /safe minimum/);
  });

  it('intensity changes are clamped to a nudge, not a doubling', async () => {
    const result = await coach.saveCoachingInstructionsAction('u', profile, { intensityModifier: 2.5 });
    assert.equal(JSON.parse(result.profile.coachingNotes).intensityModifier, 1.3);
    const lighter = await coach.saveCoachingInstructionsAction('u', profile,
      { exerciseOverrides: { 'Bench Press': { intensityModifier: 0.1 } } });
    assert.equal(JSON.parse(lighter.profile.coachingNotes).exerciseOverrides['Bench Press'].intensityModifier, 0.5);
  });
});

describe('coach metrics context', () => {
  it('formats plan, weight, nutrition, habits, deficit and top sets compactly', () => {
    const text = metrics.formatCoachMetrics({
      get_profile_and_plan: {
        currentWeightLbs: 261, targetWeightLbs: 210, plannedPaceLbsPerWeek: 1.67,
        recentTrendLbsPerWeek: -0.45, estimatedMaintenanceCalories: 2643, targetsSource: 'custom',
        dailyTargets: { calories: 2350, protein: 220, carbs: 220, fat: 70, steps: 10000 },
      },
      get_weight_trend: { latestWeightLbs: 261, changeLbs: -1.8, weeklyRateLbs: -0.45, latestBodyFatPercent: 31.7 },
      get_nutrition_summary: {
        countedDays: 6, averages: { calories: 2383, protein: 211 },
        daysOnCalorieTarget: 4, daysProteinTargetMet: 1, todaySoFar: { calories: 900 },
      },
      get_habits: {
        steps: { average: 11339, daysGoalMet: 6, countedDays: 7, currentStreak: 4 },
        sleepHours: { average: 7.9, daysGoalMet: 5, countedDays: 6 },
      },
      get_deficit_summary: {
        countedDays: 6, averageDailyDeficit: 260, plannedDailyDeficit: 293,
        percentOfPlan: 89, impliedWeeklyChangeLbs: 0.52,
      },
      get_workouts: {
        finishedCount: 6, unfinishedCount: 1,
        workouts: [{
          date: '2026-12-29', name: 'Upper Body A', effortOutOf10: 7, isDeload: false,
          exercises: [{ name: 'Bench Press', topSet: { weightLbs: 135, reps: 8 } }],
        }],
      },
    });
    assert.match(text, /targets 2350 kcal \/ 220g protein/);
    assert.match(text, /recent trend -0\.45 lb\/week/);
    assert.match(text, /avg 2383 kcal \/ 211g protein/);
    assert.match(text, /steps avg 11339\/day/);
    assert.match(text, /sleep avg 7\.9h/);
    assert.match(text, /avg deficit 260 kcal\/day vs planned 293/);
    assert.match(text, /Bench Press 135lb×8/);
    assert.match(text, /missing data is unknown, not zero/);
  });

  it('no data, no invented metrics block', () => {
    assert.equal(metrics.formatCoachMetrics({}), null);
  });
});

describe('chat route wiring (the Dec 30 failure)', () => {
  const route = readSource('src/app/api/chat/route.ts');
  it('offers the schedule-adjust tool in chat', () => {
    assert.match(route, /name: 'adjust_workout_schedule'/);
    assert.match(route, /adjustWorkoutScheduleTool,\n  setNutritionTargetsTool/);
    assert.match(route, /block\.name === 'adjust_workout_schedule'/);
  });
  it('illness and move phrasing passes the keyword gate', () => {
    const gate = route.match(/keywordMightHaveInstructions[\s\S]*?\.test\(lastUserMessage\.content\)/)[0];
    for (const word of ['flu', 'sick', 'move', 'push', 'postpone', 'pause', 'reschedule', 'travel', 'deload']) {
      assert.ok(gate.includes(word), `keyword gate missing "${word}"`);
    }
  });
  it('prompt forbids claiming no scheduling tool and covers illness', () => {
    assert.match(route, /never say you have no scheduling tool/);
    assert.match(route, /no guilt, no doubling up/);
    assert.match(route, /never cut calories while they are ill/);
    assert.match(route, /Lighter \(deload\) weeks follow training actually done, not the calendar/);
  });
  it('coach sees upcoming workouts and full metrics', () => {
    assert.match(route, /Upcoming scheduled workouts \(next 14 days\)/);
    assert.match(route, /getCoachMetricsContext\(userId\)/);
    assert.match(route, /never claim you cannot see their data/i);
  });
});
