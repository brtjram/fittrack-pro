// Coach tool-call narration: "[Calling save_coaching_instructions: ...]"
// blocks the model writes into its reply (seen on device, build 36) must
// never reach the user or the stored thread, while legitimate brackets do.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { auth, chat, narration, route, threadDb } from './lib/chat-route.mjs';
import { TARGET } from './lib/source.mjs';

const { NarrationFilter, stripToolNarration } = narration;
const say = (content) => [{ role: 'user', content }];

// From Bharath's screenshots, Dec 25 2026.
const SCREENSHOT_1 = `I'll save that now so all future workouts and coaching use plain language instead of zone jargon.

[Calling save_coaching_instructions: "Describe cardio sessions in plain, conversational language — not heart rate zone labels. Use terms like 'easy run,' 'comfortable-pace run,' or 'steady-state cardio.' Always include a simple effort cue like: 'You should be able to hold a full conversation. If you're gasping, slow down.' Never use 'Zone 2' or similar zone terminology in workout descriptions."]

✅ **Saved!** From now on, your cardio sessions will be described as easy runs.`;
const SCREENSHOT_2 = `[Calling schedule_workout_plan with upper_lower split, 10000 steps/day, 1 cardio session]

✅ **This week's plan is locked in!** Here's what's scheduled:`;

beforeEach(() => {
  threadDb.rows = [];
  threadDb.error = null;
  auth.userId = 'eval-user';
});

describe(`tool narration: stripping [${TARGET}]`, () => {
  it('removes the screenshot blocks, keeping the conversation around them', () => {
    assert.equal(stripToolNarration(SCREENSHOT_1),
      "I'll save that now so all future workouts and coaching use plain language instead of zone jargon.\n\n✅ **Saved!** From now on, your cardio sessions will be described as easy runs.");
    assert.equal(stripToolNarration(SCREENSHOT_2),
      "✅ **This week's plan is locked in!** Here's what's scheduled:");
  });

  it('parentheses, no args, and mid-sentence variants', () => {
    assert.equal(stripToolNarration('Saving that. (Calling remember_insight) Done.'), 'Saving that. Done.');
    assert.equal(stripToolNarration('[Calling set_nutrition_targets]'), '');
    assert.equal(stripToolNarration('Let me lock that in [Calling set_nutrition_targets: 2350 kcal] for you.'),
      'Let me lock that in for you.');
    assert.equal(stripToolNarration('Done [calling schedule_workout_plan] — check Train.'),
      'Done — check Train.');
  });

  it('several blocks in one reply', () => {
    assert.equal(
      stripToolNarration('On it.\n\n[Calling set_ai_coach_goal: "Marathon"]\n\n[Calling set_nutrition_targets: 2350]\n\n[Calling schedule_workout_plan]\n\nAll set.'),
      'On it.\n\nAll set.');
  });

  it('quoted args may contain brackets, apostrophes and newlines', () => {
    assert.equal(
      stripToolNarration(`Before.\n\n[Calling save_coaching_instructions: "Use [easy] runs;\ndon't say 'Zone 2' [ever]"]\n\nAfter.`),
      'Before.\n\nAfter.');
    assert.equal(
      stripToolNarration(`Before. [Calling remember_insight: 'Knees hurt [left] — don't push'] After.`),
      'Before. After.');
    assert.equal(
      stripToolNarration('Before. [Calling schedule_workout_plan: {"cardioSessions": [{"name": "Easy run"}]}] After.'),
      'Before. After.');
  });

  it('a reply that ends inside a narration block drops the fragment', () => {
    assert.equal(stripToolNarration('Saving now.\n\n[Calling save_coaching_instructions: "Describe cardio'),
      'Saving now.');
  });

  it('legitimate brackets and parentheses survive untouched', () => {
    for (const text of [
      '- [ ] Easy run\n- [x] Upper body',
      'Studies show it helps [1]. Keep protein high (about 220g).',
      '[Calling all runners] — easy pace today, full conversation effort.',
      'Your [plan](https://example.com/plan) is ready (upper/lower split).',
      'Call it (calling it now): this week will feel easier.',
      'Zone 2 (easy, conversational) twice a week.',
    ]) {
      assert.equal(stripToolNarration(text), text, text);
    }
  });

  it('plain replies are unchanged apart from outer whitespace; stripping is idempotent', () => {
    const reply = 'Great work.\n\n- Bench 3×8\n- Rows 3×10\n\nKeep 2 in reserve.';
    assert.equal(stripToolNarration(reply), reply);
    assert.equal(stripToolNarration(`\n${reply}\n`), reply);
    assert.equal(stripToolNarration(stripToolNarration(SCREENSHOT_1)), stripToolNarration(SCREENSHOT_1));
  });
});

describe(`tool narration: streaming [${TARGET}]`, () => {
  const streamed = (chunks) => {
    const filter = new NarrationFilter();
    return chunks.map((c) => filter.push(c)).join('') + filter.flush();
  };

  it('every two-chunk split of the screenshot reply cleans identically', () => {
    const expected = stripToolNarration(SCREENSHOT_1);
    for (let i = 0; i <= SCREENSHOT_1.length; i++) {
      assert.equal(streamed([SCREENSHOT_1.slice(0, i), SCREENSHOT_1.slice(i)]), expected, `split at ${i}`);
    }
  });

  it('character-by-character streaming, narration and legitimate brackets alike', () => {
    for (const text of [SCREENSHOT_2, '- [ ] Easy run (conversational)\n- [x] Done [1]']) {
      assert.equal(streamed([...text]), stripToolNarration(text));
    }
  });

  it('nothing narration-shaped is emitted before it resolves', () => {
    const filter = new NarrationFilter();
    assert.equal(filter.push('Saving now.\n\n[Call'), 'Saving now.');
    assert.equal(filter.push('ing save_coaching_instructions: "plain language'), '');
    assert.equal(filter.push('"]\n\n✅ Saved!'), '\n\n✅ Saved!');
    assert.equal(filter.flush(), '');
  });

  it('ordinary text is not held back once it is clearly not narration', () => {
    const filter = new NarrationFilter();
    assert.equal(filter.push('Easy (Zone'), 'Easy (Zone');
    assert.equal(filter.push(' 2) today [see plan]'), ' 2) today [see plan]');
    assert.equal(filter.flush(), '');
  });
});

describe(`tool narration: the route [${TARGET}]`, () => {
  it('the system prompt forbids narrating tool use', async () => {
    const { requests } = await chat(say('thanks'));
    const system = Array.isArray(requests[0].system)
      ? requests[0].system.map((b) => b.text).join('\n')
      : requests[0].system;
    assert.match(system, /Never narrate your tool use/);
    assert.match(system, /\[Calling save_coaching_instructions/);
  });

  it('streamed replies are cleaned before the client and the thread see them', async () => {
    const { text } = await chat(say('save that'), {
      chunks: ['Saving now.\n\n[Calling save_coach', 'ing_instructions: "plain language"]\n\n✅ Saved!'],
    });
    assert.equal(text, 'Saving now.\n\n✅ Saved!');
    assert.deepEqual(threadDb.rows.map((r) => r.content), ['save that', 'Saving now.\n\n✅ Saved!']);
  });

  it('the follow-up after a real tool call is cleaned too', async () => {
    const { text } = await chat(say('set my calories to 2350'), {
      toolContent: [{ type: 'tool_use', id: 't1', name: 'set_nutrition_targets', input: { calories: 2350, reason: 'eval' } }],
      chunks: ['[Calling set_nutrition_targets: 2350]\n\n✅ Targets set.'],
    });
    assert.ok(text.startsWith('✅ Targets set.'), text);
    assert.ok(!text.includes('Calling'), text);
    assert.ok(!threadDb.rows.some((r) => r.content.includes('Calling')));
  });

  it('a non-streamed reply with narration is cleaned', async () => {
    // No tool block in the first pass: the route returns its text directly.
    const { text } = await chat(say('adjust my plan'), {
      toolContent: [{ type: 'text', text: '[Calling schedule_workout_plan]\n\nYour plan is ready.' }],
    });
    assert.equal(text, 'Your plan is ready.');
    assert.ok(!threadDb.rows.some((r) => r.content.includes('Calling')));
  });

  it('narration stored before this fix is cleaned when the thread is restored', async () => {
    threadDb.rows.push(
      { id: 'u1', userId: 'eval-user', role: 'user', content: 'yes please', createdAt: new Date() },
      { id: 'a1', userId: 'eval-user', role: 'assistant', content: SCREENSHOT_2, createdAt: new Date() },
    );
    const { messages } = await (await route.GET()).json();
    assert.deepEqual(messages, [
      { role: 'user', content: 'yes please' },
      { role: 'assistant', content: "✅ **This week's plan is locked in!** Here's what's scheduled:" },
    ]);
  });
});
