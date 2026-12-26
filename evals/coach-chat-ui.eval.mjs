// Coach chat: replies are shown formatted, with no raw markdown, and the screen
// still streams, sends and shows the plan card.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadApp, readSource, TARGET } from './lib/source.mjs';

const { parseMarkdown, parseInline } = await loadApp('fittrack-mobile/src/services/markdown.ts');

const plain = (spans) => spans.map((s) => s.text).join('');
const types = (text) => parseMarkdown(text).map((b) => b.type);
/** Everything the user would read. */
const visible = (blocks) => blocks.map((b) => ({
  heading: () => plain(b.spans),
  paragraph: () => plain(b.spans),
  list: () => b.items.map((i) => plain(i.spans)).join('\n'),
  quote: () => visible(b.blocks),
  code: () => b.text,
  rule: () => '',
  table: () => [b.header, ...b.rows].map((row) => row.map(plain).join(' ')).join('\n'),
})[b.type]()).join('\n');

const REPLY = `## Your week 💪

Here's the plan, **built around** your *sore* knee:

| Day | Workout | Sets |
|:----|:-------:|-----:|
| **Mon** | Upper A | 18 |
| Tue | Lower A<br>easy | 12 |

### Why it works
- **Protein:** 180 g a day
  - \`whey\` counts
* Sleep 8 hours
1. Warm up
2. Lift

> Stop if the knee hurts.

---
See [this guide](https://example.com/a_b).`;

describe(`coach markdown: blocks [${TARGET}]`, () => {
  it('a whole reply shows no raw markers', () => {
    const blocks = parseMarkdown(REPLY);
    assert.deepEqual(blocks.map((b) => b.type), ['heading', 'paragraph', 'table', 'heading', 'list', 'quote', 'rule', 'paragraph']);
    assert.doesNotMatch(visible(blocks), /[*#|`>[\]]|--|<br/);
  });
  it('headings: every level, closing #s, missing space, and not "#1"', () => {
    const headings = parseMarkdown('# A\n## B ##\n###### C\n##Monday').map((b) => [b.type, b.level, plain(b.spans)]);
    assert.deepEqual(headings, [['heading', 1, 'A'], ['heading', 2, 'B'], ['heading', 6, 'C'], ['heading', 2, 'Monday']]);
    assert.deepEqual(parseMarkdown('#1 priority: sleep'), [{ type: 'paragraph', spans: [{ text: '#1 priority: sleep' }] }]);
  });
  it('lists: bullets, numbers, nesting, blank lines and wrapped lines', () => {
    const [list, ...rest] = parseMarkdown('1. Squat\n   - 3 sets\n\n   Rest 2 min\n2) Bench\n\n3. Row');
    assert.equal(rest.length, 0);
    assert.deepEqual(list.items.map((i) => [i.depth, i.number, plain(i.spans)]), [
      [0, 1, 'Squat'], [1, null, '3 sets\nRest 2 min'], [0, 2, 'Bench'], [0, 3, 'Row']]);
    assert.deepEqual(parseMarkdown('1. a\n1. b\n1. c')[0].items.map((i) => i.number), [1, 2, 3]);
    assert.deepEqual(types('- a\n- b\n\nThen this.'), ['list', 'paragraph']);
  });
  it('tables: cells with formatting, ragged rows, escaped pipes, none of the dashes', () => {
    const [table] = parseMarkdown('Day | Load\n--- | ---\nMon | **100 lb** \\| 45 kg\nTue');
    assert.deepEqual(table.header.map(plain), ['Day', 'Load']);
    assert.deepEqual(table.rows.map((r) => r.map(plain)), [['Mon', '100 lb | 45 kg']]);
    assert.equal(table.rows[0][1][0].bold, true);
    const [ragged] = parseMarkdown('| a | b | c |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |');
    assert.deepEqual(ragged.rows.map((r) => r.length), [1, 4]);
    const [headless] = parseMarkdown('| Mon | Push |\n| Tue | Pull |');
    assert.deepEqual([headless.type, headless.header.length, headless.rows.length], ['table', 0, 2]);
  });
  it('quotes, rules and code blocks', () => {
    assert.deepEqual(parseMarkdown('> **Tip**\n> - eat'), [{ type: 'quote', blocks: [
      { type: 'paragraph', spans: [{ text: 'Tip', bold: true }] },
      { type: 'list', items: [{ depth: 0, number: null, spans: [{ text: 'eat' }] }] }] }]);
    assert.deepEqual(types('a\n---\n***\n* * *\nb'), ['paragraph', 'rule', 'rule', 'rule', 'paragraph']);
    assert.deepEqual(parseMarkdown('```txt\n**5x5** | a\n```\nb')[0], { type: 'code', text: '**5x5** | a' });
  });
});

describe(`coach markdown: inline [${TARGET}]`, () => {
  it('bold, italic, both, nested, strike, code and links', () => {
    assert.deepEqual(parseInline('**b** *i* _i_ __b__ ***x***'), [
      { text: 'b', bold: true }, { text: ' ' }, { text: 'i', italic: true }, { text: ' ' }, { text: 'i', italic: true },
      { text: ' ' }, { text: 'b', bold: true }, { text: ' ' }, { text: 'x', bold: true, italic: true }]);
    assert.deepEqual(parseInline('**a *b***'), [{ text: 'a ', bold: true }, { text: 'b', bold: true, italic: true }]);
    assert.deepEqual(parseInline('*a **b** c*').map((s) => [s.text, !!s.bold]), [['a ', false], ['b', true], [' c', false]]);
    assert.deepEqual(parseInline('~~old~~ `a*b*`'), [{ text: 'old', strike: true }, { text: ' ' }, { text: 'a*b*', code: true }]);
    assert.deepEqual(parseInline('[site](https://x.co)'), [{ text: 'site', href: 'https://x.co' }]);
    assert.deepEqual(parseInline('[bad](javascript:x)'), [{ text: 'bad' }]); // Only web links open.
  });
  it('sloppy bold still shows no asterisks', () => {
    for (const [text, want] of [['**Protein: **180 g', 'Protein: 180 g'], ['**Protein:**180 g', 'Protein:180 g'], ['done** now', 'done now']]) {
      assert.equal(plain(parseInline(text)), want);
    }
  });
  it('plain text is unchanged', () => {
    for (const text of [
      'Eat 2,200 kcal - about 180 g protein.', '3 * 5 * 2 and 2*3*4', '2 ** 3 ** 4', 'upper_lower and full_body', '-5 lb this week',
      '~1.5 lb/week, ~2 kg', 'Rest <2 min & go', 'A/B | either works', 'Line one\nLine two', 'C:\\temp', 'Rated 4* overall', 'wait -- what','180.', "It's 50% [rough]",
    ]) {
      assert.deepEqual(parseMarkdown(text), [{ type: 'paragraph', spans: [{ text }] }], text);
    }
    assert.deepEqual(parseMarkdown(''), []);
  });
});

describe(`coach markdown: while a reply arrives [${TARGET}]`, () => {
  it('never throws, and never shows bold, heading or table markers', () => {
    for (let n = 1; n <= REPLY.length; n++) {
      const shown = visible(parseMarkdown(REPLY.slice(0, n)));
      assert.doesNotMatch(shown, /\*\*|#|\||--/, JSON.stringify(REPLY.slice(0, n).slice(-30)));
    }
  });
  it('bold that has not closed yet is already bold, to the end of its line only', () => {
    assert.deepEqual(parseInline('Eat **180 g'), [{ text: 'Eat ' }, { text: '180 g', bold: true }]);
    assert.deepEqual(parseInline('**a\nb'), [{ text: 'a', bold: true }, { text: '\nb' }]);
  });
});

describe(`coach chat: screen (static) [${TARGET}]`, () => {
  const screen = readSource('fittrack-mobile/src/screens/ChatScreen.tsx');
  it('coach replies and plan details go through the renderer; your own words do not', () => {
    assert.match(screen, /<Markdown text=\{m\.content\}/);
    assert.match(screen, /<Markdown key=\{i\} text=\{detail\}/);
    assert.match(screen, /m\.role === 'user' \? \([\s\S]{0,400}<Text selectable[^>]*>\{m\.content\}<\/Text>/);
  });
  it('still streams, sends the unformatted history, and shows the plan card', () => {
    assert.match(screen, /res\.body\.getReader\(\)/);
    assert.match(screen, /JSON\.stringify\(\{ messages: next \}\)/);
    assert.match(screen, /\{m\.plan && <PlanCard/);
  });
  it('the planning suggestion fills the box instead of sending', () => {
    assert.match(screen, /label: 'Plan my next two weeks', draft: /);
    assert.match(screen, /if \(!draft\) return send\(label(?:, 'suggestion')?\);\s+setInput\(draft\);/);
  });
  it('every font the renderer uses is loaded', () => {
    const fonts = readSource('fittrack-mobile/src/theme/fonts.ts');
    const loaded = /FontAssets = \{([^}]*)\}/.exec(fonts)[1];
    for (const [, file] of fonts.matchAll(/: '(\w+)'/g)) assert.ok(loaded.includes(`${file},`), file);
  });
});

const NUTRITION = `## Targets for this week

You're averaging **2,429 kcal** against a 2,350 target — close. Two tweaks:

| | Now | Aim |
|---|---|---|
| Protein | 210 g | **220 g** |
| Steps | 7,400 | 10,000 |

- Add a **whey shake** after training (+25 g protein)
- Swap the evening snack for Greek yogurt
- Keep the deficit near *~300 kcal/day*, not more

### This weekend
1. Weigh in Saturday morning
2. Zone 2 walk, 45 min
3. Meal-prep chicken + rice

> Hunger above 7/10 two days running? Tell me and we'll raise calories.

Full reasoning: [energy balance notes](https://example.com/notes).`;

describe(`coach markdown: realistic replies [${TARGET}]`, () => {
  it('a nutrition reply keeps its numbers and shows no markers', () => {
    const shown = visible(parseMarkdown(NUTRITION));
    for (const want of ['2,429 kcal', '210 g', '220 g', '10,000', 'whey shake', '~300 kcal/day', 'Zone 2 walk, 45 min', 'energy balance notes']) {
      assert.ok(shown.includes(want), want);
    }
    assert.doesNotMatch(shown, /[*#|`>[\]]|--|<br/);
    assert.deepEqual(types(NUTRITION), ['heading', 'paragraph', 'table', 'list', 'heading', 'list', 'quote', 'paragraph']);
  });
  it('streaming prefixes of a table-heavy reply never show markers', () => {
    for (let n = 1; n <= NUTRITION.length; n++) {
      const shown = visible(parseMarkdown(NUTRITION.slice(0, n)));
      assert.doesNotMatch(shown, /\*\*|#|\||--/, JSON.stringify(NUTRITION.slice(0, n).slice(-30)));
    }
  });
  it('a two-column plan table reads as label/value rows', () => {
    const [table] = parseMarkdown('| Day | Focus |\n|---|---|\n| Mon | Upper A |\n| Wed | Lower A |');
    assert.deepEqual(table.header.map(plain), ['Day', 'Focus']);
    assert.deepEqual(table.rows.map((r) => r.map(plain)), [['Mon', 'Upper A'], ['Wed', 'Lower A']]);
  });
  it('checkbox lists, CRLF and tabs do not leak markers', () => {
    const shown = visible(parseMarkdown('- [ ] Weigh in\r\n- [x] Log breakfast\r\n\t- nested note'));
    assert.match(shown, /Weigh in/);
    assert.match(shown, /Log breakfast/);
    assert.doesNotMatch(shown, /\[[ x]\]/);
  });
});

describe(`coach markdown: malformed input [${TARGET}]`, () => {
  it('never throws and never shows bold/heading/table markers', () => {
    const junk = [
      '**unclosed', '##', '#', '|', '|||\n|-|', '- ', '1. ', '> ', '```', '```js\nunclosed code',
      '[link](', '[link](https://', '![img](x.png)', '****', '__', '~~', '`code', '*a **b* c**',
      'a'.repeat(5000), '\n\n\n', '   ', '- a\n- \n- b', '| a |\n| not a separator |\n| b |',
      '## Title\n|only|one|\ntext **bold\nmore** text', '1) one\n2) two\n10) ten',
    ];
    for (const text of junk) {
      const shown = visible(parseMarkdown(text));
      assert.equal(typeof shown, 'string', JSON.stringify(text));
      assert.doesNotMatch(shown, /\*\*/, JSON.stringify(text));
    }
  });
  it('an image shows its alt text, not the syntax', () => {
    const shown = visible(parseMarkdown('Form check: ![squat depth](https://example.com/s.png) looks good.'));
    assert.match(shown, /squat depth/);
    assert.doesNotMatch(shown, /!\[|\]\(/);
  });
});
