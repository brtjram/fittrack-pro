import { NextRequest, NextResponse } from 'next/server';
import {
  isPasswordResetConfigured,
  requestPasswordReset,
} from '@/lib/services/password-reset-service';

// POST /api/auth/forgot-password { email }
//
// Enumeration-safe: the response depends only on whether email sending is
// configured on this deployment, never on whether the account exists or how
// it signs in. When Resend is not configured the response says so plainly
// instead of claiming a code was sent (the old stub did exactly that).
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    if (!email || !email.includes('@')) {
      return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 });
    }

    if (!isPasswordResetConfigured()) {
      return NextResponse.json({
        configured: false,
        delivery: 'unavailable',
        message:
          "Password reset isn't available yet. If you signed up with Google or Apple, " +
          'use that button to sign in. Otherwise contact support@fittrackpro.app.',
      });
    }

    const ip =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      request.headers.get('x-real-ip');
    const outcome = await requestPasswordReset(email, { ip });
    if (outcome !== 'sent') {
      // Server-side only; the client answer below is identical either way.
      console.log(`[auth] password reset not sent (${outcome})`);
    }

    return NextResponse.json({
      configured: true,
      delivery: 'email_code',
      message:
        'If an account with that email exists and uses a password, a 6-digit ' +
        'reset code has been sent. It expires in 1 hour.',
    });
  } catch (e) {
    console.error('[auth] forgot-password error:', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
