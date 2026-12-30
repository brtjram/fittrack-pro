import { NextResponse } from 'next/server';
import { getAuthUserId } from '@/lib/api-auth';
import { prisma } from '@/lib/prisma';
import { generateNextWorkout, type CoachingNotes } from '@/lib/algorithms/workout-generator';
import { parseExercises, toDateString } from '@/lib/utils';
import { toCalcUserProfile } from '@/lib/services/fitness-profile-adapter';
import type { WorkoutSession } from '@/types';

export async function POST() {
  const userId = await getAuthUserId();
  if (userId instanceof NextResponse) return userId;

  const profile = await prisma.fitnessProfile.findUnique({ where: { userId } });
  if (!profile) {
    return NextResponse.json({ error: 'Profile not found. Complete your profile first.' }, { status: 400 });
  }

  // A day only ever has one assigned workout. Without this, a second tap
  // (or the client calling generate before its own "today's workout
  // already exists" check has fresh data) creates a duplicate session for
  // the same date instead of just handing back the one already there.
  const today = toDateString(new Date());
  const existingToday = await prisma.workoutSession.findFirst({ where: { userId, date: today } });
  if (existingToday) {
    return NextResponse.json({ ...existingToday, exercises: parseExercises(existingToday.exercises) });
  }

  // Fetch recent sessions and parse exercises JSON. 60, matching the plan
  // service: the lighter-week cadence needs to see back past the last
  // lighter week even for 6-day-a-week users with planned sessions ahead.
  const raw = await prisma.workoutSession.findMany({
    where: { userId },
    orderBy: { date: 'desc' },
    take: 60,
  });

  const recentSessions: WorkoutSession[] = raw.map((s) => ({
    ...s,
    exercises: parseExercises(s.exercises),
  })) as unknown as WorkoutSession[];

  // The adapter carries equipment/trainingDays/aiCoachGoal through, so a
  // dumbbells-only user generating a single workout gets dumbbell movements.
  const userProfile = toCalcUserProfile(profile);

  let coachingNotes: CoachingNotes | undefined;
  if (profile.coachingNotes) {
    try { coachingNotes = JSON.parse(profile.coachingNotes); } catch { /* ignore */ }
  }

  const generated = generateNextWorkout(userProfile, recentSessions, coachingNotes);

  // Save and return
  const saved = await prisma.workoutSession.create({
    data: {
      userId,
      sessionId: generated.sessionId,
      date: generated.date,
      name: generated.name,
      splitDay: generated.splitDay,
      exercises: JSON.stringify(generated.exercises),
      completed: false,
      weekNumber: generated.weekNumber,
      isDeload: generated.isDeload,
      notes: generated.notes,
    },
  });

  return NextResponse.json({
    ...saved,
    exercises: generated.exercises,
  });
}
