// "Am I progressively overloading?": trend per exercise and the next step.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const utils = await loadApp('packages/core/src/utils.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...utils } });
const adaptive = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...macros } });
const energy = await loadApp('packages/core/src/algorithms/energy-balance.ts', { './adaptive-plan': { ...adaptive } });
const core = await loadApp('packages/core/src/algorithms/overload-readout.ts', {
  '../data/exercises': await loadApp('packages/core/src/data/exercises.ts'),
  './energy-balance': { ...energy },
  './progressive-overload': await loadApp('packages/core/src/algorithms/progressive-overload.ts'),
});

const TODAY = '2026-12-25';
const ago = (days) => energy.shiftDate(TODAY, -days);
// A set is [weight, reps, targetReps = 8].
const exercise = (exerciseId, sets) => ({
  exerciseId, exerciseName: exerciseId, restSeconds: 90,
  sets: sets.map(([weight, reps, targetReps = 8], i) => ({
    setNumber: i + 1, targetReps, targetWeight: weight, actualWeight: weight, actualReps: reps, completed: true,
  })),
});
const workout = (date, exercises, over = {}) =>
  ({ sessionId: date, date, name: 'W', splitDay: 'push-a', completed: true, weekNumber: 1, isDeload: false, exercises, ...over });
// One session a week, oldest first, the last one 2 days ago.
const weekly = (sessions, id = 'bench-press') =>
  sessions.map((sets, i) => workout(ago(2 + 7 * (sessions.length - 1 - i)), [exercise(id, sets)]));
const read = (sessions, id) => core.overloadReadouts(weekly(sessions, id), TODAY)[0];
const same = (set, n) => Array.from({ length: n }, () => [set]);

describe(`overload: classification [${TARGET}]`, () => {
  it('weight going up is progressing', () => {
    const r = read([[[180, 8]], [[185, 8]], [[185, 8]], [[190, 8]]]);
    assert.equal(r.status, 'progressing');
    assert.match(r.reason, /180 lb × 8|185 lb × 8/);
    assert.match(r.reason, /to 190 lb × 8/);
  });
  it('an extra rep at the same weight is progressing', () => {
    assert.equal(read([[[185, 6]], [[185, 6]], [[185, 7]]]).status, 'progressing');
  });
  it('5 lb on a heavy lift still counts', () => {
    assert.equal(read([[[405, 5]], [[405, 5]], [[405, 5]], [[410, 5]]], 'deadlift').status, 'progressing');
  });
  it('an extra set at the same top set is progressing, by volume', () => {
    const three = [[185, 8], [185, 8], [185, 8]];
    const r = read([three, three, [...three, [185, 8]], [...three, [185, 8]]]);
    assert.equal(r.status, 'progressing');
    assert.match(r.reason, /volume is up 33%/);
  });
  it('the same thing over and over is a plateau', () => {
    assert.equal(read(same([185, 7], 4)).status, 'plateau');
    assert.equal(read(same([185, 7], 3)).status, 'plateau');
  });
  it('a gain that stopped two sessions ago is a plateau', () => {
    assert.equal(read([[[180, 7]], [[185, 7]], [[185, 7]], [[185, 7]]]).status, 'plateau');
  });
  it('one bad day is not a regression, two in a row are', () => {
    assert.equal(read([[[185, 8]], [[185, 8]], [[185, 8]], [[165, 6]]]).status, 'plateau');
    const r = read([[[185, 8]], [[185, 8]], [[185, 6]], [[180, 6]]]);
    assert.equal(r.status, 'regressing');
    assert.match(r.reason, /from 185 lb × 8 to 185 lb × 6/);
  });
  it('only the last 4 sessions matter', () => {
    const r = read([[[300, 8]], [[300, 8]], [[180, 8]], [[180, 8]], [[185, 8]], [[190, 8]]]);
    assert.equal(r.status, 'progressing');
    assert.equal(r.sessions.length, 4);
  });
  it('bodyweight progress is counted in reps, and in added weight', () => {
    const reps = read([[[0, 8]], [[0, 8]], [[0, 9]]], 'pull-up');
    assert.equal(reps.status, 'progressing');
    assert.match(reps.reason, /8 reps to 9 reps/);
    assert.equal(read([[[0, 8]], [[0, 8]], [[10, 8]]], 'pull-up').status, 'progressing');
    assert.equal(read([[[0, 10]], [[0, 7]], [[0, 7]]], 'pull-up').status, 'regressing');
  });
});

describe(`overload: which data counts [${TARGET}]`, () => {
  it('under 3 sessions is insufficient and says how many are missing', () => {
    const one = read(same([185, 8], 1));
    assert.equal(one.status, 'insufficient');
    assert.match(one.reason, /1 session logged\. 2 more/);
    assert.match(read(same([185, 8], 2)).reason, /2 sessions logged\. 1 more/);
  });
  it('a lift not trained for over 4 weeks is insufficient, not judged on old numbers', () => {
    const old = [ago(45), ago(38), ago(31)].map((d) => workout(d, [exercise('bench-press', [[185, 8]])]));
    const [r] = core.overloadReadouts(old, TODAY);
    assert.equal(r.status, 'insufficient');
    assert.match(r.reason, /4 weeks ago/);
  });
  it('deload weeks are left out', () => {
    const list = weekly([[[185, 8]], [[185, 8]], [[190, 8]], [[150, 8]]]);
    list[3].isDeload = true;
    const [r] = core.overloadReadouts(list, TODAY);
    assert.equal(r.status, 'progressing');
    assert.equal(r.sessions.length, 3);
  });
  it('planned, future and unticked work is ignored', () => {
    const list = weekly(same([185, 8], 2));
    const skipped = exercise('bench-press', [[225, 8]]);
    skipped.sets[0].completed = false;
    list.push(workout(ago(1), [skipped]), workout(ago(1), [exercise('bench-press', [[225, 8]])], { completed: false }),
      workout(ago(-1), [exercise('bench-press', [[225, 8]])]));
    assert.equal(core.overloadReadouts(list, TODAY)[0].sessions.length, 2);
  });
  it('a set ticked off without typing counts as done to plan', () => {
    const list = weekly(same([185, 8], 3));
    for (const w of list) for (const s of w.exercises[0].sets) { delete s.actualWeight; s.actualReps = null; }
    assert.deepEqual([core.overloadReadouts(list, TODAY)[0].sessions[0]].map((s) => [s.weight, s.reps]), [[185, 8]]);
  });
  it('a cleared weight field (0 lb on a barbell) is ignored', () => {
    assert.deepEqual(core.overloadReadouts(weekly(same([0, 8], 4)), TODAY), []);
  });
  it('no history gives no readouts, and input order doesn\'t matter or change', () => {
    assert.deepEqual(core.overloadReadouts([], TODAY), []);
    const list = weekly([[[180, 8]], [[185, 8]], [[190, 8]]]).reverse(); // Newest first, like the API.
    const before = structuredClone(list);
    assert.equal(core.overloadReadouts(list, TODAY)[0].status, 'progressing');
    assert.deepEqual(list, before);
  });
  it('main lifts come first, then the ones needing attention', () => {
    const list = Array.from({ length: 3 }, (_, i) => workout(ago(16 - 7 * i), [
      exercise('barbell-curl', [[60, 8]]), exercise('squat', [[200 + 5 * i, 8]]), exercise('bench-press', [[185, 7]])]));
    assert.deepEqual(core.overloadReadouts(list, TODAY).map((r) => r.exerciseId), ['bench-press', 'squat', 'barbell-curl']);
  });
});

describe(`overload: next step [${TARGET}]`, () => {
  const step = (sessions, id) => read(sessions, id).nextStep;
  it('all reps hit twice running: add 5 lb, or 2.5 lb on an isolation lift', () => {
    assert.equal(step([[[185, 8]], [[185, 8]], [[190, 8]], [[190, 8]]]), 'Add 5 lb: 195 lb × 8.');
    assert.equal(step(same([60, 8], 4), 'barbell-curl'), 'Add 2.5 lb: 62.5 lb × 8.'); // A plateau from coasting.
  });
  it('all reps hit once: do it once more first', () => {
    assert.match(step([[[185, 6]], [[185, 7]], [[185, 8]]]), /185 lb × 8 once more, then add 5 lb/);
  });
  it('short of the target: add a rep', () => {
    assert.match(step([[[185, 5]], [[185, 5]], [[185, 6]]]), /Stay at 185 lb and add a rep: aim for 7/);
    assert.match(step(same([185, 7], 3)), /aim for 8/);
  });
  it('regressing, or short of target 4 sessions running: deload about 10%', () => {
    assert.match(step([[[185, 8]], [[185, 8]], [[185, 6]], [[180, 6]]]), /Deload: drop to 165 lb × 8/);
    assert.match(step(same([185, 6], 4)), /Deload/);
  });
  it('a gain followed by a poor session: match it before adding', () => {
    assert.match(step([[[185, 8]], [[195, 8]], [[175, 6]]]), /Match 195 lb × 8/);
  });
  it('bodyweight: reps, never "add 5 lb" or a deload to 0 lb', () => {
    assert.equal(step(same([0, 8], 3), 'pull-up'), 'Add a rep: aim for 9.');
    assert.match(step([[[0, 10]], [[0, 7]], [[0, 7]]], 'pull-up'), /one set fewer/);
  });
});

describe(`overload: recovery note [${TARGET}]`, () => {
  const profile = { age: 30, gender: 'male', heightCm: 180, currentWeightLbs: 200, targetWeightLbs: 180, activityLevel: 'moderate', goal: 'fat_loss' };
  const target = macros.calculateMacroTargets(profile).protein;
  const days = (n, make) => Array.from({ length: n }, (_, i) => ({ date: ago(i + 1), ...make }));
  const note = (sleepHours, protein, calories = 2000, n = 5) => core.recoveryNote({
    profile, today: TODAY, activities: days(n, { sleepHours }), foodLogs: days(n, { protein, calories }),
  });
  it('names low sleep and low protein with the numbers', () => {
    assert.match(note(6, target), /sleep is averaging 6\.0 hr/);
    assert.doesNotMatch(note(6, target), /protein/);
    assert.match(note(8, 60), new RegExp(`protein is averaging 60 g of your ${target} g`));
  });
  it('says so when both are fine', () => assert.match(note(8, target), /look fine/));
  it('doesn\'t judge half-logged food days or fewer than 3 days', () => {
    assert.match(note(8, 30, 400), /Not enough protein data/);
    assert.match(note(5, 30, 2000, 2), /Not enough sleep or protein data/);
    assert.match(core.recoveryNote({ profile: undefined, activities: [], foodLogs: [], today: TODAY }), /Not enough/);
  });
});

describe(`overload: screens (static) [${TARGET}]`, () => {
  it('Progress > Strength shows it from real history', () => {
    const screen = readSource('fittrack-mobile/src/screens/AnalyticsScreen.tsx');
    assert.match(screen, /overloadReadouts\(workouts, toDateString\(\)\)/);
    assert.ok(screen.indexOf('<OverloadCard') > screen.indexOf("tab === 'strength' && ("));
  });
  it('the lift\'s own page gives the same advice, not a second opinion', () => {
    const screen = readSource('fittrack-mobile/src/screens/StrengthDetailScreen.tsx');
    assert.match(screen, /readout\?\.nextStep/);
    assert.doesNotMatch(screen, /recommendation|sameWeight/);
  });
});
