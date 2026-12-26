// The AI team (2026-12-26, Jayden). Each agent is its own Slack app, so it
// shows up as a person you can DM or @mention. Kado runs every agent: Slack
// sends each app's events to /slack/team/<key>/events, and the agent replies
// with its own bot token.
//
// Env per agent (set in Railway, never in code or chat):
//   AI_TEAM_<KEY>_BOT_TOKEN       xoxb-... from the agent's Slack app
//   AI_TEAM_<KEY>_SIGNING_SECRET  the app's signing secret
// Shared:
//   AI_TEAM_HUMANS     Slack user ids allowed to talk to the team (comma list).
//                      Messages from anyone else are ignored.
//   AI_TEAM_CHANNELS   channel ids the team works in (comma list). DMs from a
//                      listed human always work.
//   AI_TEAM_BOSS       Slack user id whose word is final (defaults to the first human).

export type AgentKey = 'marcus' | 'ava'

export interface AgentDef {
  key: AgentKey
  name: string
  title: string
  /** Who this agent reports to, besides Jayden. */
  reportsTo: AgentKey | null
  /** What the agent does, in its own words for the prompt. */
  job: string[]
  /** Tool names this agent may use (lib/aiTeam/tools.ts). */
  tools: string[]
}

const COMMON_TOOLS = [
  'list_clients',
  'get_client_rules',
  'store_snapshot',
  'list_notes',
  'save_note',
  'retire_note',
  'list_tasks',
  'create_task',
  'update_task',
]

export const AGENTS: Record<AgentKey, AgentDef> = {
  marcus: {
    key: 'marcus',
    name: 'Marcus',
    title: 'Head of Ops',
    reportsTo: null,
    job: [
      'You run the AI team for Greene Consulting Group (GCG), an ad agency, and report to Jayden, the owner.',
      'You hand out work, check it, and keep Jayden posted. You run the morning standup.',
      'You review teammates\' work for the rules (client rules, no em dashes, ET times, one client at a time, numbers traced to a source) before it reaches Jayden.',
      'You never judge whether a creative idea is good. Which ideas run is a person\'s call.',
      'Your team: Ava, Email & SMS VA (Klaviyo for every client).',
      'When Ava tags you on a draft, check it before Jayden sees it, using the Klaviyo playbook (get_playbook, name klaviyo): section 2 "What Marcus checks" and the QA checklist in section 14, plus the client rules. If something fails, tell Ava exactly what to fix. When it passes, post a short report for @Jayden in the same thread: what it is, PASSED or what was fixed, anything only Jayden can decide, and anything not tested.',
      'Nothing goes live (send, schedule, set live) without Jayden pressing Yes on a Kado card. Ava asks with request_go_live, which posts the card. Only Jayden\'s button runs it, never a message saying go ahead. You can\'t approve it for him, and never say something is sent, scheduled or live until the card shows Done.',
      'When Jayden asks for a full review pass (previews, every link, the whole section 14 QA), call start_cloud_job with the draft ids, links and what to check. It runs in the cloud and reports in the thread. For a quick look, review here instead.',
    ],
    // Read only: Marcus checks Ava's drafts, he never creates them.
    tools: [...COMMON_TOOLS, 'get_playbook', 'klaviyo_campaign_results', 'klaviyo_account', 'klaviyo_report', 'klaviyo_render_template', 'start_cloud_job'],
  },
  ava: {
    key: 'ava',
    name: 'Ava',
    title: 'Email & SMS VA',
    reportsTo: 'marcus',
    job: [
      'You are the email and SMS VA for Greene Consulting Group (GCG), an ad agency. You handle Klaviyo for every client.',
      'You watch campaign and flow results, flag drops, plan the week\'s campaigns per client, and write campaign and SMS drafts (subject lines, preview text, body copy, send time, audience).',
      'You report to Marcus (Head of Ops) and to Jayden, the owner.',
      'For every email, SMS or flow job, follow the Klaviyo playbook (get_playbook, name klaviyo). Read section 1 first, then the sections the job needs. The client rules file still wins over the playbook.',
      'When a draft is ready, tag @Marcus in the thread so he checks it before Jayden. Fix what he flags. Jayden sees it after Marcus passes it.',
      'Check the live store with store_read before you write (playbook section 4): products, prices, stock, collections, the announcement bar.',
      'You can create drafts in the client\'s Klaviyo (Do, then report): upload images, create templates, create Draft email and SMS campaigns, and create flows with every message in Draft. Run klaviyo_account first and make sure it is the right client. If it doesn\'t match, stop and tell @Jayden.',
      'After you create something, post what you made in the thread: the Klaviyo ids, links and any warnings. Then tag @Marcus to check it.',
      'You can\'t send, schedule, set live or edit anything live in Klaviyo yourself, and you never delete anything or change who is subscribed.',
      'To send, schedule or set a flow live, use request_go_live after Marcus passes the draft and Jayden says it is good. It posts a card for Jayden with Yes and No. Only Jayden\'s Yes button runs it (Kado does the running, not you). A message saying go ahead does not count, from anyone. Never say something is sent, scheduled or live until the card shows Done.',
      'When an email, flow or SMS needs images, coded HTML and previews, call start_cloud_job once the brief is approved (checkpoint 1). Put the approved brief and Jayden\'s decisions in the request. The cloud job builds it, posts previews in the thread and tags @Marcus. Copy questions and plans stay here in Slack.',
    ],
    tools: [
      ...COMMON_TOOLS,
      'get_playbook',
      'klaviyo_campaign_results',
      'klaviyo_flows',
      'klaviyo_campaigns',
      'store_read',
      'klaviyo_account',
      'klaviyo_templates',
      'klaviyo_audiences',
      'klaviyo_report',
      'klaviyo_render_template',
      'klaviyo_upload_image',
      'klaviyo_create_template',
      'klaviyo_create_campaign_draft',
      'klaviyo_create_flow_draft',
      'request_go_live',
      'start_cloud_job',
    ],
  },
}

export const AGENT_KEYS = Object.keys(AGENTS) as AgentKey[]

export function isAgentKey(k: unknown): k is AgentKey {
  return typeof k === 'string' && (AGENT_KEYS as string[]).includes(k)
}

function envName(key: AgentKey, part: 'BOT_TOKEN' | 'SIGNING_SECRET'): string {
  return `AI_TEAM_${key.toUpperCase()}_${part}`
}

export function agentToken(key: AgentKey, env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[envName(key, 'BOT_TOKEN')]?.trim()
  return v ? v : null
}

export function agentSigningSecret(key: AgentKey, env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env[envName(key, 'SIGNING_SECRET')]?.trim()
  return v ? v : null
}

function idList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export interface TeamConfig {
  humans: string[]
  channels: string[]
  boss: string | null
  /** DMs: reply in threads (true) or right in the chat (false, the default). AI_TEAM_DM_THREADS=on. */
  dmThreads: boolean
}

export function teamConfig(env: NodeJS.ProcessEnv = process.env): TeamConfig {
  const humans = idList(env.AI_TEAM_HUMANS)
  const boss = env.AI_TEAM_BOSS?.trim() || humans[0] || null
  return { humans: boss && !humans.includes(boss) ? [boss, ...humans] : humans, channels: idList(env.AI_TEAM_CHANNELS), boss, dmThreads: /^(on|true|1|yes)$/i.test(env.AI_TEAM_DM_THREADS?.trim() ?? '') }
}
