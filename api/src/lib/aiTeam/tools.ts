import type Anthropic from '@anthropic-ai/sdk'
import { db } from '../../db'
import { klaviyoHeaders } from '../../jobs/klaviyoSync/daily'
import { addDays, etYesterday } from '../metrics/etDate'
import { getBlendedMer } from '../metrics/roas'
import { clientSlug, getClientRules, getPlaybook } from './clientRules'
import { MAX_REQUEST_CHARS, startCloudJob } from './cloudJobs'
import { KLAVIYO_DRAFT_TOOLS } from './klaviyoDrafts'
import { requestGoLiveTool } from './goLive'
import { AGENTS, AgentKey, isAgentKey } from './roster'
import { createTask, listNotes, listTasks, retireNote, saveNote, TASK_STATUSES, TaskStatus, updateTask } from './store'
import { STORE_TOOLS } from './storeRead'

// The AI team's tools. Everything here reads, except notes and tasks (the
// team's own tables) and Ava's Klaviyo drafts (klaviyoDrafts.ts: images,
// templates, Draft campaigns and Draft flows, after an account check).
// Nothing sends, schedules or publishes anywhere, and nothing writes to Meta
// or a client's Slack channel.

export interface ToolContext {
  agent: AgentKey
  channel: string
  threadTs: string
  /** Who asked: a person's name or an agent key, for task "assigned by". */
  askedBy: string
}

type Input = Record<string, unknown>
type Exec = (input: Input, ctx: ToolContext) => Promise<unknown>

interface ToolSpec {
  def: Anthropic.Beta.BetaTool
  run: Exec
}

export class ToolInputError extends Error {}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function str(input: Input, k: string, required = true): string | null {
  const v = input[k]
  if (typeof v === 'string' && v.trim()) return v.trim()
  if (required) throw new ToolInputError(`${k} is required`)
  return null
}

function num(input: Input, k: string, dflt: number, min: number, max: number): number {
  const v = input[k]
  if (v === undefined || v === null) return dflt
  const n = Number(v)
  if (!Number.isFinite(n)) throw new ToolInputError(`${k} must be a number`)
  return Math.min(max, Math.max(min, Math.round(n)))
}

async function clientId(input: Input, required = true): Promise<string | null> {
  const id = str(input, 'client_id', required)
  if (!id) return null
  if (!UUID_RE.test(id)) throw new ToolInputError('client_id must be a Kado client id from list_clients')
  const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1 AND NOT is_demo`, [id])
  if (!rows.length) throw new ToolInputError('No such client. Use list_clients.')
  return id
}

async function klaviyoKey(cid: string): Promise<string> {
  const { rows } = await db.query<{ config: { api_key?: string } }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'klaviyo'`,
    [cid]
  )
  const key = rows[0]?.config?.api_key
  if (!key) throw new ToolInputError('This client has no Klaviyo connected in Kado.')
  return key
}

async function klaviyoGet(cid: string, path: string): Promise<Record<string, unknown>> {
  const res = await fetch(`https://a.klaviyo.com/api/${path}`, { headers: klaviyoHeaders(await klaviyoKey(cid)) })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    const errs = (body.errors as Array<{ detail?: string }> | undefined)?.map((e) => e.detail).join('; ')
    throw new Error(`Klaviyo said ${res.status}${errs ? `: ${errs}` : ''}`)
  }
  return body
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object' as const,
  properties,
  required,
  additionalProperties: false,
})
const clientProp = { client_id: { type: 'string', description: 'Kado client id, from list_clients' } }
const round2 = (n: number) => Math.round(n * 100) / 100

const TOOLS: Record<string, ToolSpec> = {
  list_clients: {
    def: {
      name: 'list_clients',
      description: 'Every GCG client in Kado: id, name, business type, and whether Klaviyo is connected.',
      input_schema: objectSchema({}),
    },
    run: async () => {
      const { rows } = await db.query<{ id: string; name: string; niche: string | null; klaviyo: boolean }>(
        `SELECT c.id, c.name, c.niche,
                EXISTS (SELECT 1 FROM client_integrations ci WHERE ci.client_id = c.id AND ci.platform = 'klaviyo'
                        AND NULLIF(TRIM(ci.config->>'api_key'), '') IS NOT NULL) AS klaviyo
         FROM clients c WHERE NOT c.is_demo ORDER BY c.name`
      )
      return rows.map((r) => ({ id: r.id, name: r.name, business_type: r.niche, klaviyo_connected: r.klaviyo }))
    },
  },

  get_client_rules: {
    def: {
      name: 'get_client_rules',
      description:
        "A client's rules from the gcg-agents repo: brand name spelling, products, offers, banned words, claims, tone. Read this before writing anything customer-facing for that client.",
      input_schema: objectSchema(clientProp, ['client_id']),
    },
    run: async (input) => getClientRules((await clientId(input))!),
  },

  get_playbook: {
    def: {
      name: 'get_playbook',
      description:
        "How to do the job, step by step. 'klaviyo' covers email campaigns, SMS and flows: rules, research, reference-brand design systems, images, copy, HTML, loading drafts, QA and the review post. With no section you get the contents, including each section's parts. Read only what this reply needs, ideally one part at a time (section plus part name), and never the same part twice in a turn: every read costs money. Read section 1 once per conversation. Whole sections are for cloud jobs, not Slack replies.",
      input_schema: objectSchema(
        {
          name: { type: 'string', enum: ['klaviyo'] },
          section: { type: 'integer', minimum: 1, description: 'Section number from the contents.' },
          part: { type: 'string', description: 'Optional: the part of that section to read, by its name in the contents (the start of the name is enough), e.g. "How to decide the flow design".' },
        },
        ['name']
      ),
    },
    run: async (input) =>
      getPlaybook(String(input.name), typeof input.section === 'number' ? input.section : undefined, typeof input.part === 'string' ? input.part : undefined),
  },

  store_snapshot: {
    def: {
      name: 'store_snapshot',
      description:
        "A client's whole-store numbers for the last N days ending yesterday (ET): sales, orders, new customers, ad spend, MER (sales / ad spend), and Klaviyo campaign revenue.",
      input_schema: objectSchema({ ...clientProp, days: { type: 'integer', description: '1 to 90, default 7' } }, ['client_id']),
    },
    run: async (input) => {
      const cid = (await clientId(input))!
      const days = num(input, 'days', 7, 1, 90)
      const to = etYesterday()
      const from = addDays(to, -(days - 1))
      const [mer, email] = await Promise.all([
        getBlendedMer(cid, { from, to, days, settled: false }),
        db.query<{ revenue: string; orders: string }>(
          `SELECT COALESCE(SUM(revenue), 0) AS revenue, COALESCE(SUM(orders), 0) AS orders
           FROM email_campaign_stats WHERE client_id = $1 AND basis = 'daily' AND date BETWEEN $2 AND $3`,
          [cid, from, to]
        ),
      ])
      return {
        from,
        to,
        sales: round2(mer.netSales),
        orders: mer.orders,
        new_customers: mer.newCustomers,
        ad_spend: round2(mer.adSpend),
        mer: mer.mer === null ? null : round2(mer.mer),
        klaviyo_campaign_revenue: round2(Number(email.rows[0]?.revenue ?? 0)),
        klaviyo_campaign_orders: Number(email.rows[0]?.orders ?? 0),
        note: 'Klaviyo campaign revenue is what Klaviyo credits to campaigns (its own attribution), not flows.',
      }
    },
  },

  klaviyo_campaign_results: {
    def: {
      name: 'klaviyo_campaign_results',
      description:
        "A client's Klaviyo campaign results for the last N days (ET), per campaign: channel, first send day, recipients, opens, clicks, orders, revenue and rates. From Kado's nightly Klaviyo sync, so today isn't in it.",
      input_schema: objectSchema({ ...clientProp, days: { type: 'integer', description: '1 to 90, default 30' } }, ['client_id']),
    },
    run: async (input) => {
      const cid = (await clientId(input))!
      const days = num(input, 'days', 30, 1, 90)
      const to = etYesterday()
      const from = addDays(to, -(days - 1))
      const { rows } = await db.query<{
        campaign_name: string | null
        channel: string
        first_day: string
        recipients: string
        opens: string
        clicks: string
        orders: string
        revenue: string
      }>(
        `SELECT MAX(campaign_name) AS campaign_name, channel, to_char(MIN(date), 'YYYY-MM-DD') AS first_day,
                SUM(recipients) AS recipients, SUM(opens) AS opens, SUM(clicks) AS clicks, SUM(orders) AS orders, SUM(revenue) AS revenue
         FROM email_campaign_stats
         WHERE client_id = $1 AND basis = 'daily' AND date BETWEEN $2 AND $3
         GROUP BY campaign_id, channel
         ORDER BY MIN(date) DESC
         LIMIT 60`,
        [cid, from, to]
      )
      const rate = (a: number, b: number) => (b > 0 ? round2((a / b) * 100) : null)
      return {
        from,
        to,
        campaigns: rows.map((r) => {
          const rec = Number(r.recipients)
          return {
            name: r.campaign_name,
            channel: r.channel,
            first_day: r.first_day,
            recipients: rec,
            opens: Number(r.opens),
            clicks: Number(r.clicks),
            orders: Number(r.orders),
            revenue: round2(Number(r.revenue)),
            open_rate_pct: r.channel === 'email' ? rate(Number(r.opens), rec) : null,
            click_rate_pct: rate(Number(r.clicks), rec),
            revenue_per_recipient: rec > 0 ? round2(Number(r.revenue) / rec) : null,
          }
        }),
      }
    },
  },

  klaviyo_flows: {
    def: {
      name: 'klaviyo_flows',
      description: "A client's Klaviyo flows, live from Klaviyo: name, status (live, manual, draft), trigger type, last updated. Read only.",
      input_schema: objectSchema(clientProp, ['client_id']),
    },
    run: async (input) => {
      const cid = (await clientId(input))!
      const body = await klaviyoGet(cid, 'flows?fields[flow]=name,status,trigger_type,updated&sort=-updated&page[size]=50')
      const data = (body.data as Array<{ id: string; attributes: Record<string, unknown> }> | undefined) ?? []
      return data.map((f) => ({ id: f.id, ...f.attributes }))
    },
  },

  klaviyo_campaigns: {
    def: {
      name: 'klaviyo_campaigns',
      description: "A client's Klaviyo campaigns, live from Klaviyo, newest first: name, status (Draft, Scheduled, Sent...), send time. Read only.",
      input_schema: objectSchema({ ...clientProp, channel: { type: 'string', enum: ['email', 'sms'] } }, ['client_id', 'channel']),
    },
    run: async (input) => {
      const cid = (await clientId(input))!
      const channel = str(input, 'channel')
      if (channel !== 'email' && channel !== 'sms') throw new ToolInputError('channel must be email or sms')
      const filter = encodeURIComponent(`equals(messages.channel,'${channel}')`)
      const body = await klaviyoGet(cid, `campaigns?filter=${filter}&fields[campaign]=name,status,send_time,scheduled_at,updated_at&sort=-updated_at`)
      const data = (body.data as Array<{ id: string; attributes: Record<string, unknown> }> | undefined) ?? []
      return data.slice(0, 40).map((c) => ({ id: c.id, ...c.attributes, times_note: 'Klaviyo times are UTC. Convert to ET before you tell anyone.' }))
    },
  },

  start_cloud_job: {
    def: {
      name: 'start_cloud_job',
      description:
        "Start a cloud job on Jayden's Claude plan for heavy work you can't do in Slack. Ava: a full build (images, coded HTML, previews at 720 and 390 px, QA, Klaviyo drafts) for an email, flow or SMS, after the brief is approved. Marcus: a full review pass of Ava's drafts. It reports back in this thread. Limited per ET day, so start one job per piece of work, never to retry a question.",
      input_schema: objectSchema(
        {
          ...clientProp,
          request: {
            type: 'string',
            description: 'Everything the job needs: what to build or review, the approved brief, Jayden\'s exact words and decisions, links and draft ids. The job only sees this and the client files.',
          },
          dry_run: { type: 'boolean', description: 'True for a test run that posts nothing and writes only to a scratch branch.' },
        },
        ['client_id', 'request']
      ),
    },
    run: async (input, ctx) => {
      const cid = (await clientId(input))!
      const request = str(input, 'request')!
      if (request.length > MAX_REQUEST_CHARS) throw new ToolInputError(`Keep the request under ${MAX_REQUEST_CHARS} characters.`)
      const { rows } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [cid])
      return startCloudJob({
        agent: ctx.agent,
        clientId: cid,
        clientName: rows[0]?.name ?? 'client',
        clientSlug: await clientSlug(cid),
        request,
        channel: ctx.channel,
        threadTs: ctx.threadTs,
        requestedBy: ctx.askedBy,
        dryRun: input.dry_run === true,
      })
    },
  },

  list_notes: {
    def: {
      name: 'list_notes',
      description: 'Your saved notes (and the team-wide ones), optionally for one client.',
      input_schema: objectSchema({ client_id: { type: 'string', description: 'Optional: only notes for this client plus general ones' } }),
    },
    run: async (input, ctx) => listNotes(ctx.agent, await clientId(input, false)),
  },

  save_note: {
    def: {
      name: 'save_note',
      description:
        'Save a note you should remember from now on (a standing instruction from Jayden, a client preference, a fact). Keep it to one sentence. Use team_wide for things every agent should know.',
      input_schema: objectSchema(
        {
          note: { type: 'string' },
          client_id: { type: 'string', description: 'Optional: the client it is about' },
          team_wide: { type: 'boolean', description: 'True if every agent should know it' },
          source: { type: 'string', description: 'Who said it and when, e.g. "Jayden, Dec 26"' },
        },
        ['note']
      ),
    },
    run: async (input, ctx) => {
      const note = str(input, 'note')!
      if (note.length > 500) throw new ToolInputError('Keep notes under 500 characters.')
      const id = await saveNote({ agent: input.team_wide === true ? null : ctx.agent, clientId: await clientId(input, false), note, source: str(input, 'source', false) })
      return { saved: true, id }
    },
  },

  retire_note: {
    def: {
      name: 'retire_note',
      description: 'Retire a saved note that is wrong or replaced (by its id from list_notes).',
      input_schema: objectSchema({ id: { type: 'integer' } }, ['id']),
    },
    run: async (input) => ({ retired: await retireNote(num(input, 'id', 0, 0, Number.MAX_SAFE_INTEGER)) }),
  },

  list_tasks: {
    def: {
      name: 'list_tasks',
      description: 'Open tasks (open, in progress, blocked), for one teammate or everyone.',
      input_schema: objectSchema({
        assignee: { type: 'string', enum: [...Object.keys(AGENTS), 'everyone'] },
        include_done: { type: 'boolean' },
      }),
    },
    run: async (input) => {
      const a = input.assignee
      return listTasks({ assignee: isAgentKey(a) ? a : null, openOnly: input.include_done !== true })
    },
  },

  create_task: {
    def: {
      name: 'create_task',
      description: 'Add a task for yourself or a teammate. When you give a teammate work, also @mention them in your reply.',
      input_schema: objectSchema(
        {
          assignee: { type: 'string', enum: Object.keys(AGENTS) },
          title: { type: 'string' },
          details: { type: 'string' },
          client_id: { type: 'string' },
          due_date: { type: 'string', description: 'YYYY-MM-DD (ET), optional' },
        },
        ['assignee', 'title']
      ),
    },
    run: async (input, ctx) => {
      const assignee = input.assignee
      if (!isAgentKey(assignee)) throw new ToolInputError('assignee must be a teammate key')
      const due = str(input, 'due_date', false)
      if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw new ToolInputError('due_date must be YYYY-MM-DD')
      const id = await createTask({
        assignee,
        assignedBy: ctx.askedBy,
        clientId: await clientId(input, false),
        title: str(input, 'title')!.slice(0, 300),
        details: str(input, 'details', false),
        dueDate: due,
        channel: ctx.channel,
        threadTs: ctx.threadTs,
      })
      return { created: true, id }
    },
  },

  update_task: {
    def: {
      name: 'update_task',
      description: "Move a task along: status and a one-line result (what you did, or what's blocking it).",
      input_schema: objectSchema(
        { id: { type: 'integer' }, status: { type: 'string', enum: [...TASK_STATUSES] }, result: { type: 'string' } },
        ['id']
      ),
    },
    run: async (input) => {
      const status = input.status
      if (status !== undefined && !(TASK_STATUSES as readonly string[]).includes(String(status))) throw new ToolInputError('bad status')
      return { updated: await updateTask(num(input, 'id', 0, 0, Number.MAX_SAFE_INTEGER), { status: status as TaskStatus | undefined, result: str(input, 'result', false) }) }
    },
  },

  ...STORE_TOOLS,
  ...KLAVIYO_DRAFT_TOOLS,
  // Posts a Yes/No card for Jayden; runs nothing (lib/aiTeam/goLive.ts).
  request_go_live: requestGoLiveTool,
}

export const TOOL_NAMES = Object.keys(TOOLS)

export function toolDefsFor(agent: AgentKey): Anthropic.Beta.BetaTool[] {
  return AGENTS[agent].tools.filter((n) => TOOLS[n]).map((n) => TOOLS[n].def)
}

/** Run one tool call. Returns the JSON text for the tool_result and whether it failed. */
export async function runTool(agent: AgentKey, name: string, input: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean }> {
  if (!AGENTS[agent].tools.includes(name) || !TOOLS[name]) return { content: `You don't have a tool called ${name}.`, isError: true }
  try {
    const out = await TOOLS[name].run((input && typeof input === 'object' ? input : {}) as Input, ctx)
    const text = JSON.stringify(out)
    return { content: text.length > 60000 ? `${text.slice(0, 60000)}... (cut off)` : text, isError: false }
  } catch (e) {
    return { content: e instanceof Error ? e.message : String(e), isError: true }
  }
}
