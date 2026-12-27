import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import {
  SocialSignInError,
  resolveSocialUser,
  verifyAppleIdentityToken,
  verifyGoogleIdToken,
  type SocialDb,
} from '@/lib/social-signin';
import { issueMobileToken, mobileAuthResponse } from '@/lib/mobile-auth-token';

/**
 * POST /api/auth/social
 * Native Apple / Google sign-in from the mobile app.
 * Body: { provider: 'apple' | 'google', identityToken: string, name?: string }
 * `name` is only sent by Apple, only on the first sign-in.
 * Returns the same { token, user } shape as /api/auth/mobile-token.
 */
export async function POST(request: NextRequest) {
  try {
    const { provider, identityToken, name } = await request.json().catch(() => ({}));

    if ((provider !== 'apple' && provider !== 'google') || typeof identityToken !== 'string' || !identityToken) {
      return NextResponse.json({ error: 'Provider and identity token required' }, { status: 400 });
    }

    const identity =
      provider === 'apple'
        ? await verifyAppleIdentityToken(identityToken)
        : await verifyGoogleIdToken(identityToken);

    const { user, isNewUser, linked } = await resolveSocialUser(
      prisma as unknown as SocialDb,
      identity,
      typeof name === 'string' && name.trim() ? name.trim() : null,
    );

    const token = await issueMobileToken(user);
    return NextResponse.json({ ...mobileAuthResponse(user, token), isNewUser, linked });
  } catch (e) {
    if (e instanceof SocialSignInError) {
      const status = e.code === 'provider_not_configured' ? 503 : e.code === 'email_required' || e.code === 'email_unverified' ? 422 : 401;
      return NextResponse.json({ error: e.message, code: e.code }, { status });
    }
    console.error('[auth] social sign-in error:', e);
    return NextResponse.json({ error: 'Sign-in failed. Please try again.' }, { status: 500 });
  }
}
