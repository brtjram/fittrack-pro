import type { UserProfile, ActivityLevel, EquipmentAccess, Goal, ExperienceLevel, WorkoutSplit } from '@/types';

export interface FitnessProfileRow {
  name: string;
  age: number;
  gender: string;
  heightCm: number;
  currentWeightLbs: number;
  targetWeightLbs: number;
  activityLevel: string;
  goal: string;
  experienceLevel: string;
  preferredSplit: string;
  // Optional so older callers/fixtures without these columns still typecheck;
  // the Prisma row always carries them.
  equipment?: string | null;
  trainingDays?: string | null;
  aiCoachGoal?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export function toCalcUserProfile(row: FitnessProfileRow): UserProfile {
  return {
    name: row.name,
    age: row.age,
    gender: row.gender as 'male' | 'female',
    heightCm: row.heightCm,
    currentWeightLbs: row.currentWeightLbs,
    targetWeightLbs: row.targetWeightLbs,
    activityLevel: row.activityLevel as ActivityLevel,
    goal: row.goal as Goal,
    experienceLevel: row.experienceLevel as ExperienceLevel,
    preferredSplit: row.preferredSplit as WorkoutSplit,
    equipment: (row.equipment ?? null) as EquipmentAccess | null,
    trainingDays: row.trainingDays ?? undefined,
    aiCoachGoal: row.aiCoachGoal ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
