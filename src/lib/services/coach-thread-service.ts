import { prisma } from '@/lib/prisma';
import { storableExchange, threadWindow, type ChatTurn } from '@/lib/algorithms/coach-thread';
import { stripToolNarration } from '@/lib/algorithms/coach-narration';

/** The user's current conversation, oldest first. Deletes what has aged out. */
export async function getCoachThread(userId: string): Promise<ChatTurn[]> {
  const rows = await prisma.coachChatMessage.findMany({
    where: { userId },
    orderBy: { createdAt: 'asc' },
  });
  const kept = threadWindow(rows, new Date());

  if (kept.length < rows.length) {
    const keptIds = new Set(kept.map((m) => m.id));
    const staleIds = rows.filter((m) => !keptIds.has(m.id)).map((m) => m.id);
    try {
      await prisma.coachChatMessage.deleteMany({ where: { userId, id: { in: staleIds } } });
    } catch (err) {
      console.error('[coach-thread] prune failed:', err); // The next read or save retries it.
    }
  }

  // Replies stored before the narration strip existed still carry their
  // "[Calling ...]" blocks; clean them on the way out.
  return kept.map((m) => ({
    role: m.role as ChatTurn['role'],
    content: m.role === 'assistant' ? stripToolNarration(m.content) : m.content,
  }));
}

/**
 * Save a question with its finished reply. Never throws: the user already has
 * the reply, and losing it from history shouldn't turn it into an error.
 */
export async function saveCoachExchange(userId: string, question: string, reply: string): Promise<void> {
  const exchange = storableExchange(question, reply);
  if (!exchange) return;
  try {
    // Strictly increasing timestamps, so restore order never depends on how
    // the database breaks ties between exchanges saved in the same millisecond.
    const latest = await prisma.coachChatMessage.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    const base = Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1);
    await prisma.coachChatMessage.createMany({
      // 1ms apart so the reply always sorts after its question.
      data: exchange.map((m, i) => ({ ...m, userId, createdAt: new Date(base + i) })),
    });
    await getCoachThread(userId); // prunes
  } catch (err) {
    console.error('[coach-thread] save failed:', err);
  }
}

export async function clearCoachThread(userId: string): Promise<void> {
  await prisma.coachChatMessage.deleteMany({ where: { userId } });
}
