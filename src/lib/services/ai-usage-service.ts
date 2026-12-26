import { prisma } from '@/lib/prisma';
import {
  AI_MODEL,
  AI_QUOTAS,
  estimateCostUsd,
  quotaBuckets,
  quotaMessage,
  type AiFeature,
  type AiUsageTokens,
  type QuotaWindow,
} from '@/lib/algorithms/ai-usage';

export interface QuotaDecision {
  allowed: boolean;
  window?: QuotaWindow;
  message?: string;
}

// Count this attempt against the user's minute and day buckets, then decide.
// Increment-first (one indexed upsert per bucket, in parallel) keeps the
// check to a couple of milliseconds and means concurrent bursts can't slip
// past by all reading the same pre-increment count. Rejected attempts stay
// counted, so retrying in a loop never helps.
//
// Fails open: if the counter table is unreachable the request proceeds and
// the error is logged. The rest of these routes already depend on the same
// database, so an outage long enough to matter shows up elsewhere first;
// availability of the coach wins over a theoretical abuse window.
export async function checkAiQuota(userId: string, feature: AiFeature, now = new Date()): Promise<QuotaDecision> {
  const limits = AI_QUOTAS[feature];
  const buckets = quotaBuckets(now);
  try {
    const [minute, day] = await Promise.all([
      bump(userId, feature, buckets.minute),
      bump(userId, feature, buckets.day),
    ]);
    if (minute > limits.perMinute) {
      return { allowed: false, window: 'minute', message: quotaMessage(feature, 'minute') };
    }
    if (day > limits.perDay) {
      return { allowed: false, window: 'day', message: quotaMessage(feature, 'day') };
    }
    return { allowed: true };
  } catch (err) {
    console.error('[ai-quota] check failed, allowing request:', err);
    return { allowed: true };
  }
}

async function bump(userId: string, feature: AiFeature, bucket: string): Promise<number> {
  const row = await prisma.aiQuotaCounter.upsert({
    where: { userId_feature_bucket: { userId, feature, bucket } },
    create: { userId, feature, bucket, count: 1 },
    update: { count: { increment: 1 } },
    select: { count: true },
  });
  return row.count;
}

// Persist one Anthropic call's usage. Fire-and-forget by design: callers do
// `void logAiUsage(...)` after the response is on its way, and this never
// throws, so logging can never fail or delay a user request. Spend queries
// live in docs/ai-usage.md.
export async function logAiUsage(entry: {
  userId: string;
  feature: AiFeature;
  usage: AiUsageTokens;
  model?: string;
}): Promise<void> {
  try {
    const costUsd = estimateCostUsd(entry.usage);
    await prisma.aiUsageLog.create({
      data: {
        userId: entry.userId,
        feature: entry.feature,
        model: entry.model ?? AI_MODEL,
        inputTokens: entry.usage.inputTokens,
        outputTokens: entry.usage.outputTokens,
        cacheReadTokens: entry.usage.cacheReadTokens,
        cacheWriteTokens: entry.usage.cacheWriteTokens,
        costUsd,
      },
    });
    // A single call this expensive is never normal coaching/food traffic
    // (typical is well under 5c) — surface it in server logs immediately
    // instead of waiting for a spend review. Threshold ~50x typical.
    if (costUsd > 0.25) {
      console.warn(`[ai-usage] unusually expensive call: user=${entry.userId} feature=${entry.feature} cost=$${costUsd.toFixed(4)}`);
    }
  } catch (err) {
    console.error('[ai-usage] failed to log usage:', err);
  }
}
