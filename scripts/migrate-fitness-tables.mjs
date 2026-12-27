/**
 * Creates fitness data tables in the Turso database.
 * Run: DATABASE_URL=libsql://... DATABASE_AUTH_TOKEN=... node scripts/migrate-fitness-tables.mjs
 */
import { createClient } from '@libsql/client';

const client = createClient({
  url: process.env.DATABASE_URL,
  authToken: process.env.DATABASE_AUTH_TOKEN,
});

const statements = [
  `CREATE TABLE IF NOT EXISTS "FitnessProfile" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL UNIQUE,
    "name" TEXT NOT NULL,
    "age" INTEGER NOT NULL,
    "gender" TEXT NOT NULL,
    "heightCm" REAL NOT NULL,
    "currentWeightLbs" REAL NOT NULL,
    "targetWeightLbs" REAL NOT NULL,
    "activityLevel" TEXT NOT NULL,
    "goal" TEXT NOT NULL,
    "experienceLevel" TEXT NOT NULL,
    "preferredSplit" TEXT NOT NULL,
    "healthSyncApiKey" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "FitnessProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE TABLE IF NOT EXISTS "WorkoutSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL UNIQUE,
    "date" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "splitDay" TEXT NOT NULL,
    "exercises" TEXT NOT NULL,
    "duration" INTEGER,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "weekNumber" INTEGER NOT NULL DEFAULT 1,
    "isDeload" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "WorkoutSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "WorkoutSession_userId_date_idx" ON "WorkoutSession"("userId", "date")`,

  `CREATE TABLE IF NOT EXISTS "PersonalRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "exerciseId" TEXT NOT NULL,
    "exerciseName" TEXT NOT NULL,
    "weight" REAL NOT NULL,
    "reps" INTEGER NOT NULL,
    "date" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PersonalRecord_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "PersonalRecord_userId_exerciseId_idx" ON "PersonalRecord"("userId", "exerciseId")`,

  `CREATE TABLE IF NOT EXISTS "FoodLogEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "foodItemId" TEXT NOT NULL,
    "foodName" TEXT NOT NULL,
    "servings" REAL NOT NULL,
    "servingSizeG" REAL NOT NULL,
    "meal" TEXT NOT NULL,
    "calories" REAL NOT NULL,
    "protein" REAL NOT NULL,
    "carbs" REAL NOT NULL,
    "fat" REAL NOT NULL,
    "fiber" REAL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FoodLogEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "FoodLogEntry_userId_date_idx" ON "FoodLogEntry"("userId", "date")`,

  `CREATE TABLE IF NOT EXISTS "NutritionAdjustment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "previousCalories" REAL NOT NULL,
    "newCalories" REAL NOT NULL,
    "reason" TEXT NOT NULL,
    "weeklyWeightChange" REAL NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "NutritionAdjustment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "NutritionAdjustment_userId_date_idx" ON "NutritionAdjustment"("userId", "date")`,

  `CREATE TABLE IF NOT EXISTS "WeightEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "weightLbs" REAL NOT NULL,
    "bodyFatPercent" REAL,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WeightEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "WeightEntry_userId_date_key" ON "WeightEntry"("userId", "date")`,

  `CREATE TABLE IF NOT EXISTS "DailyActivity" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "steps" INTEGER NOT NULL,
    "activeCalories" INTEGER NOT NULL,
    "restingHeartRate" INTEGER,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DailyActivity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "DailyActivity_userId_date_key" ON "DailyActivity"("userId", "date")`,

  // Added for AI coach memory / AI coach goal mode / MCP access tokens.
  // ALTER TABLE ADD COLUMN fails (caught below, non-fatal) if the column already exists.
  `ALTER TABLE "FitnessProfile" ADD COLUMN "aiCoachGoal" TEXT`,

  // Added for the Units preferences screen (profile redesign turn 4d).
  `ALTER TABLE "FitnessProfile" ADD COLUMN "weightUnit" TEXT NOT NULL DEFAULT 'lb'`,
  `ALTER TABLE "FitnessProfile" ADD COLUMN "heightUnit" TEXT NOT NULL DEFAULT 'cm'`,
  `ALTER TABLE "FitnessProfile" ADD COLUMN "energyUnit" TEXT NOT NULL DEFAULT 'kcal'`,
  `ALTER TABLE "FitnessProfile" ADD COLUMN "weekStartsOn" TEXT NOT NULL DEFAULT 'mon'`,

  // Added for the Split & schedule screen (profile redesign turn 4c).
  `ALTER TABLE "FitnessProfile" ADD COLUMN "trainingDays" TEXT NOT NULL DEFAULT '1,2,4,5,6'`,
  `ALTER TABLE "FitnessProfile" ADD COLUMN "sessionLengthMin" INTEGER NOT NULL DEFAULT 60`,

  // Added for guided onboarding (queue item 31): what the user can train with.
  `ALTER TABLE "FitnessProfile" ADD COLUMN "equipment" TEXT`,

  `CREATE TABLE IF NOT EXISTS "CoachMemory" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CoachMemory_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "CoachMemory_userId_createdAt_idx" ON "CoachMemory"("userId", "createdAt")`,

  `CREATE TABLE IF NOT EXISTS "ApiToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ApiToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "ApiToken_tokenHash_key" ON "ApiToken"("tokenHash")`,
  `CREATE INDEX IF NOT EXISTS "ApiToken_userId_idx" ON "ApiToken"("userId")`,

  // Added for weigh-in waist measurement + progress photos.
  `ALTER TABLE "WeightEntry" ADD COLUMN "waistIn" REAL`,

  `CREATE TABLE IF NOT EXISTS "ProgressPhoto" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "angle" TEXT NOT NULL,
    "blobPathname" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProgressPhoto_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "ProgressPhoto_userId_date_angle_key" ON "ProgressPhoto"("userId", "date", "angle")`,

  // Added for sleep tracking (HealthKit sleep analysis + recovery view).
  `ALTER TABLE "DailyActivity" ADD COLUMN "sleepHours" REAL`,

  // Added for profile pictures.
  `CREATE TABLE IF NOT EXISTS "Avatar" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "version" TEXT NOT NULL,
    "blobPathname" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Avatar_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  // Added for the read-only MCP server.
  `CREATE TABLE IF NOT EXISTS "McpReadToken" (
    "userId" TEXT NOT NULL PRIMARY KEY,
    "tokenHash" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "McpReadToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "McpReadToken_tokenHash_key" ON "McpReadToken"("tokenHash")`,

  // Added for restoring the recent coach conversation.
  `CREATE TABLE IF NOT EXISTS "CoachChatMessage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CoachChatMessage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "CoachChatMessage_userId_createdAt_idx" ON "CoachChatMessage"("userId", "createdAt")`,

  // Added for per-user AI quotas + Anthropic usage logging (scale item 22).
  `CREATE TABLE IF NOT EXISTS "AiQuotaCounter" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "feature" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiQuotaCounter_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "AiQuotaCounter_userId_feature_bucket_key" ON "AiQuotaCounter"("userId", "feature", "bucket")`,
  `CREATE INDEX IF NOT EXISTS "AiQuotaCounter_userId_bucket_idx" ON "AiQuotaCounter"("userId", "bucket")`,

  `CREATE TABLE IF NOT EXISTS "AiUsageLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "feature" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsd" REAL NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AiUsageLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "AiUsageLog_userId_createdAt_idx" ON "AiUsageLog"("userId", "createdAt")`,
  `CREATE INDEX IF NOT EXISTS "AiUsageLog_createdAt_idx" ON "AiUsageLog"("createdAt")`,

  // Added for tester feedback (queue item 30). Run this migration BEFORE
  // merging the server change; /api/feedback 500s until the table exists.
  `CREATE TABLE IF NOT EXISTS "Feedback" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'profile',
    "screen" TEXT,
    "platform" TEXT,
    "appVersion" TEXT,
    "buildNumber" TEXT,
    "screenshotPath" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Feedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "Feedback_userId_createdAt_idx" ON "Feedback"("userId", "createdAt")`,
  `CREATE INDEX IF NOT EXISTS "Feedback_createdAt_idx" ON "Feedback"("createdAt")`,

  // Added for real password reset (audit finding #2). Run this migration
  // BEFORE merging/deploying the server change; /api/auth/forgot-password,
  // /api/auth/reset-password and DELETE /api/account touch this table.
  `CREATE TABLE IF NOT EXISTS "PasswordResetToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "usedAt" DATETIME,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PasswordResetToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE INDEX IF NOT EXISTS "PasswordResetToken_userId_createdAt_idx" ON "PasswordResetToken"("userId", "createdAt")`,
  `CREATE INDEX IF NOT EXISTS "PasswordResetToken_tokenHash_idx" ON "PasswordResetToken"("tokenHash")`,

  // Added for off-plan workouts (queue item 41): exercise logged by hand or
  // imported from Apple Health. Run this migration BEFORE merging the server
  // change; /api/fitness/activity-logs 500s until the table exists (the coach
  // chat reads it defensively and keeps working without it).
  `CREATE TABLE IF NOT EXISTS "ActivityLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "durationMin" INTEGER NOT NULL,
    "distanceKm" REAL,
    "intensity" TEXT,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "startedAt" TEXT,
    "externalId" TEXT,
    "notes" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ActivityLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS "ActivityLog_userId_externalId_key" ON "ActivityLog"("userId", "externalId")`,
  `CREATE INDEX IF NOT EXISTS "ActivityLog_userId_date_idx" ON "ActivityLog"("userId", "date")`,
];

async function migrate() {
  console.log('Creating fitness data tables...');
  for (const sql of statements) {
    const tableName = sql.match(/"(\w+)"/)?.[1] || 'index';
    try {
      await client.execute(sql);
      console.log(`  ✓ ${tableName}`);
    } catch (e) {
      console.error(`  ✗ ${tableName}:`, e.message);
    }
  }
  console.log('Done!');
}

migrate().catch(console.error);
