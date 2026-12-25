// Parses the markdown the coach writes into blocks for components/Markdown.tsx.
// Pure, so evals can run it. It covers what a coach reply uses, not all of
// CommonMark, and differs where that suits a chat better: single line breaks
// are kept, and text cut off mid-reply ("**Prote") shows no raw markers.

export interface Span {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  href?: string;
}

export interface ListItem {
  depth: number;
  /** The number of a numbered item, or null for a bullet. */
  number: number | null;
  spans: Span[];
}

export type Block =
  | { type: 'heading'; level: number; spans: Span[] }
  | { type: 'paragraph'; spans: Span[] }
  | { type: 'list'; items: ListItem[] }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'code'; text: string }
  | { type: 'rule' }
  /** `header` is empty when the table has no header row. Rows can be ragged. */
  | { type: 'table'; header: Span[][]; rows: Span[][][] };

// ---- Inline ----

type Style = Omit<Span, 'text'>;

const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);

function push(spans: Span[], text: string, style: Style) {
  if (!text) return;
  const last = spans[spans.length - 1];
  const same = last && last.bold === style.bold && last.italic === style.italic
    && last.strike === style.strike && last.code === style.code && last.href === style.href;
  if (same) last.text += text;
  else spans.push({ text, ...style });
}

function runLength(text: string, at: number): number {
  let end = at;
  while (text[end] === text[at]) end++;
  return end - at;
}

/** Where the `size` markers that close an emphasis opened before `from` start, or -1. */
function findClose(text: string, from: number, char: string, size: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '`') {
      const ticks = runLength(text, i);
      const end = text.indexOf('`'.repeat(ticks), i + ticks);
      i = (end === -1 ? i : end) + ticks - 1;
      continue;
    }
    if (text[i] !== char) continue;
    const run = runLength(text, i);
    const end = i + run;
    // A run of 2 inside *italic* is bold starting or ending, not the end of it.
    const fits = size === 1 ? run % 2 === 1 : run >= size;
    // "**Protein: **180" is common, so only single markers mind the space.
    const placed = size > 1 || (!isSpace(text[i - 1]) && !isWord(text[end]));
    if (fits && placed && end - size > from) return end - size;
    i = end - 1;
  }
  return -1;
}

function parseLine(text: string, style: Style, spans: Span[]) {
  let i = 0;
  while (i < text.length) {
    const c = text[i];

    if (c === '\\' && /[\\`*_{}[\]()#+\-.!|~>]/.test(text[i + 1] ?? '')) {
      push(spans, text[i + 1], style);
      i += 2;
      continue;
    }

    if (c === '`') {
      const ticks = runLength(text, i);
      const end = text.indexOf('`'.repeat(ticks), i + ticks);
      if (end !== -1) {
        push(spans, text.slice(i + ticks, end).trim(), { ...style, code: true });
        i = end + ticks;
      } else {
        push(spans, text.slice(i, i + ticks), style);
        i += ticks;
      }
      continue;
    }

    if (c === '[' || (c === '!' && text[i + 1] === '[')) {
      const link = /^!?\[([^\]]+)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/.exec(text.slice(i));
      if (link) {
        const opens = c === '[' && /^https?:\/\//i.test(link[2]);
        parseLine(link[1], opens ? { ...style, href: link[2] } : style, spans);
        i += link[0].length;
        continue;
      }
    }

    if (c === '*' || c === '_' || c === '~') {
      const run = runLength(text, i);
      const before = text[i - 1];
      const after = text[i + run];
      if (run <= 3 && !(c === '~' && run !== 2)) {
        // Inside a word only ** counts: 2*3*4 and upper_lower are plain text.
        const canOpen = !isWord(before) || (c === '*' && run === 2);
        const close = canOpen && (run > 1 || !isSpace(after)) ? findClose(text, i + run, c, run) : -1;
        const inner = text.slice(i + run, close);
        const spaced = isSpace(after) && isSpace(inner[inner.length - 1]); // 2 ** 3 ** 4
        const styled: Style = c === '~' ? { ...style, strike: true } : {
          ...style,
          ...(run !== 1 && { bold: true }),
          ...(run !== 2 && { italic: true }),
        };
        if (close !== -1 && !spaced) {
          parseLine(inner.trimStart(), styled, spans);
          i = close + run;
          continue;
        }
        if (run > 1 && !isWord(before) && !isSpace(after)) {
          // Never closed: still arriving, or cut off. Style the rest of the line.
          parseLine(text.slice(i + run), styled, spans);
          return;
        }
        if (run > 1 && c === '*' && (after === undefined || (!isSpace(before) && !isWord(after)))) {
          i += run; // A leftover closing marker.
          continue;
        }
      }
      push(spans, text.slice(i, i + run), style);
      i += run;
      continue;
    }

    push(spans, c, style);
    i++;
  }
}

/** Each line is parsed by itself, so a stray marker can't restyle a whole reply. */
export function parseInline(text: string): Span[] {
  const spans: Span[] = [];
  text.split(/\n|<br\s*\/?>/i).forEach((line, i) => {
    if (i > 0) push(spans, '\n', {});
    parseLine(line, {}, spans);
  });
  return spans;
}

// ---- Blocks ----

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*))?$/;
const TIGHT_HEADING = /^ {0,3}(#{2,6})([^\s#].*)$/; // "##Monday"
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const BULLET = /^(\s*)[-*+•](?:\s+(.*))?$/;
const NUMBERED = /^(\s*)(\d{1,3})[.)]\s+(.*)$/;
const DIVIDER_CELL = /^:?-*:?$/;

function splitRow(line: string): string[] {
  const cells = line.trim().replace(/\\\|/g, '\u0000').replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.map((cell) => cell.replace(/\u0000/g, '|').trim());
}

const isDivider = (line: string | undefined) =>
  !!line && line.includes('|') && line.includes('-') && splitRow(line).every((cell) => DIVIDER_CELL.test(cell));

/** A row with outer pipes, or a last line that is still being written. */
const isPipeRow = (lines: string[], i: number) => {
  const line = lines[i].trim();
  return line.startsWith('|') && (line.endsWith('|') || i === lines.length - 1);
};

const startsTable = (lines: string[], i: number) =>
  isPipeRow(lines, i) || (lines[i].includes('|') && isDivider(lines[i + 1]));

const startsBlock = (lines: string[], i: number) => {
  const line = lines[i];
  return FENCE.test(line) || HEADING.test(line) || TIGHT_HEADING.test(line) || RULE.test(line)
    || QUOTE.test(line) || startsTable(lines, i);
};

const listMatch = (line: string) => {
  const numbered = NUMBERED.exec(line);
  const bullet = numbered ? null : BULLET.exec(line);
  const match = numbered
    ? { indent: numbered[1].length, number: Number(numbered[2]), text: numbered[3] }
    : bullet && { indent: bullet[1].length, number: null, text: bullet[2] ?? '' };
  if (!match) return match;
  // Task-list items: "- [ ] weigh in" / "- [x] done" show a box, not the syntax.
  const task = /^\[([ xX])\]\s+/.exec(match.text);
  if (task) match.text = `${task[1] === ' ' ? '☐' : '☑'} ${match.text.slice(task[0].length)}`;
  return match;
};

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    // A last line of just "--" is a rule still being written.
    if (!line.trim() || (i === lines.length - 1 && line.trim() === '--')) { i++; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i]);
      i++;
      if (body.some((l) => l.trim())) blocks.push({ type: 'code', text: body.join('\n').trimEnd() });
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ type: 'rule' });
      i++;
      continue;
    }

    const heading = HEADING.exec(line) ?? TIGHT_HEADING.exec(line);
    if (heading) {
      const text = (heading[2] ?? '').replace(/(^|\s)#+\s*$/, '').trim();
      if (text) blocks.push({ type: 'heading', level: heading[1].length, spans: parseInline(text) });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (let q; i < lines.length && (q = QUOTE.exec(lines[i])); i++) body.push(q[1]);
      const inner = parseMarkdown(body.join('\n'));
      if (inner.length > 0) blocks.push({ type: 'quote', blocks: inner });
      continue;
    }

    if (startsTable(lines, i)) {
      const rows: string[][] = [];
      let header: string[] = [];
      if (isDivider(lines[i + 1])) {
        header = splitRow(line);
        i += 2;
      }
      for (; i < lines.length && lines[i].trim() && (header.length > 0 ? lines[i].includes('|') : isPipeRow(lines, i)); i++) {
        rows.push(splitRow(lines[i]));
      }
      const filled = rows.filter((row) => row.some(Boolean));
      if (header.some(Boolean) || filled.length > 0) {
        blocks.push({ type: 'table', header: header.map(parseInline), rows: filled.map((row) => row.map(parseInline)) });
      }
      continue;
    }

    if (listMatch(line)) {
      const raw: Array<{ depth: number; number: number | null; text: string }> = [];
      const indents: number[] = [];
      const lastNumber: Array<number | null> = [];
      while (i < lines.length) {
        if (!lines[i].trim()) {
          // A blank line only ends the list if what follows isn't part of it.
          const next = lines.findIndex((l, n) => n > i && l.trim());
          if (next === -1 || RULE.test(lines[next]) || !(listMatch(lines[next]) || /^\s{2,}/.test(lines[next]))) break;
          i = next;
        }
        if (startsBlock(lines, i)) break;
        const item = listMatch(lines[i]);
        if (item) {
          while (indents.length > 0 && item.indent < indents[indents.length - 1]) { indents.pop(); lastNumber.pop(); }
          // One space further in is sloppy alignment, not a sub-list.
          if (indents.length === 0 || item.indent > indents[indents.length - 1] + 1) { indents.push(item.indent); lastNumber.push(null); }
          const depth = indents.length - 1;
          const previous = lastNumber[depth];
          // "1. 1. 1." counts up, as markdown does.
          const number = item.number !== null && previous !== null ? Math.max(item.number, previous + 1) : item.number;
          if (number !== null) lastNumber[depth] = number;
          raw.push({ depth, number, text: item.text });
        } else if (/^\s{2,}/.test(lines[i])) {
          raw[raw.length - 1].text += `\n${lines[i].trim()}`;
        } else {
          break;
        }
        i++;
      }
      const items = raw.filter((item) => item.text.trim())
        .map(({ depth, number, text }) => ({ depth, number, spans: parseInline(text) }));
      if (items.length > 0) blocks.push({ type: 'list', items });
      continue;
    }

    const body = [line];
    for (i++; i < lines.length && lines[i].trim() && !startsBlock(lines, i) && !listMatch(lines[i]); i++) body.push(lines[i]);
    const spans = parseInline(body.map((l) => l.trimEnd()).join('\n'));
    if (spans.length > 0) blocks.push({ type: 'paragraph', spans });
  }
  return blocks;
}
