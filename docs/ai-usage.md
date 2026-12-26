# AI usage, quotas and spend

Every Anthropic call (coach chat, AI food photo/text) runs on
`claude-sonnet-5-6` ($2/M input, $10/M output, $0.10/M cache reads,
$2.50/M 5-minute cache writes — checked Dec 25, 2026), is counted against a
per-user quota before it runs, and is logged with its token usage and
estimated cost after it finishes. Code: `src/lib/algorithms/ai-usage.ts`
(model, pricing, limits, cost math) and `src/lib/services/ai-usage-service.ts`
(quota check, usage logging).

## Quotas

| Feature | Per day | Burst |
| --- | --- | --- |
| Coach chat messages | 50 | 10/minute |
| AI food logging (photo + text combined) | 50 | 10/minute |

Base-case usage is ~1 coach message and ~2 AI food logs per active user per
day, so the caps are 25–50× normal use: a heavy day fits, a script hits the
wall. Worst case at the cap is roughly $1/day of Anthropic spend per
account. Buckets are UTC — the daily allowance resets at midnight UTC.
Attempts count, including rejected ones. If the counter table is
unreachable the request is allowed and the error logged (fail open); usage
logging is fire-and-forget and never delays or fails a request.

Users who hit a limit see a coach-voiced message, not an HTTP error. To
change limits, edit `AI_QUOTAS` in `src/lib/algorithms/ai-usage.ts`.

## Checking spend

Usage rows live in `AiUsageLog` (one per Anthropic call: user, feature,
model, input/output/cache tokens, `costUsd`). Run against Turso
(`fittrack-pro` database):

```sql
-- Spend today / this month, total and by feature
SELECT feature, COUNT(*) AS calls, ROUND(SUM(costUsd), 4) AS usd
FROM AiUsageLog WHERE createdAt >= date('now') GROUP BY feature;

SELECT feature, COUNT(*) AS calls, ROUND(SUM(costUsd), 2) AS usd
FROM AiUsageLog WHERE createdAt >= date('now', 'start of month') GROUP BY feature;

-- Top spenders this month
SELECT userId, COUNT(*) AS calls, ROUND(SUM(costUsd), 2) AS usd
FROM AiUsageLog WHERE createdAt >= date('now', 'start of month')
GROUP BY userId ORDER BY usd DESC LIMIT 20;

-- Daily trend, last 30 days
SELECT date(createdAt) AS day, COUNT(*) AS calls, ROUND(SUM(costUsd), 2) AS usd
FROM AiUsageLog WHERE createdAt >= date('now', '-30 days')
GROUP BY day ORDER BY day;

-- Cache effectiveness (cacheReadTokens should dominate inputTokens on coach)
SELECT feature, SUM(inputTokens) AS fresh_input, SUM(cacheReadTokens) AS cache_read,
       SUM(cacheWriteTokens) AS cache_write, SUM(outputTokens) AS output
FROM AiUsageLog WHERE createdAt >= date('now', '-7 days') GROUP BY feature;

-- Who is hitting quotas today
SELECT userId, feature, count FROM AiQuotaCounter
WHERE bucket = 'day:' || date('now') AND count >= 50;
```

A single call costing over $0.25 also logs a `[ai-usage] unusually
expensive call` warning in Vercel runtime logs. There is no email/push
alert yet — that needs a scheduled job; the queries above plus the log
warning are the visibility for now.

## Prompt caching

The coach's static instructions and tool definitions are sent as a cached
prefix (`cache_control: ephemeral` on the last tool and the static system
block); per-user context (date, profile, memory, challenge) is a separate
uncached block after it, so the cached prefix is identical for everyone and
contains nothing personal. Food analysis caches its tool schema + system
prompt the same way. Cache reads bill at $0.10/M instead of $2/M; the
5-minute TTL means the saving shows up when calls come in bursts (a chat
session, several food logs), which is the normal pattern.
