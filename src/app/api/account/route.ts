import { NextRequest, NextResponse } from 'next/server';
import { ANALYTICS_OPT_OUT_HEADER } from '@fittrack/core';
import { getAuthUserId } from '@/lib/api-auth';
import { deleteAccount } from '@/lib/services/account-deletion-service';

// DELETE /api/account — permanently deletes the signed-in user's account and
// all of their data (audit finding #3). Irreversible; the app confirms with
// type-to-confirm before calling this. The caller's token stops working
// immediately: api-auth checks the user still exists on every request.
export async function DELETE(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  try {
    const result = await deleteAccount(userId, {
      analyticsOptedOut: request.headers.get(ANALYTICS_OPT_OUT_HEADER) === '1',
    });
    if (result === 'not_found') {
      return NextResponse.json({ error: 'Account not found.' }, { status: 404 });
    }
    return NextResponse.json({ message: 'Account deleted.' });
  } catch (e) {
    console.error('[account] deletion failed:', e);
    return NextResponse.json(
      { error: 'Could not delete your account. Please try again.' },
      { status: 500 },
    );
  }
}
