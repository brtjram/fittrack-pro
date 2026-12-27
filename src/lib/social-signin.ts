// Native Apple / Google sign-in for the mobile app (queue item 24 phase 1).
//
// The app obtains an identity token from Apple or Google on-device and posts
// it to /api/auth/social. This module verifies that token against the
// provider's published keys and resolves it to a FitTrack user:
//
//   1. A linked Account row (provider + provider subject id) wins — this is
//      what makes Apple private-relay emails work after the first sign-in.
//   2. Otherwise a verified provider email matching an existing user links
//      the provider to that account (never a duplicate user).
//   3. Otherwise a new user + Account row are created.
//
// Unverified emails never link to an existing account: anyone could claim
// someone else's address at a provider that does not verify it.
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export type SocialProvider = 'apple' | 'google';

export interface SocialIdentity {
  provider: SocialProvider;
  /** Stable provider subject id (Apple `sub`, Google `sub`). */
  providerAccountId: string;
  email: string | null;
  emailVerified: boolean;
  isPrivateRelay: boolean;
  name: string | null;
  image: string | null;
}

export type SocialSignInErrorCode =
  | 'invalid_token'
  | 'provider_not_configured'
  | 'email_required'
  | 'email_unverified';

export class SocialSignInError extends Error {
  code: SocialSignInErrorCode;
  constructor(code: SocialSignInErrorCode, message: string) {
    super(message);
    this.name = 'SocialSignInError';
    this.code = code;
  }
}

const APPLE_ISSUER = 'https://appleid.apple.com';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

// Remote key sets are cached by jose and refreshed on unknown kid.
let appleKeys: JWTVerifyGetKey | null = null;
let googleKeys: JWTVerifyGetKey | null = null;

function truthy(value: unknown): boolean {
  return value === true || value === 'true';
}

export interface VerifyOptions {
  /** Override the key set (evals pass a local JWKS). */
  keys?: JWTVerifyGetKey;
  /** Override accepted audiences (evals / config). */
  audiences?: string[];
}

/**
 * Audiences a Google ID token may carry: the iOS and Android OAuth client
 * ids (native flows) and the web client id (Auth.js). Empty when Google is
 * not set up.
 */
export function googleAudiences(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    env.GOOGLE_IOS_CLIENT_ID,
    env.GOOGLE_ANDROID_CLIENT_ID,
    env.GOOGLE_WEB_CLIENT_ID,
    env.AUTH_GOOGLE_ID,
  ].filter((v): v is string => !!v);
}

export function appleAudience(env: NodeJS.ProcessEnv = process.env): string {
  return env.APPLE_BUNDLE_ID || 'com.brtjram.fittrackpro';
}

export async function verifyAppleIdentityToken(
  token: string,
  options: VerifyOptions = {},
): Promise<SocialIdentity> {
  appleKeys ??= createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'));
  let payload;
  try {
    ({ payload } = await jwtVerify(token, options.keys ?? appleKeys, {
      issuer: APPLE_ISSUER,
      audience: options.audiences ?? [appleAudience()],
    }));
  } catch {
    throw new SocialSignInError('invalid_token', 'Apple sign-in could not be verified.');
  }
  if (!payload.sub) {
    throw new SocialSignInError('invalid_token', 'Apple sign-in could not be verified.');
  }
  const email = typeof payload.email === 'string' ? payload.email : null;
  return {
    provider: 'apple',
    providerAccountId: payload.sub,
    email,
    emailVerified: truthy(payload.email_verified),
    isPrivateRelay: truthy(payload.is_private_email) || !!email?.endsWith('@privaterelay.appleid.com'),
    name: null, // Apple sends the name on-device, only on first sign-in.
    image: null,
  };
}

export async function verifyGoogleIdToken(
  token: string,
  options: VerifyOptions = {},
): Promise<SocialIdentity> {
  const audiences = options.audiences ?? googleAudiences();
  if (audiences.length === 0) {
    throw new SocialSignInError(
      'provider_not_configured',
      'Google sign-in is not configured yet.',
    );
  }
  googleKeys ??= createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
  let payload;
  try {
    ({ payload } = await jwtVerify(token, options.keys ?? googleKeys, {
      issuer: GOOGLE_ISSUERS,
      audience: audiences,
    }));
  } catch {
    throw new SocialSignInError('invalid_token', 'Google sign-in could not be verified.');
  }
  if (!payload.sub) {
    throw new SocialSignInError('invalid_token', 'Google sign-in could not be verified.');
  }
  return {
    provider: 'google',
    providerAccountId: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : null,
    emailVerified: truthy(payload.email_verified),
    isPrivateRelay: false,
    name: typeof payload.name === 'string' ? payload.name : null,
    image: typeof payload.picture === 'string' ? payload.picture : null,
  };
}

export interface SocialUser {
  id: string;
  name: string | null;
  email: string;
  image: string | null;
}

/** The slice of the Prisma client resolveSocialUser needs (fakeable in evals). */
export interface SocialDb {
  account: {
    findUnique(args: {
      where: { provider_providerAccountId: { provider: string; providerAccountId: string } };
      include: { user: true };
    }): Promise<{ user: SocialUser } | null>;
    create(args: {
      data: { userId: string; type: string; provider: string; providerAccountId: string };
    }): Promise<unknown>;
  };
  user: {
    findUnique(args: { where: { email: string } }): Promise<SocialUser | null>;
    create(args: {
      data: { email: string; name: string | null; image: string | null; emailVerified: Date | null };
    }): Promise<SocialUser>;
    update(args: {
      where: { id: string };
      data: { name?: string; image?: string };
    }): Promise<SocialUser>;
  };
}

export interface ResolvedSocialUser {
  user: SocialUser;
  isNewUser: boolean;
  /** True when this sign-in linked the provider to an existing account. */
  linked: boolean;
}

async function findUserByEmail(db: SocialDb, email: string): Promise<SocialUser | null> {
  // Provider emails arrive lowercase; older rows may not be. Try both forms
  // rather than assuming registration normalized anything (it didn't).
  const lower = email.toLowerCase();
  return (
    (await db.user.findUnique({ where: { email } })) ??
    (lower !== email ? db.user.findUnique({ where: { email: lower } }) : null)
  );
}

export async function resolveSocialUser(
  db: SocialDb,
  identity: SocialIdentity,
  /** Name from the device (Apple sends it only on first sign-in). */
  deviceName?: string | null,
): Promise<ResolvedSocialUser> {
  const existingAccount = await db.account.findUnique({
    where: {
      provider_providerAccountId: {
        provider: identity.provider,
        providerAccountId: identity.providerAccountId,
      },
    },
    include: { user: true },
  });
  if (existingAccount) {
    return { user: existingAccount.user, isNewUser: false, linked: false };
  }

  const name = identity.name ?? deviceName ?? null;

  if (identity.email) {
    const existingUser = await findUserByEmail(db, identity.email);
    if (existingUser && !identity.emailVerified) {
      // Never link (or duplicate) on an unverified claim to an existing
      // account's email.
      throw new SocialSignInError(
        'email_unverified',
        'An account with this email already exists. Sign in with your password first, then link this provider.',
      );
    }
    if (existingUser) {
      await db.account.create({
        data: {
          userId: existingUser.id,
          type: 'oauth',
          provider: identity.provider,
          providerAccountId: identity.providerAccountId,
        },
      });
      let user = existingUser;
      const fill: { name?: string; image?: string } = {};
      if (!user.name && name) fill.name = name;
      if (!user.image && identity.image) fill.image = identity.image;
      if (Object.keys(fill).length > 0) {
        user = await db.user.update({ where: { id: user.id }, data: fill });
      }
      return { user, isNewUser: false, linked: true };
    }
  }

  if (!identity.email) {
    // First sign-in without an email cannot create an account (email is the
    // unique key). Apple includes it when the email scope is requested.
    throw new SocialSignInError(
      'email_required',
      'Your provider did not share an email address, so we could not create your account.',
    );
  }

  const user = await db.user.create({
    data: {
      email: identity.email.toLowerCase(),
      name,
      image: identity.image,
      emailVerified: identity.emailVerified ? new Date() : null,
    },
  });
  await db.account.create({
    data: {
      userId: user.id,
      type: 'oauth',
      provider: identity.provider,
      providerAccountId: identity.providerAccountId,
    },
  });
  return { user, isNewUser: true, linked: false };
}
