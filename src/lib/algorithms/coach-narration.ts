// The coach sometimes narrates its own tool use in the reply text, e.g.
//   [Calling save_coaching_instructions: "Describe cardio sessions ..."]
//   [Calling schedule_workout_plan with upper_lower split, 10000 steps/day]
// That reads as machinery leaking into the conversation. The system prompt
// tells it not to; this is the safety net that removes it anyway, from both
// the streamed reply and the stored thread.
//
// Only a bracketed/parenthesised "Calling <snake_case_tool> ..." block is
// narration. Legitimate brackets — checkboxes, citations, links, "[Calling
// all runners]" — are left alone, which is why the tool name must contain
// an underscore: every real tool name does, ordinary words don't.

const CONFIRMED = /^[\[(]\s*calling\s+[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?=[\s:\[(\])])/i;
// A suffix that could still grow into a narration block as more text streams
// in: the bracket, a prefix of "calling", or "calling" plus a tool name that
// hasn't shown its underscore or closing delimiter yet.
const PARTIAL = /^[\[(]\s*(?:c|ca|cal|call|calli|callin|calling(?:\s+(?:[a-z][a-z0-9_]*)?)?)?$/i;

/** Index just past the narration block starting at `start`, or -1 if it hasn't closed yet. */
function blockEnd(text: string, start: number): number {
  const open = text[start];
  const close = open === '[' ? ']' : ')';
  let depth = 0;
  let inDouble = false;
  let inSingle = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inDouble) {
      if (c === '"' && text[i - 1] !== '\\') inDouble = false;
      continue;
    }
    if (inSingle) {
      // An apostrophe inside the quote ("don't") isn't the end of it: only a
      // quote followed by space, punctuation or the closing bracket is.
      if (c === "'" && (i + 1 >= text.length || /[\s\]).,;:]/.test(text[i + 1]))) inSingle = false;
      continue;
    }
    if (c === '"') inDouble = true;
    else if (c === "'" && /[\s:=(\[]/.test(text[i - 1] ?? ' ')) inSingle = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Removes narration blocks from a streaming reply. Text is held back only
 * while it could still turn out to be narration (or trailing whitespace,
 * whose fate depends on what follows a removed block); everything else is
 * emitted as it arrives. Concatenating push() results plus flush() gives
 * the cleaned reply, trimmed at both ends.
 */
export class NarrationFilter {
  private buffer = '';
  private heldWhitespace = '';
  private droppedBlock = false;
  private emittedAny = false;

  push(chunk: string): string {
    this.buffer += chunk;
    return this.drain(false);
  }

  flush(): string {
    const out = this.drain(true);
    this.heldWhitespace = '';
    return out;
  }

  private drain(final: boolean): string {
    let out = '';
    for (;;) {
      const start = this.narrationStart(final);
      if (start === -1) {
        out += this.appendClean(this.buffer);
        this.buffer = '';
        return out;
      }
      out += this.appendClean(this.buffer.slice(0, start));
      const end = blockEnd(this.buffer, start);
      if (end === -1) {
        if (!final) {
          this.buffer = this.buffer.slice(start);
          return out;
        }
        // The reply ended inside a narration block: it's a fragment of
        // machinery, not something to show or store.
        this.buffer = '';
        this.droppedBlock = true;
        return out;
      }
      this.buffer = this.buffer.slice(end);
      this.droppedBlock = true;
    }
  }

  /**
   * Where a narration block starts in the buffer, or -1. While streaming, a
   * possible-but-unconfirmed start at the very end counts, so its text is
   * held rather than shown and then impossible to take back.
   */
  private narrationStart(final: boolean): number {
    for (let i = 0; i < this.buffer.length; i++) {
      if (this.buffer[i] !== '[' && this.buffer[i] !== '(') continue;
      const rest = this.buffer.slice(i);
      if (CONFIRMED.test(rest)) return i;
      if (!final && PARTIAL.test(rest)) return i;
      // A bracket that turned out to be ordinary text: keep looking past it.
    }
    return -1;
  }

  /** Emits clean text, joining it to what came before across any removed block. */
  private appendClean(text: string): string {
    if (!text) return '';
    const leading = text.match(/^\s*/)?.[0] ?? '';
    const rest = text.slice(leading.length);
    if (!rest) {
      this.heldWhitespace += text;
      return '';
    }
    const trailing = rest.match(/\s*$/)?.[0] ?? '';
    const core = rest.slice(0, rest.length - trailing.length);

    let joiner = '';
    if (this.emittedAny) {
      const gap = this.heldWhitespace + leading;
      joiner = !this.droppedBlock ? gap
        : (gap.match(/\n/g)?.length ?? 0) >= 2 ? '\n\n'
        : gap.includes('\n') ? '\n'
        : gap ? ' ' : '';
    }
    this.heldWhitespace = trailing;
    this.droppedBlock = false;
    this.emittedAny = true;
    return joiner + core;
  }
}

/** A complete reply with narration blocks removed. */
export function stripToolNarration(text: string): string {
  const filter = new NarrationFilter();
  return filter.push(text) + filter.flush();
}
