// Read-only MCP server: auth, protocol, argument checks and the numbers it
// reports. Runs the real routes, token service, proxy, tools and shared math; the
// app's real api.ts creates the token. Only the database is a fake, and it honours
// each query's filters and column lists, so a leaked column or row shows up here.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

class NextResponse extends Response {
  static json(data, init) { return new NextResponse(JSON.stringify(data), { ...init, headers: { 'content-type': 'application/json', ...init?.headers } }); }
  static next() { return new NextResponse('next'); }
  static redirect(url) { return new NextResponse(null, { status: 307, headers: { location: String(url) } }); }
}

const ZONE = 'America/Los_Angeles';
let tables, dbDown, writes;

const matches = (row, where) => Object.entries(where).every(([key, want]) => {
  if (want === null || typeof want !== 'object') return row[key] === want;
  return Object.entries(want).every(([op, v]) => {
    if (op === 'gte') return row[key] >= v;
    if (op === 'lt') return row[key] < v;
    throw new Error(`fake database has no "${op}" filter`);
  });
});
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] ?? null])) : { ...row });
function table(name) {
  const find = (where) => {
    if (dbDown) throw new Error('fake: no such table');
    return tables[name].filter((row) => matches(row, where));
  };
  return {
    findUnique: async ({ where, select }) => { const [row] = find(where); return row ? pick(row, select) : null; },
    findMany: async ({ where, select, orderBy, take }) => {
      const rows = find(where);
      if (orderBy) rows.sort((a, b) => b.date.localeCompare(a.date));
      return rows.slice(0, take).map((row) => pick(row, select));
    },
    count: async ({ where }) => find(where).length,
    upsert: async ({ where, update, create }) => {
      const [row] = find(where);
      writes.push(`${name}.upsert`);
      if (row) Object.assign(row, update); else tables[name].push({ ...create });
    },
    create: async ({ data }) => { writes.push(`${name}.create`); tables[name].push({ id: 'id', ...data }); return data; },
    update: async ({ where, data }) => { writes.push(`${name}.update`); Object.assign(find(where)[0], data); },
    updateMany: async ({ where, data }) => { writes.push(`${name}.updateMany`); find(where).forEach((row) => Object.assign(row, data)); },
    deleteMany: async ({ where }) => { writes.push(`${name}.deleteMany`); const gone = find(where); tables[name] = tables[name].filter((r) => !gone.includes(r)); },
  };
}
const names = ['fitnessProfile', 'weightEntry', 'foodLogEntry', 'dailyActivity', 'workoutSession', 'mcpReadToken', 'apiToken', 'user'];
const prisma = Object.fromEntries(names.map((name) => [name, table(name)]));

// The shared math, assembled as @fittrack/core.
const utils = await loadApp('packages/core/src/utils.ts');
const macros = await loadApp('packages/core/src/algorithms/macro-calculator.ts', { '../utils': { ...utils } });
const plan = await loadApp('packages/core/src/algorithms/adaptive-plan.ts', { './macro-calculator': { ...macros } });
const energy = await loadApp('packages/core/src/algorithms/energy-balance.ts', { './adaptive-plan': { ...plan } });
const habitStats = await loadApp('packages/core/src/algorithms/habit-stats.ts', { './energy-balance': { ...energy } });

// The real auth code. "app-jwt:<user>" stands in for a signed app login.
let requestHeaders = new Headers();
const tokens = await loadApp('src/lib/services/api-token-service.ts', { crypto: { ...crypto }, '@/lib/prisma': { prisma } });
const auth = await loadApp('src/lib/api-auth.ts', {
  '@/lib/auth': { auth: async () => null },
  'next/server': { NextRequest: Request, NextResponse },
  'next/headers': { headers: async () => requestHeaders },
  jose: { jwtVerify: async (token) => { if (!token.startsWith('app-jwt:')) throw new Error('bad jwt'); return { payload: { sub: token.slice(8) } }; } },
  '@/lib/services/api-token-service': { ...tokens },
});
const readTokens = await loadApp('src/lib/services/mcp-read-token-service.ts');
const rpc = await loadApp('src/lib/mcp/json-rpc.ts');
const webUtils = await loadApp('src/lib/utils.ts', { clsx: { clsx: String }, 'tailwind-merge': { twMerge: String } });
const tools = await loadApp('src/lib/mcp/read-tools.ts', {
  '@fittrack/core': { ...utils, ...macros, ...plan, ...energy, ...habitStats },
  '@/lib/mcp/json-rpc': { ...rpc },
  '@/lib/utils': { ...webUtils },
});
const server = await loadApp('src/app/api/mcp/readonly/route.ts', {
  '@/lib/mcp/read-tools': { ...tools },
  '@/lib/services/mcp-read-token-service': { ...readTokens },
});
const tokenRoute = await loadApp('src/app/api/fitness/mcp-token/route.ts', { '@/lib/api-auth': { ...auth } });
const proxy = await loadApp('src/proxy.ts', { 'next-auth/jwt': { getToken: async () => null } });

// The app's real api.ts, talking to the real token route.
globalThis.__DEV__ = true;
let appUser;
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(url);
  assert.equal(pathname, '/api/fitness/mcp-token', `unexpected request to ${pathname}`);
  requestHeaders = new Headers(init.headers);
  return tokenRoute[init.method ?? 'GET'](new Request(url, init));
};
const api = await loadApp('fittrack-mobile/src/services/api.ts', {
  './auth-storage': { getToken: async () => `app-jwt:${appUser}` },
  './avatar': { avatarImagePath: null, avatarUploadBody: null },
});

const today = tools.localToday(ZONE);
const ago = (n) => energy.shiftDate(today, -n);

// Resting burn 1780, calorie target 2000, protein target 150, planned 1 lb/week.
const PROFILE = {
  userId: 'user-a', name: 'SECRET-name', age: 30, gender: 'male', heightCm: 180, currentWeightLbs: 80 / 0.453592, targetWeightLbs: 160,
  activityLevel: 'moderate', goal: 'fat_loss', experienceLevel: 'intermediate', preferredSplit: 'ppl', stepTarget: 8000,
  nutritionTargetOverride: JSON.stringify({ calories: 2000, protein: 150, carbs: 200, fat: 60, pace: 1, setAt: '2026-01-02', reason: 'SECRET-reason' }),
  aiCoachGoal: null, trainingDays: '1,2', sessionLengthMin: 60,
  healthSyncApiKey: 'SECRET-key', lastPeriodDate: 'SECRET-cycle', coachingNotes: 'SECRET-coach', createdAt: new Date(), updatedAt: new Date(),
};
const food = (n, calories, protein = 0, userId = 'user-a') => ({ userId, date: ago(n), calories, protein, carbs: 10, fat: 5, foodName: 'SECRET-food' });
const activity = (n, over) => ({ userId: 'user-a', date: ago(n), steps: 0, activeCalories: 0, sleepHours: null, source: 'healthkit', ...over });
const weighIn = (n, weightLbs, over) => ({ userId: 'user-a', date: ago(n), weightLbs, bodyFatPercent: null, note: 'SECRET-note', ...over });
const workout = (n, over) => ({
  userId: 'user-a', sessionId: `SECRET-${n}`, date: ago(n), name: 'Push', splitDay: 'push', completed: true, duration: 45, isDeload: false,
  rating: 7, notes: 'SECRET-notes', exercises: '[]', ...over,
});

beforeEach(() => {
  tables = Object.fromEntries(names.map((name) => [name, []]));
  tables.user = [{ id: 'user-a' }, { id: 'user-b' }];
  tables.fitnessProfile = [{ ...PROFILE }];
  dbDown = false;
  writes = [];
  appUser = 'user-a';
});

const send = (body, headers = {}) => server.POST(new Request('http://localhost/api/mcp/readonly', {
  method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
}));
const bearer = (token) => ({ authorization: `Bearer ${token}` });
const request = (method, params) => ({ jsonrpc: '2.0', id: 1, method, params });
let token;
async function signIn() { token = (await readTokens.createReadToken('user-a', ZONE)).token; }
const ask = async (method, params) => (await send(request(method, params), bearer(token))).json();
const callRaw = async (name, args) => (await ask('tools/call', { name, arguments: args })).result;
async function call(name, args) {
  const result = await callRaw(name, args);
  assert.equal(result.isError, false, result.content[0].text);
  return JSON.parse(result.content[0].text);
}
async function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return await action(); } finally { console.error = original; }
}

describe(`mcp: auth [${TARGET}]`, () => {
  beforeEach(signIn);

  it('rejects anything but a live read token with 401 and no data', async () => {
    const full = (await tokens.createApiToken('user-a', 'x')).token;
    for (const headers of [
      {}, bearer(''), bearer('ftread_'), bearer('ftread_' + '0'.repeat(64)), bearer(token.slice(0, -1)), bearer(token + 'a'),
      bearer(token.toUpperCase()), { authorization: token }, { authorization: `Basic ${token}` },
      bearer(full), bearer('app-jwt:user-a'), { cookie: 'authjs.session-token=x' },
    ]) {
      const res = await send(request('tools/list'), headers);
      assert.equal(res.status, 401, JSON.stringify(headers));
      assert.match(res.headers.get('www-authenticate'), /^Bearer/);
      assert.deepEqual(Object.keys(await res.json()), ['error']);
    }
  });

  it('accepts the live token, whatever the case of "Bearer"', async () => {
    assert.equal((await send(request('ping'), bearer(token))).status, 200);
    assert.equal((await send(request('ping'), { authorization: `bearer ${token}` })).status, 200);
  });

  it('a read token is refused by the auth every other route uses, and by the proxy', async () => {
    requestHeaders = new Headers(bearer(token));
    assert.equal((await auth.getAuthUserId()).status, 401);
    // Same check with a full-access token, so the 401 above means something.
    requestHeaders = new Headers(bearer((await tokens.createApiToken('user-a', 'x')).token));
    assert.equal(await auth.getAuthUserId(), 'user-a');

    const visit = (pathname) => proxy.default({ nextUrl: { pathname }, url: `http://localhost${pathname}`, headers: new Headers(bearer(token)) });
    assert.equal((await visit('/api/fitness/profile')).status, 307);
    assert.equal((await visit('/api/mcp')).status, 307);
    assert.equal((await visit('/api/mcp/tokens')).status, 307);
    assert.equal((await visit('/api/mcp/readonly')).status, 200);
  });

  it('a database failure is a 503, not a 401 or a crash', async () => {
    dbDown = true;
    const res = await quietly(() => send(request('ping'), bearer(token)));
    assert.equal(res.status, 503);
    assert.doesNotMatch(await res.text(), /fake/);
  });
});

describe(`mcp: token lifecycle, app to server [${TARGET}]`, () => {
  it('create, use, replace, revoke', async () => {
    assert.equal(await api.getMcpToken(), null);
    const first = await api.createMcpToken();
    assert.match(first, /^ftread_[0-9a-f]{64}$/);
    assert.equal((await api.getMcpToken()).lastUsedAt, null);
    assert.equal((await send(request('ping'), bearer(first))).status, 200);
    assert.ok((await api.getMcpToken()).lastUsedAt);

    const second = await api.createMcpToken();
    assert.equal((await send(request('ping'), bearer(first))).status, 401);
    assert.equal((await api.getMcpToken()).lastUsedAt, null, 'a new token starts unused');
    assert.equal((await send(request('ping'), bearer(second))).status, 200);

    await api.revokeMcpToken();
    assert.equal((await send(request('ping'), bearer(second))).status, 401);
    assert.equal(await api.getMcpToken(), null);
    await api.revokeMcpToken();
  });

  it('stores only a hash, and never returns either again', async () => {
    const created = await api.createMcpToken();
    const [row] = tables.mcpReadToken;
    assert.equal(row.tokenHash, crypto.createHash('sha256').update(created).digest('hex'));
    assert.ok(!JSON.stringify(row).includes(created.slice(7)));
    assert.deepEqual(Object.keys(await api.getMcpToken()).sort(), ['createdAt', 'lastUsedAt', 'timezone']);
  });

  it('one user cannot see or revoke another\'s token', async () => {
    const mine = await api.createMcpToken();
    appUser = 'user-b';
    assert.equal(await api.getMcpToken(), null);
    await api.revokeMcpToken();
    assert.equal((await send(request('ping'), bearer(mine))).status, 200);
  });

  it('managing tokens needs a signed-in user', async () => {
    requestHeaders = new Headers();
    const post = new Request('http://localhost', { method: 'POST', body: '{}' });
    assert.deepEqual([await tokenRoute.GET(), await tokenRoute.POST(post), await tokenRoute.DELETE()].map((r) => r.status), [401, 401, 401]);
  });

  it('keeps a real timezone and falls back to UTC', () => {
    assert.equal(readTokens.validTimezone(ZONE), ZONE);
    for (const bad of ['Mars/Base', '', null, undefined, 5, {}]) assert.equal(readTokens.validTimezone(bad), 'UTC');
  });

  it('"today" is the user\'s day, not the server\'s', () => {
    const now = new Date('2026-12-25T03:00:00Z');
    assert.equal(tools.localToday(ZONE, now), '2026-12-24');
    assert.equal(tools.localToday('UTC', now), '2026-12-25');
    assert.equal(tools.localToday('Pacific/Auckland', now), '2026-12-25');
  });
});

describe(`mcp: protocol [${TARGET}]`, () => {
  beforeEach(signIn);

  it('initialize agrees on a version and offers only tools', async () => {
    for (const [asked, given] of [['2025-06-18', '2025-06-18'], ['2024-11-05', '2024-11-05'], ['1999-01-01', '2025-11-25'], [undefined, '2025-11-25']]) {
      const { result } = await ask('initialize', { protocolVersion: asked });
      assert.equal(result.protocolVersion, given);
      assert.deepEqual(result.capabilities, { tools: {} });
      assert.ok(result.serverInfo.name && result.serverInfo.version);
    }
  });

  it('notifications get 202 and no body', async () => {
    const res = await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, bearer(token));
    assert.equal(res.status, 202);
    assert.equal(await res.text(), '');
  });

  it('an unsupported version header is a plain 400, so newer clients fall back to initialize', async () => {
    const res = await send(request('server/discover'), { ...bearer(token), 'mcp-protocol-version': '2026-07-28' });
    assert.equal(res.status, 400);
    // -32020 and -32022 would tell the client this server speaks the new revision.
    assert.equal((await res.json()).error.code, -32600);
    assert.equal((await send(request('ping'), { ...bearer(token), 'mcp-protocol-version': '2025-06-18' })).status, 200);
  });

  it('malformed input gets the right JSON-RPC error', async () => {
    for (const [body, status, code] of [
      ['{nope', 400, -32700], ['null', 400, -32600], ['[]', 400, -32600], [{ id: 1, method: 'ping' }, 400, -32600],
      [{ jsonrpc: '2.0', id: null, method: 'ping' }, 400, -32600], [{ jsonrpc: '2.0', id: 1, method: 'ping', params: [] }, 200, -32602],
      [request('resources/list'), 200, -32601], [request('tools/call', { name: 'delete_everything' }), 200, -32602],
      [request('tools/call', { name: 'constructor' }), 200, -32602], [request('tools/call'), 200, -32602],
      [request('tools/call', { name: 'get_habits', arguments: 'x' }), 200, -32602],
      [Array(21).fill(request('ping')), 400, -32600],
    ]) {
      const res = await send(body, bearer(token));
      assert.equal(res.status, status, JSON.stringify(body));
      assert.equal((await res.json()).error.code, code, JSON.stringify(body));
    }
  });

  it('a batch answers each request and skips notifications', async () => {
    const res = await send([request('ping'), { jsonrpc: '2.0', method: 'notifications/x' }, { ...request('ping'), id: 'b' }], bearer(token));
    assert.deepEqual((await res.json()).map((r) => r.id), [1, 'b']);
  });
});

describe(`mcp: tools [${TARGET}]`, () => {
  beforeEach(signIn);

  it('tools/list is exactly the six read tools, each well-formed and marked read-only', async () => {
    const { tools: list } = (await ask('tools/list')).result;
    assert.deepEqual(list.map((t) => t.name), [
      'get_profile_and_plan', 'get_weight_trend', 'get_nutrition_summary', 'get_workouts', 'get_habits', 'get_deficit_summary',
    ]);
    for (const tool of list) {
      assert.ok(tool.title && tool.description.length > 40, tool.name);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.inputSchema.additionalProperties, false);
      for (const arg of Object.values(tool.inputSchema.properties)) {
        assert.equal(arg.type, 'integer');
        assert.ok(arg.description && arg.minimum === 1 && arg.default >= 1 && arg.default <= arg.maximum);
      }
    }
  });

  it('bad arguments come back as readable tool errors', async () => {
    const { tools: list } = (await ask('tools/list')).result;
    for (const { name, inputSchema } of list) {
      assert.match((await callRaw(name, { nope: 1 })).content[0].text, /Unknown argument: nope/);
      for (const [arg, { maximum }] of Object.entries(inputSchema.properties)) {
        for (const bad of [0, -1, 1.5, maximum + 1, '7', null, true, [7], 1e999]) {
          const result = await callRaw(name, { [arg]: bad });
          assert.equal(result.isError, true, `${name} ${arg}=${bad}`);
          assert.match(result.content[0].text, new RegExp(`"${arg}" must be a whole number from 1 to ${maximum}`));
        }
        await call(name, { [arg]: 1 });
        await call(name, { [arg]: maximum });
      }
    }
    assert.equal((await callRaw('get_habits', { toString: 1 })).isError, true);
  });

  it('calling every tool writes nothing but the token\'s last-used time', async () => {
    writes = [];
    for (const { name } of tools.READ_TOOLS) await call(name);
    assert.deepEqual(writes, ['mcpReadToken.updateMany']);
  });

  it('never returns another user\'s rows or private fields', async () => {
    const mine = [food(1, 1900), activity(1, { steps: 5 }), weighIn(1, 175), workout(1)];
    tables.foodLogEntry = [mine[0], food(1, 7777, 0, 'user-b')];
    tables.dailyActivity = [mine[1], { ...mine[1], userId: 'user-b', steps: 7777 }];
    tables.weightEntry = [mine[2], { ...mine[2], userId: 'user-b', weightLbs: 7777 }];
    tables.workoutSession = [mine[3], { ...mine[3], userId: 'user-b', duration: 7777 }];
    for (const { name } of tools.READ_TOOLS) assert.doesNotMatch(JSON.stringify(await call(name)), /SECRET|7777|user-a/, name);
  });

  it('a database failure inside a tool is reported without its details', async () => {
    await call('get_habits');
    const original = prisma.fitnessProfile.findUnique;
    prisma.fitnessProfile.findUnique = async () => { throw new Error('fake: SELECT secret'); };
    try {
      const result = await quietly(() => callRaw('get_habits'));
      assert.equal(result.isError, true);
      assert.doesNotMatch(result.content[0].text, /fake/);
    } finally { prisma.fitnessProfile.findUnique = original; }
  });

  it('a brand-new user gets clear answers, not zeros or crashes', async () => {
    tables.fitnessProfile = [];
    for (const name of ['get_profile_and_plan', 'get_deficit_summary']) {
      const result = await callRaw(name);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /not finished setting up/);
    }
    assert.equal((await call('get_weight_trend')).latestWeightLbs, null);
    const nutrition = await call('get_nutrition_summary');
    assert.equal(nutrition.targets, null);
    assert.equal(nutrition.averages.calories, null);
    assert.equal((await call('get_habits')).steps.average, null);
    assert.deepEqual((await call('get_workouts')).workouts, []);
  });
});

describe(`mcp: numbers [${TARGET}]`, () => {
  beforeEach(signIn);

  it('plan: custom targets win over the formula, and weight comes from the weigh-in log', async () => {
    tables.weightEntry = [weighIn(14, 178), weighIn(0, 174)];
    const p = await call('get_profile_and_plan');
    assert.deepEqual(p.dailyTargets, { calories: 2000, protein: 150, carbs: 200, fat: 60, steps: 8000 });
    assert.equal(p.targetsSource, 'custom');
    assert.equal(p.targetsSetOn, '2026-01-02');
    assert.equal(p.plannedPaceLbsPerWeek, 1);
    assert.equal(p.currentWeightLbs, 174);
    assert.equal(p.recentTrendLbsPerWeek, -2);
    assert.equal(p.today, today);

    tables.fitnessProfile[0].nutritionTargetOverride = null;
    const formula = await call('get_profile_and_plan');
    assert.equal(formula.targetsSource, 'formula');
    assert.equal(formula.dailyTargets.calories, macros.calculateMacroTargets({ ...PROFILE, nutritionTargetOverride: null }).calories);
  });

  it('weight: only the range asked for, oldest first', async () => {
    tables.weightEntry = [weighIn(40, 190), weighIn(0, 174), weighIn(14, 178, { bodyFatPercent: 20 }), weighIn(-1, 100)];
    const w = await call('get_weight_trend');
    assert.deepEqual(w.entries.map((e) => e.weightLbs), [178, 174]);
    assert.equal(w.changeLbs, -4);
    assert.equal(w.weeklyRateLbs, -2);
    assert.equal(w.latestBodyFatPercent, 20);
    assert.equal((await call('get_weight_trend', { days: 41 })).entries.length, 3);
    assert.equal((await call('get_weight_trend', { days: 40 })).entries.length, 2);
    const single = await call('get_weight_trend', { days: 1 });
    assert.deepEqual([single.latestWeightLbs, single.changeLbs, single.weeklyRateLbs], [174, null, null]);
  });

  it('nutrition: averages skip unlogged and half-logged days, and today is separate', async () => {
    tables.foodLogEntry = [food(1, 1200, 100), food(1, 800, 60), food(2, 2600, 100), food(3, 300, 10), food(0, 500, 40), food(8, 9999)];
    const n = await call('get_nutrition_summary');
    assert.deepEqual(n.daily.map((d) => d.status), ['unlogged', 'unlogged', 'unlogged', 'unlogged', 'incomplete', 'counted', 'counted']);
    assert.equal(n.daily.at(-1).date, ago(1));
    assert.equal(n.daily.at(-1).calories, 2000);
    assert.equal(n.countedDays, 2);
    assert.equal(n.averages.calories, 2300);
    assert.equal(n.averages.protein, 130);
    assert.equal(n.daysOnCalorieTarget, 1);
    assert.equal(n.daysProteinTargetMet, 1);
    assert.equal(n.todaySoFar.calories, 500);
  });

  it('workouts: completed sets only, true counts, and planned ones left out', async () => {
    const set = (targetWeight, targetReps, completed, over) => ({ targetWeight, targetReps, completed, ...over });
    const exercises = [{ exerciseName: 'Bench', notes: 'SECRET', sets: [
      set(100, 10, true), set(100, 8, true, { actualWeight: 110, actualReps: 6 }), set(200, 5, false),
    ] }];
    tables.workoutSession = [
      workout(3), workout(1, { exercises: JSON.stringify(JSON.stringify(exercises)) }), workout(2, { exercises: 'not json' }),
      workout(4, { completed: false }), workout(0, { completed: false }), workout(-2, { completed: false }), workout(60),
    ];
    const w = await call('get_workouts', { limit: 2 });
    assert.deepEqual(w.workouts.map((s) => s.date), [ago(1), ago(2)]);
    assert.equal(w.finishedCount, 3);
    assert.equal(w.unfinishedCount, 1, 'today and future plans are not missed workouts');
    assert.deepEqual(w.workouts[0].exercises, [{ name: 'Bench', completedSets: 2, topSet: { weightLbs: 110, reps: 6 }, volumeLbs: 1660 }]);
    assert.equal(w.workouts[0].volumeLbs, 1660);
    assert.deepEqual(w.workouts[1].exercises, []);
  });

  it('habits: match the shared stats, with a part-synced day left out', async () => {
    // Last synced yesterday, so yesterday's steps are only part of a day.
    tables.dailyActivity = [activity(1, { steps: 1000, sleepHours: 7 }), activity(2, { steps: 9000, sleepHours: 8.25 }), activity(3, { steps: 7000 })];
    tables.foodLogEntry = [food(1, 2100), food(2, 3000)];
    const h = await call('get_habits');
    assert.equal(h.steps.average, 8000);
    assert.equal(h.steps.daysGoalMet, 1);
    assert.equal(h.steps.daily.at(-1).status, 'partial');
    assert.deepEqual([h.sleepHours.average, h.sleepHours.daysGoalMet], [7.6, 1]);
    assert.deepEqual([h.calorieAdherence.daysGoalMet, h.calorieAdherence.currentStreakDays], [1, 1]);

    // Once the phone syncs today, yesterday is complete.
    tables.dailyActivity.push(activity(0, { steps: 50 }));
    assert.equal((await call('get_habits')).steps.daily.at(-1).status, 'counted');
  });

  it('deficit: measured burn when synced, estimated otherwise, against the plan', async () => {
    tables.dailyActivity = [activity(0, { activeCalories: 10 }), activity(1, { activeCalories: 720 })];
    tables.foodLogEntry = [food(1, 2000), food(2, 2259), food(3, 200), food(0, 100)];
    const d = await call('get_deficit_summary');
    assert.deepEqual(d.daily.at(-1), { date: ago(1), status: 'counted', consumed: 2000, burn: 2500, burnSource: 'measured', deficit: 500 });
    assert.equal(d.daily.at(-2).burnSource, 'estimated');
    assert.equal(d.daily.at(-2).deficit, 500);
    assert.equal(d.countedDays, 2);
    assert.equal(d.averageDailyDeficit, 500);
    assert.equal(d.plannedDailyDeficit, 500);
    assert.equal(d.percentOfPlan, 100);
    assert.equal(d.impliedWeeklyChangeLbs, null, 'two days are too few for a weekly pace');
    assert.equal(d.plannedWeeklyChangeLbs, -1);
  });
});

describe(`mcp: wiring (static) [${TARGET}]`, () => {
  it('AI access is reachable from Profile and adds no native module', () => {
    const read = (file) => readSource(`fittrack-mobile/src/${file}`);
    assert.match(read('screens/SettingsScreen.tsx'), /navigate\('AIAccess'\)/);
    assert.match(read('navigation/AppNavigator.tsx'), /name="AIAccess" component=\{AIAccessScreen\}/);
    assert.doesNotMatch(read('screens/AIAccessScreen.tsx'), /clipboard'/i);
    assert.equal(api.MCP_SERVER_URL, 'http://localhost:3000/api/mcp/readonly');
  });

  it('the tools only read from the database', () => {
    const calls = [...readSource('src/lib/mcp/read-tools.ts').matchAll(/prisma\.\w+\.(\w+)/g)].map((m) => m[1]);
    assert.ok(calls.length >= 6);
    assert.deepEqual([...new Set(calls)].sort(), ['count', 'findMany', 'findUnique']);
  });

  it('the migration script and the Prisma schema have the same columns, and User has none', () => {
    const schema = readSource('prisma/schema.prisma');
    const script = readSource('scripts/migrate-fitness-tables.mjs');
    const fields = [...schema.match(/model McpReadToken \{([\s\S]*?)\n\}/)[1].matchAll(/^ {2}(\w+) +(?:String|DateTime)\b/gm)].map((m) => m[1]);
    const columns = [...script.match(/EXISTS "McpReadToken" \(([\s\S]*?)\n {2}\)`/)[1].matchAll(/^ {4}"(\w+)"/gm)].map((m) => m[1]);
    assert.deepEqual(columns, fields);
    assert.equal(fields.length, 5);
    assert.match(script, /UNIQUE INDEX IF NOT EXISTS "McpReadToken_tokenHash_key"/);
    assert.doesNotMatch(script, /ALTER TABLE "User"/);
  });
});
