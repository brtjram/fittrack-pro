// Coach chat: the app posts its UI message objects back, including `plan` card
// data, which Anthropic rejects. Checks what the real handler forwards.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chat, offPlan } from './lib/chat-route.mjs';
import { TARGET } from './lib/source.mjs';

const plan = { calories: 2350, protein: 220, split: 'upper_lower', applied: ['Nutrition targets'] };
const toolCall = [{ type: 'tool_use', id: 't1', name: 'set_nutrition_targets', input: { calories: 2350, reason: 'eval' } }];

// The route picks a path by keyword: "thanks" streams directly, "apply the
// plan" goes through the tool call first.
const history = (last) => [
  { role: 'user', content: 'Set me to 2350 calories' },
  { role: 'assistant', content: 'Done, targets saved.', plan, id: 'ui-1' },
  { role: 'user', content: last },
];
const clean = (last) => history(last).map(({ role, content }) => ({ role, content }));

describe(`coach message sanitizing [${TARGET}]`, () => {
  it('streaming path: strips plan/UI fields', async () => {
    const { requests, text } = await chat(history('thanks'));
    assert.deepEqual(requests[0].messages, clean('thanks'));
    assert.equal(text, 'ok');
  });

  it('tool path: strips plan/UI fields from both requests', async () => {
    const { requests } = await chat(history('Apply the plan'), { toolContent: toolCall });
    assert.deepEqual(requests[0].messages, clean('Apply the plan'));
    assert.equal(requests.length, 2, 'the follow-up request should have been sent');
    assert.deepEqual(requests[1].messages.slice(0, 3), clean('Apply the plan'));
  });

  it('drops empty, whitespace-only and missing content', async () => {
    const { requests } = await chat([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: ' \n ' },
      { role: 'assistant' },
      { role: 'user', content: 'thanks' },
    ]);
    assert.deepEqual(requests[0].messages, [
      { role: 'user', content: 'hello' },
      { role: 'user', content: 'thanks' },
    ]);
  });

  it('keeps role, order and exact content', async () => {
    const messages = [
      { role: 'user', content: '  spaced\nand multi-line  ' },
      { role: 'assistant', content: 'Hi — 💪 "quoted"' },
      { role: 'user', content: 'thanks' },
    ];
    const { requests } = await chat(messages);
    assert.deepEqual(requests[0].messages, messages);
  });
});

describe(`coach off-plan context [${TARGET}]`, () => {
  it('recent off-plan exercise reaches the uncached block, not the cached one', async () => {
    offPlan.context = 'Recent exercise outside the plan:\n- 2026-12-27: Swim 45 min, moderate — planned that day: Easy Run (done)\nTreat this as real training that counts.';
    try {
      const { requests } = await chat([{ role: 'user', content: 'I swam instead of running today' }]);
      const [cached, dynamic] = requests[0].system;
      assert.equal(cached.cache_control?.type, 'ephemeral');
      assert.doesNotMatch(cached.text, /Swim 45 min/);
      assert.match(dynamic.text, /Swim 45 min, moderate/);
      assert.equal(dynamic.cache_control, undefined);
    } finally {
      offPlan.context = null;
    }
  });

  it('no off-plan exercise, no block', async () => {
    const { requests } = await chat([{ role: 'user', content: 'thanks' }]);
    assert.doesNotMatch(requests[0].system[1].text, /outside the plan/);
  });
});
