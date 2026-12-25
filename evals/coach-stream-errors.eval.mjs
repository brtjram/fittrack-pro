// Coach chat: a failure while streaming must reach the user as an apology.
// Runs the real handler with a fake Anthropic. It does not run Next.js, so what
// it proves is "status 200 and a body that reads to the end with an apology".
// Before the fix the body itself broke, which users saw as HTTP 500.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chat, PLAN_MARKER } from './lib/chat-route.mjs';
import { TARGET } from './lib/source.mjs';

const say = (content) => [{ role: 'user', content }];
const toolContent = [{ type: 'tool_use', id: 't1', name: 'set_nutrition_targets', input: { calories: 2350, reason: 'eval' } }];
const streamError = new Error('529 overloaded');

function assertApology(result) {
  assert.equal(result.readError, null, `response body broke: ${result.readError?.message}`);
  assert.equal(result.status, 200);
  assert.match(result.text, /Sorry, I hit a snag/);
  assert.ok(result.logged.flat().includes(streamError), 'the original error should be logged');
}

describe(`coach stream errors [${TARGET}]`, () => {
  it('failure before any text: apology', async () => {
    assertApology(await chat(say('thanks'), { chunks: [], streamError }));
  });

  it('failure mid-reply: keeps the partial text, then apologizes', async () => {
    const result = await chat(say('thanks'), { chunks: ['Great ', 'work'], streamError });
    assertApology(result);
    assert.ok(result.text.startsWith('Great work'));
  });

  it('failure after a tool succeeded: apology, and the plan card still arrives', async () => {
    const result = await chat(say('Apply the plan'), { toolContent, chunks: [], streamError });
    assertApology(result);
    const [prose, card] = result.text.split(PLAN_MARKER);
    assert.match(prose, /Sorry/);
    assert.equal(JSON.parse(card).calories, 2350);
  });

  // Already worked before the fix; guards against regressing it.
  it('failure before streaming starts: apology', async () => {
    assertApology(await chat(say('Apply the plan'), { createError: streamError }));
  });

  it('no failure: no apology', async () => {
    const result = await chat(say('thanks'), { chunks: ['Great ', 'work'] });
    assert.equal(result.text, 'Great work');
    assert.deepEqual(result.logged, []);
  });
});
