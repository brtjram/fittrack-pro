// Native Apple / Google sign-in (queue item 24 phase 1): provider tokens are
// verified (signature, issuer, audience, expiry), accounts link by verified
// email or provider subject and never duplicate, and the route maps failures
// to honest statuses. Runs the real social-signin module and route against a
// fake DB and a fake `jose` that does real RS256 verification with a test
// keypair — a token the real provider rules would reject is rejected here.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64url = (buf) => Buffer.from(buf).toString('base64url');

function signToken(payload, { key = privateKey } = {}) {
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-key', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600, ...payload }));
  const signature = cryptoSign('sha256', Buffer.from(`${header}.${body}`), key);
  return `${header}.${body}.${b64url(signature)}`;
}

// Faithful-enough jose: RS256 signature + iss/aud/exp claim checks, throwing
// on any mismatch exactly where the real jwtVerify would.
const fakeJose = {
  createRemoteJWKSet: () => async () => publicKey,
  jwtVerify: async (token, keys, { issuer, audience } = {}) => {
    const [header, body, signature] = String(token).split('.');
    if (!header || !body || !signature) throw new Error('malformed');
    const key = typeof keys === 'function' ? await keys() : keys;
    const ok = cryptoVerify('sha256', Buffer.from(`${header}.${body}`), key, Buffer.from(signature, 'base64url'));
    if (!ok) throw new Error('signature verification failed');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    const issuers = Array.isArray(issuer) ? issuer : [issuer];
    if (issuer && !issuers.includes(payload.iss)) throw new Error('unexpected iss');
    const audiences = Array.isArray(audience) ? audience : [audience];
    if (audience && !audiences.includes(payload.aud)) throw new Error('unexpected aud');
    if (payload.exp && payload.exp * 1000 < Date.now()) throw new Error('expired');
    return { payload };
  },
  SignJWT: class {
    constructor(payload) { this.payload = payload; }
    setProtectedHeader() { return this; }
    setSubject(sub) { this.payload.sub = sub; return this; }
    setIssuedAt() { return this; }
    setExpirationTime() { return this; }
    async sign() { return `signed.${this.payload.sub}`; }
  },
};
const testKeys = async () => publicKey;

const social = await loadApp('src/lib/social-signin.ts', { jose: fakeJose });
const {
  verifyAppleIdentityToken, verifyGoogleIdToken, resolveSocialUser,
  googleAudiences, SocialSignInError,
} = social;

const appleToken = (overrides = {}) => signToken({
  iss: 'https://appleid.apple.com', aud: 'com.brtjram.fittrackpro',
  sub: 'apple-sub-1', email: 'relay123@privaterelay.appleid.com',
  email_verified: 'true', is_private_email: 'true', ...overrides,
});
const googleToken = (overrides = {}) => signToken({
  iss: 'https://accounts.google.com', aud: 'ios-client-id',
  sub: 'google-sub-1', email: 'bharath@example.com', email_verified: true,
  name: 'Bharath', picture: 'https://example.com/p.png', ...overrides,
});

function fakeDb(seedUsers = []) {
  const users = seedUsers.map((u) => ({ name: null, image: null, ...u }));
  const accounts = [];
  let seq = 0;
  return {
    users, accounts,
    account: {
      findUnique: async ({ where }) => {
        const { provider, providerAccountId } = where.provider_providerAccountId;
        const account = accounts.find((a) => a.provider === provider && a.providerAccountId === providerAccountId);
        return account ? { ...account, user: users.find((u) => u.id === account.userId) } : null;
      },
      create: async ({ data }) => {
        if (accounts.some((a) => a.provider === data.provider && a.providerAccountId === data.providerAccountId)) {
          throw new Error('unique constraint: account');
        }
        accounts.push({ id: `acc-${++seq}`, ...data });
        return accounts.at(-1);
      },
    },
    user: {
      findUnique: async ({ where }) => users.find((u) => u.email === where.email) ?? null,
      create: async ({ data }) => {
        if (users.some((u) => u.email === data.email)) throw new Error('unique constraint: email');
        const user = { id: `user-${++seq}`, ...data };
        users.push(user);
        return user;
      },
      update: async ({ where, data }) => {
        const user = users.find((u) => u.id === where.id);
        Object.assign(user, data);
        return user;
      },
    },
  };
}

const identity = (overrides = {}) => ({
  provider: 'apple', providerAccountId: 'apple-sub-1',
  email: 'relay123@privaterelay.appleid.com', emailVerified: true,
  isPrivateRelay: true, name: null, image: null, ...overrides,
});

describe(`social sign-in: token verification [${TARGET}]`, () => {
  it('accepts a valid Apple token and parses relay email claims', async () => {
    const id = await verifyAppleIdentityToken(appleToken(), { keys: testKeys });
    assert.equal(id.providerAccountId, 'apple-sub-1');
    assert.equal(id.emailVerified, true);
    assert.equal(id.isPrivateRelay, true);
  });

  it('rejects Apple tokens for another app, issuer, or expired', async () => {
    for (const token of [
      appleToken({ aud: 'com.other.app' }),
      appleToken({ iss: 'https://evil.example.com' }),
      appleToken({ exp: Math.floor(Date.now() / 1000) - 60 }),
      'not-a-token',
    ]) {
      await assert.rejects(verifyAppleIdentityToken(token, { keys: testKeys }),
        (e) => e instanceof SocialSignInError && e.code === 'invalid_token');
    }
  });

  it('rejects an Apple token signed by another key', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await assert.rejects(
      verifyAppleIdentityToken(appleToken(), { keys: async () => other.publicKey }),
      (e) => e.code === 'invalid_token',
    );
  });

  it('accepts a valid Google token for a configured audience', async () => {
    const id = await verifyGoogleIdToken(googleToken(), { keys: testKeys, audiences: ['ios-client-id'] });
    assert.equal(id.email, 'bharath@example.com');
    assert.equal(id.name, 'Bharath');
  });

  it('rejects Google tokens for an unconfigured audience', async () => {
    await assert.rejects(
      verifyGoogleIdToken(googleToken({ aud: 'someone-elses-client' }), { keys: testKeys, audiences: ['ios-client-id'] }),
      (e) => e.code === 'invalid_token',
    );
  });

  it('reports Google as not configured when no client ids are set', async () => {
    await assert.rejects(
      verifyGoogleIdToken(googleToken(), { keys: testKeys, audiences: [] }),
      (e) => e.code === 'provider_not_configured',
    );
    assert.deepEqual(googleAudiences({}), []);
    assert.deepEqual(
      googleAudiences({ GOOGLE_IOS_CLIENT_ID: 'ios', AUTH_GOOGLE_ID: 'web' }),
      ['ios', 'web'],
    );
  });
});

describe(`social sign-in: account resolution [${TARGET}]`, () => {
  it('creates a new user + account on first Apple sign-in, with device name', async () => {
    const db = fakeDb();
    const { user, isNewUser } = await resolveSocialUser(db, identity(), 'Bharath Jayaram');
    assert.equal(isNewUser, true);
    assert.equal(user.name, 'Bharath Jayaram');
    assert.equal(db.users.length, 1);
    assert.equal(db.accounts[0].providerAccountId, 'apple-sub-1');
  });

  it('second Apple sign-in resolves by subject even if email is absent', async () => {
    const db = fakeDb();
    const first = await resolveSocialUser(db, identity(), 'Bharath');
    const second = await resolveSocialUser(db, identity({ email: null, emailVerified: false }));
    assert.equal(second.user.id, first.user.id);
    assert.equal(second.isNewUser, false);
    assert.equal(db.users.length, 1);
  });

  it('links Google to an existing password account by verified email', async () => {
    const db = fakeDb([{ id: 'existing', email: 'bharath@example.com', name: null }]);
    const { user, linked, isNewUser } = await resolveSocialUser(db, identity({
      provider: 'google', providerAccountId: 'google-sub-1',
      email: 'bharath@example.com', isPrivateRelay: false, name: 'Bharath',
    }));
    assert.equal(user.id, 'existing');
    assert.equal(linked, true);
    assert.equal(isNewUser, false);
    assert.equal(user.name, 'Bharath'); // empty name filled, not overwritten later
    assert.equal(db.users.length, 1);
  });

  it('never links on an unverified email claim', async () => {
    const db = fakeDb([{ id: 'existing', email: 'bharath@example.com' }]);
    await assert.rejects(
      resolveSocialUser(db, identity({
        provider: 'google', email: 'bharath@example.com', emailVerified: false,
      })),
      (e) => e.code === 'email_unverified',
    );
    assert.equal(db.accounts.length, 0);
    assert.equal(db.users.length, 1);
  });

  it('does not overwrite an existing name when linking', async () => {
    const db = fakeDb([{ id: 'existing', email: 'bharath@example.com', name: 'B. Jayaram' }]);
    const { user } = await resolveSocialUser(db, identity({
      provider: 'google', email: 'bharath@example.com', name: 'Bharath',
    }));
    assert.equal(user.name, 'B. Jayaram');
  });

  it('first sign-in without any email cannot create an account', async () => {
    const db = fakeDb();
    await assert.rejects(
      resolveSocialUser(db, identity({ email: null, emailVerified: false })),
      (e) => e.code === 'email_required',
    );
    assert.equal(db.users.length, 0);
  });

  it('Apple relay and Google real email stay separate until linked by subject', async () => {
    const db = fakeDb([{ id: 'existing', email: 'bharath@example.com' }]);
    const { user, isNewUser } = await resolveSocialUser(db, identity());
    assert.equal(isNewUser, true);
    assert.notEqual(user.id, 'existing');
  });
});

const routeDb = fakeDb();
const tokenModule = await loadApp('src/lib/mobile-auth-token.ts', { jose: fakeJose });
const route = await loadApp('src/app/api/auth/social/route.ts', {
    'next/server': {
      NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) },
    },
    '@/lib/prisma': { prisma: routeDb },
    '@/lib/social-signin': social,
    '@/lib/mobile-auth-token': tokenModule,
});
const post = (body) => route.POST({ json: async () => body });

describe(`social sign-in: route [${TARGET}]`, () => {

  it('rejects unknown providers and missing tokens with 400', async () => {
    assert.equal((await post({ provider: 'facebook', identityToken: 'x' })).status, 400);
    assert.equal((await post({ provider: 'apple' })).status, 400);
  });

  it('rejects a forged Apple token with 401', async () => {
    const res = await post({ provider: 'apple', identityToken: appleToken({ aud: 'com.other.app' }) });
    // Route verifies against Apple's real keys, so a test-signed token fails
    // signature/audience either way — never a session.
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'invalid_token');
  });

  it('Google returns 503 until client ids are configured', async () => {
    const saved = { ...process.env };
    delete process.env.GOOGLE_IOS_CLIENT_ID;
    delete process.env.GOOGLE_WEB_CLIENT_ID;
    delete process.env.AUTH_GOOGLE_ID;
    try {
      const res = await post({ provider: 'google', identityToken: googleToken() });
      assert.equal(res.status, 503);
      assert.equal(res.body.code, 'provider_not_configured');
    } finally {
      Object.assign(process.env, saved);
    }
  });
});

describe(`social sign-in: native Google config [${TARGET}]`, () => {
  it('app.json carries a Google iOS client id and the bundle-id scheme', () => {
    const app = JSON.parse(readSource('fittrack-mobile/app.json')).expo;
    assert.match(app.extra.googleIosClientId, /\.apps\.googleusercontent\.com$/);
    // expo-auth-session redirects to <applicationId>:/oauthredirect on iOS,
    // so the registered scheme must be the bundle id.
    assert.equal(app.scheme, app.ios.bundleIdentifier);
  });

  it('login screen has no web fallback for Google', () => {
    const login = readSource('fittrack-mobile/src/screens/LoginScreen.tsx');
    assert.ok(!login.includes('/mobile-auth'), 'web auth URL still referenced');
    assert.ok(login.includes("reason: 'unavailable'"), 'unconfigured state must report unavailable');
    assert.ok(login.includes("track('login_started', { method: 'google' })"));
    assert.ok(login.includes("track('login_completed', { method: 'google'"));
  });

  it('app root no longer accepts web-auth deep-link tokens', () => {
    const app = readSource('fittrack-mobile/App.tsx');
    assert.ok(!app.includes('handleAuthDeepLink'));
  });
});
