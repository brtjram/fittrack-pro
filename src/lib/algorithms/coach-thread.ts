// What the coach chat remembers of the conversation itself. Separate from
// CoachMemory, which holds durable facts and has no time limit.

export const THREAD_MAX_AGE_DAYS = 7;
export const THREAD_MAX_MESSAGES = 50;
/** How much of the conversation the model sees, to bound cost per message. */
export const MODEL_CONTEXT_MESSAGES = 20;
/** Per message. A full coach reply (1024 tokens) fits comfortably. */
export const MAX_STORED_CHARS = 8000;

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * The messages worth keeping, given oldest first. After a week without any
 * messages this is empty, which is what starts an idle user afresh.
 */
export function threadWindow<T extends { createdAt: Date }>(messages: T[], now: Date): T[] {
  const cutoff = now.getTime() - THREAD_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  return messages.filter((m) => m.createdAt.getTime() >= cutoff).slice(-THREAD_MAX_MESSAGES);
}

/**
 * The recent turns to send to Anthropic, from whatever the client posted.
 * Clients post their whole UI message objects back (e.g. the mobile app's
 * `plan` card data). Anthropic rejects unknown fields, empty content and a
 * conversation that opens with the assistant.
 */
export function modelContext(posted: ChatTurn[]): ChatTurn[] {
  const recent = posted
    .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content.trim() !== '')
    .map(({ role, content }) => ({ role, content }))
    .slice(-MODEL_CONTEXT_MESSAGES);
  const firstUser = recent.findIndex((m) => m.role === 'user');
  return firstUser === -1 ? [] : recent.slice(firstUser);
}

/** A question and its reply as stored, or null if either is blank. */
export function storableExchange(question: string, reply: string): ChatTurn[] | null {
  if (!question.trim() || !reply.trim()) return null;
  return [
    { role: 'user', content: clip(question) },
    { role: 'assistant', content: clip(reply) },
  ];
}

function clip(text: string): string {
  // Don't leave half an emoji at the cut: it isn't valid text to send back.
  return text.length <= MAX_STORED_CHARS ? text : text.slice(0, MAX_STORED_CHARS).replace(/[\uD800-\uDBFF]$/, '');
}
