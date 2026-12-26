// Shared AI model, pricing, quota and cost math for every Anthropic call.
//
// One place so a model bump is a one-line change and the cost written to
// AiUsageLog always matches the model actually called. Prices checked
// Dec 25, 2026 against Anthropic's pricing (see SCALE-1000-USERS.md):
// Sonnet 5.6 is $2/$10 per million input/output tokens, cache reads $0.10,
// 5-minute cache writes $2.50. The previous model (claude-sonnet-4-6) was
// $3/$15, so this bump cuts per-token cost by a third before caching.

export const AI_MODEL = 'claude-sonnet-5-6';

export const AI_PRICING_PER_MILLION = {
  input: 2,
  output: 10,
  cacheRead: 0.1,
  cacheWrite5m: 2.5,
} as const;

// The expensive surfaces. Food photo and food text share one quota: both are
// "AI food logging" from the user's point of view, and separate buckets
// would just double the allowance.
export type AiFeature = 'coach' | 'food_ai';

// Generous for a real user, bounded for a script. Base-case usage in the
// scale model is ~1 coach message and ~2 AI food logs per active user per
// day, so 50/day is roughly 25-50x normal use — a heavy dogfooding day
// fits, a runaway loop hits the wall. Worst case at the cap is about
// $1/day of Anthropic spend per account instead of unbounded. The burst
// limit stops a tight loop from burning the daily allowance (and the API
// rate limit) in seconds. Attempts count toward the limit, including
// rejected ones, so hammering doesn't help.
export const AI_QUOTAS: Record<AiFeature, { perDay: number; perMinute: number }> = {
  coach: { perDay: 50, perMinute: 10 },
  food_ai: { perDay: 50, perMinute: 10 },
};

export type QuotaWindow = 'day' | 'minute';

// Counter buckets are UTC-based: the daily allowance resets at midnight UTC
// for everyone. Simple and predictable; documented in docs/ai-usage.md.
export function quotaBuckets(now: Date): Record<QuotaWindow, string> {
  const iso = now.toISOString(); // 2026-12-25T20:56:36.000Z
  return {
    day: `day:${iso.slice(0, 10)}`,
    minute: `min:${iso.slice(0, 16)}`,
  };
}

export interface AiUsageTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

// Anthropic usage objects use snake_case; streaming splits them across
// message_start (input/cache) and message_delta (output). Normalize both.
export function normalizeUsage(raw: unknown): AiUsageTokens {
  const u = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
  };
}

export function mergeUsage(a: AiUsageTokens, b: AiUsageTokens): AiUsageTokens {
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: Math.max(a.cacheWriteTokens, b.cacheWriteTokens),
  };
}

export const EMPTY_USAGE: AiUsageTokens = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
};

export function estimateCostUsd(usage: AiUsageTokens): number {
  const p = AI_PRICING_PER_MILLION;
  return (
    usage.inputTokens * p.input +
    usage.outputTokens * p.output +
    usage.cacheReadTokens * p.cacheRead +
    usage.cacheWriteTokens * p.cacheWrite5m
  ) / 1_000_000;
}

// What the user sees when a limit is hit: coach-voiced, no HTTP status, no
// mention of quotas or rate limits as machinery.
export function quotaMessage(feature: AiFeature, window: QuotaWindow): string {
  if (window === 'minute') {
    return feature === 'coach'
      ? "That's a lot of messages in a row — give me a minute to catch up, then ask away."
      : "That's a lot of food to analyze at once — give it a minute, then try again. You can still log manually in the meantime.";
  }
  return feature === 'coach'
    ? "We've had a big coaching day already, so I'm pausing chat until tomorrow. Your plan, targets and logging all keep working — and I'll be back first thing."
    : "You've hit today's AI food-logging limit, so photo and description analysis pause until tomorrow. Manual logging and search still work as usual.";
}
