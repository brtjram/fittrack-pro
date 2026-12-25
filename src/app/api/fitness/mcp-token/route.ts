import { NextRequest, NextResponse } from 'next/server';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';
import { createReadToken, validTimezone } from '@/lib/services/mcp-read-token-service';

// Manages the signed-in user's token for the read-only MCP server.

// Null means no token. The token itself is never returned here.
export async function GET() {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const token = await prisma.mcpReadToken.findUnique({
    where: { userId },
    select: { createdAt: true, lastUsedAt: true, timezone: true },
  });
  return NextResponse.json({ token });
}

// Creates a token, replacing any existing one. This response is the only time
// the token is shown.
export async function POST(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const body = await request.json().catch(() => null);
  const timezone = validTimezone(body?.timezone);
  const { token, createdAt } = await createReadToken(userId, timezone);
  return NextResponse.json({ token, createdAt, timezone }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function DELETE() {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  await prisma.mcpReadToken.deleteMany({ where: { userId } });
  return NextResponse.json({ success: true });
}
