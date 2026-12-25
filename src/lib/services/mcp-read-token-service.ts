import { randomBytes } from 'crypto';
import { prisma } from '@/lib/prisma';
import { hashToken } from '@/lib/services/api-token-service';

// Tokens for the read-only MCP server. They have their own prefix and table,
// and getAuthUserId() doesn't know them, so one can't be used on any other
// route. The older "ftmcp_" tokens are the opposite: they work on every route,
// writes included.
const PREFIX = 'ftread_';

// lastUsedAt is only shown to the user, so it doesn't need a write per request.
const LAST_USED_PRECISION_MS = 5 * 60 * 1000;

export function validTimezone(value: unknown): string {
  if (typeof value !== 'string' || !value) return 'UTC';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

// One token per user: making a new one replaces the old. The plaintext is
// returned here and can't be recovered later.
export async function createReadToken(userId: string, timezone: string): Promise<{ token: string; createdAt: Date }> {
  const token = PREFIX + randomBytes(32).toString('hex');
  const fields = { tokenHash: hashToken(token), timezone, createdAt: new Date(), lastUsedAt: null };
  await prisma.mcpReadToken.upsert({ where: { userId }, update: fields, create: { userId, ...fields } });
  return { token, createdAt: fields.createdAt };
}

export async function authenticateReadToken(authorization: string | null): Promise<{ userId: string; timezone: string } | null> {
  const token = /^Bearer +(\S+)$/i.exec(authorization ?? '')?.[1];
  if (!token?.startsWith(PREFIX)) return null;

  const record = await prisma.mcpReadToken.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!record) return null;

  if (!record.lastUsedAt || Date.now() - record.lastUsedAt.getTime() > LAST_USED_PRECISION_MS) {
    // Matched by hash, so a token replaced a moment ago can't mark the new one
    // as used. Failing to record the time isn't a reason to refuse the read.
    await prisma.mcpReadToken
      .updateMany({ where: { tokenHash: record.tokenHash }, data: { lastUsedAt: new Date() } })
      .catch((err: unknown) => console.error('[mcp-read] could not save lastUsedAt:', err));
  }
  return { userId: record.userId, timezone: record.timezone };
}
