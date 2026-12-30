// Runs the real POST handler from src/app/api/chat/route.ts against fakes for
// auth, the database and Anthropic.
import { loadApp } from './source.mjs';

export const PLAN_MARKER = '<<<PLAN>>>';

const profile = {
  name: 'Test', age: 30, gender: 'male', currentWeightLbs: 261, goal: 'fat_loss',
  experienceLevel: 'intermediate', preferredSplit: 'upper_lower', stepTarget: 10000,
  nutritionTargetOverride: null, coachingNotes: null, trackCycle: false,
};

// Imitates the two request rules behind the bug: unknown message fields and
// empty content are rejected. This is our model of the API, not the API itself.
function rejectInvalid(messages) {
  messages.forEach((m, i) => {
    const extra = Object.keys(m).find((k) => k !== 'role' && k !== 'content');
    if (extra) throw new Error(`400 messages.${i}.${extra}: Extra inputs are not permitted`);
    if (m.content.length === 0) throw new Error(`400 messages.${i}: content must be non-empty`);
  });
}

const textDelta = (text) => ({ type: 'content_block_delta', delta: { type: 'text_delta', text } });

let scenario;
let requests;

class FakeAnthropic {
  messages = {
    create: async (params) => {
      requests.push(params);
      rejectInvalid(params.messages);
      if (scenario.createError) throw scenario.createError;
      return {
        content: scenario.toolContent ?? [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 },
      };
    },
    // Like the SDK, returns at once; failures only surface while iterating.
    stream: (params) => {
      requests.push(params);
      return (async function* () {
        rejectInvalid(params.messages);
        yield { type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } } };
        for (const text of scenario.chunks ?? ['ok']) yield textDelta(text);
        yield { type: 'message_delta', usage: { output_tokens: 20 } };
        if (scenario.streamError) throw scenario.streamError;
      })();
    },
  };
}

const unexpected = (name) => async () => { throw new Error(`Unexpected call to ${name}`); };

// In-memory CoachChatMessage table. `threadDb.error` makes every query fail, like
// a server deployed ahead of its migration.
export const threadDb = { rows: [], error: null };
const query = (run) => async (args) => {
  if (threadDb.error) throw threadDb.error;
  return run(args);
};
let nextId = 1;
// In-memory AiQuotaCounter/AiUsageLog. `aiDb.error` makes them fail, like a
// server deployed ahead of its migration.
export const aiDb = { counters: new Map(), logs: [], error: null };
const aiQuery = (run) => async (args) => {
  if (aiDb.error) throw aiDb.error;
  return run(args);
};
const prismaModule = {
  prisma: {
    fitnessProfile: { findUnique: async () => profile },
    workoutSession: { findMany: async () => upcoming.sessions },
    transformationChallenge: { findUnique: async () => null },
    coachChatMessage: {
      findMany: query(({ where }) => threadDb.rows
        .filter((r) => r.userId === where.userId).sort((a, b) => a.createdAt - b.createdAt)),
      findFirst: query(({ where }) => threadDb.rows
        .filter((r) => r.userId === where.userId).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null),
      createMany: query(({ data }) => { threadDb.rows.push(...data.map((r) => ({ id: `m${nextId++}`, ...r }))); }),
      deleteMany: query(({ where }) => {
        threadDb.rows = threadDb.rows.filter((r) => r.userId !== where.userId || (where.id && !where.id.in.includes(r.id)));
      }),
    },
    aiQuotaCounter: {
      upsert: aiQuery(({ where, create, update }) => {
        const { userId, feature, bucket } = where.userId_feature_bucket;
        const key = `${userId}|${feature}|${bucket}`;
        const count = (aiDb.counters.get(key) ?? 0) + (aiDb.counters.has(key) ? update.count.increment : create.count);
        aiDb.counters.set(key, count);
        return { count };
      }),
    },
    aiUsageLog: {
      create: aiQuery(({ data }) => { aiDb.logs.push(data); return data; }),
    },
  },
};

// Refs from before the conversation was saved don't have these files, and their
// route doesn't import them.
const optional = (file, imports) => loadApp(file, imports).catch(() => ({}));
export const thread = await optional('src/lib/algorithms/coach-thread.ts');
// Real coach-context (equipment/days/goal wording) on the real schedule rules.
const schedulePlan = await optional('src/lib/algorithms/schedule-plan.ts');
const coachContext = await optional('src/lib/algorithms/coach-context.ts', {
  './schedule-plan': schedulePlan,
});
export const narration = await optional('src/lib/algorithms/coach-narration.ts');
const threadService = await optional('src/lib/services/coach-thread-service.ts', {
  '@/lib/prisma': prismaModule,
  '@/lib/algorithms/coach-thread': thread,
  '@/lib/algorithms/coach-narration': narration,
});

class NextResponse extends Response {}
export const auth = { userId: 'eval-user' };

const analyticsEvents = await optional('packages/core/src/algorithms/analytics-events.ts');
// Nothing is sent anywhere unless an eval replaces `capture`.
export const analytics = { capture: async () => {} };
// Recent off-plan exercise context; evals set `context` to the formatted
// block (see formatOffPlanForCoach) or leave it null for none.
export const offPlan = { context: null };
// Upcoming scheduled workouts + metrics block; evals set these or leave empty.
export const upcoming = { sessions: [] };
export const metrics = { context: null };

export const aiUsage = await optional('src/lib/algorithms/ai-usage.ts');
export const aiUsageService = await optional('src/lib/services/ai-usage-service.ts', {
  '@/lib/prisma': prismaModule,
  '@/lib/algorithms/ai-usage': aiUsage,
});
export const aiUsageLogs = aiDb.logs;

export const route = await loadApp('src/app/api/chat/route.ts', {
  'next/server': { NextRequest: Request, NextResponse },
  '@anthropic-ai/sdk': { default: FakeAnthropic },
  '@/lib/api-auth': { getAuthUserId: async () => auth.userId ?? new NextResponse('{}', { status: 401 }) },
  '@/lib/prisma': prismaModule,
  '@/lib/algorithms/coach-thread': thread,
  '@/lib/algorithms/coach-narration': narration,
  '@/lib/services/coach-thread-service': threadService,
  '@/lib/services/analytics-server': { captureServerEvent: (...args) => analytics.capture(...args) },
  '@/lib/services/activity-log-service': { getOffPlanCoachContext: async () => offPlan.context },
  '@/lib/services/coach-metrics-context': { getCoachMetricsContext: async () => metrics.context },
  '@/lib/services/workout-plan-service': { getUserToday: async () => '2026-12-30' },
  '@/lib/algorithms/schedule-plan': schedulePlan,
  '@/lib/algorithms/ai-usage': aiUsage,
  '@/lib/services/ai-usage-service': aiUsageService,
  '@fittrack/core': analyticsEvents,
  '@/lib/services/coach-memory-service': {
    getRecentCoachMemories: async () => [],
    formatCoachMemoriesForPrompt: () => '',
  },
  '@/lib/services/coach-actions-service': {
    formatCoachingNotes: () => '',
    saveCoachingInstructionsAction: unexpected('saveCoachingInstructionsAction'),
    scheduleWorkoutPlanAction: async (_userId, current) => {
      if (!scenario.scheduled) throw new Error('Unexpected call to scheduleWorkoutPlanAction');
      return { profile: current, ...scenario.scheduled };
    },
    setNutritionTargetsAction: async (_userId, current, input) => ({
      profile: { ...current, nutritionTargetOverride: JSON.stringify(input) },
      resultText: `Targets set to ${input.calories} kcal.`,
    }),
    adjustWorkoutScheduleAction: async (_userId, current, input) => {
      if (!scenario.adjusted) throw new Error('Unexpected call to adjustWorkoutScheduleAction');
      return { profile: current, ...scenario.adjusted, input };
    },
    setAiCoachGoalAction: unexpected('setAiCoachGoalAction'),
    rememberInsightAction: unexpected('rememberInsightAction'),
  },
  '@/lib/algorithms/challenge-phases': { getChallengePhase: () => { throw new Error('No challenge in evals'); } },
  '@/lib/algorithms/coach-context': coachContext,
});

// Returns what Anthropic was sent and what the client would read. `readError`
// is set when the response body breaks partway, which is the failure that
// reached users as HTTP 500.
export async function chat(messages, options = {}) {
  scenario = options;
  requests = [];
  // Fresh quota/usage state per call unless an eval seeds counters:
  // options.quotaSeed = [{ userId?, feature, bucket, count }].
  aiDb.counters.clear();
  aiDb.logs.length = 0;
  aiDb.error = options.aiDbError ?? null;
  for (const seed of options.quotaSeed ?? []) {
    aiDb.counters.set(`${seed.userId ?? auth.userId}|${seed.feature}|${seed.bucket}`, seed.count);
  }
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const response = await route.POST(new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: options.headers,
      body: JSON.stringify({ messages }),
    }));
    if (options.disconnect) {
      await response.body.cancel();
      return { requests, logged };
    }
    let text = '';
    let readError = null;
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body) text += decoder.decode(chunk, { stream: true });
    } catch (err) {
      readError = err;
    }
    return { status: response.status, text, readError, requests, logged };
  } finally {
    console.error = originalError;
  }
}
