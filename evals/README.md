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
