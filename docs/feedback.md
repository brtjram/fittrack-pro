# Tester feedback + micro-surveys

Queue item 30. Two ways testers tell us what is wrong, and one way we ask.

## In-app feedback

- **Profile → About → Send feedback**, or **shake the phone** (deliberate
  shake: 3 hard peaks in under a second; never during a workout or logging
  flow; turn it off in Profile → About → Shake to send feedback).
- Category (bug / idea / other), message (2,000 chars), optional screenshot
  picked from the library. No auto-capture.
- Auto-context: app version, build, platform, the screen it came from, and
  the internal user id. **No health values.**
- `POST /api/feedback` (signed in, 20/day + 5/min per user). Screenshot goes
  to a private Vercel Blob (`feedback/<userId>/…`), like avatars.
- On save, the server sends `feedback_submitted {category, source,
  has_screenshot}` to PostHog (respecting the analytics opt-out header).
  The message and screenshot never go to PostHog.

### Reading feedback (Bharath)

Set `FEEDBACK_ADMIN_EMAILS` (comma-separated) in Vercel, then, signed in as
that user:

```
GET /api/feedback?limit=50          newest first, with tester email
GET /api/feedback/<id>/screenshot   the private screenshot, admin only
```

Or query Turso (`fittrack-pro`) directly:

```sql
SELECT f.createdAt, u.email, f.category, f.source, f.screen,
       f.platform, f.appVersion, f.buildNumber, f.message,
       f.screenshotPath IS NOT NULL AS hasScreenshot
FROM Feedback f JOIN User u ON u.id = f.userId
ORDER BY f.createdAt DESC LIMIT 50;
```

## Micro-surveys

PostHog's React Native surveys stay disabled (`disableSurveys: true` in
`analytics.ts`); surveys are local config in
`packages/core/src/algorithms/feedback.ts` plus events:

- `survey_shown` / `survey_answered {answer}` / `survey_dismissed`, fixed
  survey ids and answers only. The optional comment is sent as feedback
  (`source: survey`), never as an analytics property.
- First survey: `coach_discoverability` — "Did you find the AI coach
  easily?" Yes/No. Shown once per user, after the first coach open (once
  back on a normal screen) or from the 2nd app open. Dismissible, never
  during a workout/logging/coach flow, and never if usage analytics is off.
- State is per user in SecureStore (`survey_state_<userId>`).

Adding a survey: add it to `SURVEYS` in core, extend the analytics
allowlist with its id/answers, add a row to `docs/analytics.md`, and evals.

## Shipping

1. Run the `Feedback` table migration on live Turso `fittrack-pro` **before**
   merging (statements in `scripts/migrate-fitness-tables.mjs`); the route
   500s until the table exists.
2. Set `FEEDBACK_ADMIN_EMAILS` in Vercel (production).
3. Merge (server live; old app unaffected), then a new build — shake needs
   the `expo-sensors` native module, so this cannot ship over the air.
