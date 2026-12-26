// AI quotas, usage logging, model bump and prompt caching (scale item 22).
// Runs the real ai-usage rules, service and chat route against in-memory
// tables and a fake Anthropic; static checks cover food analysis + migration.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { aiDb, aiUsage, aiUsageService, auth, chat } from './lib/chat-route.mjs';
import { readSource, TARGET } from './lib/source.mjs';

const say = (content) => [{ role: 'user', content }];
const tick = () => new Promise((resolve) => setImmediate(resolve));
// Usage logging is fire-and-forget after the reply, so it can land a beat
// after the client has the full text. Wait for it instead of racing it.
const waitForLogs = async (n) => {
  for (let i = 0; i < 50 && aiDb.logs.length < n; i++) await tick();
};
const NOW = new Date('2026-12-25T20:56:36Z');

beforeEach(() => {
  aiDb.counters.clear();
  aiDb.logs.length = 0;
  aiDb.error = null;
  auth.userId = 'eval-user';
});

describe(`ai usage: model, pricing, cost [${TARGET}]`, () => {
  it('runs current Sonnet at $2/$10, not the old $3/$15 model', () => {
    assert.equal(aiUsage.AI_MODEL, 'claude-sonnet-5-6');
    assert.deepEqual({ ...aiUsage.AI_PRICING_PER_MILLION }, {
      input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5,
    });
  });

  it('cost math: each token class at its own rate', () => {
    const oneMillionEach = {
      inputTokens: 1_000_000, outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000,
    };
    assert.equal(aiUsage.estimateCostUsd(oneMillionEach), 2 + 10 + 0.1 + 2.5);
    // A typical cached coach call is well under a cent.
    const typical = { inputTokens: 600, outputTokens: 300, cacheReadTokens: 2400, cacheWriteTokens: 0 };
    assert.ok(aiUsage.estimateCostUsd(typical) < 0.01);
    assert.equal(aiUsage.estimateCostUsd(aiUsage.EMPTY_USAGE), 0);
  });

  it('normalizes Anthropic usage and merges streaming halves', () => {
    const start = aiUsage.normalizeUsage({
      input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 500, cache_creation_input_tokens: 0,
    });
    const delta = aiUsage.normalizeUsage({ output_tokens: 20 });
    assert.deepEqual(aiUsage.mergeUsage(start, delta), {
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 500, cacheWriteTokens: 0,
    });
    assert.deepEqual(aiUsage.normalizeUsage(undefined), aiUsage.EMPTY_USAGE);
    assert.deepEqual(aiUsage.normalizeUsage({ input_tokens: -5, output_tokens: 'x' }), aiUsage.EMPTY_USAGE);
  });

  it('buckets are UTC day and minute', () => {
    assert.deepEqual(aiUsage.quotaBuckets(NOW), { day: 'day:2026-12-25', minute: 'min:2026-12-25T20:56' });
  });

  it('limit messages are coach-voiced, no machinery', () => {
    for (const feature of ['coach', 'food_ai']) {
      for (const window of ['day', 'minute']) {
        const message = aiUsage.quotaMessage(feature, window);
        assert.doesNotMatch(message, /429|quota|rate limit|HTTP/i);
        assert.ok(message.length > 30);
      }
    }
  });
});

describe(`ai quotas: enforcement [${TARGET}]`, () => {
  const check = (userId, feature, now = NOW) => aiUsageService.checkAiQuota(userId, feature, now);

  it('allows up to the daily cap, rejects the next', async () => {
    const { perDay } = aiUsage.AI_QUOTAS.coach;
    // Spread over minutes so only the daily window binds.
    for (let i = 0; i < perDay; i++) {
      const at = new Date(NOW.getTime() + i * 60_000);
      assert.equal((await check('u1', 'coach', at)).allowed, true, `message ${i + 1}`);
    }
    const over = await check('u1', 'coach', new Date(NOW.getTime() + perDay * 60_000));
    assert.equal(over.allowed, false);
    assert.equal(over.window, 'day');
    assert.match(over.message, /tomorrow/);
  });

  it('burst limit rejects a tight loop within one minute', async () => {
    const { perMinute } = aiUsage.AI_QUOTAS.food_ai;
    for (let i = 0; i < perMinute; i++) {
      assert.equal((await check('u1', 'food_ai')).allowed, true);
    }
    const over = await check('u1', 'food_ai');
    assert.equal(over.allowed, false);
    assert.equal(over.window, 'minute');
    // Next minute is fine again.
    assert.equal((await check('u1', 'food_ai', new Date(NOW.getTime() + 60_000))).allowed, true);
  });

  it('daily allowance resets the next UTC day', async () => {
    aiDb.counters.set('u1|coach|day:2026-12-25', aiUsage.AI_QUOTAS.coach.perDay);
    assert.equal((await check('u1', 'coach')).allowed, false);
    assert.equal((await check('u1', 'coach', new Date('2026-12-26T00:00:01Z'))).allowed, true);
  });

  it('counters are isolated per user and per feature', async () => {
    aiDb.counters.set('u1|coach|day:2026-12-25', 999);
    assert.equal((await check('u1', 'coach')).allowed, false);
    assert.equal((await check('u2', 'coach')).allowed, true);
    assert.equal((await check('u1', 'food_ai')).allowed, true);
  });

  it('fails open when the counter table is unreachable', async () => {
    aiDb.error = new Error('no such table: AiQuotaCounter');
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args);
    try {
      assert.equal((await check('u1', 'coach')).allowed, true);
    } finally {
      console.error = original;
    }
    assert.equal(errors.length, 1);
  });
});

describe(`ai usage logging [${TARGET}]`, () => {
  it('persists tokens, model and estimated cost per call', async () => {
    await aiUsageService.logAiUsage({
      userId: 'u1', feature: 'coach',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 500, cacheWriteTokens: 0 },
    });
    assert.equal(aiDb.logs.length, 1);
    const [row] = aiDb.logs;
    assert.equal(row.userId, 'u1');
    assert.equal(row.feature, 'coach');
    assert.equal(row.model, 'claude-sonnet-5-6');
    assert.equal(row.cacheReadTokens, 500);
    assert.equal(row.costUsd, aiUsage.estimateCostUsd({
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 500, cacheWriteTokens: 0,
    }));
  });

  it('a logging failure never throws into the request', async () => {
    aiDb.error = new Error('db down');
    const original = console.error;
    console.error = () => {};
    try {
      await aiUsageService.logAiUsage({ userId: 'u1', feature: 'food_ai', usage: aiUsage.EMPTY_USAGE });
    } finally {
      console.error = original;
    }
    assert.equal(aiDb.logs.length, 0);
  });

  it('warns in server logs on an unusually expensive call', async () => {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      await aiUsageService.logAiUsage({
        userId: 'u1', feature: 'coach',
        usage: { inputTokens: 200_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      });
    } finally {
      console.warn = original;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unusually expensive/);
  });
});

describe(`ai quotas + caching: the chat route [${TARGET}]`, () => {
  it('over the daily cap: friendly reply, Anthropic never called', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const { status, text, requests } = await chat(say('plan my week'), {
      quotaSeed: [{ feature: 'coach', bucket: `day:${today}`, count: aiUsage.AI_QUOTAS.coach.perDay }],
    });
    assert.equal(status, 200);
    assert.match(text, /pausing chat until tomorrow/);
    assert.doesNotMatch(text, /429|HTTP/);
    assert.equal(requests.length, 0);
  });

  it('under the cap: new model, cached static prefix, dynamic context separate', async () => {
    const { text, requests } = await chat(say('thanks'));
    assert.equal(text, 'ok');
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.model, 'claude-sonnet-5-6');
    assert.ok(Array.isArray(request.system));
    const [staticBlock, dynamicBlock] = request.system;
    assert.deepEqual(staticBlock.cache_control, { type: 'ephemeral' });
    assert.match(staticBlock.text, /personal trainer and nutrition coach/);
    // Nothing per-user in the cached prefix; date/profile live after it.
    assert.doesNotMatch(staticBlock.text, /Today's date|Test|261lbs/);
    assert.match(dynamicBlock.text, /Today's date is/);
    assert.equal(dynamicBlock.cache_control, undefined);
    await waitForLogs(1);
    assert.equal(aiDb.logs.length, 1);
  });

  it('tool path: cache breakpoint on the last tool, usage logged for both calls', async () => {
    const toolContent = [{ type: 'tool_use', id: 't1', name: 'set_nutrition_targets', input: { calories: 2350, reason: 'eval' } }];
    const { requests } = await chat(say('set my calories to 2350'), { toolContent });
    assert.equal(requests.length, 2);
    const tools = requests[0].tools;
    assert.deepEqual(tools[tools.length - 1].cache_control, { type: 'ephemeral' });
    assert.ok(tools.slice(0, -1).every((t) => t.cache_control === undefined));
    await waitForLogs(2);
    await tick();
    // One row for the tool-decision call, one for the streamed follow-up,
    // with streaming usage merged from message_start + message_delta.
    assert.equal(aiDb.logs.length, 2, JSON.stringify(aiDb.logs));
    for (const row of aiDb.logs) {
      assert.equal(row.feature, 'coach');
      assert.equal(row.inputTokens, 100);
      assert.equal(row.outputTokens, 20);
      assert.equal(row.cacheReadTokens, 500);
      assert.ok(row.costUsd > 0);
    }
  });

  it('usage logging failure does not break the reply', async () => {
    // Quota fails open and logging swallows, so chat still answers.
    const { status, text } = await chat(say('thanks'), { aiDbError: new Error('no such table') });
    assert.equal(status, 200);
    assert.equal(text, 'ok');
    await tick();
  });
});

describe(`ai quotas + caching: food analysis and migration [${TARGET}]`, () => {
  it('food service uses the new model, caches, and logs usage per user', () => {
    const source = readSource('src/lib/services/food-photo-service.ts');
    assert.match(source, /model: AI_MODEL/);
    assert.doesNotMatch(source, /claude-sonnet-4-6/);
    assert.match(source, /cache_control: \{ type: 'ephemeral' \}/);
    // Shared runFoodAnalysis runner logs once per attempt (incl. retry).
    assert.equal(source.match(/logAiUsage\(\{ userId, feature: 'food_ai'/g)?.length, 1);
    assert.match(source, /analyzeFoodPhoto\(\s*userId: string/);
    assert.match(source, /analyzeFoodDescription\(userId: string/);
  });

  it('both food routes gate on the shared food_ai quota with a friendly 429', () => {
    for (const route of ['analyze-photo', 'analyze-text']) {
      const source = readSource(`src/app/api/fitness/food-log/${route}/route.ts`);
      assert.match(source, /checkAiQuota\(userId, 'food_ai'\)/);
      assert.match(source, /status: 429/);
      assert.match(source, /error: quota\.message/);
    }
  });

  it('schema and migration create both tables with their indexes', () => {
    const schema = readSource('prisma/schema.prisma');
    assert.match(schema, /model AiQuotaCounter/);
    assert.match(schema, /@@unique\(\[userId, feature, bucket\]\)/);
    assert.match(schema, /model AiUsageLog/);
    const migration = readSource('scripts/migrate-fitness-tables.mjs');
    assert.match(migration, /CREATE TABLE IF NOT EXISTS "AiQuotaCounter"/);
    assert.match(migration, /CREATE TABLE IF NOT EXISTS "AiUsageLog"/);
    assert.match(migration, /AiUsageLog_userId_createdAt_idx/);
  });

  it('spend visibility is documented with queries', () => {
    const docs = readSource('docs/ai-usage.md');
    assert.match(docs, /FROM AiUsageLog/);
    assert.match(docs, /AiQuotaCounter/);
    assert.match(docs, /50/);
  });
});
