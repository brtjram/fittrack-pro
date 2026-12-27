// Tester feedback + micro-surveys (item 30): validation, rate limit, auth,
// admin read, screenshot blob, survey trigger/once-only/opt-out, shake
// detector, analytics payloads — through the real core, route and services.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const core = await loadApp('packages/core/src/algorithms/feedback.ts');
const analytics = await loadApp('packages/core/src/algorithms/analytics-events.ts');
const coreMock = { ...core, ...analytics };

class NextResponse extends Response {
  static json(data, init) { return new NextResponse(JSON.stringify(data), init); }
}

let rows, counters, users, signedInAs, blobs, captured, deletedBlobs;
const prisma = {
  feedback: {
    create: async ({ data }) => {
      const row = { id: `f${rows.length + 1}`, createdAt: new Date(), ...data };
      rows.push(row);
      return { id: row.id, createdAt: row.createdAt };
    },
    findMany: async ({ take }) => [...rows].reverse().slice(0, take)
      .map((r) => ({ ...r, user: users[r.userId] })),
    findUnique: async ({ where }) => rows.find((r) => r.id === where.id) ?? null,
  },
  aiQuotaCounter: {
    upsert: async ({ where, create }) => {
      const key = `${where.userId_feature_bucket.userId}|${where.userId_feature_bucket.feature}|${where.userId_feature_bucket.bucket}`;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      return { count: counters.get(key) };
    },
  },
  user: { findUnique: async ({ where }) => users[where.id] ?? null },
};

process.env.FEEDBACK_ADMIN_EMAILS = 'admin@example.com';
const service = await loadApp('src/lib/services/feedback-service.ts', {
  '@/lib/prisma': { prisma },
  '@fittrack/core': coreMock,
});
const route = await loadApp('src/app/api/feedback/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@vercel/blob': {
    put: async (pathname, buffer, opts) => { blobs.push({ pathname, size: buffer.length, opts }); return { pathname }; },
    del: async (pathname) => { deletedBlobs.push(pathname); },
    get: async (pathname) => ({
      statusCode: 200, stream: 'PNGDATA', blob: { contentType: 'image/png', pathname },
    }),
  },
  '@fittrack/core': coreMock,
  '@/lib/api-auth': {
    getAuthUserId: async () => signedInAs ?? NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  },
  '@/lib/prisma': { prisma },
  '@/lib/services/feedback-service': service,
  '@/lib/services/analytics-server': {
    captureServerEvent: async (userId, event, props) => { captured.push({ userId, event, props }); },
  },
});
const shotRoute = await loadApp('src/app/api/feedback/[id]/screenshot/route.ts', {
  'next/server': { NextResponse },
  '@/lib/api-auth': {
    getAuthUserId: async () => signedInAs ?? NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  },
  '@/lib/prisma': { prisma },
  '@/lib/services/feedback-service': service,
});

const post = (body, headers = {}) => route.POST(new Request('http://x/api/feedback', {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
}));
const valid = { category: 'bug', message: 'Coach pill overlaps the tab bar', source: 'shake', screen: 'Today', platform: 'ios', appVersion: '1.0.0', buildNumber: '41' };

beforeEach(() => {
  rows = []; counters = new Map(); blobs = []; captured = []; deletedBlobs = [];
  users = {
    u: { id: 'u', email: 'tester@example.com', name: 'Tester' },
    admin: { id: 'admin', email: 'Admin@Example.com', name: 'Admin' },
  };
  signedInAs = 'u';
});

describe(`feedback: validation [${TARGET}]`, () => {
  it('accepts a normal submission and drops unknown/health fields', () => {
    const v = core.validateFeedbackInput({ ...valid, weightLbs: 261, email: 'x@y.z' });
    assert.equal(v.ok, true);
    assert.equal(v.value.weightLbs, undefined);
    assert.equal(v.value.email, undefined);
    assert.equal(v.value.screen, 'Today');
  });

  it('rejects bad category, empty and overlong messages', () => {
    assert.equal(core.validateFeedbackInput({ category: 'rant', message: 'hi' }).ok, false);
    assert.equal(core.validateFeedbackInput({ category: 'bug', message: '  ' }).ok, false);
    assert.equal(core.validateFeedbackInput({ category: 'bug', message: 'x'.repeat(2001) }).ok, false);
    assert.equal(core.validateFeedbackInput(null).ok, false);
  });

  it('sanitizes context: sentence-like screen/version dropped, source defaults', () => {
    const v = core.validateFeedbackInput({
      category: 'idea', message: 'hi', source: 'telepathy',
      screen: 'my weight is 261', appVersion: 'hello world', platform: 'windows',
    });
    assert.equal(v.ok, true);
    assert.deepEqual(
      [v.value.source, v.value.screen, v.value.appVersion, v.value.platform],
      ['profile', undefined, undefined, undefined],
    );
  });

  it('screenshot must be jpeg/png within the size cap', () => {
    const gif = core.validateFeedbackInput({ ...valid, screenshot: { image: 'AAAA', mediaType: 'image/gif' } });
    assert.equal(gif.ok, false);
    const big = core.validateFeedbackInput({
      ...valid, screenshot: { image: 'A'.repeat(2_000_001), mediaType: 'image/png' },
    });
    assert.deepEqual([big.ok, big.status], [false, 413]);
  });
});

describe(`feedback: server [${TARGET}]`, () => {
  it('requires auth', async () => {
    signedInAs = null;
    assert.equal((await post(valid)).status, 401);
    assert.equal(rows.length, 0);
  });

  it('saves feedback with context and fires category-only analytics', async () => {
    const res = await post(valid);
    assert.equal(res.status, 201);
    assert.equal(rows.length, 1);
    assert.deepEqual(
      [rows[0].userId, rows[0].category, rows[0].source, rows[0].screen, rows[0].buildNumber, rows[0].screenshotPath],
      ['u', 'bug', 'shake', 'Today', '41', null],
    );
    assert.deepEqual(captured, [{
      userId: 'u', event: 'feedback_submitted',
      props: { category: 'bug', source: 'shake', has_screenshot: false },
    }]);
  });

  it('respects the analytics opt-out header', async () => {
    await post(valid, { 'x-analytics-opt-out': '1' });
    assert.equal(rows.length, 1);
    assert.equal(captured.length, 0);
  });

  it('uploads the screenshot to a private blob and stores only its path', async () => {
    const res = await post({ ...valid, screenshot: { image: Buffer.from('png').toString('base64'), mediaType: 'image/png' } });
    assert.equal(res.status, 201);
    assert.equal(blobs.length, 1);
    assert.match(blobs[0].pathname, /^feedback\/u\/.+\.png$/);
    assert.equal(blobs[0].opts.access, 'private');
    assert.equal(rows[0].screenshotPath, blobs[0].pathname);
    assert.equal(captured[0].props.has_screenshot, true);
  });

  it('rate-limits: 5/minute then 429, attempts counted', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await post(valid)).status, 201);
    assert.equal((await post(valid)).status, 429);
    assert.equal(rows.length, 5);
  });

  it('daily limit is 20 even across minutes', async () => {
    // Pre-fill today's bucket to the cap via the real service counter shape.
    const { day } = core.feedbackBuckets(new Date());
    counters.set(`u|feedback|${day}`, 20);
    assert.equal((await post(valid)).status, 429);
  });

  it('admin list: forbidden for testers, newest first for admin', async () => {
    await post(valid);
    await post({ ...valid, message: 'second' });
    const asTester = await route.GET(new Request('http://x/api/feedback'));
    assert.equal(asTester.status, 403);
    signedInAs = 'admin';
    const res = await route.GET(new Request('http://x/api/feedback?limit=1'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.feedback.length, 1);
    assert.equal(body.feedback[0].message, 'second');
    assert.equal(body.feedback[0].user.email, 'tester@example.com');
    assert.equal(body.feedback[0].screenshotUrl, null);
  });

  it('screenshot route is admin-only and 404s without a screenshot', async () => {
    await post({ ...valid, screenshot: { image: Buffer.from('png').toString('base64'), mediaType: 'image/png' } });
    const id = rows[0].id;
    assert.equal((await shotRoute.GET(new Request('http://x'), { params: Promise.resolve({ id }) })).status, 403);
    signedInAs = 'admin';
    const ok = await shotRoute.GET(new Request('http://x'), { params: Promise.resolve({ id }) });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');
    assert.equal((await shotRoute.GET(new Request('http://x'), { params: Promise.resolve({ id: 'nope' }) })).status, 404);
  });

  it('admin check is env-driven and case-insensitive', () => {
    assert.equal(service.isFeedbackAdminEmail('ADMIN@example.com'), true);
    assert.equal(service.isFeedbackAdminEmail('tester@example.com'), false);
    assert.equal(service.isFeedbackAdminEmail(null), false);
  });
});

describe(`surveys [${TARGET}]`, () => {
  const survey = core.SURVEYS[0];
  const ctx = { signedIn: true, analyticsOptedOut: false, screen: 'Today' };
  const fresh = { done: {}, appOpens: 0, coachOpened: false };

  it('first survey is coach discoverability, yes/no', () => {
    assert.equal(survey.id, 'coach_discoverability');
    assert.match(survey.question, /find the AI coach/i);
    assert.deepEqual([...survey.answers], ['yes', 'no']);
  });

  it('trigger: after first coach open or 2nd app open, not before', () => {
    assert.equal(core.shouldShowSurvey(survey, fresh, ctx), false);
    assert.equal(core.shouldShowSurvey(survey, { ...fresh, appOpens: 1 }, ctx), false);
    assert.equal(core.shouldShowSurvey(survey, { ...fresh, appOpens: 2 }, ctx), true);
    assert.equal(core.shouldShowSurvey(survey, { ...fresh, appOpens: 1, coachOpened: true }, ctx), true);
  });

  it('once only: answered or dismissed never shows again', () => {
    const due = { ...fresh, appOpens: 5 };
    assert.equal(core.shouldShowSurvey(survey, { ...due, done: { coach_discoverability: 'answered' } }, ctx), false);
    assert.equal(core.shouldShowSurvey(survey, { ...due, done: { coach_discoverability: 'dismissed' } }, ctx), false);
  });

  it('never when opted out, signed out, or in workout/logging/coach flows', () => {
    const due = { ...fresh, appOpens: 5, coachOpened: true };
    assert.equal(core.shouldShowSurvey(survey, due, { ...ctx, analyticsOptedOut: true }), false);
    assert.equal(core.shouldShowSurvey(survey, due, { ...ctx, signedIn: false }), false);
    for (const screen of ['WorkoutSession', 'LogFoodMain', 'AIFoodReview', 'Coach', 'Feedback']) {
      assert.equal(core.shouldShowSurvey(survey, due, { ...ctx, screen }), false, screen);
    }
    assert.equal(core.nextSurvey(due, ctx)?.id, 'coach_discoverability');
  });
});

describe(`shake [${TARGET}]`, () => {
  const hard = (at) => ({ x: 2.6, y: 0, z: 0, at });
  const soft = (at) => ({ x: 0.2, y: 0.1, z: 0.95, at }); // ~1g, walking/resting

  it('three hard peaks inside the window trigger exactly once', () => {
    let peaks = []; let triggered = 0;
    for (const at of [0, 200, 400]) {
      const r = core.detectShake(hard(at), peaks, -60_000);
      peaks = r.peaks; if (r.triggered) triggered++;
    }
    assert.equal(triggered, 1);
    assert.deepEqual(peaks, []);
  });

  it('walking/resting samples never trigger; slow peaks expire', () => {
    let peaks = [];
    for (let at = 0; at < 5000; at += 100) {
      const r = core.detectShake(soft(at), peaks, -60_000);
      assert.equal(r.triggered, false); peaks = r.peaks;
    }
    peaks = [];
    for (const at of [0, 2000, 4000]) { // one peak every 2s is not a shake
      const r = core.detectShake(hard(at), peaks, -60_000);
      assert.equal(r.triggered, false); peaks = r.peaks;
    }
  });

  it('cooldown suppresses retriggering; blocked screens listed', () => {
    let peaks = [];
    for (const at of [10_000, 10_200, 10_400]) {
      const r = core.detectShake(hard(at), peaks, 0); // triggered at t=0
      assert.equal(r.triggered, false); peaks = r.peaks;
    }
    assert.equal(core.shakeBlockedOnScreen('WorkoutSession'), true);
    assert.equal(core.shakeBlockedOnScreen('LogFoodMain'), true);
    assert.equal(core.shakeBlockedOnScreen('Today'), false);
  });
});

describe(`feedback analytics + wiring [${TARGET}]`, () => {
  it('allowlist: category/source/answer only, message text dropped', () => {
    assert.deepEqual(
      analytics.sanitizeAnalyticsProps('feedback_submitted', {
        category: 'bug', source: 'shake', has_screenshot: true, message: 'secret', weight: 261,
      }),
      { category: 'bug', source: 'shake', has_screenshot: true },
    );
    assert.deepEqual(
      analytics.sanitizeAnalyticsProps('survey_answered', {
        survey_id: 'coach_discoverability', answer: 'no', comment: 'could not find it',
      }),
      { survey_id: 'coach_discoverability', answer: 'no' },
    );
    assert.deepEqual(
      analytics.sanitizeAnalyticsProps('survey_shown', { survey_id: 'coach_discoverability' }),
      { survey_id: 'coach_discoverability' },
    );
    assert.equal(analytics.sanitizeAnalyticsProps('survey_answered', { survey_id: 'other', answer: 'maybe' })?.answer, undefined);
  });

  it('app wiring: Profile entry, shake toggle, Feedback route, survey card', () => {
    const settings = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
    assert.match(settings, /Send feedback/);
    assert.match(settings, /Shake to send feedback/);
    const nav = readSource('fittrack-mobile/src/navigation/AppNavigator.tsx');
    assert.match(nav, /name="Feedback"/);
    const app = readSource('fittrack-mobile/App.tsx');
    assert.match(app, /FeedbackPrompts/);
    const prompts = readSource('fittrack-mobile/src/components/FeedbackPrompts.tsx');
    assert.match(prompts, /survey_shown/);
    assert.match(prompts, /survey_answered/);
    assert.match(prompts, /Accelerometer/);
    const pkg = JSON.parse(readSource('fittrack-mobile/package.json'));
    assert.match(pkg.dependencies['expo-sensors'], /14\./);
  });

  it('migration + schema + docs carry the Feedback table', () => {
    assert.match(readSource('prisma/schema.prisma'), /model Feedback \{/);
    assert.match(readSource('scripts/migrate-fitness-tables.mjs'), /CREATE TABLE IF NOT EXISTS "Feedback"/);
    assert.match(readSource('docs/feedback.md'), /FEEDBACK_ADMIN_EMAILS/);
    assert.match(readSource('docs/analytics.md'), /feedback_submitted/);
    assert.match(readSource('public/privacy-policy.html'), /Feedback and surveys/);
  });
});
