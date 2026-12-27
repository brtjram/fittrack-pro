# Guided onboarding (queue item 31)

New users used to land in the app after sign-in and had to find Profile to
set themselves up. Now a guided flow runs first: welcome → goal → stats →
training → nutrition targets → first plan + coach intro → permissions →
done.

## Who sees it

The trigger is profile existence, checked once after sign-in
(`fetchProfilePresence` in `fittrack-mobile/src/services/api.ts`, rules in
`packages/core/src/algorithms/onboarding.ts`):

- **No `FitnessProfile` row** → onboarding. This is every brand-new account.
- **Profile exists** → straight into the app. Every existing user has one,
  so they never see the flow; the result is remembered on the phone so later
  launches do not wait on the check.
- **Check failed** (offline, server error) → into the app, check again next
  launch. An existing user is never blocked behind onboarding by a network
  error, and a new user who was offline once still onboards next time.
- **Unfinished run on this phone** → resumes at the saved step with the
  saved answers, even if the plan step already saved a profile.
- **Completed or skipped on this phone** → never again on this phone. A new
  phone re-derives it from the profile (exists → no flow; skipped with no
  profile → flow shows again there, which is the recovery path).

Progress is per user in SecureStore (`onboarding_state_<userId>`), so a
second account on the same phone gets its own flow.

## Skipping

- **Skip this step** (goal/stats/training/nutrition) applies that step's
  defaults and advances.
- **Skip setup** (before the plan step) exits to the app and saves nothing
  server-side — no made-up stats are written for someone who declined.
  They can set up later from Profile, as before.
- After the plan step the profile is saved, so there is no exit that would
  leave a half-saved state; permissions are individually optional.

## What it saves

Nothing is written to the server until the plan step, which saves through
the existing `PUT /api/fitness/profile` and generates the first week through
the existing `POST /api/fitness/workouts/generate-week`:

- Goal mapping: fat loss → `fat_loss`, muscle → `muscle_gain`, general →
  `maintain`, marathon → `ai_coach` with a stated goal in `aiCoachGoal`
  (the coach owns the run block; the generated week is the strength
  baseline). The optional free-text goal is saved to `aiCoachGoal` for every
  goal now, so it survives a later switch into coach mode.
- Stats: age, sex, height (asked ft/in, stored cm), weight, target weight
  (derived −10%/+5%/same, editable), activity level.
- Training: days/week → split (2–3 full body, 4 upper/lower, 5 body part,
  6 push/pull/legs) and spread weekdays in `trainingDays`; equipment in the
  new `FitnessProfile.equipment` column; experience level. The workout
  generator does not filter exercises by equipment yet — the coach sees it
  in its profile context, and exercise filtering is a follow-up.
- Nutrition: targets from the existing `calculateMacroTargets` math,
  editable. Unedited targets save **no** override, so they keep tracking
  weight changes; edited targets save a `nutritionTargetOverride`. For
  marathon, unedited targets also leave the override empty so the coach
  still owes (and builds) the full plan on first chat.

A profile-save failure blocks on the plan step with retry (answers are kept
on the phone). A week-generation failure does not block: Train/coach can
generate later.

## Permissions

- iOS: Apple Health connect (existing HealthKit permission + enable), then
  notifications. Notification registration is held until onboarding ends so
  the system ask happens here, in context, not over the welcome screen.
- Android: Health Connect is not built yet (Android parity Phase 2), so the
  step says so honestly and offers notifications only.

## Analytics

`onboarding_started`, `onboarding_step {step}`, `onboarding_completed`,
`onboarding_skipped {at_step}` — step names only, never answers. See
[analytics.md](analytics.md).

## Ship notes

- Migration: `FitnessProfile.equipment` (added to
  `scripts/migrate-fitness-tables.mjs`, idempotent ALTER) must run on live
  Turso **before** the server merge, or profile saves that include
  `equipment` will fail. Old app builds never send it and are unaffected.
- No new native modules; still needs a new binary (JS is bundled, no OTA),
  so it rides the next TestFlight build after the merge.
- Evals: `node evals/run.mjs onboarding` (trigger matrix, validation,
  mapping, target computation through the real macro math, skip/resume
  sanitizing, funnel payloads, profile-route equipment/goal saving, wiring).
