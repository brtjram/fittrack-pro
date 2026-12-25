# Read-only MCP server

Lets an AI assistant read one person's FitTrack Pro data. It can't change
anything.

- **Address:** `https://myfittrack.pro/api/mcp/readonly`
- **Transport:** MCP Streamable HTTP, stateless, JSON responses (no event stream)
- **Protocol versions:** 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05
- **Auth:** `Authorization: Bearer ftread_…`

## Connect a client

1. In the mobile app, open **Profile → AI access** and tap **Create token**.
   Copy it then; it's shown once.
2. Add a remote (HTTP) MCP server in your client with the address above and the
   header `Authorization: Bearer <token>`.

The client must let you set a header or paste a bearer token. There is no OAuth
sign-in, so clients that only offer that can't connect.

Claude Code:

```sh
claude mcp add --transport http fittrack https://myfittrack.pro/api/mcp/readonly \
  --header "Authorization: Bearer ftread_..."
```

Clients that use a JSON config usually take something like this (key names vary):

```json
{
  "mcpServers": {
    "fittrack": {
      "type": "http",
      "url": "https://myfittrack.pro/api/mcp/readonly",
      "headers": { "Authorization": "Bearer ftread_..." }
    }
  }
}
```

Check a token without a client:

```sh
curl -s https://myfittrack.pro/api/mcp/readonly \
  -H "Authorization: Bearer $FITTRACK_TOKEN" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_profile_and_plan"}}'
```

## Tools

| Tool | Arguments (all optional) | Returns |
| --- | --- | --- |
| `get_profile_and_plan` | none | Goal, planned pace, calorie/macro/step targets, split, current and target weight |
| `get_weight_trend` | `days` (30, max 365) | Weigh-ins, change, weekly rate, body fat |
| `get_nutrition_summary` | `days` (7, max 90) | Calories and macros per day, averages, days on target, today so far |
| `get_workouts` | `days` (30, max 365), `limit` (10, max 50) | Finished workouts with top set and volume per exercise; finished and unfinished counts |
| `get_habits` | `days` (7, max 30) | Steps, sleep, calorie adherence: average, goal days, streak, change |
| `get_deficit_summary` | `days` (7, max 30) | Burned minus eaten per day, against the planned deficit |

Weights are in lb and energy in kcal. Days without data are reported as such,
never as zeros. The numbers use the same `@fittrack/core` code as the app.

They can still differ from the app in one case. Only the phone knows when it last
synced Apple Health, so the server treats the newest synced day as unfinished.
If the phone hasn't synced today, yesterday's steps aren't counted yet and
yesterday's burn is an estimate.

Never returned: name, email, age, sex, height, cycle data, notes, individual
foods, photos, coach memory, or the Apple Health key.

## Tokens

- One per person. Creating a new one replaces the old one immediately.
- Only a SHA-256 hash is stored, in the `McpReadToken` table.
- They don't expire. Revoke in **Profile → AI access**.
- They work only at the address above. Every other route rejects them.
- The phone's timezone is saved with the token and decides what "today" is.
  Replace the token after moving to a new timezone.

## Not the same as `/api/mcp`

`/api/mcp` is the older server (web **Settings → Connect an AI (MCP)**, and
`packages/mcp-server`). Its `ftmcp_` tokens **can change data** and are accepted
by every API route. Don't use one where read-only access is intended. The two
kinds of token aren't interchangeable.

## Deploying

Run `scripts/migrate-fitness-tables.mjs` before deploying the server, and ship the
app after that. Until the table exists, this address answers 503 and AI access
in the app shows an error; nothing else is affected.
