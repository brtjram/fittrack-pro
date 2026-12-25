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
      return { content: scenario.toolContent ?? [{ type: 'text', text: 'ok' }] };
    },
    // Like the SDK, returns at once; failures only surface while iterating.
    stream: (params) => {
      requests.push(params);
      return (async function* () {
        rejectInvalid(params.messages);
        for (const text of scenario.chunks ?? ['ok']) yield textDelta(text);
        if (scenario.streamError) throw scenario.streamError;
      })();
    },
  };
}

const unexpected = (name) => async () => { throw new Error(`Unexpected call to ${name}`); };

const { POST } = await loadApp('src/app/api/chat/route.ts', {
  'next/server': { NextRequest: Request, NextResponse: class NextResponse extends Response {} },
  '@anthropic-ai/sdk': { default: FakeAnthropic },
  '@/lib/api-auth': { getAuthUserId: async () => 'eval-user' },
  '@/lib/prisma': {
    prisma: {
      fitnessProfile: { findUnique: async () => profile },
      transformationChallenge: { findUnique: async () => null },
    },
  },
  '@/lib/services/coach-memory-service': {
    getRecentCoachMemories: async () => [],
    formatCoachMemoriesForPrompt: () => '',
  },
  '@/lib/services/coach-actions-service': {
    formatCoachingNotes: () => '',
    saveCoachingInstructionsAction: unexpected('saveCoachingInstructionsAction'),
    scheduleWorkoutPlanAction: unexpected('scheduleWorkoutPlanAction'),
    setNutritionTargetsAction: async (_userId, current, input) => ({
      profile: { ...current, nutritionTargetOverride: JSON.stringify(input) },
      resultText: `Targets set to ${input.calories} kcal.`,
    }),
    setAiCoachGoalAction: unexpected('setAiCoachGoalAction'),
    rememberInsightAction: unexpected('rememberInsightAction'),
  },
  '@/lib/algorithms/challenge-phases': { getChallengePhase: () => { throw new Error('No challenge in evals'); } },
});

// Returns what Anthropic was sent and what the client would read. `readError`
// is set when the response body breaks partway, which is the failure that
// reached users as HTTP 500.
export async function chat(messages, options = {}) {
  scenario = options;
  requests = [];
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const response = await POST(new Request('http://localhost/api/chat', {
      method: 'POST',
      body: JSON.stringify({ messages }),
    }));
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
