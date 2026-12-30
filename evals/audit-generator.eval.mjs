// Audit fixes #3+#4+#5: equipment and exact training days honored by the
// generator, marathon weeks include running, and no lighter ("deload")
// week for users with no training history to recover from.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

// ---- The real generator + plan service on a fake database ----
let rows, nextId;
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
    create: async ({ data }) => { const row = { id: `new${nextId++}`, cardioLog: null, rating: null, duration: null, notes: null, ...data }; rows.push(row); return { ...row }; },
    deleteMany: async ({ where }) => { rows = rows.filter((r) => !matches(r, where)); },
  },
  $transaction: async (work) => {
    if (typeof work !== 'function') return Promise.all(work);
    const snapshot = rows.map((r) => ({ ...r }));
    try { return await work(prisma); } catch (err) { rows = snapshot; throw err; }
  },
  mcpReadToken: { findUnique: async () => null },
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
const coachContext = await loadApp('src/lib/algorithms/coach-context.ts', {
  './schedule-plan': schedule,
});

const SPLITS = ['ppl', 'upper_lower', 'full_body', 'bro_split'];
const profile = (over = {}) => ({
  name: 'T', age: 30, gender: 'female', heightCm: 165, currentWeightLbs: 150, targetWeightLbs: 140,
  activityLevel: 'moderate', goal: 'general', experienceLevel: 'beginner', preferredSplit: 'full_body',
  equipment: 'full_gym', trainingDays: '1,3,5', aiCoachGoal: null, coachingNotes: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const calcProfile = (over = {}) => adapter.toCalcUserProfile(profile(over));
const completed = (id, date, over = {}) => ({
  id, userId: 'u', sessionId: `s-${id}`, date, name: 'Done', splitDay: 'full-a', completed: true,
  exercises: '[]', duration: null, notes: null, cardioLog: null, rating: null, weekNumber: 1, isDeload: false, ...over,
});
const MONDAY = '2026-12-14'; // Week of Sun 2026-12-13 .. Sat 2026-12-19.

beforeEach(() => { rows = []; nextId = 1; });

describe(`audit generator: equipment honored [${TARGET}]`, () => {
  const allowed = {
    dumbbells: ['dumbbell', 'bodyweight'],
    bodyweight: ['bodyweight'],
    minimal: ['bodyweight'],
  };
  for (const [access, equipment] of Object.entries(allowed)) {
    it(`${access}: every split/template resolves to allowed movements only, no duplicates, no dropped slots`, () => {
      for (const split of SPLITS) {
        for (const template of templates.getWorkoutPlan(split).templates) {
          const ids = generator.resolveExerciseIds(template, access);
          assert.equal(ids.length, template.exercises.length, `${split}/${template.splitDay} dropped a slot`);
          assert.equal(new Set(ids).size, ids.length, `${split}/${template.splitDay} duplicates: ${ids}`);
          for (const id of ids) {
            const info = exercises.getExerciseById(id);
            assert.ok(info, `unknown exercise ${id}`);
            assert.ok(equipment.includes(info.equipment),
              `${access} ${split}/${template.splitDay}: ${info.name} needs ${info.equipment}`);
          }
        }
      }
    });
  }

  it('full gym and missing equipment keep the template as written', () => {
    for (const split of SPLITS) {
      for (const template of templates.getWorkoutPlan(split).templates) {
        const original = template.exercises.map((e) => e.exerciseId);
        assert.deepEqual(generator.resolveExerciseIds(template, 'full_gym'), original);
        assert.deepEqual(generator.resolveExerciseIds(template, null), original);
        assert.deepEqual(generator.resolveExerciseIds(template, undefined), original);
      }
    }
  });

  it('generated sessions never name barbell/cable/machine work for dumbbells or bodyweight users', () => {
    for (const access of ['dumbbells', 'bodyweight']) {
      for (const split of SPLITS) {
        // Walk the whole rotation by seeding the previous split day.
        let last;
        for (const template of templates.getWorkoutPlan(split).templates) {
          const history = last ? [{ completed: true, splitDay: last, exercises: [] }] : [];
          const session = generator.generateNextWorkout(
            calcProfile({ preferredSplit: split, equipment: access }), history, undefined, MONDAY,
          );
          assert.equal(session.splitDay, template.splitDay);
          for (const exercise of session.exercises) {
            assert.doesNotMatch(exercise.exerciseName, /barbell|cable|leg press|machine|pec deck|lat pulldown/i,
              `${access} ${split}: ${exercise.exerciseName}`);
            if (access === 'bodyweight') {
              assert.ok(exercise.sets.every((s) => s.targetWeight === 0),
                `bodyweight ${exercise.exerciseName} carries load`);
            }
          }
          last = template.splitDay;
        }
      }
    }
  });

  it('the profile adapter carries equipment, training days and the stated goal through', () => {
    const calc = calcProfile({ equipment: 'dumbbells', trainingDays: '1,4', aiCoachGoal: 'Marathon in October' });
    assert.equal(calc.equipment, 'dumbbells');
    assert.equal(calc.trainingDays, '1,4');
    assert.equal(calc.aiCoachGoal, 'Marathon in October');
  });
});

describe(`audit generator: exact training days [${TARGET}]`, () => {
  // Onboarding's mapping: days -> split + spread weekdays.
  const byDays = [
    [2, 'full_body', '1,4'], [3, 'full_body', '1,3,5'], [4, 'upper_lower', '1,2,4,5'],
    [5, 'bro_split', '1,2,3,5,6'], [6, 'ppl', '1,2,3,4,5,6'],
  ];
  for (const [days, split, trainingDays] of byDays) {
    it(`${days} days a week = exactly ${days} sessions, on the picked weekdays`, async () => {
      const week = await service.scheduleUpcomingWeek('u',
        profile({ preferredSplit: split, trainingDays }), { today: MONDAY });
      assert.equal(week.length, days);
      const weekdays = week.map((s) => new Date(`${s.date}T00:00:00Z`).getUTCDay()).sort();
      assert.deepEqual(weekdays, schedule.parseTrainingDays(trainingDays));
    });
  }

  it('picked weekdays win over the split defaults (Tue/Thu, not Mon/Wed/Fri)', async () => {
    const week = await service.scheduleUpcomingWeek('u',
      profile({ preferredSplit: 'full_body', trainingDays: '2,4' }), { today: MONDAY });
    assert.deepEqual(week.map((s) => s.date), ['2026-12-15', '2026-12-17']);
  });

  it('profiles with no picked days keep the split schedule', async () => {
    const week = await service.scheduleUpcomingWeek('u',
      profile({ preferredSplit: 'upper_lower', trainingDays: null }), { today: MONDAY });
    assert.equal(week.length, 4);
  });
});

describe(`audit generator: marathon includes running [${TARGET}]`, () => {
  const marathon = (over = {}) => profile({
    goal: 'ai_coach',
    aiCoachGoal: 'Train for a marathon while keeping my strength. Build my running block, weekly plan and nutrition targets, and adjust them as I progress.',
    preferredSplit: 'upper_lower', trainingDays: '1,2,4,5', ...over,
  });
  const runs = (week) => week.filter((s) => s.splitDay === 'cardio');
  const lifts = (week) => week.filter((s) => s.splitDay !== 'cardio');

  it('a 4-day marathon week is 2 runs + 2 strength, plain language, no zone jargon', async () => {
    const week = await service.scheduleUpcomingWeek('u', marathon(), { today: MONDAY });
    assert.equal(week.length, 4);
    assert.deepEqual(runs(week).map((s) => s.name), ['Easy Run', 'Longer Run']);
    assert.equal(lifts(week).length, 2);
    for (const run of runs(week)) {
      assert.doesNotMatch(`${run.name} ${run.notes}`, /zone\s*\d|heart.?rate/i);
      assert.match(run.notes, /conversational/);
      assert.ok(run.duration > 0);
    }
    assert.ok(runs(week)[1].duration > runs(week)[0].duration, 'longer run is longer');
    // Longer run on the last training day (Fri), never a lift the day before it.
    assert.equal(runs(week)[1].date, '2026-12-18');
    assert.ok(!lifts(week).some((s) => s.date === '2026-12-17'));
  });

  it('run/strength split scales with days and never exceeds them', async () => {
    const cases = [
      ['1,4', 'full_body', 1, 1], ['1,3,5', 'full_body', 2, 1], ['1,2,4,5', 'upper_lower', 2, 2],
      ['1,2,3,5,6', 'bro_split', 3, 2], ['1,2,3,4,5,6', 'ppl', 4, 2],
    ];
    for (const [trainingDays, split, runCount, liftCount] of cases) {
      rows = [];
      const week = await service.scheduleUpcomingWeek('u',
        marathon({ trainingDays, preferredSplit: split }), { today: MONDAY });
      assert.equal(runs(week).length, runCount, `${trainingDays} runs`);
      assert.equal(lifts(week).length, liftCount, `${trainingDays} lifts`);
      assert.equal(week.length, runCount + liftCount);
      assert.equal(runs(week).filter((s) => s.name === 'Longer Run').length, 1);
    }
  });

  it('durations scale with experience and grow gently with completed runs', async () => {
    const beginner = await service.scheduleUpcomingWeek('u', marathon(), { today: MONDAY });
    rows = [];
    const advanced = await service.scheduleUpcomingWeek('u',
      marathon({ experienceLevel: 'advanced' }), { today: MONDAY });
    assert.ok(runs(advanced)[1].duration > runs(beginner)[1].duration);
    rows = Array.from({ length: 6 }, (_, i) =>
      completed(`run${i}`, `2026-11-${10 + i}`, { splitDay: 'cardio', name: 'Easy Run' }));
    const progressed = await service.scheduleUpcomingWeek('u', marathon(), { today: MONDAY });
    assert.ok(runs(progressed)[1].duration > runs(beginner)[1].duration, 'longer run grows');
    assert.ok(runs(progressed)[1].duration <= runs(beginner)[1].duration + 30, 'but capped');
  });

  it('non-marathon goals get no auto runs', async () => {
    for (const over of [
      { goal: 'fat_loss', aiCoachGoal: null },
      { goal: 'ai_coach', aiCoachGoal: 'Get as strong as possible without gaining much fat' },
    ]) {
      rows = [];
      const week = await service.scheduleUpcomingWeek('u',
        profile({ preferredSplit: 'upper_lower', trainingDays: '1,2,4,5', ...over }), { today: MONDAY });
      assert.equal(runs(week).length, 0);
      assert.equal(week.length, 4);
    }
  });

  it('coach-style replanning (replace, 2 weeks) keeps runs each week and is idempotent', async () => {
    const options = { today: MONDAY, replaceIncomplete: true, weeks: 2 };
    const first = await service.scheduleWorkouts('u', marathon(), options);
    assert.equal(first.created.filter((s) => s.splitDay === 'cardio').length, 4); // 2 runs x 2 weeks
    assert.equal(first.created.length, 8);
    const second = await service.scheduleWorkouts('u', marathon(), options);
    assert.equal(second.created.length, 0, 'replanning the same week changes nothing');
    assert.equal(rows.filter((r) => r.splitDay === 'cardio').length, 4);
  });
});

describe(`audit generator: lighter week follows training, not the calendar [${TARGET}]`, () => {
  // Mondays: three completed hard weeks (Nov 2/9/16) make the next
  // training week lighter, whenever it happens.
  const hardWeek = (monday) => ({ completed: true, splitDay: 'full-a', exercises: [], date: monday, isDeload: false });
  const lighterWeek = (monday) => ({ ...hardWeek(monday), isDeload: true });
  const threeHardWeeks = [hardWeek('2026-11-02'), hardWeek('2026-11-09'), hardWeek('2026-11-16')];
  const generateOn = (history, date) =>
    generator.generateNextWorkout(calcProfile(), history, undefined, date);

  it('a new user gets a normal first week, however the calendar falls', () => {
    for (const done of [0, 1, 2]) {
      const history = Array.from({ length: done }, (_, i) => hardWeek(`2026-12-0${i + 1}`));
      const session = generateOn(history, '2026-12-21');
      assert.equal(session.isDeload, false, `${done} completed`);
      assert.doesNotMatch(session.name, /deload|lighter/i);
    }
    // Three sessions in one week is one training week, not three.
    const oneWeek = [hardWeek('2026-11-02'), hardWeek('2026-11-04'), hardWeek('2026-11-06')];
    assert.equal(generateOn(oneWeek, '2026-11-09').isDeload, false);
  });

  it('steady training: lighter week after three hard weeks, plainly labelled', () => {
    assert.equal(generateOn(threeHardWeeks.slice(0, 2), '2026-11-16').isDeload, false, 'third week is still hard');
    const session = generateOn(threeHardWeeks, '2026-11-23');
    assert.equal(session.isDeload, true);
    assert.match(session.name, /\(lighter week\)$/);
    assert.match(session.notes, /^Lighter week:/);
    assert.doesNotMatch(`${session.name} ${session.notes}`, /deload/i);
  });

  it('missing a week slides the lighter week instead of consuming it', () => {
    // Lighter week was due Nov 23; that week never happened (flu), so the
    // return week Nov 30 is the lighter week — and Dec 7 if that slips too.
    assert.equal(generateOn(threeHardWeeks, '2026-11-30').isDeload, true);
    assert.equal(generateOn(threeHardWeeks, '2026-12-07').isDeload, true);
    // A missed week mid-block doesn't advance the count either.
    const withGap = [hardWeek('2026-11-02'), hardWeek('2026-11-16')];
    assert.equal(generateOn(withGap, '2026-11-23').isDeload, false, 'only two hard weeks done');
    assert.equal(generateOn([...withGap, hardWeek('2026-11-23')], '2026-11-30').isDeload, true);
  });

  it('after a lighter week the count restarts', () => {
    const history = [...threeHardWeeks, lighterWeek('2026-11-23')];
    assert.equal(generateOn(history, '2026-11-30').isDeload, false);
    const nextBlock = [...history, hardWeek('2026-11-30'), hardWeek('2026-12-07'), hardWeek('2026-12-14')];
    assert.equal(generateOn(nextBlock, '2026-12-21').isDeload, true);
  });

  it('a long layoff is recovery already: no lighter week on return', () => {
    // Three hard weeks, then 3+ empty weeks — the return week starts a
    // fresh block instead of deloading from training long past.
    assert.equal(generateOn(threeHardWeeks, '2026-12-14').isDeload, false);
  });

  it('never switches mid-week', () => {
    const deloadMonday = [...threeHardWeeks, lighterWeek('2026-11-23')];
    assert.equal(generateOn(deloadMonday, '2026-11-25').isDeload, true, 'rest of lighter week stays lighter');
    const hardMonday = [...threeHardWeeks, hardWeek('2026-11-23')];
    assert.equal(generateOn(hardMonday, '2026-11-25').isDeload, false, 'hard week stays hard');
  });

  it('scheduled first week: planned sessions do not count as history', async () => {
    const week = await service.scheduleUpcomingWeek('u', profile(), { today: '2026-12-21' });
    assert.ok(week.length > 0);
    assert.ok(week.every((s) => !s.isDeload && !/deload|lighter/i.test(s.name)));
  });

  it('scheduled lighter week after three hard weeks, stored with its note', async () => {
    rows = [completed('a', '2026-11-02'), completed('b', '2026-11-09'), completed('c', '2026-11-16')];
    const week = await service.scheduleUpcomingWeek('u', profile(), { today: '2026-11-23' });
    const planned = week.filter((s) => s.date >= '2026-11-23');
    assert.ok(planned.length > 0);
    assert.ok(planned.every((s) => s.isDeload && /lighter week/.test(s.name) && /^Lighter week:/.test(s.notes)));
  });

  it('a planned lighter week that was missed is offered again, not consumed', async () => {
    rows = [
      completed('a', '2026-11-02'), completed('b', '2026-11-09'), completed('c', '2026-11-16'),
      // Planned lighter week Nov 23 that never happened (flu).
      { ...completed('p1', '2026-11-23'), completed: false, isDeload: true, name: 'Full Body A (lighter week)' },
      { ...completed('p2', '2026-11-25'), completed: false, isDeload: true, name: 'Full Body B (lighter week)' },
    ];
    const week = await service.scheduleUpcomingWeek('u', profile(), { today: '2026-11-30' });
    const planned = week.filter((s) => s.date >= '2026-11-30');
    assert.ok(planned.length > 0);
    assert.ok(planned.every((s) => s.isDeload), 'return week is the lighter week');
  });

  it('multi-week plan projects the lighter week into the second week', async () => {
    rows = [completed('a', '2026-11-02'), completed('b', '2026-11-09')];
    const week = await service.scheduleUpcomingWeek('u', profile(), { today: '2026-11-16', weeks: 2 });
    const first = week.filter((s) => s.date >= '2026-11-16' && s.date < '2026-11-23');
    const second = week.filter((s) => s.date >= '2026-11-23');
    assert.ok(first.length > 0 && first.every((s) => !s.isDeload), 'third hard week');
    assert.ok(second.length > 0 && second.every((s) => s.isDeload), 'projected lighter week');
  });

  it('scheduling on a Sunday does not leak the old week into Mon–Sat', async () => {
    // Sun 2026-12-27 is ISO week 52; the Mon/Wed/Fri it schedules are ISO
    // week 53 and must carry that week number.
    rows = [completed('a', '2026-12-07'), completed('b', '2026-12-09'), completed('c', '2026-12-11')];
    const week = await service.scheduleUpcomingWeek('u', profile(), { today: '2026-12-27' });
    const planned = week.filter((s) => s.date >= '2026-12-28');
    assert.ok(planned.length > 0);
    assert.ok(planned.every((s) => !s.isDeload && !/lighter/i.test(s.name) && s.weekNumber === 53));
  });
});

describe(`audit generator: coach context [${TARGET}]`, () => {
  it('carries equipment, exact training days and the marathon goal in plain language', () => {
    const context = coachContext.buildCoachProfileContext(profile({
      equipment: 'dumbbells', trainingDays: '1,4', goal: 'ai_coach',
      aiCoachGoal: 'Train for a marathon while keeping my strength.',
    }));
    assert.match(context, /dumbbells only — no barbell, cables or machines/);
    assert.match(context, /2 days a week \(Mon, Thu\)/);
    assert.match(context, /marathon/i);
    assert.match(context, /conversational pace/);
    assert.doesNotMatch(context, /zone\s*\d/i);
  });

  it('bodyweight and full-gym labels are explicit too', () => {
    assert.match(coachContext.buildCoachProfileContext(profile({ equipment: 'bodyweight' })),
      /bodyweight only/);
    assert.match(coachContext.buildCoachProfileContext(profile({ equipment: 'full_gym' })),
      /full gym/);
  });

  it('per-user context stays in the uncached block; the cached prefix has the plain-language rule only', () => {
    const route = readSource('src/app/api/chat/route.ts');
    assert.match(route, /dynamicContext \+= `\\n\\n\$\{buildCoachProfileContext\(profile\)\}`/);
    const staticBlock = route.slice(route.indexOf('const COACH_SYSTEM_STATIC'), route.indexOf('const COACH_TOOLS'));
    assert.doesNotMatch(staticBlock, /profile\.|equipment:|trainingDays/);
    assert.match(staticBlock, /plain language/);
    assert.doesNotMatch(route, /Zone 2|zone-2/);
  });
});
