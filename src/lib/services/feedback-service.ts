import { prisma } from '@/lib/prisma';
import { FEEDBACK_LIMITS, feedbackBuckets } from '@fittrack/core';

// Feedback rate limit, reusing the AI quota counter table (feature
// 'feedback'). Increment-first like checkAiQuota, attempts count. Unlike AI
// quotas this fails closed on the limit decision only when the counter
// itself works; if the counter table is unreachable the feedback insert
// would fail on the same database anyway, so allowing is harmless.
export async function checkFeedbackQuota(
  userId: string,
  now = new Date(),
): Promise<{ allowed: boolean; message?: string }> {
  const buckets = feedbackBuckets(now);
  try {
    const [minute, day] = await Promise.all([
      bump(userId, buckets.minute),
      bump(userId, buckets.day),
    ]);
    if (minute > FEEDBACK_LIMITS.perMinute || day > FEEDBACK_LIMITS.perDay) {
      return {
        allowed: false,
        message: 'Thanks — that is a lot of feedback for now. Please try again later.',
      };
    }
    return { allowed: true };
  } catch (err) {
    console.error('[feedback] quota check failed, allowing:', err);
    return { allowed: true };
  }
}

async function bump(userId: string, bucket: string): Promise<number> {
  const row = await prisma.aiQuotaCounter.upsert({
    where: { userId_feature_bucket: { userId, feature: 'feedback', bucket } },
    create: { userId, feature: 'feedback', bucket, count: 1 },
    update: { count: { increment: 1 } },
    select: { count: true },
  });
  return row.count;
}

// Who may read everyone's feedback: FEEDBACK_ADMIN_EMAILS (comma-separated)
// in the server environment. Unset means nobody — reading via Turso SQL
// (docs/feedback.md) still works. No admin flag column to keep in sync.
export function isFeedbackAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const admins = (process.env.FEEDBACK_ADMIN_EMAILS ?? '')
    .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  return admins.includes(email.toLowerCase());
}

export async function isFeedbackAdmin(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  return isFeedbackAdminEmail(user?.email);
}
