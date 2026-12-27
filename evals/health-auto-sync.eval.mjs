// Automatic Apple Health sync. The real service, logic and healthkit.ts run
// against a fake HealthKit, background fetch, storage and API.
import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

process.env.TZ = 'America/Los_Angeles';
const NOON = new Date(2026, 11, 25, 12).getTime();
mock.timers.enable({ apis: ['Date'], now: NOON });
console.warn = () => {}; // Failures here are caused on purpose.

const MINUTE = 60_000;
const at = (year, month, day, hour = 0, minute = 0) => new Date(year, month - 1, day, hour, minute).getTime();

const logic = await loadApp('fittrack-mobile/src/services/health-auto-sync-logic.ts');

// ---- Fakes ----
const phone = {};
const answer = (name, rows) => (options, cb) => {
  phone.reads.push([name, options]);
  if (phone.unreadable.includes(name)) return cb('Protected health data is inaccessible');
  cb(null, rows().filter((r) => r.startDate >= options.startDate && r.startDate < options.endDate));
};
const native = {
  isAvailable: (cb) => cb(null, phone.available),
  setObserver: ({ type }) => { phone.observed.push(type); if (type === phone.brokenObserver) throw new Error('nope'); },
  initHealthKit: () => { throw new Error('asked for permission without the user'); },
  getDailyStepCountSamples: answer('steps', () => phone.steps),
  getActiveEnergyBurned: answer('calories', () => []),
  getHeartRateSamples: answer('heartRate', () => []),
  getSleepSamples: answer('sleep', () => []),
  getLatestWeight: (_o, cb) => cb(null, phone.weight),
  getLatestBodyFatPercentage: (_o, cb) => cb(null, null),
  getSamples: answer('workouts', () => phone.workouts ?? []),
};
globalThis.require = () => native;

const Platform = { OS: 'ios' };
const listeners = new Map();
class NativeEventEmitter { addListener(name, fn) { listeners.set(name, fn); return { remove() {} }; } }
const tasks = new Map();
const read = (key) => { if (phone.locked) throw new Error('User interaction is not allowed.'); return phone.store.get(key) ?? null; };
const storage = {
  getValue: async (key) => read(key),
  saveValue: async (key, value) => { phone.store.set(key, value); },
  removeValue: async (key) => { phone.store.delete(key); },
  getToken: async () => read('token'),
  getUser: async () => JSON.parse(read('user')),
};
const api = {
  saveDailyActivity: async (d) => {
    phone.active++;
    phone.maxActive = Math.max(phone.maxActive, phone.active);
    await phone.network;
    phone.active--;
    if (phone.failDates.includes(d.date)) throw new Error('offline');
    phone.saved.push(d);
  },
  addWeightEntry: async (d) => { phone.weighIns.push(d); },
};
const RESULT = { NoData: 1, NewData: 2, Failed: 3 };

const reactNative = { Platform, NativeEventEmitter, NativeModules: { AppleHealthKit: native } };
const healthkit = await loadApp('fittrack-mobile/src/services/healthkit.ts', {
  'react-native': reactNative, './auth-storage': storage,
  // Workout-type mapping is covered by off-plan-workouts.eval.mjs.
  '@fittrack/core': { mapHealthKitActivity: () => 'other' },
});
const service = await loadApp('fittrack-mobile/src/services/health-auto-sync.ts', {
  'expo-background-fetch': {
    BackgroundFetchResult: RESULT,
    BackgroundFetchStatus: { Denied: 1, Restricted: 2, Available: 3 },
    getStatusAsync: async () => phone.fetchStatus,
    registerTaskAsync: async (name, options) => { phone.registered.set(name, options); },
    unregisterTaskAsync: async (name) => { phone.registered.delete(name); },
  },
  'expo-task-manager': { defineTask: (name, fn) => tasks.set(name, fn), isTaskRegisteredAsync: async (name) => phone.registered.has(name) },
  './api': api,
  './analytics': { track: (...args) => { phone.events.push(args); } },
  './healthkit': { ...healthkit },
  './activity-sync': { importHealthKitActivities: async (list) => { phone.importedActivities = list; } },
  './health-auto-sync-logic': { ...logic },
});
const tasksDefinedOnImport = [...tasks.keys()];
const { runAutoSync, runManualSync, startHealthAutoSync, stopHealthAutoSync, HEALTH_SYNC_TASK } = service;

const stepsOn = (...days) => days.map((day) => ({ startDate: new Date(2026, 11, day).toISOString(), value: 5000 }));
const lastSync = () => phone.store.get('healthkit_last_sync') ?? null;
const later = (ms) => mock.timers.setTime(Date.now() + ms);
const settle = () => new Promise((resolve) => setImmediate(resolve));

function reset() {
  mock.timers.setTime(NOON);
  Platform.OS = 'ios';
  Object.assign(phone, {
    available: true, locked: false, unreadable: [], steps: stepsOn(23, 24, 25), weight: null, failDates: [], network: null,
    fetchStatus: 3, brokenObserver: null,
    store: new Map([['healthkit_enabled', 'true'], ['token', 't'], ['user', JSON.stringify({ id: 'user-1' })]]),
    reads: [], saved: [], weighIns: [], events: [], registered: new Map(), observed: [], active: 0, maxActive: 0,
    workouts: [], importedActivities: null,
  });
}

// Observers are registered once per process, so the first start happens here:
// signed in, sync on, and with one type failing.
reset();
phone.brokenObserver = 'StepCount';
await startHealthAutoSync();
const firstObserved = phone.observed;

beforeEach(reset);

describe(`health auto-sync: throttle [${TARGET}]`, () => {
  it('waits 15 minutes after a successful sync', () => {
    assert.equal(logic.isThrottled(NOON, NOON), true);
    assert.equal(logic.isThrottled(NOON - 15 * MINUTE + 1, NOON), true);
    assert.equal(logic.isThrottled(NOON - 15 * MINUTE, NOON), false);
  });
  it('never synced, or a time in the future, does not block', () => {
    assert.equal(logic.isThrottled(null, NOON), false);
    assert.equal(logic.isThrottled(NOON + MINUTE, NOON), false);
  });
});

describe(`health auto-sync: days covered [${TARGET}]`, () => {
  for (const [name, last, now, days] of [
    ['never synced', null, NOON, 7],
    ['a time in the future', NOON + MINUTE, NOON, 7],
    ['earlier today: at least 2, for last night', at(2026, 12, 25, 7), NOON, 2],
    ['yesterday', at(2026, 12, 24, 7), NOON, 2],
    ['3 days ago', at(2026, 12, 22, 23), NOON, 4],
    ['6 days ago', at(2026, 12, 19), NOON, 7],
    ['30 days ago: at most 7', at(2026, 11, 25), NOON, 7],
    ['two midnights in just over a day', at(2026, 12, 22, 23, 59), at(2026, 12, 24, 0, 1), 3],
    ['one midnight in almost two days', at(2026, 12, 22, 0, 1), at(2026, 12, 23, 23, 59), 2],
    ['the clocks going back (25-hour day)', at(2026, 10, 31, 23, 30), at(2026, 11, 2, 0, 15), 3],
    ['the clocks going forward (23-hour day)', at(2026, 3, 7, 0, 30), at(2026, 3, 9, 0, 15), 3],
    ['across new year', at(2026, 12, 30, 12), at(2027, 1, 2, 12), 4],
  ]) it(`${name}: ${days}`, () => assert.equal(logic.syncWindowDays(last, now), days));
});

describe(`health auto-sync: when it runs [${TARGET}]`, () => {
  it('syncs, records the time and tracks the number of days only', async () => {
    assert.deepEqual(await runAutoSync('foreground'), { status: 'synced', synced: 3, errors: 0, hasData: true });
    assert.deepEqual(phone.saved.map((d) => d.date), ['2026-12-23', '2026-12-24', '2026-12-25']);
    assert.equal(lastSync(), new Date(NOON).toISOString());
    assert.deepEqual(phone.events, [['healthkit_sync', { result: 'success', sample_count: 3 }]]);
  });

  it('a second one is throttled, then covers 2 days plus the extra night', async () => {
    await runAutoSync('foreground');
    phone.reads.length = 0;
    for (const trigger of ['foreground', 'background-fetch', 'healthkit-observer']) {
      assert.equal((await runAutoSync(trigger)).status, 'skipped-throttled');
    }
    assert.equal(phone.reads.length, 0);
    assert.equal(phone.events.length, 1);
    later(15 * MINUTE);
    assert.equal((await runAutoSync('foreground')).status, 'synced');
    const from = Object.fromEntries(phone.reads.map(([name, o]) => [name, Date.parse(o.startDate)]));
    assert.equal(from.steps, at(2026, 12, 23));
    assert.equal(from.sleep, at(2026, 12, 22));
  });

  for (const [status, change] of [
    ['skipped-unavailable', () => { phone.available = false; }],
    ['skipped-unavailable', () => { Platform.OS = 'android'; }],
    ['skipped-disabled', () => { phone.store.delete('healthkit_enabled'); }],
    ['skipped-logged-out', () => { phone.store.delete('token'); }],
    ['skipped-logged-out', () => { phone.store.set('user', 'null'); }],
  ]) {
    it(`${status}: reads, sends and tracks nothing (${change.toString().match(/phone\.\S+|Platform\S+/)[0]})`, async () => {
      change();
      assert.equal((await runAutoSync('foreground')).status, status);
      assert.deepEqual([phone.reads, phone.saved, phone.events, lastSync()], [[], [], [], null]);
    });
  }

  it('someone else signing in is not throttled, and gets the full 7 days', async () => {
    await runAutoSync('foreground');
    phone.store.set('user', JSON.stringify({ id: 'user-2' }));
    phone.reads.length = 0;
    assert.equal((await runAutoSync('foreground')).status, 'synced');
    assert.equal(Date.parse(phone.reads.find(([n]) => n === 'steps')[1].startDate), at(2026, 12, 18));
  });

  it('a damaged record counts as never synced', () => {
    for (const value of [null, '', 'x', 'null', '5', '{}', '{"userId":"user-1"}', '{"userId":"user-1","at":"x"}']) {
      assert.equal(logic.parseSyncRecord(value, 'user-1'), null, String(value));
    }
  });
});

describe(`health auto-sync: failures [${TARGET}]`, () => {
  it('some days failing is a failure: not throttled, and "Last synced" does not change', async () => {
    phone.failDates = ['2026-12-24'];
    assert.deepEqual(await runAutoSync('foreground'), { status: 'failed', synced: 2, errors: 1, hasData: true });
    assert.equal(lastSync(), null);
    assert.deepEqual(phone.events, [['healthkit_sync', { result: 'failure', sample_count: 2 }]]);
    phone.failDates = [];
    assert.equal((await runAutoSync('foreground')).status, 'synced');
  });

  for (const unreadable of [['steps', 'calories', 'heartRate', 'sleep'], ['steps'], ['calories']]) {
    it(`Health unreadable (${unreadable}): saves nothing, rather than zeros`, async () => {
      phone.unreadable = unreadable;
      assert.equal((await runAutoSync('background-fetch')).status, 'failed');
      assert.deepEqual([phone.saved, lastSync()], [[], null]);
      assert.deepEqual(phone.events, [['healthkit_sync', { result: 'failure' }]]);
    });
  }

  it('storage unreadable (phone locked): fails quietly, and starting does not throw', async () => {
    phone.locked = true;
    assert.equal((await runAutoSync('background-fetch')).status, 'failed');
    await startHealthAutoSync();
    assert.deepEqual([phone.reads, phone.events, phone.observed], [[], [], []]);
  });
});

describe(`health auto-sync: weigh-ins [${TARGET}]`, () => {
  it('each is sent once, so a correction made in the app is kept', async () => {
    phone.weight = { value: 201.4, startDate: new Date(2026, 11, 25, 7).toISOString() };
    await runAutoSync('foreground');
    later(20 * MINUTE);
    await runAutoSync('foreground');
    assert.deepEqual(phone.weighIns, [{ date: '2026-12-25', weightLbs: 201.4 }]);
    phone.weight = { ...phone.weight, value: 200.8 };
    later(20 * MINUTE);
    await runAutoSync('foreground');
    assert.equal(phone.weighIns.length, 2);
  });
});

describe(`health auto-sync: one at a time [${TARGET}]`, () => {
  it('triggers during a sync share it', async () => {
    let online;
    phone.network = new Promise((resolve) => { online = resolve; });
    const runs = ['foreground', 'healthkit-observer', 'background-fetch'].map(runAutoSync);
    await settle();
    runs.push(runAutoSync('foreground'));
    online();
    const outcomes = await Promise.all(runs);
    assert.ok(outcomes.every((o) => o === outcomes[0] && o.status === 'synced'));
    assert.equal(phone.saved.length, 3);
    assert.equal(phone.events.length, 1);
  });

  const manual = () => runManualSync(() => healthkit.syncHealthKitToServer(api.saveDailyActivity, api.addWeightEntry, 7));

  it('"Sync now" waits for an automatic sync', async () => {
    const auto = runAutoSync('foreground');
    await Promise.all([auto, manual()]);
    assert.equal(phone.maxActive, 1);
    assert.equal(phone.saved.length, 6);
  });

  it('an automatic sync waits for "Sync now", and is then throttled', async () => {
    const sync = manual();
    const auto = runAutoSync('healthkit-observer');
    await sync;
    assert.equal((await auto).status, 'skipped-throttled');
    assert.equal(phone.saved.length, 3);
  });

  it('a "Sync now" that failed for some days does not hold back the next automatic sync', async () => {
    phone.failDates = ['2026-12-24'];
    await manual();
    assert.notEqual(lastSync(), null); // As before.
    phone.failDates = [];
    assert.equal((await runAutoSync('foreground')).status, 'synced');
  });

  it('"Sync now" still reports its own errors', async () => {
    await assert.rejects(runManualSync(async () => { throw new Error('boom'); }), /boom/);
    assert.equal((await runAutoSync('foreground')).status, 'synced');
  });

  it('a sync that never finishes stops blocking after a while', async () => {
    let now = 0;
    const gate = logic.createSyncGate(() => now);
    const stuck = gate.runAuto(() => new Promise(() => {}));
    assert.equal(gate.runAuto(async () => 'new'), stuck);
    now = 5 * MINUTE;
    assert.equal(await gate.runAuto(async () => 'new'), 'new');
  });
});

describe(`health auto-sync: background fetch [${TARGET}]`, () => {
  const run = () => tasks.get(HEALTH_SYNC_TASK)({});

  it('the task is defined by importing the file', () => assert.deepEqual(tasksDefinedOnImport, [HEALTH_SYNC_TASK]));

  it('reports new data, no data and failure', async () => {
    assert.equal(await run(), RESULT.NewData);
    assert.equal(await run(), RESULT.NoData); // Throttled.
    later(20 * MINUTE);
    phone.steps = [];
    assert.equal(await run(), RESULT.NoData);
    later(20 * MINUTE);
    phone.unreadable = ['steps'];
    assert.equal(await run(), RESULT.Failed);
  });

  it('is registered while Health sync is on, and removed when it is turned off', async () => {
    await startHealthAutoSync();
    assert.deepEqual([...phone.registered], [[HEALTH_SYNC_TASK, { minimumInterval: 3600, stopOnTerminate: false, startOnBoot: true }]]);
    await stopHealthAutoSync();
    await stopHealthAutoSync();
    assert.equal(phone.registered.size, 0);
  });

  it('is not registered if Health sync is off or Background App Refresh is not allowed', async () => {
    for (const status of [1, 2]) {
      phone.fetchStatus = status;
      await startHealthAutoSync();
    }
    phone.fetchStatus = 3;
    phone.store.delete('healthkit_enabled');
    await startHealthAutoSync();
    assert.equal(phone.registered.size, 0);
  });
});

describe(`health auto-sync: HealthKit observers [${TARGET}]`, () => {
  it('observes only types react-native-health handles: not weight, and not sleep', () => {
    assert.deepEqual([...logic.OBSERVED_TYPES], ['StepCount', 'ActiveEnergyBurned', 'HeartRate']);
  });

  it('registers once per launch, one failing type does not stop the others, and a burst syncs once', async () => {
    assert.deepEqual(firstObserved, [...logic.OBSERVED_TYPES]);
    assert.deepEqual([...listeners.keys()], logic.OBSERVED_TYPES.map((t) => `healthKit:${t}:sample`));
    await startHealthAutoSync();
    assert.deepEqual(phone.observed, [], 'registered again');

    for (const listener of listeners.values()) listener({});
    await settle();
    assert.equal((await runAutoSync('foreground')).status, 'skipped-throttled');
    assert.equal(phone.events.length, 1);
  });

  it('the first event of a burst counts, the rest of it does not', () => {
    let now = 0;
    const isNew = logic.createBurstFilter(() => now);
    const seen = [0, 1, 29_999, 30_000, 30_001, 60_000, 5].map((t) => { now = t; return isNew(); });
    assert.deepEqual(seen, [true, false, false, true, false, true, true]); // Last: the clock moved back.
  });
});

describe(`health auto-sync: wiring (static) [${TARGET}]`, () => {
  const app = readSource('fittrack-mobile/App.tsx');
  const screen = readSource('fittrack-mobile/src/screens/AppleHealthScreen.tsx');

  it('App.tsx starts it on every launch, outside any component', () => {
    assert.match(app, /^void startHealthAutoSync\(\);$/m);
    assert.match(app, /useHealthAutoSync\(userId\)/);
  });

  it('syncs on mount when signed in, and on return to the foreground', () => {
    const hook = readSource('fittrack-mobile/src/hooks/useHealthAutoSync.ts');
    assert.match(hook, /if \(!userId\) return;/);
    assert.match(hook, /AppState\.currentState !== 'background'\) sync\(\)/);
    assert.match(hook, /state === 'active'\) sync\(\)/);
    assert.match(hook, /return \(\) => sub\.remove\(\)/);
  });

  it('the switch starts and stops it, and manual syncs take turns with it', () => {
    assert.match(screen, /setHealthKitEnabled\(true\);[\s\S]*?void startHealthAutoSync\(\);\s+\} else \{\s+await setHealthKitEnabled\(false\);\s+await stopHealthAutoSync\(\);/);
    assert.match(screen, /await runManualSync\(\(\) => syncHealthKitToServer\(/);
  });

  it('the screen promises no schedule', () => {
    assert.match(screen, /in the background when iOS allows it/);
    assert.doesNotMatch(screen, /hourly|every hour/i);
  });

  it('a background launch on a locked phone does not end at the login screen', () => {
    assert.match(readSource('fittrack-mobile/src/hooks/useAuth.tsx'),
      /AppState\.currentState !== 'active'\) \{\s+waiting = AppState\.addEventListener[\s\S]*?restore\(\);\s+\}\);\s+return;/);
  });

  it('app.json has the background mode and entitlements this needs', () => {
    const { ios } = JSON.parse(readSource('fittrack-mobile/app.json')).expo;
    assert.ok(ios.infoPlist.UIBackgroundModes.includes('fetch'));
    assert.equal(ios.entitlements['com.apple.developer.healthkit.background-delivery'], true);
  });
});
