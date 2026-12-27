import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '@/lib/prisma';

// Real password reset (audit finding #2), config-driven.
//
// UX choice: a 6-digit code emailed to the user and typed back into the app
// (or the web login page), rather than a reset link. A link needs a working
// deep-link / web reset page and breaks when mail is read on another device;
// a code works everywhere the sign-in form does. The code is only ever stored
// as a SHA-256 hash, expires after an hour, is single-use, is invalidated by
// requesting a new one, and locks after a few wrong guesses.
//
// Email goes through Resend's HTTP API when RESEND_API_KEY is set. When it is
// not set, nothing is sent and callers must say so — the old stub claimed a
// reset link had been sent when nothing ever was. See
// docs/account-lifecycle.md for setup.

export const RESET_CODE_TTL_MS = 60 * 60 * 1000; // ~1 hour
export const RESET_MAX_ATTEMPTS = 5; // wrong guesses before the code locks
export const RESET_MAX_ISSUES_PER_HOUR = 3; // codes emailed per account per hour
export const RESET_MAX_REQUESTS_PER_IP_PER_HOUR = 10;

const DEFAULT_FROM = 'FitTrack Pro <support@myfittrack.pro>';
const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export function isPasswordResetConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.RESEND_API_KEY?.trim();
}

export function hashResetCode(userId: string, code: string): string {
  return createHash('sha256').update(`${userId}:${code}`).digest('hex');
}

function generateCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

// Accounts were registered with the email exactly as typed (finding #11), so
// try the trimmed address first, then its lowercase form — the same fallback
// social sign-in uses. The reset email goes to the stored address.
async function findUserByEmail(email: string) {
  const trimmed = email.trim();
  const lower = trimmed.toLowerCase();
  return (
    (await prisma.user.findUnique({ where: { email: trimmed } })) ??
    (lower !== trimmed ? prisma.user.findUnique({ where: { email: lower } }) : null)
  );
}

// Best-effort per-IP throttle. Serverless instances don't share memory, so
// this only blunts a burst from one source; the per-account issue cap and the
// per-code attempt cap below are the durable limits.
const ipRequests = new Map<string, number[]>();

function ipRateLimited(ip: string | null, nowMs: number): boolean {
  if (!ip) return false;
  const recent = (ipRequests.get(ip) ?? []).filter((t) => nowMs - t < 60 * 60 * 1000);
  recent.push(nowMs);
  ipRequests.set(ip, recent);
  return recent.length > RESET_MAX_REQUESTS_PER_IP_PER_HOUR;
}

export type ResetRequestOutcome =
  | 'sent'
  | 'unconfigured'
  | 'no_credential_account' // unknown email, or Google/Apple-only: nothing sent
  | 'rate_limited'
  | 'send_failed';

// Issues a code and emails it, when that is possible. The outcome is for
// server logs/tests only: the route answers identically for every outcome
// except 'unconfigured' (a property of the deployment, not of the account),
// so responses never reveal whether an account exists or how it signs in.
export async function requestPasswordReset(
  email: string,
  opts: { ip?: string | null; now?: Date } = {},
): Promise<ResetRequestOutcome> {
  if (!isPasswordResetConfigured()) return 'unconfigured';

  const now = opts.now ?? new Date();
  if (ipRateLimited(opts.ip ?? null, now.getTime())) return 'rate_limited';

  const user = await findUserByEmail(email);
  // Only credential accounts have a password to reset. Social-only accounts
  // get no code (there is no password to set); the client copy tells those
  // users to use the Google/Apple button instead.
  if (!user || !user.hashedPassword) return 'no_credential_account';

  const issuedLastHour = await prisma.passwordResetToken.count({
    where: { userId: user.id, createdAt: { gt: new Date(now.getTime() - 60 * 60 * 1000) } },
  });
  if (issuedLastHour >= RESET_MAX_ISSUES_PER_HOUR) return 'rate_limited';

  const code = generateCode();
  // A new code invalidates every earlier unused one, so only the latest
  // email in the inbox can ever work.
  await prisma.passwordResetToken.updateMany({
    where: { userId: user.id, usedAt: null },
    data: { usedAt: now },
  });
  await prisma.passwordResetToken.create({
    data: {
      userId: user.id,
      tokenHash: hashResetCode(user.id, code),
      expiresAt: new Date(now.getTime() + RESET_CODE_TTL_MS),
      createdAt: now,
    },
  });

  const sent = await sendResetEmail(user.email, code);
  if (!sent) {
    // Logged inside sendResetEmail. The code row stays valid, so a retry
    // request (which issues a fresh code) is the recovery path; answering
    // differently here would reveal that the account exists.
    return 'send_failed';
  }
  return 'sent';
}

async function sendResetEmail(to: string, code: string): Promise<boolean> {
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM?.trim() || DEFAULT_FROM,
        to: [to],
        subject: 'Your FitTrack Pro password reset code',
        text: [
          `Your password reset code is ${code}.`,
          '',
          'Enter it in the FitTrack Pro app (Sign in → Forgot?) or on the',
          'sign-in page at https://myfittrack.pro/login, together with your',
          'new password. The code expires in 1 hour and can be used once.',
          '',
          "If you didn't ask for this, you can ignore this email — your",
          'password has not changed.',
        ].join('\n'),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error('[password-reset] Resend returned', res.status);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[password-reset] could not send email:', err);
    return false;
  }
}

export type ResetPasswordResult =
  | { ok: true }
  | { ok: false; error: string; status: 400 };

const INVALID_CODE: ResetPasswordResult = {
  ok: false,
  status: 400,
  // One message for unknown email, social-only account, wrong/expired/used
  // code alike, so this endpoint can't be used to probe accounts either.
  error: 'That code is invalid or has expired. Request a new code and try again.',
};

export async function resetPassword(
  email: string,
  code: string,
  newPassword: string,
  opts: { now?: Date } = {},
): Promise<ResetPasswordResult> {
  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return { ok: false, status: 400, error: 'Password must be at least 8 characters.' };
  }
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) return INVALID_CODE;

  const now = opts.now ?? new Date();
  const user = await findUserByEmail(email);
  if (!user || !user.hashedPassword) return INVALID_CODE;

  const token = await prisma.passwordResetToken.findFirst({
    where: { userId: user.id, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (!token) return INVALID_CODE;

  if (token.expiresAt.getTime() <= now.getTime()) {
    await prisma.passwordResetToken.updateMany({
      where: { id: token.id, usedAt: null },
      data: { usedAt: now },
    });
    return INVALID_CODE;
  }

  const expected = Buffer.from(token.tokenHash, 'hex');
  const actual = Buffer.from(hashResetCode(user.id, code.trim()), 'hex');
  const matches = expected.length === actual.length && timingSafeEqual(expected, actual);
  if (!matches) {
    const attempts = token.attempts + 1;
    await prisma.passwordResetToken.updateMany({
      where: { id: token.id, usedAt: null },
      data: attempts >= RESET_MAX_ATTEMPTS ? { attempts, usedAt: now } : { attempts },
    });
    return INVALID_CODE;
  }

  // Same hashing as registration (bcrypt, cost 12). Consume the code and any
  // siblings, and drop web sessions, in the same transaction as the password
  // change so a crash can't leave a reusable code behind. Mobile JWTs are
  // stateless (30 days) and cannot be revoked here — see docs.
  const hashedPassword = await bcrypt.hash(newPassword, 12);
  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { hashedPassword } }),
    prisma.passwordResetToken.updateMany({
      where: { userId: user.id, usedAt: null },
      data: { usedAt: now },
    }),
    prisma.session.deleteMany({ where: { userId: user.id } }),
  ]);
  return { ok: true };
}
