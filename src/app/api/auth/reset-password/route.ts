import { NextRequest, NextResponse } from 'next/server';
import { resetPassword } from '@/lib/services/password-reset-service';

// POST /api/auth/reset-password { email, code, newPassword }
// The 6-digit code from the reset email, entered in the app or on the web
// sign-in page. Single-use, ~1 hour expiry; see password-reset-service.ts.
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const email = typeof body?.email === 'string' ? body.email : '';
    const code = typeof body?.code === 'string' ? body.code : '';
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';
    if (!email || !code || !newPassword) {
      return NextResponse.json(
        { error: 'Email, code and new password are required.' },
        { status: 400 },
      );
    }

    const result = await resetPassword(email, code, newPassword);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({
      message: 'Password updated. Sign in with your new password.',
    });
  } catch (e) {
    console.error('[auth] reset-password error:', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
