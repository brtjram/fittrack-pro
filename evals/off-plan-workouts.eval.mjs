// Off-plan workouts (queue item 41): a swim instead of a run counts toward
// the week, swaps in for planned cardio, dedupes hand-logged vs Apple
// Health, never double-counts calories in the deficit, and reaches the
// coach as context to adapt around — not a debt to repay.
// The real core rules, API route + service, and mobile api.ts run against
// an in-memory fake database.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

process.env.TZ = 'UTC'; // Like the server.
const TODAY = '2026-12-27'; // A Sunday.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-27T18:00:00Z') });

const utils = await loadApp('packages/core/src/utils.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...utils } });
const adaptive = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...macros } });
const energy = await loadApp('packages/core/src/algorithms/energy-balance.ts', { './adaptive-plan': { ...adaptive } });
const reschedule = await loadApp('packages/core/src/algorithms/reschedule.ts', { './energy-balance': { ...energy } });
const offPlan = await loadApp('packages/core/src/algorithms/off-plan-activity.ts', {
  './energy-balance': { ...energy },
  './reschedule': { ...reschedule },
});
const analytics = await loadApp('packages/core/src/algorithms/analytics-events.ts');
const core = { ...energy, ...reschedule, ...offPlan };

const {
  ACTIVITY_TYPES, validateActivityInput, mapHealthKitActivity, isOffPlanActivity,
  isSameActivity, dedupeActivityLogs, creditActivities, summarizeWeek, trainingStreak,
  activityAcknowledgement, formatOffPlanForCoach, activityAnalyticsProps,
} = offPlan;

// ---------- fake database + real route/service/mobile api ----------
class NextResponse extends Response {
  static json(data, init) { return new NextResponse(JSON.stringify(data), init); }
}
let activityRows, sessionRows, signedInAs, nextId;
const matches = (row, where) => Object.entries(where).every(([key, value]) => {
  if (value && typeof value === 'object') {
    return (value.gte === undefined || row[key] >= value.gte)
      && (value.lte === undefined || row[key] <= value.lte);
  }
  return row[key] === value;
});
const prisma = {
  activityLog: {
    findMany: async ({ where }) => activityRows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    findFirst: async ({ where }) => {
      const row = activityRows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    },
    create: async ({ data }) => {
      const row = { id: `a${nextId++}`, createdAt: new Date(), updatedAt: new Date(), ...data };
      activityRows.push(row);
      return { ...row };
    },
    delete: async ({ where }) => {
      activityRows = activityRows.filter((r) => r.id !== where.id);
    },
  },
  workoutSession: {
    findMany: async ({ where }) => sessionRows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
    updateMany: async ({ where, data }) => {
      let count = 0;
      for (const row of sessionRows) if (matches(row, where)) { Object.assign(row, data); count++; }
      return { count };
    },
    update: async ({ where, data }) => {
      const row = sessionRows.find((r) => matches(r, where));
      Object.assign(row, data);
      return { ...row };
    },
  },
};
const libUtils = await loadApp('src/lib/utils.ts', { clsx: { clsx: String }, 'tailwind-merge': { twMerge: String } });
const service = await loadApp('src/lib/services/activity-log-service.ts', {
  '@/lib/prisma': { prisma },
  '@/lib/utils': libUtils,
  '@fittrack/core': core,
});
const route = await loadApp('src/app/api/fitness/activity-logs/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@/lib/api-auth': { getAuthUserId: async () => signedInAs ?? NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) },
  '@/lib/utils': libUtils,
  '@fittrack/core': core,
  '@/lib/services/activity-log-service': service,
});
globalThis.__DEV__ = true;
globalThis.fetch = (url, init) => route[init?.method ?? 'GET'](new Request(url, init));
const api = await loadApp('fittrack-mobile/src/services/api.ts', {
  './auth-storage': { getToken: async () => 'token' },
  './avatar': { avatarImagePath: String, avatarUploadBody: String },
});

const planned = (sessionId, date, over = {}) => ({
  userId: 'u', id: `row-${sessionId}`, sessionId, date, name: sessionId,
  splitDay: 'push-a', completed: false, duration: null, cardioLog: null, ...over,
});
const cardio = (sessionId, date, over = {}) =>
  planned(sessionId, date, { splitDay: 'cardio', name: 'Easy Run', duration: 40, ...over });
const activity = (over = {}) => ({
  date: TODAY, type: 'swim', durationMin: 45, source: 'manual', ...over,
});

beforeEach(() => {
  activityRows = [];
  sessionRows = [];
  signedInAs = 'u';
  nextId = 1;
});

describe(`off-plan: types and validation [${TARGET}]`, () => {
  it('offers swim/run/cycle/row/hike/walk/yoga/sports/strength/other', () => {
    assert.deepEqual([...ACTIVITY_TYPES],
      ['swim', 'run', 'cycle', 'row', 'hike', 'walk', 'yoga', 'sports', 'strength', 'other']);
  });

  it('accepts a plain-language log and drops calories and other junk fields', () => {
    const result = validateActivityInput(
      { type: 'swim', date: TODAY, durationMin: 45, distanceKm: 1.5, intensity: 'moderate', calories: 400, heartRate: 130 },
      { today: TODAY },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, {
      date: TODAY, type: 'swim', durationMin: 45, distanceKm: 1.5, intensity: 'moderate',
      source: 'manual', startedAt: null, externalId: null, notes: null,
    });
    assert.equal('calories' in result.value, false);
  });

  it('rejects unknown types, zone-jargon intensity, bad durations and future dates', () => {
    for (const raw of [
      { type: 'zone2', date: TODAY, durationMin: 30 },
      { type: 'run', date: TODAY, durationMin: 30, intensity: 'zone 2' },
      { type: 'run', date: TODAY, durationMin: 0 },
      { type: 'run', date: TODAY, durationMin: 2000 },
      { type: 'run', date: '2026-12-29', durationMin: 30 },
      { type: 'run', date: '2026-02-30', durationMin: 30 },
      { type: 'run', date: TODAY, durationMin: 30, distanceKm: -5 },
    ]) {
      assert.equal(validateActivityInput(raw, { today: TODAY }).ok, false, JSON.stringify(raw));
    }
    // One day of slack for a phone ahead of the server.
    assert.equal(validateActivityInput({ type: 'run', date: '2026-12-28', durationMin: 30 }, { today: TODAY }).ok, true);
  });

  it('maps Apple Health workout names onto the same types', () => {
    assert.equal(mapHealthKitActivity('Swimming'), 'swim');
    assert.equal(mapHealthKitActivity('Running'), 'run');
    assert.equal(mapHealthKitActivity('Cycling'), 'cycle');
    assert.equal(mapHealthKitActivity('Rowing'), 'row');
    assert.equal(mapHealthKitActivity('Hiking'), 'hike');
    assert.equal(mapHealthKitActivity('Walking'), 'walk');
    assert.equal(mapHealthKitActivity('Yoga'), 'yoga');
    assert.equal(mapHealthKitActivity('TraditionalStrengthTraining'), 'strength');
    assert.equal(mapHealthKitActivity('Soccer'), 'sports');
    assert.equal(mapHealthKitActivity('Elliptical'), 'other');
    assert.equal(mapHealthKitActivity('SomethingNew'), 'other');
    assert.equal(mapHealthKitActivity(undefined), 'other');
  });
});

describe(`off-plan: what counts as off-plan [${TARGET}]`, () => {
  it('a swim on a run day is off-plan; a run on a run day is not', () => {
    const day = [cardio('run1', TODAY)];
    assert.equal(isOffPlanActivity(activity(), day), true);
    assert.equal(isOffPlanActivity(activity({ type: 'run' }), day), false);
  });

  it('any cardio matches generic planned cardio; strength matches a lifting day', () => {
    assert.equal(isOffPlanActivity(activity(), [cardio('c1', TODAY, { name: 'Cardio' })]), false);
    assert.equal(isOffPlanActivity(activity({ type: 'strength' }), [planned('push', TODAY)]), false);
    assert.equal(isOffPlanActivity(activity({ type: 'strength' }), [cardio('c1', TODAY)]), true);
    assert.equal(isOffPlanActivity(activity(), []), true);
  });
});

describe(`off-plan: week credit [${TARGET}]`, () => {
  it('off-plan cardio swaps in for planned cardio that day', () => {
    const credit = creditActivities({
      activities: [activity()],
      plannedSessions: [cardio('run1', TODAY)],
    });
    assert.deepEqual(credit.satisfied.map((s) => s.sessionId), ['run1']);
    assert.equal(credit.cardioCount, 1);
    assert.deepEqual(credit.trainingDays, [TODAY]);
    assert.equal(credit.offPlanCount, 1);
  });

  it('a short splash does not cancel a long planned session, but is a training day', () => {
    const credit = creditActivities({
      activities: [activity({ durationMin: 10 })],
      plannedSessions: [cardio('run1', TODAY, { duration: 60 })],
    });
    assert.deepEqual(credit.satisfied, []);
    assert.equal(credit.cardioCount, 0);
    assert.deepEqual(credit.trainingDays, [TODAY]);
  });

  it('half the planned length is enough; one activity satisfies one session', () => {
    const credit = creditActivities({
      activities: [activity({ durationMin: 20 })],
      plannedSessions: [cardio('a', TODAY), cardio('b', TODAY, { name: 'Incline Walk' })],
    });
    assert.equal(credit.satisfied.length, 1);
  });

  it('yoga is a training day, not a cardio swap; strength is noted, not auto-completed', () => {
    const credit = creditActivities({
      activities: [activity({ type: 'yoga', durationMin: 60 }), activity({ type: 'strength', date: '2026-12-26' })],
      plannedSessions: [cardio('run1', TODAY), planned('push', '2026-12-26')],
    });
    assert.deepEqual(credit.satisfied, []);
    assert.deepEqual(credit.trainingDays, ['2026-12-26', TODAY]);
    assert.equal(credit.strengthCount, 1);
    assert.equal(credit.cardioCount, 0);
  });

  it('week summary: swapped counts as done, extra cardio is extra', () => {
    const week = summarizeWeek({
      activities: [
        activity({ date: '2026-12-22' }), // swaps for Monday's run
        activity({ type: 'hike', date: '2026-12-25', durationMin: 90 }), // extra
      ],
      plannedSessions: [
        cardio('mon', '2026-12-22'),
        cardio('wed', '2026-12-24', { completed: true }),
        cardio('fri', '2026-12-26'),
        planned('push', '2026-12-23', { completed: true }),
      ],
      weekStart: '2026-12-22',
      weekEnd: '2026-12-28',
    });
    assert.deepEqual(week, {
      plannedCardio: 3, doneCardio: 2, swappedCardio: 1,
      extraCardio: 1, trainingDays: 4, strengthCount: 0,
    });
  });

  it('week summary sees a swap the server already marked done', () => {
    const week = summarizeWeek({
      activities: [{ ...activity({ date: '2026-12-22' }), id: 'a1' }],
      plannedSessions: [cardio('mon', '2026-12-22', {
        completed: true,
        cardioLog: JSON.stringify({ type: 'swap', activityId: 'a1', note: 'Swim instead' }),
      })],
      weekStart: '2026-12-22',
      weekEnd: '2026-12-28',
    });
    assert.deepEqual(week, {
      plannedCardio: 1, doneCardio: 1, swappedCardio: 1,
      extraCardio: 0, trainingDays: 1, strengthCount: 0,
    });
  });

  it('streak counts off-plan days and survives today not being done yet', () => {
    const days = ['2026-12-24', '2026-12-25', '2026-12-26'];
    assert.equal(trainingStreak(days, TODAY), 3);
    assert.equal(trainingStreak([...days, TODAY], TODAY), 4);
    assert.equal(trainingStreak(['2026-12-20'], TODAY), 0);
  });

  it('acknowledgement says what it counted as, in plain language', () => {
    assert.match(
      activityAcknowledgement(activity(), { satisfiedPlannedName: 'Easy Run' }),
      /^Swim logged — counts as today's cardio, so Easy Run is done\. No need to do both\.$/,
    );
    assert.equal(activityAcknowledgement(activity()), "Swim logged — counts as today's cardio.");
    assert.equal(
      activityAcknowledgement(activity({ type: 'strength' })),
      'Strength logged — counts as a training day.',
    );
    assert.equal(
      activityAcknowledgement(activity({ date: '2026-12-25' }), { isToday: false }),
      "Swim logged — counts as that day's cardio.",
    );
  });
});

describe(`off-plan: dedupe manual vs Apple Health [${TARGET}]`, () => {
  it('the same swim logged by hand and imported is one credit', () => {
    const manual = activity({ intensity: 'hard' });
    const imported = activity({ source: 'healthkit', durationMin: 47, externalId: 'hk:1' });
    assert.equal(isSameActivity(manual, imported), true);
    const credited = dedupeActivityLogs([imported, manual]);
    assert.equal(credited.length, 1);
    assert.equal(credited[0].source, 'manual'); // keeps the user's intensity
    assert.equal(creditActivities({ activities: [manual, imported], plannedSessions: [] }).cardioCount, 1);
  });

  it('morning and evening swims stay two sessions', () => {
    const morning = activity({ durationMin: 30, startedAt: '2026-12-27T07:00:00.000Z' });
    const evening = activity({ durationMin: 30, source: 'healthkit', startedAt: '2026-12-27T18:30:00.000Z' });
    assert.equal(isSameActivity(morning, evening), false);
    assert.equal(dedupeActivityLogs([morning, evening]).length, 2);
  });

  it('different types or very different durations are not duplicates', () => {
    assert.equal(isSameActivity(activity(), activity({ type: 'run' })), false);
    assert.equal(isSameActivity(activity(), activity({ durationMin: 120 })), false);
    assert.equal(isSameActivity(activity({ externalId: 'hk:1' }), activity({ type: 'run', externalId: 'hk:1' })), true);
  });
});

describe(`off-plan: API [${TARGET}]`, () => {
  it('logging a swim marks the planned run done as a swap', async () => {
    sessionRows = [cardio('run1', TODAY)];
    const result = await api.logActivity(activity({ intensity: 'moderate' }));
    assert.equal(result.offPlan, true);
    assert.equal(result.satisfiedSessionId, 'run1');
    assert.match(result.acknowledgement, /counts as today's cardio/);
    const session = sessionRows[0];
    assert.equal(session.completed, true);
    assert.equal(session.duration, 45);
    assert.deepEqual(JSON.parse(session.cardioLog), {
      type: 'swap', activityId: result.activity.id, activityType: 'swim',
      durationMin: 45, plannedDurationMin: 40, note: 'Swim instead',
    });
    assert.equal(activityRows.length, 1);
    assert.equal('calories' in activityRows[0], false);
  });

  it('the Apple Health copy of a hand-logged swim is a duplicate, not a second row', async () => {
    await api.logActivity(activity());
    const { created, duplicates } = await api.importActivityLogs([
      activity({ source: 'healthkit', durationMin: 47, externalId: 'hk:swim1' }),
    ]);
    assert.equal(created.length, 0);
    assert.equal(duplicates, 1);
    assert.equal(activityRows.length, 1);
  });

  it('re-importing the same Apple Health workout imports it once', async () => {
    const imported = activity({ source: 'healthkit', externalId: 'hk:swim1' });
    assert.equal((await api.importActivityLogs([imported])).created.length, 1);
    const again = await api.importActivityLogs([imported]);
    assert.equal(again.created.length, 0);
    assert.equal(again.duplicates, 1);
    assert.equal(activityRows.length, 1);
  });

  it('deleting the swim un-marks the swapped run', async () => {
    sessionRows = [cardio('run1', TODAY)];
    const { activity: logged } = await api.logActivity(activity());
    await api.deleteActivityLog(logged.id);
    assert.equal(activityRows.length, 0);
    assert.equal(sessionRows[0].completed, false);
    assert.equal(sessionRows[0].cardioLog, null);
    assert.equal(sessionRows[0].duration, 40); // planned length restored
  });

  it('validation errors are plain language; signed-out is 401', async () => {
    await assert.rejects(() => api.logActivity(activity({ type: 'zone2' })), /Pick an activity type/);
    await assert.rejects(() => api.logActivity(activity({ date: '2026-12-30' })), /in the future/);
    signedInAs = null;
    const res = await route.GET(new Request('http://x/api/fitness/activity-logs'));
    assert.equal(res.status, 401);
  });

  it('lists a date range', async () => {
    await api.logActivity(activity({ date: '2026-12-25' }));
    await api.logActivity(activity({ type: 'hike', date: TODAY, durationMin: 90 }));
    const logs = await api.getActivityLogs('2026-12-26', TODAY);
    assert.deepEqual(logs.map((l) => l.type), ['hike']);
  });
});

describe(`off-plan: deficit never double-counts [${TARGET}]`, () => {
  it('burn is resting + Apple Health active energy only, swim included once', () => {
    const profile = {
      name: 'Test', age: 30, gender: 'male', heightCm: 180,
      currentWeightLbs: 80 / 0.453592, targetWeightLbs: 160,
      activityLevel: 'moderate', goal: 'fat_loss', experienceLevel: 'intermediate',
      preferredSplit: 'ppl', nutritionTargetOverride: JSON.stringify({ calories: 2259, pace: 1 }),
      createdAt: '', updatedAt: '',
    };
    const balance = energy.calculateEnergyBalance({
      profile,
      foodLogs: [{ date: '2026-12-26', calories: 2000 }],
      // The day's active energy already includes the swim.
      activities: [{ date: '2026-12-26', activeCalories: 720, source: 'healthkit' }],
      today: TODAY, days: 7,
    });
    const day = balance.days.find((d) => d.date === '2026-12-26');
    assert.equal(day.burn, day.bmr + 720);
    assert.equal(day.deficit, day.bmr + 720 - 2000);
  });

  it('activity logs carry no calories anywhere in the stack', () => {
    const schema = readSource('prisma/schema.prisma');
    const model = schema.slice(schema.indexOf('model ActivityLog'));
    assert.doesNotMatch(model.slice(0, model.indexOf('\n}')), /calor/i);
    for (const file of [
      'src/lib/services/activity-log-service.ts',
      'src/app/api/fitness/activity-logs/route.ts',
    ]) {
      assert.doesNotMatch(readSource(file), /dailyActivity/, file);
    }
    assert.match(readSource('scripts/migrate-fitness-tables.mjs'), /CREATE TABLE IF NOT EXISTS "ActivityLog"/);
  });
});

describe(`off-plan: coach context [${TARGET}]`, () => {
  it('contains the activity, the plan it replaced, and the adapt instruction', () => {
    const context = formatOffPlanForCoach({
      activities: [activity({ intensity: 'hard', distanceKm: 1.5 })],
      plannedSessions: [cardio('run1', TODAY, { completed: true })],
      today: TODAY,
    });
    assert.match(context, /Swim 45 min, 1\.5 km, hard/);
    assert.match(context, /planned that day: Easy Run \(done\)/);
    assert.match(context, /never ask them to also do the planned one or double up/);
    assert.match(context, /No guilt/);
    assert.match(context, /plain language for effort \(easy, moderate, hard\), not zone numbers/);
  });

  it('is null when nothing off-plan happened, and dedupes the same session', () => {
    assert.equal(formatOffPlanForCoach({
      activities: [activity({ type: 'run' })],
      plannedSessions: [cardio('run1', TODAY)],
      today: TODAY,
    }), null);
    const context = formatOffPlanForCoach({
      activities: [activity(), activity({ source: 'healthkit', durationMin: 47 })],
      plannedSessions: [],
      today: TODAY,
    });
    assert.equal(context.match(/Swim 4[57] min/g).length, 1);
  });

  it('chat route injects it into the uncached block only', () => {
    const chat = readSource('src/app/api/chat/route.ts');
    assert.match(chat, /getOffPlanCoachContext\(userId\)/);
    assert.match(chat, /dynamicContext \+= `\\n\\n\$\{offPlanContext\}`/);
    const staticBlock = chat.slice(chat.indexOf('COACH_SYSTEM_STATIC'), chat.indexOf('COACH_TOOLS'));
    assert.doesNotMatch(staticBlock, /offPlan|off-plan/i);
  });
});

describe(`off-plan: analytics [${TARGET}]`, () => {
  it('activity_logged payload is type/source/off_plan only', () => {
    const props = activityAnalyticsProps(activity({ durationMin: 45, distanceKm: 1.5 }), true);
    assert.deepEqual(props, { type: 'swim', source: 'manual', off_plan: true });
    assert.deepEqual(
      analytics.sanitizeAnalyticsProps('activity_logged', { ...props, durationMin: 45, distanceKm: 1.5 }),
      props,
    );
  });

  it('every activity type validates; junk does not; docs list the event', () => {
    for (const type of ACTIVITY_TYPES) {
      assert.deepEqual(
        analytics.sanitizeAnalyticsProps('activity_logged', { type, source: 'healthkit', off_plan: false }),
        { type, source: 'healthkit', off_plan: false },
      );
    }
    assert.deepEqual(
      analytics.sanitizeAnalyticsProps('activity_logged', { type: 'zone2', source: 'garmin', off_plan: 'yes' }),
      {},
    );
    assert.match(readSource('docs/analytics.md'), /\| `activity_logged` \|/);
  });
});

describe(`off-plan: app wiring (static) [${TARGET}]`, () => {
  it('HealthKit reads workouts and imports them on sync', () => {
    const healthkit = readSource('fittrack-mobile/src/services/healthkit.ts');
    assert.match(healthkit, /Permissions\.Workout/);
    assert.match(healthkit, /type: 'Workout'/);
    assert.match(healthkit, /mapHealthKitActivity/);
    assert.match(readSource('fittrack-mobile/src/services/health-auto-sync.ts'), /syncWorkouts: importHealthKitActivities/);
    assert.match(readSource('fittrack-mobile/src/screens/AppleHealthScreen.tsx'), /syncWorkouts: importHealthKitActivities/);
  });

  it('Train offers logging, shows week credit; Today names the swap', () => {
    const train = readSource('fittrack-mobile/src/screens/WorkoutsScreen.tsx');
    assert.match(train, /Log activity/);
    assert.match(train, /summarizeWeek/);
    assert.match(train, /counts\)/);
    assert.match(readSource('fittrack-mobile/src/navigation/AppNavigator.tsx'), /LogActivity/);
    assert.match(readSource('fittrack-mobile/src/screens/DashboardScreen.tsx'), /counts as today's cardio/);
    const screen = readSource('fittrack-mobile/src/screens/LogActivityScreen.tsx');
    assert.match(screen, /ACTIVITY_TYPES\.map/);
    assert.match(screen, /activity_logged/);
    assert.doesNotMatch(screen, /zone/i);
  });
});
