# AI team (Marcus and Ava)

Two AI teammates who work in Slack (2026-12-26):

- **Marcus, Head of Ops**: hands out work, reviews it against the rules, runs the morning standup, and reports to Jayden.
- **Ava, Email & SMS VA**: Klaviyo for every client. She watches results, flags drops, plans the week, and writes drafts.

**Drafts only.** Neither agent can send, schedule or publish anything themselves, or post in a client channel. To send, schedule or set a flow live, Ava posts a go-live card and only Jayden's Yes runs it (see Go-live cards below).

They follow each client's rules. If Jayden asks for something that breaks a rule, they stop and ask him once. When he confirms, they do it his way, then ask whether to save it as the new rule. Nobody can override Klaviyo's sending rules or the law on texting.

## How it works

1. Each agent has its own Slack app, so it shows up as a person you can DM or @mention.
2. Slack sends the app's events to Kado at `/slack/team/<agent>/events`.
3. Kado decides whether that agent should answer (`lib/aiTeam/decide.ts`):
   - It answers when it's @mentioned or DMed.
   - When a person replies in a thread without @mentioning anyone, the agent that spoke last in that thread answers.
   - It only listens to the people on `AI_TEAM_HUMANS`, and only in DMs or the channels on `AI_TEAM_CHANNELS`.
   - At most 6 agent messages in a row can happen before a person speaks again.
4. The agent runs on the Claude API (`lib/aiTeam/runner.ts`) with its own tools (`lib/aiTeam/tools.ts`), then replies in the thread.
5. Every reply is logged with its cost in `ai_team_turns`. The team stops for the ET day when it reaches `AI_TEAM_DAILY_USD`.
6. Notes and tasks are kept in `ai_team_notes` and `ai_team_tasks` (migration 182).
7. The scheduled work runs as a Claude Code routine on Jayden's subscription: gcg-agents `jobs/team-morning.md`. It posts through `POST /api/v1/agents/team/say`.

## Setup (once)

1. **Make the Slack apps.** For each agent:
   1. Go to api.slack.com/apps and choose Create New App, then From a manifest.
   2. Pick the GCG workspace.
   3. Paste `slack-manifest-ava.yaml` (then `slack-manifest-marcus.yaml` for Marcus) and choose Create.
   4. Choose Install to Workspace, then Allow.
   5. Optional: under Basic Information, add a profile photo.
2. **Copy two values from each app into Railway** (Kado service, Variables). Don't paste them anywhere else.
   - From OAuth & Permissions, the Bot User OAuth Token (starts with `xoxb-`). It goes in `AI_TEAM_AVA_BOT_TOKEN` or `AI_TEAM_MARCUS_BOT_TOKEN`.
   - From Basic Information, the Signing Secret. It goes in `AI_TEAM_AVA_SIGNING_SECRET` or `AI_TEAM_MARCUS_SIGNING_SECRET`.
3. **Add the shared values in Railway.**
   - `AI_TEAM_HUMANS`: your Slack member id. In Slack, open your profile, choose the three dots, then Copy member ID. Separate more people with commas.
   - `AI_TEAM_CHANNELS`: the channel id of the team channel, for example #gcg-team. Open the channel and click its name; the id is at the bottom.
   - Optional: `AI_TEAM_DAILY_USD` (default 5), `AI_TEAM_MODEL` (default claude-opus-5-5), `AI_TEAM_EFFORT` (default medium), `AI_TEAM_DM_THREADS` (`on` to answer DMs in threads; off by default, so they reply right in the chat).
   - Optional, but needed before Ava writes customer copy: `GCG_AGENTS_GITHUB_TOKEN`. This is a GitHub fine-grained token with read-only Contents access to jaydenngreene/gcg-agents, so the agents can read each client's `rules.md`.
4. **Turn on the events.** After Railway redeploys, open each app's Event Subscriptions page. Choose Retry (or re-save) so Slack verifies the request URL.
5. **Add both agents to the team channel.** In the channel, type `/invite @Ava @Marcus`.
6. **Test it.** DM Ava "hi, which clients have Klaviyo connected?"

## Go-live cards (send, schedule, set a flow live)

The Klaviyo playbook rule: nothing goes live until Jayden presses Yes, and Kado does the running, not Ava.

1. Ava calls `request_go_live` (`lib/aiTeam/goLive.ts`). Kado checks the campaign or flow in Klaviyo (read only), saves the exact action in `ai_team_actions` (migration 183), and posts a card in the thread: client, campaign or flow, channel, audience, estimated recipients, send time in ET, and any warning (for example SMS outside 10 AM to 8 PM ET). Nothing runs yet.
2. Only `AI_TEAM_BOSS` (Jayden) can press Yes or No. Anyone else, Marcus included, gets "Only Jayden can approve this" and nothing changes. A message saying go ahead doesn't count.
3. Yes runs it once, even on a double click. Cards expire after 24 hours. The card then shows who approved it, when (ET), and Done or the error.
4. What Kado runs: send now sets the draft to send immediately, then creates the Klaviyo send job. Schedule sets a static send time, then creates the send job. Set a flow live sets the flow (and every message in it) live. Single flow messages can't be set live from a card yet (Klaviyo's API revision Kado uses has no call for it).

**What Jayden clicks once, for each app (Ava and Marcus):**

1. Go to api.slack.com/apps and open the app.
2. Choose Interactivity & Shortcuts and turn Interactivity on.
3. Paste the Request URL: `https://internal-client-dashboard-for-ad-tracking-production.up.railway.app/slack/team/ava/interactions` (or `.../slack/team/marcus/interactions` for Marcus).
4. Choose Save Changes. No reinstall is needed, because no scopes change.
5. In Railway, check `AI_TEAM_BOSS` is your Slack member id (it falls back to the first id on `AI_TEAM_HUMANS`).
6. The Klaviyo private key for each client needs the `campaigns:write` and `flows:write` scopes for the Yes to work. Without them the card shows the Klaviyo error and nothing is sent.
