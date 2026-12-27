// Audit findings #2/#3: real password reset (6-digit emailed code, honest
// when email is unconfigured, enumeration-safe), account deletion cascade,
// and legal URLs — through the real services and routes against a fake DB.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import * as nodeCrypto from 'node:crypto';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const analytics = await loadApp('packages/core/src/algorithms/analytics-events.ts');

class NextResponse extends Response {
  static json(data, init) { return new NextResponse(JSON.stringify(data), init); }
}

// Every user-owned Prisma delegate the deletion cascade must clear.
const TABLES = [
  'account', 'session', 'fitnessProfile', 'workoutSession', 'personalRecord',
  'foodLogEntry', 'nutritionAdjustment', 'weightEntry', 'progressPhoto',
  'avatar', 'dailyActivity', 'pushToken', 'transformationChallenge',
  'coachMemory', 'coachChatMessage', 'aiQuotaCounter', 'aiUsageLog',
  'apiToken', 'mcpReadToken', 'notificationPreferences', 'feedback', 'activityLog',
];

let users, tokens, tables, captured, deletedBlobs, emails, signedInAs;
let resendOk, blobDeleteFails, capturedBeforeUserDelete;

const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object' && 'not' in v) return row[k] !== v.not;
  if (v && typeof v === 'object' && 'gt' in v) return row[k] > v.gt;
  return row[k] === v;
});
const deleteManyFrom = (get, set) => async ({ where } = {}) => {
  const rows = get();
  const kept = rows.filter((r) => !matches(r, where));
  set(kept);
  return { count: rows.length - kept.length };
};

const prisma = {
  user: {
    findUnique: async ({ where }) => Object.values(users).find(
      (u) => (where.id && u.id === where.id) || (where.email && u.email === where.email),
    ) ?? null,
    update: async ({ where, data }) => Object.assign(users[where.id], data),
    delete: async ({ where }) => {
      capturedBeforeUserDelete = captured.length;
      const user = users[where.id];
      delete users[where.id];
      return user;
    },
  },
  passwordResetToken: {
    count: async ({ where }) => tokens.filter((t) => matches(t, where)).length,
    create: async ({ data }) => {
      const row = { id: `t${tokens.length + 1}`, usedAt: null, attempts: 0, ...data };
      tokens.push(row);
      return row;
    },
    findFirst: async ({ where }) => [...tokens].reverse().find((t) => matches(t, where)) ?? null,
    updateMany: deleteManyFrom(() => [], () => {}), // replaced below (update, not delete)
    deleteMany: async ({ where }) => {
      const kept = tokens.filter((t) => !matches(t, where));
      const count = tokens.length - kept.length;
      tokens = kept;
      return { count };
    },
  },
  avatar: {
    findUnique: async ({ where }) => tables.avatar.find((r) => r.userId === where.userId) ?? null,
  },
  progressPhoto: {
    findMany: async ({ where }) => tables.progressPhoto.filter((r) => matches(r, where)),
  },
  feedback: {
    findMany: async ({ where }) => tables.feedback.filter((r) => matches(r, where)),
  },
  verificationToken: {},
  $transaction: async (ops) => Promise.all(ops),
};
prisma.passwordResetToken.updateMany = async ({ where, data }) => {
  let count = 0;
  for (const t of tokens) if (matches(t, where)) { Object.assign(t, data); count++; }
  return { count };
};
for (const table of TABLES) {
  prisma[table] = {
    ...(prisma[table] ?? {}),
    deleteMany: async ({ where } = {}) => {
      const kept = tables[table].filter((r) => !matches(r, where));
      const count = tables[table].length - kept.length;
      tables[table] = kept;
      return { count };
    },
  };
}
prisma.verificationToken.deleteMany = async ({ where }) => {
  const kept = tables.verificationToken.filter((r) => !matches(r, where));
  const count = tables.verificationToken.length - kept.length;
  tables.verificationToken = kept;
  return { count };
};

const resetService = await loadApp('src/lib/services/password-reset-service.ts', {
  'node:crypto': nodeCrypto,
  bcryptjs: { default: { hash: async (pw, cost) => `bcrypt:${cost}:${pw}` } },
  '@/lib/prisma': { prisma },
});
const deletionService = await loadApp('src/lib/services/account-deletion-service.ts', {
  '@vercel/blob': {
    del: async (pathname) => {
      if (blobDeleteFails) throw new Error('blob gone');
      deletedBlobs.push(pathname);
    },
  },
  '@/lib/prisma': { prisma },
  '@/lib/services/analytics-server': {
    captureServerEvent: async (userId, event, props) => { captured.push({ userId, event, props }); },
  },
});
const forgotRoute = await loadApp('src/app/api/auth/forgot-password/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@/lib/services/password-reset-service': resetService,
});
const resetRoute = await loadApp('src/app/api/auth/reset-password/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@/lib/services/password-reset-service': resetService,
});
const accountRoute = await loadApp('src/app/api/account/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@fittrack/core': analytics,
  '@/lib/api-auth': {
    getAuthUserId: async () => signedInAs ?? NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  },
  '@/lib/services/account-deletion-service': deletionService,
});

const post = (route, path, body, headers = {}) => route.POST(new Request(`http://x${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
}));
const forgot = (email) => post(forgotRoute, '/api/auth/forgot-password', { email });
const reset = (email, code, newPassword = 'new-password-1') =>
  post(resetRoute, '/api/auth/reset-password', { email, code, newPassword });
const deleteAccountReq = (headers = {}) => accountRoute.DELETE(
  new Request('http://x/api/account', { method: 'DELETE', headers }),
);
const codeFromLastEmail = () => emails.at(-1).body.text.match(/\b(\d{6})\b/)[1];
const configureEmail = () => { process.env.RESEND_API_KEY = 'test-key'; };

function seedAllTables(userId, email) {
  for (const table of TABLES) {
    tables[table].push({
      userId,
      blobPathname: `${table}/${userId}/photo.jpg`,
      screenshotPath: table === 'feedback' ? `feedback/${userId}/shot.png` : undefined,
    });
  }
  tables.verificationToken.push({ identifier: email, token: `vt-${userId}` });
  tokens.push({
    id: `seed-${userId}`, userId, tokenHash: 'x', expiresAt: new Date(Date.now() + 1000),
    usedAt: null, attempts: 0, createdAt: new Date(),
  });
}

beforeEach(() => {
  users = {
    u1: { id: 'u1', email: 'cred@example.com', name: 'Cred', hashedPassword: 'old-hash' },
    u2: { id: 'u2', email: 'social@example.com', name: 'Social', hashedPassword: null },
  };
  tokens = [];
  tables = Object.fromEntries([...TABLES, 'verificationToken'].map((t) => [t, []]));
  captured = []; deletedBlobs = []; emails = [];
  signedInAs = 'u1';
  resendOk = true; blobDeleteFails = false; capturedBeforeUserDelete = null;
  delete process.env.RESEND_API_KEY;
  delete process.env.RESEND_FROM;
  globalThis.fetch = async (url, opts) => {
    emails.push({ url, opts, body: JSON.parse(opts.body) });
    return { ok: resendOk, status: resendOk ? 200 : 500 };
  };
});

describe(`password reset: unconfigured honesty [${TARGET}]`, () => {
  it('says reset is unavailable, sends nothing, stores no token', async () => {
    const res = await forgot('cred@example.com');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.configured, false);
    assert.match(body.message, /isn't available yet/);
    assert.doesNotMatch(body.message, /has been sent|check your inbox/i);
    assert.equal(emails.length, 0);
    assert.equal(tokens.length, 0);
  });

  it('unconfigured answer is identical for unknown emails', async () => {
    const a = await (await forgot('cred@example.com')).json();
    const b = await (await forgot('nobody@example.com')).json();
    assert.deepEqual(a, b);
  });

  it('config check is purely the RESEND_API_KEY env var', () => {
    assert.equal(resetService.isPasswordResetConfigured({}), false);
    assert.equal(resetService.isPasswordResetConfigured({ RESEND_API_KEY: '  ' }), false);
    assert.equal(resetService.isPasswordResetConfigured({ RESEND_API_KEY: 're_x' }), true);
  });
});

describe(`password reset: issuing codes [${TARGET}]`, () => {
  beforeEach(configureEmail);

  it('emails a 6-digit code and stores only its hash, expiring in 1 hour', async () => {
    const res = await forgot('cred@example.com');
    const body = await res.json();
    assert.deepEqual([res.status, body.configured, body.delivery], [200, true, 'email_code']);
    assert.equal(emails.length, 1);
    assert.equal(emails[0].url, 'https://api.resend.com/emails');
    assert.equal(emails[0].opts.headers.Authorization, 'Bearer test-key');
    assert.deepEqual(emails[0].body.to, ['cred@example.com']);
    assert.match(emails[0].body.from, /myfittrack\.pro/);
    const code = codeFromLastEmail();
    assert.equal(tokens.length, 1);
    assert.notEqual(tokens[0].tokenHash, code);
    assert.equal(tokens[0].tokenHash, resetService.hashResetCode('u1', code));
    assert.equal(tokens[0].expiresAt - tokens[0].createdAt, 60 * 60 * 1000);
    assert.equal(tokens[0].usedAt, null);
  });

  it('RESEND_FROM overrides the sender', async () => {
    process.env.RESEND_FROM = 'FitTrack <hello@myfittrack.pro>';
    await forgot('cred@example.com');
    assert.equal(emails[0].body.from, 'FitTrack <hello@myfittrack.pro>');
  });

  it('enumeration-safe: existing, unknown and social-only get identical answers', async () => {
    const bodies = [];
    for (const email of ['cred@example.com', 'nobody@example.com', 'social@example.com']) {
      const res = await forgot(email);
      bodies.push([res.status, await res.json()]);
    }
    assert.deepEqual(bodies[0], bodies[1]);
    assert.deepEqual(bodies[0], bodies[2]);
    // Only the credential account was emailed / issued a token.
    assert.equal(emails.length, 1);
    assert.deepEqual(tokens.map((t) => t.userId), ['u1']);
  });

  it('caps codes at 3 per account per hour, still answering generically', async () => {
    let last;
    for (let i = 0; i < 4; i++) last = await (await forgot('cred@example.com')).json();
    assert.equal(emails.length, 3);
    assert.equal(last.configured, true);
    assert.match(last.message, /If an account/);
  });

  it('a Resend failure still answers generically (no existence leak)', async () => {
    resendOk = false;
    const a = await (await forgot('cred@example.com')).json();
    resendOk = true;
    const b = await (await forgot('nobody@example.com')).json();
    assert.deepEqual(a, b);
  });

  it('per-IP throttle kicks in for bursts', async () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    let outcome;
    for (let i = 0; i < 11; i++) {
      outcome = await resetService.requestPasswordReset('nobody@example.com', { ip });
    }
    assert.equal(outcome, 'rate_limited');
  });

  it('typed mixed-case still finds a lowercase-stored account, mails stored address', async () => {
    // Registration stored the email as typed and sign-in is case-sensitive
    // (finding #11, separate fix); reset at least tolerates typing the
    // address in a different case than the common lowercase-stored form,
    // matching social sign-in's fallback.
    await forgot('Cred@Example.COM');
    assert.deepEqual(emails[0].body.to, ['cred@example.com']);
    const res = await reset('Cred@Example.COM', codeFromLastEmail());
    assert.equal(res.status, 200);
  });
});

describe(`password reset: redeeming codes [${TARGET}]`, () => {
  beforeEach(configureEmail);

  it('happy path: password rehashed (bcrypt 12), code consumed, sessions dropped', async () => {
    tables.session.push({ userId: 'u1' }, { userId: 'u2' });
    await forgot('cred@example.com');
    const code = codeFromLastEmail();
    const res = await reset('cred@example.com', code, 'brand-new-password');
    assert.equal(res.status, 200);
    assert.equal(users.u1.hashedPassword, 'bcrypt:12:brand-new-password');
    assert.ok(tokens[0].usedAt instanceof Date);
    assert.deepEqual(tables.session.map((r) => r.userId), ['u2']);
  });

  it('single-use: the same code cannot reset twice', async () => {
    await forgot('cred@example.com');
    const code = codeFromLastEmail();
    assert.equal((await reset('cred@example.com', code)).status, 200);
    assert.equal((await reset('cred@example.com', code, 'another-password')).status, 400);
    assert.equal(users.u1.hashedPassword, 'bcrypt:12:new-password-1');
  });

  it('requesting a new code invalidates the previous one', async () => {
    await forgot('cred@example.com');
    const first = codeFromLastEmail();
    await forgot('cred@example.com');
    const second = codeFromLastEmail();
    assert.equal(tokens.filter((t) => !t.usedAt).length, 1);
    if (first !== second) {
      assert.equal((await reset('cred@example.com', first)).status, 400);
    }
    assert.equal((await reset('cred@example.com', second)).status, 200);
  });

  it('wrong guesses count, and 5 lock the code even for the right code', async () => {
    await forgot('cred@example.com');
    const code = codeFromLastEmail();
    const wrong = code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 4; i++) assert.equal((await reset('cred@example.com', wrong)).status, 400);
    assert.equal(tokens[0].attempts, 4);
    assert.equal(tokens[0].usedAt, null);
    assert.equal((await reset('cred@example.com', wrong)).status, 400);
    assert.ok(tokens[0].usedAt instanceof Date);
    assert.equal((await reset('cred@example.com', code)).status, 400);
    assert.equal(users.u1.hashedPassword, 'old-hash');
  });

  it('expired codes fail; codes inside the hour work', async () => {
    const t0 = new Date('2026-12-27T00:00:00Z');
    await resetService.requestPasswordReset('cred@example.com', { now: t0 });
    const code = codeFromLastEmail();
    const late = await resetService.resetPassword(
      'cred@example.com', code, 'new-password-1', { now: new Date(t0.getTime() + 61 * 60 * 1000) },
    );
    assert.equal(late.ok, false);

    await resetService.requestPasswordReset('cred@example.com', { now: t0 });
    const code2 = codeFromLastEmail();
    const inTime = await resetService.resetPassword(
      'cred@example.com', code2, 'new-password-1', { now: new Date(t0.getTime() + 59 * 60 * 1000) },
    );
    assert.equal(inTime.ok, true);
  });

  it('one generic error for unknown, social-only, wrong and malformed codes', async () => {
    await forgot('cred@example.com');
    const bodies = [];
    for (const [email, code] of [
      ['nobody@example.com', '123456'],
      ['social@example.com', '123456'],
      ['cred@example.com', '999999' === codeFromLastEmail() ? '999998' : '999999'],
      ['cred@example.com', 'abcdef'],
    ]) {
      const res = await reset(email, code);
      bodies.push([res.status, await res.json()]);
    }
    for (const body of bodies) assert.deepEqual(body, bodies[0]);
    assert.match(bodies[0][1].error, /invalid or has expired/);
  });

  it('short new password is rejected without consuming the code', async () => {
    await forgot('cred@example.com');
    const code = codeFromLastEmail();
    const res = await reset('cred@example.com', code, 'short');
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /at least 8/);
    assert.equal(tokens[0].usedAt, null);
    assert.equal((await reset('cred@example.com', code)).status, 200);
  });
});

describe(`account deletion [${TARGET}]`, () => {
  it('requires auth', async () => {
    signedInAs = null;
    assert.equal((await deleteAccountReq()).status, 401);
    assert.ok(users.u1);
  });

  it('cascades every user-owned table and blob, leaving other users intact', async () => {
    seedAllTables('u1', 'cred@example.com');
    seedAllTables('u2', 'social@example.com');
    const res = await deleteAccountReq();
    assert.equal(res.status, 200);
    assert.equal(users.u1, undefined);
    assert.ok(users.u2);
    for (const table of TABLES) {
      assert.deepEqual(tables[table].map((r) => r.userId), ['u2'], table);
    }
    assert.deepEqual(tables.verificationToken.map((r) => r.identifier), ['social@example.com']);
    assert.deepEqual(tokens.map((t) => t.userId), ['u2']);
    assert.deepEqual(deletedBlobs.sort(), [
      'avatar/u1/photo.jpg',
      'feedback/u1/shot.png',
      'progressPhoto/u1/photo.jpg',
    ]);
  });

  it('fires property-free account_deleted before the user row goes', async () => {
    seedAllTables('u1', 'cred@example.com');
    await deleteAccountReq();
    assert.deepEqual(captured, [{ userId: 'u1', event: 'account_deleted', props: {} }]);
    assert.equal(capturedBeforeUserDelete, 1);
  });

  it('respects the analytics opt-out header', async () => {
    const res = await deleteAccountReq({ 'x-analytics-opt-out': '1' });
    assert.equal(res.status, 200);
    assert.equal(captured.length, 0);
    assert.equal(users.u1, undefined);
  });

  it('a blob failure does not strand the account', async () => {
    seedAllTables('u1', 'cred@example.com');
    blobDeleteFails = true;
    const res = await deleteAccountReq();
    assert.equal(res.status, 200);
    assert.equal(users.u1, undefined);
  });

  it('unknown account: 404 and no analytics event', async () => {
    signedInAs = 'ghost';
    assert.equal((await deleteAccountReq()).status, 404);
    assert.equal(captured.length, 0);
  });

  it('cascade list covers every schema model that has a userId', () => {
    const schema = readSource('prisma/schema.prisma');
    const service = readSource('src/lib/services/account-deletion-service.ts');
    const models = [...schema.matchAll(/^model (\w+) \{([^}]*)\}/gm)]
      .filter(([, , body]) => /^\s+userId\s/m.test(body))
      .map(([, name]) => name[0].toLowerCase() + name.slice(1));
    assert.ok(models.length >= 20, models.join(','));
    for (const delegate of models) {
      assert.match(service, new RegExp(`prisma\\.${delegate}\\.deleteMany`), delegate);
    }
    assert.match(service, /prisma\.verificationToken\.deleteMany\(\{ where: \{ identifier: user\.email \} \}\)/);
    assert.match(service, /prisma\.user\.delete/);
  });

  it('account_deleted allowlist drops identity and health values', () => {
    assert.deepEqual(
      analytics.sanitizeAnalyticsProps('account_deleted', { email: 'a@b.c', weight: 200 }),
      {},
    );
    assert.match(readSource('docs/analytics.md'), /\| `account_deleted` \(server\) \| none \|/);
  });
});

describe(`legal URLs + wiring [${TARGET}]`, () => {
  it('no placeholder domain anywhere in the mobile app', () => {
    for (const file of [
      'fittrack-mobile/src/screens/LoginScreen.tsx',
      'fittrack-mobile/src/screens/SettingsScreen.tsx',
      'fittrack-mobile/src/services/api.ts',
    ]) {
      assert.doesNotMatch(readSource(file), /your-app\.vercel\.app/, file);
    }
  });

  it('login legal text is tappable and points at myfittrack.pro', () => {
    const login = readSource('fittrack-mobile/src/screens/LoginScreen.tsx');
    assert.match(login, /PRIVACY_URL = 'https:\/\/myfittrack\.pro\/privacy'/);
    assert.match(login, /TERMS_URL = 'https:\/\/myfittrack\.pro\/terms'/);
    assert.match(login, /onPress=\{\(\) => Linking\.openURL\(TERMS_URL\)\}/);
    assert.match(login, /onPress=\{\(\) => Linking\.openURL\(PRIVACY_URL\)\}/);
  });

  it('settings legal rows point at myfittrack.pro', () => {
    const settings = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
    assert.match(settings, /Linking\.openURL\('https:\/\/myfittrack\.pro\/privacy'\)/);
    assert.match(settings, /Linking\.openURL\('https:\/\/myfittrack\.pro\/terms'\)/);
  });

  it('forgot password is in-app (no web bounce) with honest unavailable copy', () => {
    const login = readSource('fittrack-mobile/src/screens/LoginScreen.tsx');
    assert.doesNotMatch(login, /openURL\(`\$\{API_BASE\}\/login`\)/);
    assert.match(login, /requestPasswordReset/);
    assert.match(login, /Password reset isn't available yet/);
    assert.match(login, /nothing has been sent/);
    assert.match(login, /6-DIGIT CODE/);
    const api = readSource('fittrack-mobile/src/services/api.ts');
    assert.match(api, /\/api\/auth\/forgot-password/);
    assert.match(api, /\/api\/auth\/reset-password/);
    assert.match(api, /method: 'DELETE'/);
    assert.match(api, /\/api\/account/);
  });

  it('settings has type-to-confirm delete with irreversible warning + sign-out', () => {
    const settings = readSource('fittrack-mobile/src/screens/SettingsScreen.tsx');
    assert.match(settings, /Delete account/);
    assert.match(settings, /Type DELETE to confirm/);
    assert.match(settings, /cannot be undone/);
    assert.match(settings, /api\.deleteAccount\(await analyticsHeaders\(\)\)/);
    assert.match(settings, /await logout\(\)/);
  });

  it('web login has the code flow and honest unavailable copy', () => {
    const page = readSource('src/app/login/page.tsx');
    assert.match(page, /\/api\/auth\/reset-password/);
    assert.match(page, /Password reset isn&apos;t available yet/);
    assert.doesNotMatch(page, /reset link has been sent/i);
  });

  it('legal pages describe in-app deletion; routes are public, account is not', () => {
    assert.match(readSource('public/privacy-policy.html'), /Profile &rarr; Delete account/);
    assert.match(readSource('public/terms-of-service.html'), /Profile &rarr; Delete account/);
    const proxy = readSource('src/proxy.ts');
    assert.match(proxy, /'\/privacy'/);
    assert.match(proxy, /'\/terms'/);
    assert.match(proxy, /'\/api\/auth'/);
    assert.doesNotMatch(proxy, /'\/api\/account'/);
  });

  it('schema, migration, env example and docs carry the setup', () => {
    assert.match(readSource('prisma/schema.prisma'), /model PasswordResetToken \{/);
    assert.match(
      readSource('scripts/migrate-fitness-tables.mjs'),
      /CREATE TABLE IF NOT EXISTS "PasswordResetToken"/,
    );
    assert.match(readSource('.env.example'), /RESEND_API_KEY/);
    assert.match(readSource('.env.example'), /RESEND_FROM/);
    const docs = readSource('docs/account-lifecycle.md');
    assert.match(docs, /RESEND_API_KEY/);
    assert.match(docs, /before.*deploying the server change/s);
    assert.match(docs, /myfittrack\.pro\/privacy/);
  });
});
