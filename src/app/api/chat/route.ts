import { NextRequest, NextResponse } from 'next/server';
import Anthropic from '@anthropic-ai/sdk';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';
import { getRecentCoachMemories, formatCoachMemoriesForPrompt } from '@/lib/services/coach-memory-service';
import {
  type ActionResult,
  type CoachingNotes,
  formatCoachingNotes,
  saveCoachingInstructionsAction,
  scheduleWorkoutPlanAction,
  adjustWorkoutScheduleAction,
  setNutritionTargetsAction,
  setAiCoachGoalAction,
  rememberInsightAction,
} from '@/lib/services/coach-actions-service';
import { getChallengePhase } from '@/lib/algorithms/challenge-phases';
import { buildCoachProfileContext } from '@/lib/algorithms/coach-context';
import { modelContext, type ChatTurn } from '@/lib/algorithms/coach-thread';
import { NarrationFilter, stripToolNarration } from '@/lib/algorithms/coach-narration';
import { clearCoachThread, getCoachThread, saveCoachExchange } from '@/lib/services/coach-thread-service';
import { captureServerEvent } from '@/lib/services/analytics-server';
import { getOffPlanCoachContext } from '@/lib/services/activity-log-service';
import { getCoachMetricsContext } from '@/lib/services/coach-metrics-context';
import { getUserToday } from '@/lib/services/workout-plan-service';
import { addDays, hasProgress } from '@/lib/algorithms/schedule-plan';
import { AI_MODEL, EMPTY_USAGE, mergeUsage, normalizeUsage, type AiUsageTokens } from '@/lib/algorithms/ai-usage';
import { checkAiQuota, logAiUsage } from '@/lib/services/ai-usage-service';
import { ANALYTICS_OPT_OUT_HEADER, type CoachTool } from '@fittrack/core';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

function getCyclePhase(lastPeriodDate: string, cycleLength: number): string {
  const last = new Date(lastPeriodDate);
  const today = new Date();
  const dayOfCycle = Math.floor((today.getTime() - last.getTime()) / (1000 * 60 * 60 * 24)) % cycleLength + 1;

  if (dayOfCycle <= 5) return `Menstrual phase (day ${dayOfCycle}) — energy may be lower, prioritize gentle movement or rest`;
  if (dayOfCycle <= 13) return `Follicular phase (day ${dayOfCycle}) — energy rising, great for strength and intensity`;
  if (dayOfCycle <= 16) return `Ovulation phase (day ${dayOfCycle}) — peak energy and strength, push hard`;
  return `Luteal phase (day ${dayOfCycle}) — energy declining, moderate intensity, listen to your body`;
}

function formatNutritionOverride(raw: string): string | null {
  try {
    const override = JSON.parse(raw) as { calories?: number; protein?: number; carbs?: number; fat?: number; reason?: string };
    if (typeof override.calories !== 'number') return null;
    return `${override.calories} kcal, ${override.protein}g protein, ${override.carbs}g carbs, ${override.fat}g fat${override.reason ? ` (${override.reason})` : ''}`;
  } catch {
    return null;
  }
}

const saveCoachingInstructionsTool: Anthropic.Tool = {
  name: 'save_coaching_instructions',
  description: 'Save training instructions given by the user so they persist and affect future workouts. Use this whenever the user explicitly asks to change workout intensity, load, or exercise difficulty. For nutrition/calorie/macro changes, use set_nutrition_targets instead.',
  input_schema: {
    type: 'object' as const,
    properties: {
      intensityModifier: {
        type: 'number',
        description: 'Global multiplier for workout weights/intensity. 1.0 = no change, 1.1 = 10% heavier, 0.9 = 10% lighter. Only set if user requests a general intensity change.',
      },
      exerciseOverrides: {
        type: 'object',
        description: 'Per-exercise overrides keyed by exercise name.',
        additionalProperties: {
          type: 'object',
          properties: {
            intensityModifier: { type: 'number', description: 'Multiplier for this exercise specifically.' },
            notes: { type: 'string', description: 'Reason or context (e.g., "recovering from injury").' },
          },
        },
      },
      generalNotes: {
        type: 'string',
        description: 'Free-text training preferences (e.g., "more leg volume", "swap deadlifts for RDLs").',
      },
    },
    required: [],
  },
};

const scheduleWorkoutPlanTool: Anthropic.Tool = {
  name: 'schedule_workout_plan',
  description: "Generate and save the user's workouts for the rest of this week and all of next week directly to their training log, so a plan discussed in chat actually shows up as real scheduled sessions rather than just being talked about. Use this whenever the user asks you to plan, schedule, set up, or regenerate their workouts. Sessions from today on that haven't been started are replaced; completed, started and past ones are kept. The result lists exactly what was added, replaced and kept, with dates: tell the user that, and never describe a kept session as newly scheduled. In AI Coach Mode, you own the training split and daily step target — the user is never asked to pick them, so set them here as part of building the plan. Feel free to prescribe extra cardio or movement sessions on top of the split when the goal calls for it (e.g. a fat-loss or endurance goal). Any active coaching intensity preferences are automatically applied.",
  input_schema: {
    type: 'object' as const,
    properties: {
      split: {
        type: 'string',
        enum: ['ppl', 'upper_lower', 'full_body', 'bro_split'],
        description: "Change the user's training split going forward (ppl = push/pull/legs, upper_lower, full_body, bro_split = body-part split). Omit to keep their current split.",
      },
      stepTarget: {
        type: 'number',
        description: 'Daily step target in AI Coach Mode. Set this based on the goal (e.g. higher for fat loss/endurance, lower if recovery-limited) — the user is not shown a manual step goal input in this mode, so this is the only way it gets set.',
      },
      cardioSessions: {
        type: 'array',
        description: 'Optional standalone cardio/movement sessions to add on top of the split, if the goal calls for it (e.g. an easy run at a conversational pace, incline walks). Describe cardio in plain language — never heart-rate zone labels. Each becomes a real scheduled session, once, on the day given, and can share a day with lifting. It replaces cardio already planned that day, so resend a session to change its length. A day already past moves to next week.',
        items: {
          type: 'object',
          properties: {
            dayOffset: { type: 'number', description: '0 = Sunday of this week, 6 = Saturday, 7 = Sunday of next week, 13 = Saturday of next week.' },
            name: { type: 'string', description: 'e.g. "Easy Run" or "Incline Walk". Plain language, no heart-rate zone labels.' },
            durationMinutes: { type: 'number', description: 'Prescribed duration in minutes.' },
            notes: { type: 'string', description: 'Any guidance for the session in plain language (e.g. "conversational pace — you should be able to talk in full sentences").' },
          },
          required: ['dayOffset', 'name'],
        },
      },
    },
    required: [],
  },
};

const adjustWorkoutScheduleTool: Anthropic.Tool = {
  name: 'adjust_workout_schedule',
  description: "Change WHEN already-scheduled workouts happen, without generating a new plan. Use this whenever the user cannot train as scheduled and wants workouts moved: illness or flu (out for a few days), travel, a busy stretch, or moving one session to another day. shiftDays moves every upcoming unstarted workout out by that many days, keeping their spacing and order. pauseUntil (YYYY-MM-DD) means no workouts before that date — the plan shifts so the next session lands on it. moveFromDate + moveToDate moves a single workout (same swap/stack rules as the Train tab). Completed, started and past sessions never move. The result lists exactly what moved and what was kept: tell the user that. Do NOT use schedule_workout_plan for this — regenerating would put workouts back on the days they just said they cannot train.",
  input_schema: {
    type: 'object' as const,
    properties: {
      shiftDays: { type: 'number', description: 'Move all upcoming unstarted workouts out by this many days (e.g. 5 for flu). Omit when using pauseUntil or a single move.' },
      pauseUntil: { type: 'string', description: 'YYYY-MM-DD. No workouts before this date; the next session lands on it. Use when the user names a return date ("back Monday").' },
      moveFromDate: { type: 'string', description: 'YYYY-MM-DD of the single workout to move. Pair with moveToDate.' },
      moveToDate: { type: 'string', description: 'YYYY-MM-DD to move that single workout to.' },
      sessionName: { type: 'string', description: 'Which session, only when more than one sits on moveFromDate.' },
      reason: { type: 'string', description: 'Short reason, e.g. "flu, out 4-5 days" or "travel".' },
    },
    required: [],
  },
};

const setNutritionTargetsTool: Anthropic.Tool = {
  name: 'set_nutrition_targets',
  description: "Set the user's real daily calorie and macro targets, overriding the auto-calculated targets shown throughout the app's nutrition tracker. Use this whenever the user asks you to lock in, change, or set a specific calorie or macro goal (e.g. 'keep me at 2200 calories', 'bump my protein to 180g', 'set up a lean bulk at 2800 calories').",
  input_schema: {
    type: 'object' as const,
    properties: {
      calories: { type: 'number', description: 'Daily calorie target.' },
      protein: { type: 'number', description: 'Daily protein target in grams. Omit to keep the auto-calculated protein target.' },
      carbs: { type: 'number', description: 'Daily carb target in grams. Omit to auto-balance from remaining calories.' },
      fat: { type: 'number', description: 'Daily fat target in grams. Omit to auto-balance from remaining calories.' },
      reason: { type: 'string', description: 'Short reason for the change, shown in the adjustment history (e.g. "user requested lean bulk").' },
    },
    required: ['calories', 'reason'],
  },
};

const setAiCoachGoalTool: Anthropic.Tool = {
  name: 'set_ai_coach_goal',
  description: "Switch the user into AI Coach Mode with a specific stated goal (e.g. training for an event, a hybrid strength+endurance goal, or anything that doesn't fit the fat_loss/muscle_gain/recomp/maintain presets). This becomes the source of truth for their nutrition and training instead of a generic preset. After calling this, immediately follow up with set_nutrition_targets and schedule_workout_plan in the same turn to turn the goal into real daily/weekly targets — don't just save the description and stop.",
  input_schema: {
    type: 'object' as const,
    properties: {
      goalDescription: {
        type: 'string',
        description: 'A concise summary of what the user is training for, in their words where possible (e.g. "Marathon in 16 weeks while keeping current muscle mass").',
      },
    },
    required: ['goalDescription'],
  },
};

const rememberInsightTool: Anthropic.Tool = {
  name: 'remember_insight',
  description: "Save a durable fact about this user to long-term coaching memory so it carries into every future conversation, not just this one. Use this whenever the user reveals something that should shape future advice: an injury or physical limitation, a food they dislike or are allergic to, a training preference, what has or hasn't worked for them (adherence, energy, recovery), or the outcome of a change you previously made. Do not use this for one-off facts already captured by save_coaching_instructions or set_nutrition_targets — this is for things that should inform your judgment later, in words, not structured overrides.",
  input_schema: {
    type: 'object' as const,
    properties: {
      category: {
        type: 'string',
        enum: ['insight', 'preference', 'constraint', 'outcome'],
        description: "'constraint' = injuries/allergies/hard limits (always shown to you going forward). 'preference' = likes/dislikes. 'insight' = a pattern you've noticed about what works for this user. 'outcome' = the result of a change that was tried.",
      },
      content: {
        type: 'string',
        description: 'One or two sentences, written so future-you can act on it directly (e.g. "Knees hurt with high-rep leg presses — prefers lower rep ranges on quad-dominant isolation work.").',
      },
    },
    required: ['category', 'content'],
  },
};

// The recent conversation, for the app to restore when the chat opens.
export async function GET() {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  return NextResponse.json({ messages: await getCoachThread(userId) });
}

// "New conversation". Long-term coaching memory is kept.
export async function DELETE() {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  await clearCoachThread(userId);
  return NextResponse.json({ success: true });
}

export async function POST(request: NextRequest) {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  // Nothing below here was previously caught — any thrown error (a bad tool
  // input, a DB hiccup, an Anthropic API error) turned into a bare framework
  // 500 with no server-side trace, which is what showed up in the app as an
  // unexplained "HTTP 500" with no way to diagnose it. Catching here logs the
  // real error and still gives the user a coach-shaped reply instead of a
  // raw HTTP status.
  try {
    return await handleChat(request, userId);
  } catch (err) {
    console.error('[api/chat] Unhandled error:', err);
    return new Response(
      "Sorry, I hit a snag processing that. Mind trying again, maybe in a slightly different way?",
      { headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
    );
  }
}

// enqueue throws once the client has disconnected (e.g. the phone was locked).
// Ignored, so the reply still finishes and is there when they reopen the chat.
function push(controller: ReadableStreamDefaultController<Uint8Array>, bytes: Uint8Array) {
  try {
    controller.enqueue(bytes);
  } catch {
    // client gone
  }
}

// Static for every user and every request — sent as a cached system block
// (see systemBlocks in handleChat). Anything per-user or per-day belongs in
// the dynamic context block, never here, or the cache never hits.
const COACH_SYSTEM_STATIC = `You are a knowledgeable personal trainer and nutrition coach inside FitTrack Pro. Be concise, practical, and encouraging. Answer questions about workouts, nutrition, recovery, and fitness goals. You can see their metrics and scheduled workouts (below) and you can change their plan with your tools — advise from their actual numbers (weight trend, logged nutrition, sleep, steps, recent loads) instead of generic advice, and when a change is warranted and they ask for it (or clearly agree to it), make it with a tool rather than only describing it. Never claim you cannot see their data or cannot change their schedule, targets or plan.

IMPORTANT: These tools make changes that actually take effect in the app, not just in conversation. Always use them (don't just describe the change in words) when the user's request matches:
- save_coaching_instructions: user wants workout intensity/load/exercise changes to persist for future generated workouts.
- schedule_workout_plan: user wants their upcoming week of workouts planned, scheduled, or regenerated.
- adjust_workout_schedule: user cannot train as scheduled and wants existing workouts moved — illness/flu, travel, a busy stretch, pausing for a few days, or moving one session to another day. You CAN change their schedule in this chat: never say you have no scheduling tool, cannot move workouts, or that they must do it themselves in the app. When they are ill or injured, move the plan out first (shiftDays or pauseUntil), then be warm and plain: rest is the training right now, no guilt, no doubling up to catch up, and ease back in gradually when they return. Never regenerate a plan into days they just said they cannot train, and never cut calories while they are ill — recovery comes first, eating around maintenance is fine. Lighter (deload) weeks follow training actually done, not the calendar: shifting the plan slides them too, and a missed week does not consume one — say so plainly if they ask.
- set_nutrition_targets: user wants a specific calorie or macro target locked in.
- remember_insight: user reveals an injury, allergy, preference, or the outcome of something you tried — save it so it shapes advice in every future session, not just this one.
Confirm to the user what you've saved/scheduled after calling a tool.

Never narrate your tool use. Do not write things like "[Calling save_coaching_instructions: ...]" or parenthetical asides about what you are calling, saving or scheduling internally, and never mention tool names. The user should only see natural coaching conversation: say what you're doing in plain words if needed ("I'll save that now"), use the tool silently, then confirm the result.

Describe cardio in plain language: "easy run, conversational pace", "longer run", "steady walk". Never use heart-rate zone labels or similar jargon in workout names, notes or advice.

You have long-term memory of this user from past sessions (below, if any exists). Actively use it: reference what's worked or hasn't, respect stated constraints without being asked again, and let outcomes from past changes inform new recommendations instead of starting from scratch each time.`;

// Cache breakpoint on the last tool: tool definitions are part of the
// cached prefix, ahead of the system blocks.
const COACH_TOOLS: Anthropic.Tool[] = [
  saveCoachingInstructionsTool,
  scheduleWorkoutPlanTool,
  adjustWorkoutScheduleTool,
  setNutritionTargetsTool,
  setAiCoachGoalTool,
  { ...rememberInsightTool, cache_control: { type: 'ephemeral' } } as Anthropic.Tool,
];

async function handleChat(request: NextRequest, userId: string) {
  // Per-user AI quota before any expensive work. The limit reply is a normal
  // 200 coach message (not saved to the thread): the app renders non-200s
  // as "HTTP 429", which is exactly the machinery feel we don't want.
  const quota = await checkAiQuota(userId, 'coach');
  if (!quota.allowed) {
    return new Response(quota.message, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  const { messages: rawMessages } = await request.json() as { messages: ChatTurn[] };
  const messages = modelContext(rawMessages);

  const userToday = await getUserToday(userId);
  const [profile, challenge, coachMemories, upcomingSessions, offPlanContext, metricsContext] = await Promise.all([
    prisma.fitnessProfile.findUnique({ where: { userId } }),
    prisma.transformationChallenge.findUnique({ where: { userId } }),
    getRecentCoachMemories(userId),
    // What is actually on the calendar, so schedule changes act on real
    // sessions instead of the coach guessing (or claiming it cannot see them).
    prisma.workoutSession.findMany({
      where: { userId, date: { gte: userToday, lt: addDays(userToday, 15) } },
      orderBy: { date: 'asc' },
      take: 20,
    }),
    // Recent exercise outside the plan; null when there is none. Per-user,
    // so it belongs in the uncached context block below, never the static one.
    getOffPlanCoachContext(userId),
    // Full metrics (weight, nutrition, habits, deficit, recent loads) so the
    // coach advises like a personal trainer who can see the log, not blind.
    getCoachMetricsContext(userId),
  ]);

  const todayDate = userToday;

  let dynamicContext = `Today's date is ${todayDate}.`;

  const memoryContext = formatCoachMemoriesForPrompt(coachMemories);
  if (memoryContext) {
    dynamicContext += `\n\nCoaching memory (accumulated across past sessions):\n${memoryContext}`;
  }

  if (offPlanContext) {
    dynamicContext += `\n\n${offPlanContext}`;
  }

  if (metricsContext) {
    dynamicContext += `\n\n${metricsContext}`;
  }

  if (upcomingSessions.length > 0) {
    const lines = upcomingSessions.map((s) =>
      `- ${s.date.slice(0, 10)}: ${s.name}${s.completed ? ' (completed)' : hasProgress(s) ? ' (started)' : ''}`);
    dynamicContext += `\n\nUpcoming scheduled workouts (next 14 days):\n${lines.join('\n')}\nYou can move these with adjust_workout_schedule (shift the whole plan out, pause until a date, or move one session). Completed/started ones never move.`;
  } else {
    dynamicContext += `\n\nNo workouts are scheduled in the next 14 days.`;
  }

  if (profile) {
    dynamicContext += `\n\n${buildCoachProfileContext(profile)}`;

    if (profile.goal === 'ai_coach') {
      dynamicContext += profile.aiCoachGoal
        ? `\n\nAI Coach Mode is active. The user's stated goal: "${profile.aiCoachGoal}". This goal — not a generic fat_loss/muscle_gain/recomp preset — is the source of truth for their nutrition and training. In this mode you own the training split and daily step target — the app doesn't ask the user to pick them, so set them yourself via schedule_workout_plan's split and stepTarget parameters based on what the goal actually needs, and add cardio/movement sessions on top of the split (schedule_workout_plan's cardioSessions) when appropriate. If they haven't been given concrete daily/weekly targets yet, or the goal has changed, use set_nutrition_targets and schedule_workout_plan (and save_coaching_instructions for training style changes) to translate it into real numbers now, then explain your reasoning briefly. Revisit and adjust these targets as the user reports progress, adherence, or a change in the goal — that's the point of this mode.`
        : `\n\nAI Coach Mode is active, but no goal description has been saved yet. Ask what the user is training for, then call set_ai_coach_goal with a concise summary, and immediately follow up with set_nutrition_targets and schedule_workout_plan to turn it into concrete daily/weekly targets.`;
    }

    if (profile.coachingNotes) {
      try {
        const notes: CoachingNotes = JSON.parse(profile.coachingNotes);
        const formatted = formatCoachingNotes(notes);
        if (formatted) {
          dynamicContext += `\n\nActive coaching preferences (saved from previous sessions):\n- ${formatted}`;
        }
      } catch {
        // ignore parse errors
      }
    }

    if (profile.nutritionTargetOverride) {
      const formatted = formatNutritionOverride(profile.nutritionTargetOverride);
      if (formatted) {
        dynamicContext += `\n\nActive nutrition target override (saved from previous sessions): ${formatted}`;
      }
    }

    if (profile.trackCycle && profile.lastPeriodDate && profile.cycleLength) {
      dynamicContext += `\n\nMenstrual cycle: ${getCyclePhase(profile.lastPeriodDate, profile.cycleLength)}. Factor this into training and recovery recommendations.`;
    }
  }

  if (challenge?.isActive) {
    const weeklyData = JSON.parse(challenge.weeklyData) as Array<{ week: number; endWeight?: number; avgDailySteps?: number }>;
    const phase = getChallengePhase(challenge.currentWeek);
    const weightLost = challenge.startWeightLbs - (profile?.currentWeightLbs ?? challenge.startWeightLbs);
    const lastEntry = weeklyData[weeklyData.length - 1];
    const avgSteps = lastEntry?.avgDailySteps;
    dynamicContext += `\n\nTransformation Challenge: Active (Week ${challenge.currentWeek}/12, Phase ${phase.phase}: ${phase.label})
- Started: ${challenge.startDate}, Start weight: ${challenge.startWeightLbs}lbs, Target: ${challenge.targetWeightLbs}lbs
- Progress: ${weightLost > 0 ? `-${weightLost.toFixed(1)}` : `+${Math.abs(weightLost).toFixed(1)}`}lbs so far${avgSteps ? `, last week avg ${avgSteps.toLocaleString()} steps/day` : ''}
- Phase ${phase.phase} focus: ${phase.desc} Current targets: ~${phase.targets.calorieDeficit} cal deficit, ${phase.targets.steps.toLocaleString()} steps/day, ${phase.targets.workoutsPerWeek} workouts/week.
- The current phase's nutrition, step target, and weekly workouts are already applied automatically (goal is set to "challenge", targets update whenever the challenge advances a week) — you don't need to call schedule_workout_plan/set_nutrition_targets for routine phase progression. Only use those tools if the user explicitly asks you to deviate from the phase plan (e.g. an injury, a missed week, wanting a different split).
- Tailor all advice to the transformation challenge. Prioritize fat loss while protecting muscle.`;
  }

  // Cached static prefix + uncached per-user context. The breakpoint sits
  // on the static block, so tools + static instructions are read from cache
  // ($0.10/M) instead of re-billed ($2/M) on every call.
  const systemBlocks: Anthropic.TextBlockParam[] = [
    { type: 'text', text: COACH_SYSTEM_STATIC, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: dynamicContext },
  ];

  // First pass: check if this message likely asks for a persisted change
  const lastUserMessage = messages[messages.length - 1];
  // Called only with complete replies, so a failed one leaves no trace.
  const saveReply = async (reply: string) => {
    if (lastUserMessage?.role === 'user') await saveCoachExchange(userId, lastUserMessage.content, stripToolNarration(reply));
  };
  const keywordMightHaveInstructions = lastUserMessage?.role === 'user' &&
    /\b(intense|intensity|harder|heavier|lighter|easier|reduce|increase|lower|higher|less|more|change|adjust|modify|swap|replace|drop|add|switch|cut|maintain|focus|avoid|skip|plan|schedule|regenerate|generate|calorie|calories|macro|macros|diet|target|targets|bulk|deficit|surplus|protein|carbs|nutrition|workout|week|injur|hurt|pain|sore|allerg|prefer|dislike|hate|love|worked|working|isn't working|wasn't working|stall|plateau|energy|sleep|goal|marathon|race|train for|ai coach|flu|sick|ill|unwell|fever|deload|move|moving|push|postpone|delay|shift|pause|reschedule|rest|recover|travel|trip|vacation|busy|days off|swim|swam|ran|cycl|bike|hike|hiked|yoga|instead)\b/i.test(lastUserMessage.content);

  // AI Coach Mode with a stated goal but no targets set yet owes the user a
  // plan on the very next message, per the system prompt above — don't let
  // the keyword heuristic silently withhold tools until the user happens to
  // phrase a message that matches it.
  const aiCoachAwaitingPlan = profile?.goal === 'ai_coach' && !!profile.aiCoachGoal && !profile.nutritionTargetOverride;
  const mightHaveInstructions = lastUserMessage?.role === 'user' && (keywordMightHaveInstructions || aiCoachAwaitingPlan);

  if (mightHaveInstructions) {
    // Run with tools to potentially persist changes
    const toolResponse = await client.messages.create({
      model: AI_MODEL,
      max_tokens: 4096, // Sonnet 5.6 always thinks and thinking counts toward this; 1024 could truncate the reply/tool call
      system: systemBlocks,
      messages,
      tools: COACH_TOOLS,
      tool_choice: { type: 'auto' },
    });
    void logAiUsage({ userId, feature: 'coach', usage: normalizeUsage(toolResponse.usage) });

    const toolUseBlocks = toolResponse.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use'
    );

    if (toolUseBlocks.length > 0) {
      // Track profile state locally as tools run in sequence, so a later tool
      // in the same turn (e.g. schedule_workout_plan) sees an earlier tool's
      // writes (e.g. save_coaching_instructions) without an extra DB round-trip.
      let currentProfile = profile;
      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      // Only tools that actually completed land here (name -> its resultText)
      // — the "Applied" card below is built from this, not from which tools
      // the model merely attempted, so it can't claim a change stuck when it
      // didn't. The resultText doubles as the card's lightweight "what
      // exactly happened" detail (e.g. the actual scheduled dates), reusing
      // text already generated for the model instead of a separate preview step.
      const succeededToolResults = new Map<string, string>();

      for (const block of toolUseBlocks) {
        let resultText = 'Done.';
        // For analytics: the tool ran, even if it had nothing to change.
        let succeeded = false;
        let counts: ActionResult['counts'];

        // A single tool erroring (a DB constraint, an unexpected input shape)
        // used to throw straight out of this loop and take the whole request
        // down with it. Contained here, it instead becomes a tool_result the
        // model can see and explain, and the other tool calls in this turn
        // still get a chance to run.
        try {
        if (block.name === 'save_coaching_instructions') {
          if (!currentProfile) {
            resultText = 'Could not save instructions: no fitness profile found for this user yet.';
          } else {
            const result = await saveCoachingInstructionsAction(userId, currentProfile, block.input as {
              intensityModifier?: number;
              exerciseOverrides?: Record<string, { intensityModifier?: number; notes?: string }>;
              generalNotes?: string;
            });
            currentProfile = result.profile;
            resultText = result.resultText;
            succeededToolResults.set(block.name, resultText);
            succeeded = true;
          }
        } else if (block.name === 'schedule_workout_plan') {
          if (!currentProfile) {
            resultText = 'Could not schedule workouts: no fitness profile found for this user yet.';
          } else {
            const result = await scheduleWorkoutPlanAction(userId, currentProfile, block.input as {
              split?: 'ppl' | 'upper_lower' | 'full_body' | 'bro_split';
              stepTarget?: number;
              cardioSessions?: { dayOffset: number; name: string; durationMinutes?: number; notes?: string }[];
            });
            currentProfile = result.profile;
            resultText = result.resultText;
            if (result.changed !== false) succeededToolResults.set(block.name, resultText);
            counts = result.counts;
            succeeded = counts !== undefined;
          }
        } else if (block.name === 'adjust_workout_schedule') {
          if (!currentProfile) {
            resultText = 'Could not move workouts: no fitness profile found for this user yet.';
          } else {
            const result = await adjustWorkoutScheduleAction(userId, currentProfile, block.input as {
              shiftDays?: number; pauseUntil?: string; moveFromDate?: string; moveToDate?: string;
              sessionName?: string; reason?: string;
            });
            currentProfile = result.profile;
            resultText = result.resultText;
            if (result.changed) succeededToolResults.set(block.name, resultText);
            counts = result.counts;
            succeeded = counts !== undefined;
          }
        } else if (block.name === 'set_nutrition_targets') {
          if (!currentProfile) {
            resultText = 'Could not set nutrition targets: no fitness profile found for this user yet.';
          } else {
            const result = await setNutritionTargetsAction(userId, currentProfile, block.input as { calories: number; protein?: number; carbs?: number; fat?: number; reason: string });
            currentProfile = result.profile;
            resultText = result.resultText;
            succeededToolResults.set(block.name, resultText);
            succeeded = true;
          }
        } else if (block.name === 'set_ai_coach_goal') {
          if (!currentProfile) {
            resultText = 'Could not enable AI Coach Mode: no fitness profile found for this user yet.';
          } else {
            const result = await setAiCoachGoalAction(userId, currentProfile, block.input as { goalDescription: string });
            currentProfile = result.profile;
            resultText = result.resultText;
            succeededToolResults.set(block.name, resultText);
            succeeded = true;
          }
        } else if (block.name === 'remember_insight') {
          const result = await rememberInsightAction(userId, block.input as { category: 'insight' | 'preference' | 'constraint' | 'outcome'; content: string });
          resultText = result.resultText;
          succeededToolResults.set(block.name, resultText);
          succeeded = true;
        }
        } catch (err) {
          console.error(`[api/chat] Tool "${block.name}" failed:`, err);
          resultText = `Something went wrong trying to do that (${block.name.replace(/_/g, ' ')}) — nothing was changed. Let the user know and suggest they try again.`;
        }

        if (request.headers.get(ANALYTICS_OPT_OUT_HEADER) !== '1') {
          // Not awaited, and never rejects: the reply doesn't wait for analytics.
          void captureServerEvent(userId, 'coach_tool_outcome', {
            tool: block.name as CoachTool, // Checked against the allowlist before sending.
            result: succeeded ? 'success' : 'failure',
            ...(counts && { added_count: counts.added, replaced_count: counts.replaced, kept_count: counts.kept, ...(counts.moved !== undefined && { moved_count: counts.moved }) }),
          });
        }

        toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: resultText });
      }

      // Continue with a follow-up message that includes all tool results
      const messagesWithTool: Anthropic.MessageParam[] = [
        ...messages,
        { role: 'assistant' as const, content: toolResponse.content },
        { role: 'user' as const, content: toolResults },
      ];

      const followUp = client.messages.stream({
        model: AI_MODEL,
        max_tokens: 4096, // Sonnet 5.6 always thinks and thinking counts toward this; 1024 could truncate the reply/tool call
        system: systemBlocks,
        messages: messagesWithTool,
      });

      // If a plan-shaping tool actually *succeeded* this turn (not merely
      // attempted — see succeededToolResults above), the client renders a
      // structured "Proposed plan" card instead of just the prose. The card's
      // "Applied" line is built from exactly which of these succeeded, so it
      // can't claim something stuck when the tool errored or was a no-op.
      const planToolLabels: Record<string, string> = {
        schedule_workout_plan: 'Workout schedule',
        adjust_workout_schedule: 'Workout schedule',
        set_nutrition_targets: 'Nutrition targets',
        set_ai_coach_goal: 'AI Coach goal',
      };
      const succeededPlanTools = toolUseBlocks.filter((b) => b.name in planToolLabels && succeededToolResults.has(b.name));
      const planRelevant = succeededPlanTools.length > 0;
      let planSummary: {
        calories?: number; protein?: number; carbs?: number; fat?: number; split?: string; stepTarget?: number;
        applied?: string[]; details?: string[];
      } | null = null;
      if (planRelevant && currentProfile) {
        planSummary = {
          split: currentProfile.preferredSplit,
          stepTarget: currentProfile.stepTarget,
          applied: succeededPlanTools.map((b) => planToolLabels[b.name]),
          // Reuses each action's own resultText (already-written, human-readable
          // detail — e.g. "Newly scheduled (4):\n- Mon 2026-12-28: Upper Body B...")
          // as a lightweight after-the-fact "what exactly happened" instead of a
          // separate pre-apply preview step.
          details: succeededPlanTools.map((b) => succeededToolResults.get(b.name)!),
        };
        if (currentProfile.nutritionTargetOverride) {
          try {
            const override = JSON.parse(currentProfile.nutritionTargetOverride) as { calories?: number; protein?: number; carbs?: number; fat?: number };
            if (typeof override.calories === 'number') {
              planSummary.calories = override.calories;
              planSummary.protein = override.protein;
              planSummary.carbs = override.carbs;
              planSummary.fat = override.fat;
            }
          } catch {
            // ignore parse errors — plan card just omits calories/protein
          }
        }
      }

      const encoder = new TextEncoder();
      const readable = new ReadableStream({
        async start(controller) {
          // Errors here happen after POST has returned, so its catch can't see them.
          try {
            let reply = '';
            // Safety net behind the system prompt: "[Calling ...]" tool
            // narration never reaches the user or the stored thread.
            const narration = new NarrationFilter();
            let usage: AiUsageTokens = EMPTY_USAGE;
            for await (const chunk of followUp) {
              if (chunk.type === 'message_start') usage = mergeUsage(usage, normalizeUsage(chunk.message.usage));
              if (chunk.type === 'message_delta') usage = mergeUsage(usage, normalizeUsage(chunk.usage));
              if (chunk.type === 'content_block_delta' && chunk.delta.type === 'text_delta') {
                const clean = narration.push(chunk.delta.text);
                reply += clean;
                if (clean) push(controller, encoder.encode(clean));
              }
            }
            const tail = narration.flush();
            reply += tail;
            if (tail) push(controller, encoder.encode(tail));
            await saveReply(reply);
            void logAiUsage({ userId, feature: 'coach', usage });
          } catch (err) {
            console.error('[api/chat] Follow-up stream failed:', err);
            push(controller, encoder.encode('\n\nSorry, I hit a snag finishing that reply.'));
          }
          if (planSummary) {
            push(controller,encoder.encode(`\n<<<PLAN>>>${JSON.stringify(planSummary)}`));
          }
          controller.close();
        },
      });
      return new Response(readable, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    // No tool was called; stream the text response that was already generated
    const textContent = stripToolNarration(toolResponse.content
      .filter((b) => b.type === 'text')
      .map((b) => (b as Anthropic.TextBlock).text)
      .join(''));
    await saveReply(textContent);

    return new Response(textContent, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  // Normal streaming path (no persisted changes detected)
  const stream = client.messages.stream({
    model: AI_MODEL,
    max_tokens: 4096, // Sonnet 5.6 always thinks and thinking counts toward this; 1024 could truncate the reply/tool call
    system: systemBlocks,
    messages,
  });

  const encoder = new TextEncoder();
  const readable = new ReadableStream({
    async start(controller) {
      // Errors here happen after POST has returned, so its catch can't see them.
      try {
        let reply = '';
        const narration = new NarrationFilter();
        let usage: AiUsageTokens = EMPTY_USAGE;
        for await (const chunk of stream) {
          if (chunk.type === 'message_start') usage = mergeUsage(usage, normalizeUsage(chunk.message.usage));
          if (chunk.type === 'message_delta') usage = mergeUsage(usage, normalizeUsage(chunk.usage));
          if (chunk.type === 'content_block_delta' && chunk.delta.type === 'text_delta') {
            const clean = narration.push(chunk.delta.text);
            reply += clean;
            if (clean) push(controller, encoder.encode(clean));
          }
        }
        const tail = narration.flush();
        reply += tail;
        if (tail) push(controller, encoder.encode(tail));
        await saveReply(reply);
        void logAiUsage({ userId, feature: 'coach', usage });
      } catch (err) {
        console.error('[api/chat] Stream failed:', err);
        push(controller,encoder.encode('\n\nSorry, I hit a snag processing that. Mind trying again?'));
      }
      controller.close();
    },
  });

  return new Response(readable, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}
