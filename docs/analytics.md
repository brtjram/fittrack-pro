# Usage analytics

PostHog records which features get used. It never gets health data.

The app sends events with `posthog-react-native`; the server sends one event of
its own over HTTP. Both use the same rules, in
`packages/core/src/algorithms/analytics-events.ts`.

## Events

| Event | Properties | Fired |
| --- | --- | --- |
| `app_opened` | none | Once per launch, not on return from the background. May include launches iOS makes in the background for Health sync |
| `screen_viewed` | `screen` (route name) | The visible screen changes. The sign-in screen isn't a route, so it isn't counted |
| `coach_entry_tapped` | `source`: bubble, today_card, settings, goal_pace (tab retired with the build-40 Coach tab; kept in the enum for historical events) | A coach entry point is tapped: the "Ask Coach" pill, the Today card, or a Profile/goal-pace link |
| `coach_message_sent` | `source`: typed, suggestion | A coach message is sent, before the reply |
| `coach_suggestion_tapped` | `suggestion` (fixed id) | A starter suggestion or quick reply is tapped |
| `coach_plan_applied` | none | A coach reply arrives saying changes were applied. There is no Apply button: the server applies them itself |
| `coach_new_conversation` | none | The conversation was cleared |
| `food_logged` | `method`: ai, search, barcode, manual; `meal` | A save succeeded. Once per save, however many items it has |
| `food_moved` | `from_meal`, `to_meal`, `scope`: item, meal; `item_count` | Logged food moved to another meal slot the same day |
| `workout_completed` | none | A workout is finished for the first time |
| `workout_rescheduled` | `kind`: move, swap, stack | The server moved a workout |
| `activity_logged` | `type`: swim, run, cycle, row, hike, walk, yoga, sports, strength, other; `source`: manual, healthkit; `off_plan` | Off-plan exercise was logged by hand, or newly imported from Apple Health during a sync (imports from the last 7 days only, so a re-sync backfill doesn't flood it). Never duration, distance or intensity |
| `weigh_in_logged` | none | Saved from the weigh-in screen |
| `healthkit_sync` | `result`, `sample_count` (days saved) | "Sync now", "Re-sync", turning sync on, or an [automatic sync](health-auto-sync.md) that wasn't skipped. `failure` includes some days failing |
| `healthkit_backfill` | `result`, `entry_count` (food entries) | "Add food from the last … days" |
| `avatar_updated` | `action`: set, removed | A photo was uploaded or removed |
| `adaptive_plan_applied` | none | The calorie suggestion was applied from Profile |
| `analytics_opt_out_changed` | `opted_out` | The switch in Profile. When turning it off, this is the last event |
| `login_started` | `method`: apple, google, email | A sign-in attempt began |
| `login_completed` | `method`: apple, google, email; `is_new_user` | A sign-in succeeded (`is_new_user` when known: social first sign-in, email sign-up) |
| `login_failed` | `method`: apple, google, email; `reason`: cancelled, invalid_credentials, account_exists, unavailable, network, unknown | A sign-in attempt failed or was dismissed |
| `onboarding_started` | none | A fresh guided setup began after sign-in (resuming an abandoned run does not re-fire it) |
| `onboarding_step` | `step`: welcome, goal, stats, training, nutrition, plan, permissions, done | An onboarding step became visible. Step names only, never the answers |
| `onboarding_completed` | none | Setup finished (the done step was reached) |
| `onboarding_skipped` | `at_step` (same step names) | "Skip setup" / "I'll do this later" was tapped. Skipping a single step just advances and shows as the next `onboarding_step` |
| `setup_prompt_shown` | `source`: today, settings, food, train, profile | The persistent "Finish setup" prompt appeared for an account with no profile yet (skipped setup). Once per prompt mount |
| `setup_prompt_tapped` | `source`: today, settings, food, train, profile | A "Finish setup" prompt, row or generate CTA was tapped to re-enter setup |
| `survey_shown` | `survey_id` (fixed id) | An in-app one-question survey card appeared. Local config, not PostHog surveys — see [feedback.md](feedback.md) |
| `survey_answered` | `survey_id`, `answer` (fixed word) | A survey answer was tapped. The optional comment goes through feedback, never analytics |
| `survey_dismissed` | `survey_id` | A survey card was dismissed without answering |
| `feedback_submitted` (server) | `category`: bug, idea, other; `source`: profile, shake, survey; `has_screenshot` | Feedback was saved by `/api/feedback`. Never the message or screenshot |
| `account_deleted` (server) | none | `DELETE /api/account` was authorized, just before the account and all its data are deleted. No properties, so nothing about the person is kept in the event |
| `coach_tool_outcome` (server) | `tool`, `result`, `added_count`, `replaced_count`, `kept_count`, `moved_count` (workouts) | The coach ran a tool in `/api/chat`. Counts are only for `schedule_workout_plan` / `adjust_workout_schedule` |

`food_logged` methods: `ai` is a photo or description, `search` includes tapping
a recent food, and `manual` is a save where every item was added by hand on the
review screen.

## Privacy rules

- **Allowlist.** Each event lists its properties and what each value may look
  like: a fixed set of words, a boolean, a whole number or a route name.
  Anything else is dropped before sending, in the app and on the server.
- **Never add** a health value (weight, calories, macros, food, height, body fat,
  heart rate, sleep, steps), text the user wrote, or a name or email.
- **Identity** is the internal user id. No person properties are set. Signing out
  resets it.
- **Nothing automatic.** Tap and screen autocapture, session replay, app
  lifecycle, crash and push capture, PostHog surveys, feature flags and
  location lookup are off. In-app micro-surveys are our own card + the
  `survey_*` events above; they respect the same opt-out. A `before_send` filter also drops any event not in the table.
- PostHog's SDK adds the device model, OS, app version, screen size and a session
  id to app events.

## Opting out

**Profile → Data & reminders → Share usage analytics.** It is on by default, and
applies to the phone, not the account.

- The choice is kept in SecureStore. While it's off, the SDK isn't started. If the
  choice can't be read, nothing is sent.
- Coach requests carry `X-Analytics-Opt-Out: 1`, so the server sends nothing either.
- Events recorded before opting out may still be delivered.
- The website has no switch. Coach chats there do send `coach_tool_outcome`.

## Configuration

| Where | Key | Host |
| --- | --- | --- |
| App | `extra.posthogKey` in `app.json`, or `EXPO_PUBLIC_POSTHOG_KEY` | `extra.posthogHost`, or `EXPO_PUBLIC_POSTHOG_HOST` |
| Server | Built in, or `POSTHOG_KEY` | US, or `POSTHOG_HOST` |

The key is public and can only send events. Setting a key variable to an empty
string turns analytics off. Do that for local work, or development events land in
the same project.

## Checking it works

1. Open PostHog → **Activity** → **Live events**.
2. Open the app and change screens. Events arrive within about 30 seconds, or when
   the app goes to the background.
3. Open an event: `distinct_id` is the user id, and the only properties without a
   `$` are the ones in the table.
4. Ask the coach to plan your week. `coach_tool_outcome` comes from the server.
5. Turn the switch off. After `analytics_opt_out_changed`, nothing more arrives,
   including from the coach.

`node evals/run.mjs analytics` checks the rules, opt-out and wiring.

## Not covered

- Coach actions through `/api/mcp/coach-actions` (external AI assistants).
- Waist and body fat saved from Progress. They aren't weigh-ins.
- Editing or deleting food, and generating workouts from Train.
- The website, apart from the coach event above.

## Adding an event

Add it to `analytics-events.ts` (types and checks) and the table above, then call
`track()` after the action succeeds. The evals fail if the table is missing it.
