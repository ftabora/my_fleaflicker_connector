# Fleaflicker MCP connector

An MCP server that gives Claude, Perplexity or any MCP client live, read-only access to your Fleaflicker fantasy leagues:
your leagues and team, your roster and lineup, every roster in the league, weekly matchups and box scores, standings,
scoring rules, transactions, trades, free agents and draft picks.

It runs three ways:

| Mode | Use it for | Sign-in |
| --- | --- | --- |
| **Remote, personal** (`dist/http.js`) | Just you, from Perplexity on the web or Claude on the web and phone. Nothing runs on your computer | An API key you paste into the connector form |
| **Remote, shared** (`dist/http.js`) | You and your league mates each linking your own accounts | OAuth sign-in page that links each person's Fleaflicker account |
| **Local** (`dist/stdio.js`) | Claude Desktop config, Claude Code, Perplexity's Mac app | `FLEAFLICKER_EMAIL` environment variable |

A Claude plugin in [`claude-plugin/`](claude-plugin) bundles the remote connector with a fantasy-advisor skill for Claude Code and Cowork.

## Personal setup for Perplexity (no computer needed)

This is the simplest path if the connector is only for you. It runs on a free cloud host and Perplexity calls it
from its servers, so it works from perplexity.ai in any browser. Perplexity custom connectors need a Pro, Max or
Enterprise plan; the Free plan can't add them.

**1. Put this code in a GitHub repository** you own (private is fine).

**2. Deploy it on Render.** This repo includes a [`render.yaml`](render.yaml) blueprint.
1. Sign in at <https://render.com> with GitHub, then choose **New → Blueprint** and pick the repository.
2. When asked, enter `FLEAFLICKER_EMAIL` (the email on your Fleaflicker account). Optionally set
   `FLEAFLICKER_LEAGUE_ID` to your main league so you never have to name it.
3. Click **Apply**. Render builds the Docker image and generates `PERSONAL_API_KEY` for you.
4. Open the service's **Environment** tab and copy `PERSONAL_API_KEY`. Your connector URL is the service URL plus
   `/mcp`, e.g. `https://fleaflicker-mcp.onrender.com/mcp`.

Render's free tier goes to sleep after a period without traffic, and the first request after that can take up to a
minute while it wakes. If Perplexity gives up on that first call, ask again. A paid instance stays awake. Fly.io,
Railway or Google Cloud Run work too: deploy the Dockerfile with the same three environment variables.

**3. Add it to Perplexity.**
1. In Perplexity's **Connectors** settings, choose **Add custom → Add MCP connector → Remote**.
2. Name it "Fleaflicker" and paste your connector URL.
3. Under **Advanced**, set **Authentication** to **API Key** and paste `PERSONAL_API_KEY`. Leave **Transport** on
   **Streamable HTTP**.
4. Select **Add**, then ask something like *"Using my Fleaflicker connector, who should I start at flex this week?"*

Treat the API key like a password: anyone with it and the URL can query the connector as you. To change it, edit
`PERSONAL_API_KEY` in Render and update the connector. The same URL and key also work as a Claude custom connector
with **API key** sign-in. The server accepts the key as `Authorization: Bearer <key>`, a bare `Authorization` header
or `X-API-Key`.

## Tools

| Tool | What the model gets |
| --- | --- |
| `get_my_leagues` | Your leagues (all sports) with your team, record, rank and points |
| `get_roster` | A team's lineup for a week: starters by slot, bench, IR, opponent, kickoff, injury, projected and actual points, latest news. Defaults to your team |
| `get_all_rosters` | Every team's roster as `Name (POS, TEAM) [injury]` |
| `get_matchups` | The week's scoreboard; your game is flagged |
| `get_matchup_detail` | Head-to-head box score with both lineups, projections, best possible score and win probability. Defaults to your matchup |
| `get_league_standings` | Standings by division with owners, records, points, streaks, waiver budget |
| `get_league_rules` | Roster slots and every scoring rule in plain language |
| `get_transactions` | Adds, drops, claims; league-wide or one team |
| `get_trades` | Trades with who received which players and picks |
| `search_players` | Player pool search by name or position, free agents only, with projections and fantasy owner |
| `get_draft_picks` | A team's future picks (dynasty/keeper) |
| `get_draft_results` | Draft board pick by pick |

It also offers two prompts, `lineup_advice` and `league_report`.

Every tool takes an optional `league_id`. If you're in one league you never need it. If you're in several, the model
reads the list from `get_my_leagues` and passes the right one. Past seasons work with `season` and `week`.

## How "sign in with Fleaflicker" works

Fleaflicker has no OAuth or "sign in with Fleaflicker" for third-party apps. Its public API
(<https://www.fleaflicker.com/api-docs/index.html>) is read-only, needs no key, and identifies users by
**email address** or numeric user ID. So the connector does this:

1. Claude or Perplexity discovers the server's OAuth endpoints and opens its sign-in page.
2. You enter the email on your Fleaflicker account (plus an access code, if the server owner set one).
3. The server checks with Fleaflicker that the email has leagues, then issues the AI app a token tied to that email.
4. Every tool call runs as you: "my team" and "my matchup" resolve to your team in each league.

![Sign-in page](docs/signin-light.png)

Your Fleaflicker password is never asked for. Fleaflicker's app uses an undocumented login endpoint that can demand a
captcha. Relying on it would mean handling your password and could break without notice, so this project doesn't.

**Privacy note.** Fleaflicker league data is public. Anyone who knows a league ID can read it on fleaflicker.com, and
anyone who knows your email can look up your leagues through the API. The sign-in here decides who can use *your
server*. It doesn't make the data private, and it can't prove an email belongs to the person typing it. Set
`ACCESS_CODE` and/or `ALLOWED_EMAILS` so only you and your league mates can connect.

## Quick start (local)

Requires Node.js 20 or newer.

```bash
npm install
npm run build
FLEAFLICKER_EMAIL=you@example.com npm run smoke
```

### Claude Desktop (local)

Add this to `claude_desktop_config.json` (Settings → Developer → Edit Config), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "fleaflicker": {
      "command": "node",
      "args": ["/absolute/path/to/my_fleaflicker_connector/dist/stdio.js"],
      "env": { "FLEAFLICKER_EMAIL": "you@example.com" }
    }
  }
}
```

Optional: `FLEAFLICKER_LEAGUE_ID` sets a default league; `FLEAFLICKER_USER_ID` can replace the email.

### Claude Code (local)

```bash
claude mcp add fleaflicker -e FLEAFLICKER_EMAIL=you@example.com -- node /absolute/path/to/my_fleaflicker_connector/dist/stdio.js
```

### Perplexity Mac app (local)

Perplexity's Mac app can run local MCP servers (Settings → Connectors). Use command `node`, argument
`/absolute/path/to/my_fleaflicker_connector/dist/stdio.js` and environment variable `FLEAFLICKER_EMAIL`.
Perplexity's menu names may differ from these; check its help center if you can't find them.

## Remote connector (Claude web and mobile, Perplexity)

Claude's and Perplexity's servers call your connector, so it must be on a public HTTPS URL on port 443.

### 1. Deploy

Any host that runs a Node or Docker web service works, such as Fly.io, Railway, Render or a small VPS. In OAuth
mode, run one instance: single-use codes and rotated refresh tokens are tracked in memory. Pick a host that stays
awake. Claude allows about 10 seconds for discovery and token requests, which a cold-starting free tier can miss.

Set these environment variables. Configure personal mode, OAuth mode, or both.

| Variable | Mode | Value |
| --- | --- | --- |
| `PUBLIC_URL` | both | Your server's public URL, e.g. `https://fleaflicker-mcp.fly.dev`. On Render it's detected automatically |
| `PERSONAL_API_KEY` | personal | Random string of 24+ characters: `openssl rand -hex 32` |
| `FLEAFLICKER_EMAIL` | personal | The email on your Fleaflicker account (or `FLEAFLICKER_USER_ID`) |
| `FLEAFLICKER_LEAGUE_ID` | personal, optional | Default league |
| `TOKEN_SECRET` | OAuth | Random string of 32+ characters. Changing it signs everyone out |
| `ACCESS_CODE` | OAuth, recommended | A code people must type on the sign-in page |
| `ALLOWED_EMAILS` | OAuth, optional | Comma-separated Fleaflicker emails allowed to connect |
| `PORT` | both | Defaults to 3000 |

With Docker:

```bash
docker build -t fleaflicker-mcp .
docker run -p 3000:3000 -e PUBLIC_URL=https://your-host -e TOKEN_SECRET=$(openssl rand -hex 32) -e ACCESS_CODE=pick-one fleaflicker-mcp
```

Without Docker: `npm ci && npm run build && npm start`.

To try it from your own computer before deploying, run it locally and expose it with a tunnel such as
`cloudflared tunnel --url http://localhost:3000`, setting `PUBLIC_URL` to the tunnel's HTTPS URL.

Your connector URL is **`PUBLIC_URL` + `/mcp`**, e.g. `https://fleaflicker-mcp.fly.dev/mcp`.

### 2a. Add to Claude

Custom connectors are on Free (one connector), Pro, Max, Team and Enterprise plans.

1. Go to **Settings → Connectors** (<https://claude.ai/customize/connectors>) → **Add custom connector**.
   On Team/Enterprise an owner adds it under **Organization settings → Connectors**.
2. Paste your connector URL, name it "Fleaflicker", and choose **OAuth** sign-in. Under the OAuth client choice,
   pick **Automatic registration (DCR)**.
3. Click **Connect**. Your sign-in page opens; enter your Fleaflicker email (and access code).
4. In a chat, enable the connector from the tools menu and ask, e.g. *"Who should I start at flex this week?"*

The connector then works on claude.ai, Claude Desktop and the Claude mobile apps.

### 2b. Add to Perplexity

Perplexity supports custom remote MCP connectors on Pro, Max and Enterprise plans. In **Connectors** settings choose
**Add custom → Add MCP connector → Remote**, paste the connector URL, and under **Advanced** set **Authentication**
to **OAuth** (shared mode) or **API Key** (personal mode). With OAuth, Perplexity registers itself and opens your
sign-in page; its callback URL is `https://www.perplexity.ai/rest/connections/oauth_callback`. On organization
accounts an admin must first turn on "Allow members to add custom connectors". See Perplexity's
[Adding Custom Remote Connectors](https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors)
for current steps.

### 2c. Claude Code or Cowork plugin

The plugin in `claude-plugin/` adds the connector plus a `fleaflicker-advisor` skill that tells Claude which tools to
use for start/sit, waivers and trades.

1. Edit `claude-plugin/.mcp.json` and replace `https://YOUR-SERVER.example.com/mcp` with your connector URL.
2. In Claude Code: `/plugin marketplace add /path/to/my_fleaflicker_connector` then `/plugin install fleaflicker@fleaflicker-mcp`.
   Claude Code opens the sign-in page the first time the connector is used.

On claude.ai you can also upload the skill alone: zip `claude-plugin/skills/fleaflicker-advisor` and upload it in
Claude's settings under Skills.

## Technical notes

- **Endpoints served:** `/mcp` (Streamable HTTP, stateless), `/.well-known/oauth-protected-resource/mcp` (RFC 9728),
  `/.well-known/oauth-authorization-server` (RFC 8414), `/register` (RFC 7591 dynamic client registration),
  `/authorize`, `/login`, `/token`, `/revoke`, `/healthz`.
- **OAuth:** authorization code + PKCE (S256), 1-hour access tokens, 90-day rotating refresh tokens. Client IDs,
  codes and tokens are HMAC-signed with `TOKEN_SECRET`, so there is no database.
- **Fleaflicker API:** responses come back in camelCase, though the docs show snake_case. Responses are cached for
  60 seconds (`FLEAFLICKER_CACHE_TTL_MS`). The full player-listing filter syntax (`filter.free_agent_only`,
  `filter.position.eligibility`, `filter.query`) isn't in the docs but works.
- **Limits:** read-only; Fleaflicker publishes no rate limits or terms for this API. `get_trades` filters for
  "my open trades" rely on a Fleaflicker web session and return nothing here. Leagues set to private on Fleaflicker
  haven't been tested.

## Project layout

```
src/fleaflicker.ts   API client (12 of the 13 documented endpoints, 60 s cache)
src/format.ts        Compacts responses for models
src/context.ts       Finds the user's leagues and team
src/tools.ts         MCP tools and prompts
src/auth.ts          OAuth server and sign-in page
src/http.ts          Remote entry point
src/stdio.ts         Local entry point
claude-plugin/       Claude Code / Cowork plugin (connector + skill)
render.yaml          One-click Render deploy (personal mode)
Dockerfile           Container image for any host
```
