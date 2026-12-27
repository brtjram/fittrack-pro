import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import bcrypt from 'bcryptjs';
import { issueMobileToken, mobileAuthResponse } from '@/lib/mobile-auth-token';

/**
 * POST /api/auth/mobile-token
 * Accepts email + password, returns a signed JWT for mobile apps.
 * The token uses the same AUTH_SECRET as NextAuth so api-auth.ts can verify it.
 */
export async function POST(request: NextRequest) {
  try {
    const { email, password } = await request.json();

    if (!email || !password) {
      return NextResponse.json({ error: 'Email and password required' }, { status: 400 });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.hashedPassword) {
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
    }

    const isValid = await bcrypt.compare(password, user.hashedPassword);
    if (!isValid) {
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 });
    }

    const token = await issueMobileToken(user);
    return NextResponse.json(mobileAuthResponse(user, token));
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
