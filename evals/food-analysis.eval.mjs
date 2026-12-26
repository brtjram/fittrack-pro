// Food AI analysis vs Sonnet 5.6 request rules (Dec 26, 2026 outage).
// The model bump to claude-sonnet-5-6 broke meal logging: that model
// rejects forced tool use (tool_choice {type:'tool'|'any'}) with a 400,
// and both food paths forced log_food_items. Coach chat used 'auto' and
// kept working. These evals run the real food service against a fake
// Anthropic that enforces the 5.6 rules, so the regression class is caught.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const calls = [];
const usageLogs = [];
let scripted = [];

class FakeAnthropic {
  constructor() {
    this.messages = {
      create: async (params) => {
        calls.push(params);
        // Sonnet 5.6 request rules (migration guide, Dec 21 2026).
        if (params.tool_choice && !['auto', 'none'].includes(params.tool_choice.type)) {
          const err = new Error(`tool_choice: type "${params.tool_choice.type}" not supported for this model.`);
          err.status = 400;
          throw err;
        }
        if (params.thinking && params.thinking.type !== 'adaptive') {
          const err = new Error('thinking: only adaptive thinking is supported for this model.');
          err.status = 400;
          throw err;
        }
        for (const key of ['temperature', 'top_p', 'top_k']) {
          if (key in params) {
            const err = new Error(`${key}: not supported for this model.`);
            err.status = 400;
            throw err;
          }
        }
        const next = scripted.shift();
        if (!next) throw new Error('FakeAnthropic: no scripted response');
        return next;
      },
    };
  }
}

const toolReply = (items) => ({
  content: [
    { type: 'thinking', thinking: 'estimating' },
    { type: 'tool_use', name: 'log_food_items', input: { items } },
  ],
  usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
});
const textReply = () => ({
  content: [
    { type: 'thinking', thinking: 'estimating' },
    { type: 'text', text: 'That is about 68 kcal.' },
  ],
  usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
});
const eggWhites = [{
  name: 'Boiled egg whites', servingDescription: '4 whites', servingSizeG: 132,
  calories: 68, protein: 14.4, carbs: 1, fat: 0.2, confidence: 'high',
}];

const food = await loadApp('src/lib/services/food-photo-service.ts', {
  '@anthropic-ai/sdk': { default: FakeAnthropic },
  '@/lib/algorithms/ai-usage': {
    AI_MODEL: 'claude-sonnet-5-6',
    normalizeUsage: (u) => ({
      inputTokens: u?.input_tokens ?? 0,
      outputTokens: u?.output_tokens ?? 0,
      cacheReadTokens: u?.cache_read_input_tokens ?? 0,
      cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
    }),
  },
  '@/lib/services/ai-usage-service': {
    logAiUsage: async (entry) => { usageLogs.push(entry); },
  },
});

beforeEach(() => {
  calls.length = 0;
  usageLogs.length = 0;
  scripted = [];
});

describe(`food analysis: Sonnet 5.6 request shape [${TARGET}]`, () => {
  it('text description ("4 boiled egg whites") analyzes without forced tool use', async () => {
    scripted = [toolReply(eggWhites)];
    const result = await food.analyzeFoodDescription('u1', '4 boiled egg whites');
    assert.deepEqual(result.items, eggWhites);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].tool_choice, { type: 'auto' });
    assert.equal(calls[0].model, 'claude-sonnet-5-6');
    // Thinking counts toward max_tokens on 5.6; 1500 could starve the tool call.
    assert.ok(calls[0].max_tokens >= 4096);
    assert.equal(usageLogs.length, 1);
    assert.equal(usageLogs[0].feature, 'food_ai');
  });

  it('photo analysis uses the same legal request shape', async () => {
    scripted = [toolReply(eggWhites)];
    const result = await food.analyzeFoodPhoto('u1', 'aGVsbG8=', 'image/jpeg');
    assert.deepEqual(result.items, eggWhites);
    assert.deepEqual(calls[0].tool_choice, { type: 'auto' });
    assert.equal(calls[0].messages[0].content[0].type, 'image');
  });

  it('tool is strict with additionalProperties:false on every object', async () => {
    scripted = [toolReply(eggWhites)];
    await food.analyzeFoodDescription('u1', '4 boiled egg whites');
    const tool = calls[0].tools[0];
    assert.equal(tool.strict, true);
    assert.equal(tool.input_schema.additionalProperties, false);
    assert.equal(tool.input_schema.properties.items.items.additionalProperties, false);
  });

  it('retries once with an explicit reminder if the model replies in text', async () => {
    scripted = [textReply(), toolReply(eggWhites)];
    const result = await food.analyzeFoodDescription('u1', '4 boiled egg whites');
    assert.deepEqual(result.items, eggWhites);
    assert.equal(calls.length, 2);
    assert.match(calls[1].messages.at(-1).content, /calling the log_food_items tool/);
    assert.equal(usageLogs.length, 2); // both attempts cost money; both logged
  });

  it('fails with the friendly message after two text replies, no third call', async () => {
    scripted = [textReply(), textReply()];
    await assert.rejects(
      food.analyzeFoodDescription('u1', '4 boiled egg whites'),
      /Could not identify any food items/,
    );
    assert.equal(calls.length, 2);
  });

  it('no Anthropic call site in the app forces tool use or sets sampling/thinking-off', () => {
    for (const file of [
      'src/lib/services/food-photo-service.ts',
      'src/app/api/chat/route.ts',
    ]) {
      const source = readSource(file);
      assert.doesNotMatch(source, /tool_choice:\s*\{\s*type:\s*'(tool|any)'/, file);
      assert.doesNotMatch(source, /\b(temperature|top_p|top_k):/, file);
      assert.doesNotMatch(source, /thinking:\s*\{\s*type:\s*'(disabled|between_tools)'/, file);
    }
  });

  it('every Anthropic call site sizes max_tokens for always-on thinking', () => {
    // Coach tool-decision, follow-up stream, normal stream, food runner:
    // 4 call sites, none may starve thinking + answer at the old 1024/1500.
    let sites = 0;
    for (const file of [
      'src/lib/services/food-photo-service.ts',
      'src/app/api/chat/route.ts',
    ]) {
      const source = readSource(file);
      for (const match of source.matchAll(/max_tokens:\s*(\d+)/g)) {
        sites++;
        assert.ok(Number(match[1]) >= 4096, `${file}: max_tokens ${match[1]}`);
      }
    }
    assert.equal(sites, 4);
  });

  it('both food routes log the error server-side before returning 500', () => {
    for (const route of ['analyze-photo', 'analyze-text']) {
      const source = readSource(`src/app/api/fitness/food-log/${route}/route.ts`);
      assert.match(source, /console\.error\('\[food-log\//, route);
    }
  });
});
