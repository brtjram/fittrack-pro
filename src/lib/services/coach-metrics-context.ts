import { prisma } from '@/lib/prisma';
import { READ_TOOLS } from '@/lib/mcp/read-tools';

// The coach as personal trainer: every chat turn sees the same summaries the
// read-only MCP server exposes (plan/targets, weight trend, nutrition,
// recent workouts with top sets, steps/sleep habits, calorie deficit), built
// by the same code as the app's screens so coach and app can't disagree.
// Compact lines only — this rides in the uncached per-user system block on
// every message. Null/missing means unknown, never zero.

type Json = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Json => (typeof v === 'object' && v !== null ? v as Json : {});

/** Pure formatter over READ_TOOLS results, so evals can pin the wording. */
export function formatCoachMetrics(results: Record<string, unknown>): string | null {
  const lines: string[] = [];

  const plan = obj(results.get_profile_and_plan);
  if (Object.keys(plan).length > 0) {
    const targets = obj(plan.dailyTargets);
    const parts = [
      num(plan.currentWeightLbs) !== null && `weight ${plan.currentWeightLbs} lb (target ${plan.targetWeightLbs} lb)`,
      num(plan.plannedPaceLbsPerWeek) !== null && `planned pace ${plan.plannedPaceLbsPerWeek} lb/week`,
      num(plan.recentTrendLbsPerWeek) !== null && `recent trend ${plan.recentTrendLbsPerWeek} lb/week`,
      num(targets.calories) !== null && `targets ${targets.calories} kcal / ${targets.protein}g protein / ${targets.carbs}g carbs / ${targets.fat}g fat, ${targets.steps ?? '—'} steps (${plan.targetsSource === 'custom' ? 'custom' : 'formula'})`,
      num(plan.estimatedMaintenanceCalories) !== null && `estimated maintenance ${plan.estimatedMaintenanceCalories} kcal`,
    ].filter(Boolean);
    if (parts.length) lines.push(`Plan: ${parts.join('; ')}.`);
  }

  const weight = obj(results.get_weight_trend);
  if (num(weight.latestWeightLbs) !== null) {
    const parts = [
      `latest ${weight.latestWeightLbs} lb`,
      num(weight.changeLbs) !== null && `change ${weight.changeLbs} lb over the window`,
      num(weight.weeklyRateLbs) !== null && `pace ${weight.weeklyRateLbs} lb/week`,
      num(weight.latestBodyFatPercent) !== null && `body fat ${weight.latestBodyFatPercent}%`,
    ].filter(Boolean);
    lines.push(`Weight (30 days): ${parts.join('; ')}.`);
  }

  const nutrition = obj(results.get_nutrition_summary);
  const averages = obj(nutrition.averages);
  if (num(nutrition.countedDays)) {
    lines.push(
      `Nutrition (last 7 full days, ${nutrition.countedDays} counted): avg ${averages.calories} kcal / ${averages.protein}g protein; ` +
      `calorie target met ${nutrition.daysOnCalorieTarget}/${nutrition.countedDays} days, protein target ${nutrition.daysProteinTargetMet}/${nutrition.countedDays}. ` +
      `Today so far: ${obj(nutrition.todaySoFar).calories ?? 0} kcal.`,
    );
  }

  const habits = obj(results.get_habits);
  const steps = obj(habits.steps);
  const sleep = obj(habits.sleepHours);
  const habitParts = [
    num(steps.average) !== null && `steps avg ${steps.average}/day (goal met ${steps.daysGoalMet}/${steps.countedDays} counted days, streak ${steps.currentStreakDays})`,
    num(sleep.average) !== null && `sleep avg ${sleep.average}h (goal met ${sleep.daysGoalMet}/${sleep.countedDays} counted nights)`,
  ].filter(Boolean);
  if (habitParts.length) lines.push(`Habits (7 days): ${habitParts.join('; ')}.`);

  const deficit = obj(results.get_deficit_summary);
  if (num(deficit.countedDays)) {
    lines.push(
      `Energy balance (7 days, ${deficit.countedDays} counted): avg deficit ${deficit.averageDailyDeficit} kcal/day vs planned ${deficit.plannedDailyDeficit}` +
      `${num(deficit.percentOfPlan) !== null ? ` (${deficit.percentOfPlan}% of plan)` : ''}; implied ${deficit.impliedWeeklyChangeLbs} lb/week.`,
    );
  }

  const workouts = obj(results.get_workouts);
  if (num(workouts.finishedCount) !== null) {
    lines.push(`Training (14 days): ${workouts.finishedCount} finished, ${workouts.unfinishedCount} planned-but-unfinished.`);
    const recent = Array.isArray(workouts.workouts) ? workouts.workouts.slice(0, 5) : [];
    for (const entry of recent) {
      const w = obj(entry);
      const exercises = Array.isArray(w.exercises) ? w.exercises : [];
      const topSets = exercises
        .map((e) => {
          const ex = obj(e);
          const top = obj(ex.topSet);
          return num(top.weightLbs) ? `${ex.name} ${top.weightLbs}lb×${top.reps}` : null;
        })
        .filter(Boolean)
        .slice(0, 6);
      lines.push(
        `- ${String(w.date).slice(0, 10)} ${w.name}${w.isDeload ? ' (lighter week)' : ''}` +
        `${num(w.effortOutOf10) !== null ? `, effort ${w.effortOutOf10}/10` : ''}` +
        `${topSets.length ? ` — top sets: ${topSets.join(', ')}` : ''}`,
      );
    }
  }

  if (lines.length === 0) return null;
  return `Their metrics right now (same numbers as the app; missing data is unknown, not zero — never invent values beyond these):\n${lines.join('\n')}`;
}

const COACH_READS: Array<{ name: string; args: Record<string, number> }> = [
  { name: 'get_profile_and_plan', args: {} },
  { name: 'get_weight_trend', args: { days: 30 } },
  { name: 'get_nutrition_summary', args: { days: 7 } },
  { name: 'get_habits', args: { days: 7 } },
  { name: 'get_deficit_summary', args: { days: 7 } },
  { name: 'get_workouts', args: { days: 14, limit: 5 } },
];

/** Metrics block for the chat system prompt; null when there is no profile yet. */
export async function getCoachMetricsContext(userId: string): Promise<string | null> {
  try {
    const token = await prisma.mcpReadToken.findUnique({ where: { userId }, select: { timezone: true } });
    const context = { userId, timezone: token?.timezone ?? 'UTC' };
    const results: Record<string, unknown> = {};
    await Promise.all(COACH_READS.map(async ({ name, args }) => {
      const tool = READ_TOOLS.find((t) => t.name === name);
      if (!tool) return;
      try {
        results[name] = await tool.run(context, args);
      } catch {
        // No profile yet, or that summary is unavailable: the rest still count.
      }
    }));
    return formatCoachMetrics(results);
  } catch (err) {
    console.error('[api/chat] coach metrics context unavailable:', err);
    return null;
  }
}
