# Evals

Regression evals for shipped and pending bug fixes. They need Node 24 and git;
no `npm install`, API key, database or network.

```sh
node evals/run.mjs                    # working tree, uncommitted changes included
node evals/run.mjs --ref <branch>     # any branch or commit, without checking it out
node evals/run.mjs coach              # only eval files whose name contains "coach"
```

The exit code is non-zero if anything fails. A fix that isn't in the code being
tested shows up as a failure, not a skip.

| File | Fix | How it checks |
| --- | --- | --- |
| `weekly-rate` | Goal pace showed 9.2 lb a week | Runs the real `weeklyRate()`; static check that the three screens use it |
| `adaptive-plan` | Calorie suggestions: real dates, cooldown, floor, Apply, planned pace kept | Runs the real `adaptive-plan.ts`; static check of the screens that use it |
| `coach-messages` | Coach failed after 2–3 messages (`plan` sent to Anthropic) | Runs the real chat route with fakes, inspects what it forwards |
| `coach-stream-errors` | Coach showed HTTP 500 when a stream failed | Runs the real chat route with a fake stream that fails |
| `coach-schedule` | Coach said a plan was scheduled when nothing changed: replaces upcoming, keeps completed and past, next week, cardio, honest result; a workout started while the plan is being made survives | Runs the real scheduling, generator and coach action code with a fake database; static check of the chat card |
| `coach-chat-ui` | Coach replies showed raw markdown: headings, lists, tables, bold, code, half-arrived text, plain text unchanged | Runs the real `markdown.ts`; static check of the chat screen |
| `coach-chat-memory` | Coach chat started empty every time: 7-day and 50-message window, idle reset, 20 messages to the model, only complete replies saved, clear, failures | Runs the real chat route, `coach-thread-service.ts` and `coach-thread.ts` with a fake database and Anthropic; static check of the chat screen and migration |
| `coach-narration` | Coach replies narrated tool calls (`[Calling save_coaching_instructions: ...]`) | Runs the real chat route and `coach-narration.ts`: screenshot fixtures, streaming splits, legitimate brackets preserved, stored/restored text cleaned |
| `calorie-deficit` | Deficit graph: unlogged, partial, surplus and estimated-burn days, goal progress | Runs the real `energy-balance.ts`; static check of the two screens |
| `habit-detail` | Habit detail pages: average, best, streak, trend; empty, sparse and part-synced days | Runs the real `habit-stats.ts` and StackRouter; static check of the screens |
| `health-sync` | Watch sleep split at midnight; "Re-sync last 60 days" | Runs the real `healthkit.ts` with a fake HealthKit, and `habit-stats.ts`; static check of the screen |
| `health-auto-sync` | Apple Health syncs by itself: throttle, days covered, skips, no overlapping syncs, locked phone, partial failures | Runs the real `health-auto-sync.ts`, `health-auto-sync-logic.ts` and `healthkit.ts` with fake HealthKit, background fetch and storage; static check of the wiring. iOS waking the app isn't tested |
| `food-health` | Logged food written to Apple Health: mapping, edit, delete, backfill, denied permission | Runs the real `health-food.ts` and `food-log.ts` with a fake native module; static check of the screens. The Swift module isn't run |
| `avatar` | Profile picture: initials, square crop, upload, change, remove, failures | Runs the real `api.ts` against the real avatar routes with a fake database and blob store; static check of the screens |
| `mcp-read-only` | Read-only MCP server: auth, protocol, argument checks, no private fields, every summary's numbers | Runs the real routes, auth, proxy, tools and `api.ts` with a fake database; static check of the app wiring and migration |
| `reschedule` | Move a planned workout: empty day, swap, stack, refusals, retries, auth | Runs the real `reschedule.ts`, and the real `api.ts` against the real workouts route with a fake database; static check of the Train tab |
| `overload-readout` | "Am I progressively overloading?": classification, next step, which sessions count, sleep and protein note | Runs the real `overload-readout.ts`; static check of the two screens |
| `analytics` | Usage analytics: no health values, text or identity sent, opt-out, no key, id only, PostHog failures never reach the user | Runs the real `analytics-events.ts`, `analytics-client.ts`, `analytics.ts`, `analytics-server.ts` and chat route with a fake PostHog client and fetch; static check of the call sites, Profile switch and docs table. The PostHog SDK itself isn't run |
| `ai-usage` | AI cost/abuse controls: per-user quotas (50/day, 10/min), usage logging with cost, model bump, prompt-cache structure | Runs the real `ai-usage.ts`, `ai-usage-service.ts` and chat route with in-memory tables and fake Anthropic; static check of food routes/service, schema, migration and spend docs |
| `food-analysis` | Food AI vs Sonnet 5.6 request rules: no forced tool use (Dec 26 outage), strict tool schema, thinking-sized max_tokens, text-reply retry | Runs the real `food-photo-service.ts` against a fake Anthropic enforcing 5.6 rules (400 on forced tool_choice / sampling / thinking-off); static check of all call sites + route error logging |
| `apple-health-scroll` | Apple Health history didn't scroll | Static check of the screen source |

## Which branch has which fix

`fix/all-three-fixes` has all of them. The branches it merged each have some:

- `fix/goal-pace-and-adaptive-plan`: `weekly-rate` (not `adaptive-plan`)
- `fix/coach-plan-field-and-health-scroll`: the other three

## What these don't prove

- Anthropic is faked. The fake rejects unknown fields and empty content the way
  we believe the API does; confirm the original cause in the server logs.
- Next.js isn't run. The stream evals show the route returns 200 and a readable
  apology, not what a deployed server sends.
- The static checks don't render anything. Scrolling still needs a device check.

## Adding one

Create `evals/<name>.eval.mjs` using `node:test`. Load app code with `loadApp()`
or `readSource()` from `lib/source.mjs` so `--ref` works. Then run it against a
ref without the fix and make sure it fails there.

Mobile tests that need React Native belong in the Jest suite under
`fittrack-mobile/src`.
