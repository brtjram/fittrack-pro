// Usage analytics: only allowlisted properties ever leave, opting out stops
// everything, users are known only by id, and a PostHog failure never reaches the
// user. The real rules, app wrapper, SDK setup and server sender run against
// fake PostHog clients and a fake fetch.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { analytics as chatAnalytics, chat } from './lib/chat-route.mjs';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const rules = await loadApp('packages/core/src/algorithms/analytics-events.ts');
const { ANALYTICS_EVENTS, ANALYTICS_OPT_OUT_HEADER, sanitizeAnalyticsProps: sanitize } = rules;
const { createAnalytics } = await loadApp('fittrack-mobile/src/services/analytics-client.ts', { '@fittrack/core': rules });
const server = await loadApp('src/lib/services/analytics-server.ts');

const settle = () => new Promise((resolve) => setImmediate(resolve));
// The code logs the failures these evals cause on purpose.
async function quietly(action) {
  const original = console.warn;
  console.warn = () => {};
  try { return await action(); } finally { console.warn = original; }
}

// One value of each kind that must never be sent, under the names the app uses.
const PRIVATE = {
  weight: 201.4, weightLbs: 201.4, targetWeightLbs: 180, calories: 640, kcal: 640, protein: 42, carbs: 60, fat: 20,
  macros: { protein: 42 }, food: 'Pizza', foodName: 'Pizza', food_name: 'Pizza', height: 180, heightCm: 180,
  body_fat: 21, bodyFatPercent: 21, heart_rate: 58, restingHeartRate: 58, sleep: 7.5, sleepHours: 7.5,
  steps: 9120, email: 'a@example.com', name: 'Ada', content: 'my knee hurts', message: 'my knee hurts', $set: { email: 'a@example.com' },
};
// A valid full set of properties for every event.
const VALID = {
  app_opened: {}, screen_viewed: { screen: 'WorkoutSession' }, coach_entry_tapped: { source: 'tab' }, coach_message_sent: { source: 'typed' }, coach_plan_applied: {},
  coach_suggestion_tapped: { suggestion: 'plan_two_weeks' }, coach_new_conversation: {}, food_logged: { method: 'barcode', meal: 'lunch' },
  food_moved: { from_meal: 'breakfast', to_meal: 'lunch', scope: 'meal', item_count: 3 },
  workout_completed: {}, workout_rescheduled: { kind: 'swap' },
  activity_logged: { type: 'swim', source: 'manual', off_plan: true }, weigh_in_logged: {}, healthkit_sync: { result: 'success', sample_count: 7 },
  healthkit_backfill: { result: 'failure', entry_count: 0 }, avatar_updated: { action: 'removed' }, adaptive_plan_applied: {},
  analytics_opt_out_changed: { opted_out: false }, login_started: { method: 'google' },
  login_completed: { method: 'apple', is_new_user: true }, login_failed: { method: 'email', reason: 'invalid_credentials' },
  onboarding_started: {}, onboarding_step: { step: 'stats' },
  onboarding_completed: {}, onboarding_skipped: { at_step: 'goal' },
  setup_prompt_shown: { source: 'today' }, setup_prompt_tapped: { source: 'settings' },
  survey_shown: { survey_id: 'coach_discoverability' },
  survey_answered: { survey_id: 'coach_discoverability', answer: 'yes' },
  survey_dismissed: { survey_id: 'coach_discoverability' },
  feedback_submitted: { category: 'bug', source: 'shake', has_screenshot: true },
  account_deleted: {},
  coach_tool_outcome: { tool: 'adjust_workout_schedule', result: 'success', added_count: 5, replaced_count: 3, kept_count: 0, moved_count: 2 },
};

describe(`analytics: what may be sent [${TARGET}]`, () => {
  it('the events are exactly the documented ones', () => {
    assert.deepEqual(Object.keys(ANALYTICS_EVENTS).sort(), Object.keys(VALID).sort());
    const docs = readSource('docs/analytics.md');
    for (const [event, checks] of Object.entries(ANALYTICS_EVENTS)) {
      const row = docs.split('\n').find((line) => line.startsWith(`| \`${event}\``));
      assert.ok(row, `${event} is not in docs/analytics.md`);
      for (const prop of Object.keys(checks)) assert.ok(row.includes(`\`${prop}\``), `${event}.${prop} is not in docs/analytics.md`);
    }
  });

  for (const [event, props] of Object.entries(VALID)) {
    it(`${event}: keeps its own properties, drops health values, text and identity`, () => {
      assert.deepEqual(Object.keys(props).sort(), Object.keys(ANALYTICS_EVENTS[event]).sort());
      assert.deepEqual(sanitize(event, { ...PRIVATE, ...props }), props);
      assert.deepEqual(sanitize(event, PRIVATE), {});
    });
  }

  it('no event lists a property named like a health value or identity', () => {
    const names = Object.values(ANALYTICS_EVENTS).flatMap(Object.keys);
    for (const name of names) {
      assert.doesNotMatch(name, /weight|calor|kcal|protein|carb|fat|macro|food|height|heart|sleep|steps|email|name|text|content/i);
    }
  });

  it('a private value under an allowed name is dropped too', () => {
    assert.deepEqual(sanitize('food_logged', { method: 'Pizza', meal: 'two eggs and toast' }), {});
    assert.deepEqual(sanitize('coach_suggestion_tapped', { suggestion: 'my knee hurts' }), {});
    for (const screen of ['a@example.com', 'Weigh in 201.4', 'x'.repeat(41), '', 5, { name: 'Today' }]) {
      assert.deepEqual(sanitize('screen_viewed', { screen }), {}, JSON.stringify(screen));
    }
    for (const count of [7.5, -1, NaN, Infinity, '7', [7], null]) {
      assert.deepEqual(sanitize('healthkit_sync', { result: 'success', sample_count: count }), { result: 'success' }, String(count));
    }
    assert.deepEqual(sanitize('analytics_opt_out_changed', { opted_out: 'yes' }), {});
    assert.deepEqual(sanitize('coach_tool_outcome', { tool: 'made_up_tool', result: 'success' }), { result: 'success' });
  });

  it('unknown events are refused, including names every object has', () => {
    for (const event of ['weight_logged', '$autocapture', 'toString', '__proto__', 'constructor', '']) {
      assert.equal(sanitize(event, { method: 'ai' }), null, event);
    }
  });

  it('missing properties are fine, and the input is not changed', () => {
    for (const none of [undefined, null, {}]) assert.deepEqual(sanitize('food_logged', none), {});
    const input = { method: 'ai', meal: 'lunch', calories: 640 };
    sanitize('food_logged', input);
    assert.deepEqual(input, { method: 'ai', meal: 'lunch', calories: 640 });
  });
});

// ---- The app's wrapper, with a client that records every call ----
function setup({ saved = false, key = true, loadError, saveError, clientError } = {}) {
  const t = { calls: [], created: 0, saved };
  const record = (name) => (...args) => {
    t.calls.push([name, ...args]);
    if (clientError) throw new Error('fake SDK failure');
  };
  const client = Object.fromEntries(['capture', 'identify', 'reset', 'optIn', 'optOut'].map((n) => [n, record(n)]));
  t.api = createAnalytics({
    createClient: () => { t.created++; return key ? client : null; },
    loadOptOut: async () => { if (loadError) throw new Error('keychain locked'); return t.saved; },
    saveOptOut: async (value) => { if (saveError) throw new Error('keychain locked'); t.saved = value; },
  });
  t.take = async () => { await settle(); return t.calls.splice(0); };
  t.sent = async () => (await t.take()).filter(([name]) => name === 'capture').map(([, event, props]) => [event, props]);
  return t;
}

describe(`analytics: the app wrapper [${TARGET}]`, () => {
  it('sends events in order, sanitized, including those made before the setting has loaded', async () => {
    const t = setup();
    t.api.track('app_opened');
    t.api.identify('user-1');
    t.api.track('food_logged', { method: 'ai', meal: 'lunch', ...PRIVATE });
    assert.deepEqual(t.calls, [], 'something was sent before the opt-out setting was known');
    assert.deepEqual(await t.take(), [
      ['optIn'], ['capture', 'app_opened', {}], ['identify', 'user-1'], ['capture', 'food_logged', { method: 'ai', meal: 'lunch' }],
    ]);
  });

  it('an event outside the taxonomy is not sent', async () => {
    const t = setup();
    t.api.track('weight_logged', { weight: 201.4 });
    assert.deepEqual(await t.sent(), []);
  });

  it('identify passes the id and nothing else, once per user', async () => {
    const t = setup();
    t.api.identify('user-1', { email: 'a@example.com', name: 'Ada' });
    t.api.identify('user-1');
    assert.deepEqual(await t.take(), [['optIn'], ['identify', 'user-1']]);
  });

  it('signing out resets, and the next user starts clean', async () => {
    const t = setup();
    t.api.reset(); // Opening the app signed out must not make a new anonymous person each time.
    assert.deepEqual(await t.take(), [['optIn']]);
    t.api.identify('user-1');
    t.api.reset();
    t.api.track('app_opened');
    // The SDK's reset forgets it was opted in, so it has to be told again.
    assert.deepEqual(await t.take(), [['identify', 'user-1'], ['reset'], ['optIn'], ['capture', 'app_opened', {}]]);
    t.api.identify('user-1');
    t.api.identify('user-2'); // Switched without signing out.
    assert.deepEqual(await t.take(), [['identify', 'user-1'], ['reset'], ['optIn'], ['identify', 'user-2']]);
  });

  it('without a key nothing is sent, and the setting still works', async () => {
    const t = setup({ key: false });
    t.api.track('app_opened');
    t.api.identify('user-1');
    t.api.reset();
    await t.api.setOptedOut(true);
    assert.equal(await t.api.isOptedOut(), true);
    await t.api.setOptedOut(false);
    assert.equal(t.saved, false);
    assert.deepEqual(await t.take(), []);
  });

  it('an SDK that throws never reaches the caller', async () => quietly(async () => {
    const t = setup({ clientError: true });
    t.api.track('app_opened');
    t.api.identify('user-1');
    t.api.reset();
    await settle();
    await t.api.setOptedOut(true);
    assert.equal(await t.api.isOptedOut(), true);
  }));
});

describe(`analytics: opting out [${TARGET}]`, () => {
  it('opted out earlier: the SDK is never even created', async () => {
    const t = setup({ saved: true });
    t.api.track('app_opened');
    t.api.identify('user-1');
    t.api.track('weigh_in_logged');
    t.api.reset();
    assert.deepEqual(await t.take(), []);
    assert.equal(t.created, 0);
  });

  it('opting out sends one last event, then nothing, and is saved', async () => {
    const t = setup();
    t.api.identify('user-1');
    await t.take();
    await t.api.setOptedOut(true);
    t.api.track('weigh_in_logged');
    t.api.identify('user-2');
    assert.equal(t.saved, true);
    const calls = await t.take();
    assert.deepEqual(calls.slice(0, 2), [['capture', 'analytics_opt_out_changed', { opted_out: true }], ['optOut']]);
    assert.deepEqual(calls.slice(2), [['reset'], ['optOut']], 'signing in as someone else must stay opted out');
  });

  it('signing out while opted out clears the identity but stays opted out', async () => {
    const t = setup();
    t.api.identify('user-1');
    await t.api.setOptedOut(true);
    await t.take();
    t.api.reset();
    assert.deepEqual(await t.take(), [['reset'], ['optOut']]);
  });

  it('opting back in starts from a clean identity', async () => {
    const t = setup({ saved: true });
    t.api.identify('user-1');
    await t.api.setOptedOut(false);
    t.api.track('app_opened');
    assert.deepEqual(await t.take(), [
      ['reset'], ['optIn'], ['identify', 'user-1'], ['capture', 'analytics_opt_out_changed', { opted_out: false }], ['capture', 'app_opened', {}],
    ]);
    assert.equal(t.saved, false);
  });

  it('choosing the same setting again sends nothing', async () => {
    const t = setup();
    await t.api.setOptedOut(false);
    assert.deepEqual(await t.sent(), []);
    await t.api.setOptedOut(true);
    await t.take();
    await t.api.setOptedOut(true);
    assert.deepEqual(await t.take(), []);
  });

  it('if the setting cannot be read, nothing is sent', async () => quietly(async () => {
    const t = setup({ loadError: true });
    t.api.track('app_opened');
    assert.deepEqual(await t.take(), []);
    assert.equal(await t.api.isOptedOut(), true);
  }));

  it('if the setting cannot be saved, the caller is told and nothing is sent meanwhile', async () => {
    const leaving = setup({ saveError: true });
    await assert.rejects(leaving.api.setOptedOut(true), /keychain/);
    await leaving.take();
    leaving.api.track('app_opened');
    assert.deepEqual(await leaving.take(), []);
    const joining = setup({ saved: true, saveError: true });
    await assert.rejects(joining.api.setOptedOut(false), /keychain/);
    joining.api.track('app_opened');
    assert.deepEqual(await joining.take(), []);
  });
});

// ---- The real analytics.ts, with a fake SDK class ----
const sdk = { instances: [], store: new Map() };
class FakePostHog {
  constructor(key, options) { Object.assign(this, { key, options, calls: [] }); sdk.instances.push(this); }
}
for (const name of ['capture', 'identify', 'reset', 'optIn', 'optOut']) {
  FakePostHog.prototype[name] = function (...args) { this.calls.push([name, ...args]); };
}
const appConfig = JSON.parse(readSource('fittrack-mobile/app.json')).expo;
for (const name of ['EXPO_PUBLIC_POSTHOG_KEY', 'EXPO_PUBLIC_POSTHOG_HOST', 'POSTHOG_KEY', 'POSTHOG_HOST']) delete process.env[name];
const app = await loadApp('fittrack-mobile/src/services/analytics.ts', {
  'expo-constants': { default: { expoConfig: appConfig } },
  'posthog-react-native': { default: FakePostHog },
  './analytics-client': { createAnalytics },
  './auth-storage': { getValue: async (k) => sdk.store.get(k) ?? null, saveValue: async (k, v) => { sdk.store.set(k, v); } },
});

describe(`analytics: the SDK setup [${TARGET}]`, () => {
  it('uses the key and host from app.json, with every automatic capture off', async () => {
    app.track('app_opened');
    await settle();
    assert.equal(sdk.instances.length, 1);
    const [{ key, options, calls }] = sdk.instances;
    assert.match(key, /^phc_\w{40,}$/);
    assert.equal(key, appConfig.extra.posthogKey);
    assert.equal(options.host, 'https://us.i.posthog.com');
    for (const off of ['defaultOptIn', 'captureAppLifecycleEvents', 'enableSessionReplay', 'capturePushNotificationSubscriptions',
      'capturePushNotificationOpened', 'preloadFeatureFlags', 'sendFeatureFlagEvent', 'setDefaultPersonProperties']) {
      assert.equal(options[off], false, off);
    }
    assert.equal(options.errorTracking.autocapture, false);
    for (const on of ['disableSurveys', 'disableRemoteFeatureFlags', 'disableGeoip']) assert.equal(options[on], true, on);
    assert.deepEqual(calls, [['optIn'], ['capture', 'app_opened', {}]]);
  });

  it('before_send blocks what the SDK adds itself: other events, extra and person properties', () => {
    const beforeSend = sdk.instances[0].options.before_send;
    for (const event of ['$autocapture', '$screen', '$exception', 'Application Opened', '$set', 'weight_logged']) {
      assert.equal(beforeSend({ event, properties: {} }), null, event);
    }
    const out = beforeSend({
      uuid: 'u', event: 'food_logged', $set: { email: 'a@example.com' }, $set_once: { name: 'Ada' },
      properties: { ...PRIVATE, method: 'ai', meal: 'lunch', $os_name: 'iOS', $set_once: { name: 'Ada' } },
    });
    assert.deepEqual(out.properties, { method: 'ai', meal: 'lunch', $os_name: 'iOS' });
    assert.equal(out.$set, undefined);
    assert.equal(out.$set_once, undefined);
    const identified = beforeSend({ event: '$identify', properties: { $anon_distinct_id: 'anon', email: 'a@example.com', $set: { name: 'Ada' } } });
    assert.deepEqual(identified.properties, { $anon_distinct_id: 'anon' });
  });

  it('the choice is remembered, and passed to the server with coach requests', async () => {
    assert.deepEqual(await app.analyticsHeaders(), {});
    await app.setAnalyticsOptedOut(true);
    assert.deepEqual([...sdk.store.values()], ['true']);
    assert.deepEqual(await app.analyticsHeaders(), { [ANALYTICS_OPT_OUT_HEADER]: '1' });
    await app.setAnalyticsOptedOut(false);
    assert.deepEqual(await app.analyticsHeaders(), {});
  });
});

// ---- The server ----
describe(`analytics: the server sender [${TARGET}]`, () => {
  const realFetch = globalThis.fetch;
  let requests, respond;
  beforeEach(() => {
    requests = [];
    respond = async () => new Response('{"status":1}');
    globalThis.fetch = (url, init) => { requests.push({ url, ...init, body: JSON.parse(init.body) }); return respond(); };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.POSTHOG_KEY;
    delete process.env.POSTHOG_HOST;
  });
  const outcome = VALID.coach_tool_outcome;
  const capture = (props = outcome) => server.captureServerEvent('user-1', 'coach_tool_outcome', props);

  it('posts the key, event, internal id and sanitized properties', async () => {
    await capture({ ...PRIVATE, ...outcome });
    const [{ url, method, headers, body }] = requests;
    assert.equal(url, 'https://us.i.posthog.com/capture/');
    assert.equal(method, 'POST');
    assert.equal(headers['Content-Type'], 'application/json');
    assert.deepEqual(Object.keys(body).sort(), ['api_key', 'distinct_id', 'event', 'properties', 'timestamp']);
    assert.equal(body.api_key, appConfig.extra.posthogKey, 'the app and server use different projects');
    assert.equal(body.event, 'coach_tool_outcome');
    assert.equal(body.distinct_id, 'user-1');
    assert.deepEqual(body.properties, { ...outcome, $geoip_disable: true });
    assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
  });

  it('POSTHOG_KEY and POSTHOG_HOST override the defaults, and an empty key turns it off', async () => {
    process.env.POSTHOG_KEY = 'phc_other';
    process.env.POSTHOG_HOST = 'https://eu.i.posthog.com/';
    await capture();
    assert.equal(requests[0].url, 'https://eu.i.posthog.com/capture/');
    assert.equal(requests[0].body.api_key, 'phc_other');
    process.env.POSTHOG_KEY = '';
    await capture();
    assert.equal(requests.length, 1);
  });

  it('sends nothing for an unknown event or a missing user', async () => {
    await server.captureServerEvent('user-1', 'weight_logged', { weight: 201.4 });
    await server.captureServerEvent('', 'coach_tool_outcome', outcome);
    assert.equal(requests.length, 0);
  });

  it('never throws: network error, error status, or fetch itself throwing', async () => quietly(async () => {
    for (const failure of [
      async () => { throw new Error('offline'); },
      async () => new Response('no', { status: 500 }),
      () => { throw new TypeError('bad url'); },
    ]) {
      respond = failure;
      await capture();
    }
    assert.equal(requests.length, 3);
  }));

  it('gives up eventually', async () => {
    await capture();
    assert.ok(requests[0].signal instanceof AbortSignal);
  });
});

describe(`analytics: coach tool outcomes from the chat route [${TARGET}]`, () => {
  let events;
  beforeEach(() => {
    events = [];
    chatAnalytics.capture = async (...args) => { events.push(args); };
  });
  afterEach(() => { chatAnalytics.capture = async () => {}; });
  const say = [{ role: 'user', content: 'plan my week' }];
  const use = (name, input = {}) => ({ type: 'tool_use', id: name, name, input });
  const targets = use('set_nutrition_targets', { calories: 2350, reason: 'lean bulk' });
  const plan = use('schedule_workout_plan', { split: 'ppl' });

  it('success and failure are reported per tool, with nothing the user or model wrote', async () => {
    // The harness makes save_coaching_instructions throw.
    await chat(say, { toolContent: [targets, use('save_coaching_instructions', { generalNotes: 'knee hurts' })] });
    assert.deepEqual(events, [
      ['eval-user', 'coach_tool_outcome', { tool: 'set_nutrition_targets', result: 'success' }],
      ['eval-user', 'coach_tool_outcome', { tool: 'save_coaching_instructions', result: 'failure' }],
    ]);
  });

  it('scheduling reports how many sessions were added, replaced and kept', async () => {
    const scheduled = { resultText: 'Newly scheduled', changed: true, counts: { added: 5, replaced: 3, kept: 1 } };
    await chat(say, { toolContent: [plan], scheduled });
    assert.deepEqual(events[0][2], { tool: 'schedule_workout_plan', result: 'success', added_count: 5, replaced_count: 3, kept_count: 1 });
  });

  it('nothing to change is a success; an unschedulable split is a failure', async () => {
    await chat(say, { toolContent: [plan], scheduled: { resultText: 'No change', changed: false, counts: { added: 0, replaced: 0, kept: 6 } } });
    await chat(say, { toolContent: [plan], scheduled: { resultText: 'Could not schedule workouts: unknown split' } });
    assert.deepEqual(events.map(([, , p]) => p.result), ['success', 'failure']);
  });

  it('the real scheduling action returns those counts', () => {
    assert.match(readSource('src/lib/services/coach-actions-service.ts'),
      /counts: \{ added: outcome\.created\.length, replaced: outcome\.replaced\.length, kept: outcome\.kept\.length \}/);
  });

  it('nothing is sent for someone who opted out in the app', async () => {
    await chat(say, { toolContent: [targets], headers: { [ANALYTICS_OPT_OUT_HEADER]: '1' } });
    assert.deepEqual(events, []);
  });

  it('chatting without tools sends nothing', async () => {
    await chat([{ role: 'user', content: 'thanks' }]);
    assert.deepEqual(events, []);
  });

  it('the reply does not wait for PostHog', async () => {
    let called = false;
    chatAnalytics.capture = () => { called = true; return new Promise(() => {}); };
    const { text, status } = await chat(say, { toolContent: [targets], chunks: ['All set.'] });
    assert.ok(called);
    assert.equal(status, 200);
    assert.match(text, /^All set\./);
  });
});

describe(`analytics: app wiring (static) [${TARGET}]`, () => {
  const read = (file) => readSource(`fittrack-mobile/${file}`);
  const screen = (name) => read(`src/screens/${name}.tsx`);

  // Each event right after the call that makes it true, so a failed save isn't counted.
  for (const [event, file, pattern] of [
    ['app_opened', 'App.tsx', /useEffect\(\(\) => \{ track\('app_opened'\); \}, \[\]\)/],
    ['coach_message_sent', 'src/screens/ChatScreen.tsx', /if \(!trimmed \|\| loading \|\| clearing\) return;\s+started\.current = true;\s+track\('coach_message_sent', \{ source \}\)/],
    ['coach_plan_applied', 'src/screens/ChatScreen.tsx', /plan\?\.applied\?\.length\) track\('coach_plan_applied'\)/],
    ['coach_suggestion_tapped', 'src/screens/ChatScreen.tsx', /track\('coach_suggestion_tapped', \{ suggestion: id \}\);\s+if \(!draft\)[\s\S]*track\('coach_suggestion_tapped', \{ suggestion: id \}\);\s+send\(label, 'suggestion'\)/],
    ['coach_new_conversation', 'src/screens/ChatScreen.tsx', /await api\.clearCoachThread\(\);\s+setMessages\(\[\]\);\s+track\('coach_new_conversation'\)/],
    ['food_logged (capture page search)', 'src/screens/LogFoodScreen.tsx', /await foodLog\.addFoodLogEntry\(\{[^}]*\}\);\s+track\('food_logged', \{ method: 'search', meal \}\)/],
    ['food_logged (search)', 'src/screens/FoodSearchScreen.tsx', /await foodLog\.addFoodLogEntry\(\{[^}]*\}\);\s+track\('food_logged', \{ method: 'search', meal \}\)/],
    ['food_logged (AI, barcode, manual)', 'src/screens/AIFoodReviewScreen.tsx', /await Promise\.all\([\s\S]*?\}\)\)\);[\s\S]{0,120}track\('food_logged', \{ method: allManual \? 'manual' : fromBarcode \? 'barcode' : 'ai', meal \}\)/],
    ['workout_completed', 'src/screens/WorkoutSessionScreen.tsx', /await api\.saveWorkout\(finished\);\s+if \(!session\.completed\) track\('workout_completed'\)/],
    ['workout_rescheduled', 'src/screens/WorkoutsScreen.tsx', /await api\.rescheduleWorkout\([^;]*;\s+if \(mode !== 'unchanged'\) track\('workout_rescheduled', \{ kind: mode \}\)/],
    ['activity_logged (manual)', 'src/screens/LogActivityScreen.tsx', /const logged = await api\.logActivity\(result\.value\);\s+if \(!logged\.duplicate\) \{\s+track\('activity_logged', activityAnalyticsProps\(logged\.activity, logged\.offPlan\)\)/],
    ['activity_logged (healthkit import)', 'src/services/activity-sync.ts', /const \{ created \} = await api\.importActivityLogs\(activities\);[\s\S]*track\('activity_logged', activityAnalyticsProps\(result\.activity, result\.offPlan\)\)/],
    ['weigh_in_logged', 'src/screens/WeighInScreen.tsx', /await api\.addWeightEntry\([^;]*;\s+track\('weigh_in_logged'\)/],
    ['healthkit_sync', 'src/screens/AppleHealthScreen.tsx', /track\('healthkit_sync', \{ result: result\.errors > 0 \? 'failure' : 'success', sample_count: result\.synced \}\)[\s\S]*if \(!tracked\) track\('healthkit_sync', \{ result: 'failure' \}\)/],
    ['healthkit_backfill', 'src/screens/AppleHealthScreen.tsx', /await backfillFoodToHealth\(\);\s+track\('healthkit_backfill', \{ result: 'success', entry_count: count \}\)[\s\S]*track\('healthkit_backfill', \{ result: 'failure' \}\)/],
    ['avatar_updated', 'src/components/AvatarEditor.tsx', /await upload\([^;]*;\s+track\('avatar_updated', \{ action: 'set' \}\)[\s\S]*await remove\(\);\s+track\('avatar_updated', \{ action: 'removed' \}\)/],
    ['adaptive_plan_applied', 'src/screens/SettingsScreen.tsx', /await api\.saveExistingProfile\(p, updated\);\s+track\('adaptive_plan_applied'\)/],
  ]) {
    it(event, () => assert.match(read(file), pattern));
  }

  it('a scanned barcode is marked as one for the review screen', () => {
    assert.match(screen('LogFoodScreen'), /getFoodByBarcode[\s\S]*?navigate\('AIFoodReview', \{[\s\S]*?fromBarcode: true/);
  });

  it('screen views come from the navigator, by route name and never params', () => {
    const source = read('App.tsx');
    assert.match(source, /onReady=\{trackScreen\}\s+onStateChange=\{trackScreen\}/);
    assert.match(source, /getCurrentRoute\(\)\?\.name;\s+if \(screen && screen !== lastScreen\.current\) track\('screen_viewed', \{ screen \}\)/);
    assert.doesNotMatch(source, /getCurrentRoute\(\)[^;]*params/);
  });

  it('every route name can be sent', () => {
    const names = [...read('src/navigation/AppNavigator.tsx').matchAll(/\.Screen\s+name="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(names.length > 20);
    for (const name of names) assert.deepEqual(sanitize('screen_viewed', { screen: name }), { screen: name });
  });

  it('identifies by id once the session is known, and resets on sign-out', () => {
    assert.match(read('App.tsx'), /const userId = user\?\.id;[\s\S]*?useEffect\(\(\) => \{\s+if \(loading\) return;\s+if \(userId\) identify\(userId\);\s+else resetAnalytics\(\);\s+\}, \[loading, userId\]\)/);
  });

  it('coach requests carry the opt-out', () => {
    assert.match(screen('ChatScreen'), /headers: \{[\s\S]*?\.\.\.\(await analyticsHeaders\(\)\),[\s\S]*?body: JSON\.stringify/);
  });

  it('Profile has the switch, saying what is never sent', () => {
    const source = screen('SettingsScreen');
    assert.match(source, /title="Share usage analytics"[\s\S]{0,60}\s+subtitle="[^"]*health data[^"]*never sent/);
    assert.match(source, /value=\{shareUsage \?\? false\}\s+onValueChange=\{toggleShareUsage\}/);
    assert.match(source, /await setAnalyticsOptedOut\(!share\)/);
  });

  it('only analytics.ts touches the SDK, and the autocapturing provider is not used', () => {
    for (const file of ['App.tsx', 'src/services/analytics-client.ts', ...['ChatScreen', 'SettingsScreen', 'AppleHealthScreen', 'WeighInScreen',
      'WorkoutsScreen', 'WorkoutSessionScreen', 'LogFoodScreen', 'FoodSearchScreen', 'AIFoodReviewScreen'].map((n) => `src/screens/${n}.tsx`)]) {
      assert.doesNotMatch(read(file), /posthog-react-native|<PostHogProvider/, file);
    }
    assert.match(JSON.parse(read('package.json')).dependencies['posthog-react-native'], /^5\.\d+\.\d+$/);
  });
});
