import { db } from '../../db'
import { klaviyoHeaders } from '../../jobs/klaviyoSync/daily'
import { etClock } from '../metrics/etDate'
import { AgentKey, agentToken, teamConfig } from './roster'
import { userName } from './slack'

// Go-live cards (2026-12-26, Jayden). Playbook rule (klaviyo.md section 1):
// sending, scheduling or setting a flow live only happens after Jayden
// presses Yes on a Kado card. Ava asks with request_go_live: Kado checks the
// campaign or flow with read-only Klaviyo calls, saves the exact action
// (ai_team_actions, migration 183), and posts a card with Yes and No in the
// thread. Nothing runs then.
//
// The card's buttons come back to /slack/team/<agent>/interactions
// (routes/aiTeam.ts). Only teamConfig().boss may press them. Yes claims the
// row atomically (two clicks run once), and only then does Kado make the
// Klaviyo write calls below. This is the only file in lib/aiTeam allowed to
// make them (the guard test checks). Only those three calls: anything that
// removes data, changes consent or touches sign-up forms stays banned here too.

export const GO_LIVE_PREFIX = 'golive'
export const EXPIRE_HOURS = 24

/** What request_go_live may ask for. flow_message_set_live is in the table for later: Klaviyo revision 2025-07-15 has no write for one flow message's status. */
export const REQUEST_KINDS = ['campaign_send_now', 'campaign_schedule', 'flow_set_live'] as const
export type RequestKind = (typeof REQUEST_KINDS)[number]
export type ActionKind = RequestKind | 'flow_message_set_live'
export type ActionStatus = 'pending' | 'approved' | 'running' | 'done' | 'failed' | 'rejected' | 'expired'

export interface ActionDetails {
  summary: string[]
  warnings: string[]
  client_name: string
  target_name: string
  channel?: 'email' | 'sms' | 'flow'
  send_at_utc?: string
  send_at_et?: string
  requested_by?: string
  thread_ts?: string
  /** The exact Klaviyo calls Kado makes on Yes. */
  calls: Array<{ method: 'PATCH' | 'POST'; path: string; body: unknown }>
}

export interface ActionRow {
  id: string
  agent: AgentKey
  client_id: string
  kind: ActionKind
  target_id: string
  details: ActionDetails
  status: ActionStatus
  requested_at: string
  decided_at: string | null
  decided_by: string | null
  result: unknown
  error: string | null
  channel: string | null
  message_ts: string | null
}

export class GoLiveError extends Error {}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KLAVIYO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const KLAVIYO = 'https://a.klaviyo.com/api/'

/** "Sat, Dec 26, 4:05 PM ET". */
export function etStamp(d: Date | string): string {
  return `${new Date(d).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ET`
}

/** "2026-12-30 10:00" (ET wall clock, 24 hour) to the UTC instant. Null if it isn't a real ET time. */
export function etWallToUtc(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(s.trim())
  if (!m) return null
  const [y, mo, d, h, mi] = m.slice(1).map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null
  const wall = Date.UTC(y, mo - 1, d, h, mi)
  // Guess EST, then correct with the real offset at that instant (twice covers DST).
  let guess = wall + 5 * 3_600_000
  for (let i = 0; i < 2; i++) {
    const c = etClock(new Date(guess))
    const seen = Date.UTC(+c.date.slice(0, 4), +c.date.slice(5, 7) - 1, +c.date.slice(8, 10), c.hour, c.minute)
    guess += wall - seen
  }
  const c = etClock(new Date(guess))
  const back = `${c.date} ${String(c.hour).padStart(2, '0')}:${String(c.minute).padStart(2, '0')}`
  return back === `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` ? new Date(guess) : null
}

/** SMS outside 10 AM to 8 PM ET gets a warning on the card. */
export function smsQuietHoursWarning(at: Date): string | null {
  const c = etClock(at)
  const mins = c.hour * 60 + c.minute
  if (mins >= 10 * 60 && mins <= 20 * 60) return null
  return `SMS at ${etStamp(at)} is outside 10 AM to 8 PM ET. Recipients in other time zones may get it at night. Check before you press Yes.`
}

async function clientName(cid: string): Promise<string> {
  if (!UUID_RE.test(cid)) throw new GoLiveError('client_id must be a Kado client id from list_clients')
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1 AND NOT is_demo`, [cid])
  if (!rows.length) throw new GoLiveError('No such client. Use list_clients.')
  return rows[0].name
}

async function klaviyoKey(cid: string): Promise<string> {
  const { rows } = await db.query<{ config: { api_key?: string } }>(`SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'klaviyo'`, [cid])
  const key = rows[0]?.config?.api_key
  if (!key) throw new GoLiveError('This client has no Klaviyo connected in Kado.')
  return key
}

type Json = Record<string, unknown>

async function klaviyoRead(key: string, path: string): Promise<Json> {
  const res = await fetch(`${KLAVIYO}${path}`, { headers: klaviyoHeaders(key) })
  const body = (await res.json().catch(() => ({}))) as Json
  if (!res.ok) {
    const errs = (body.errors as Array<{ detail?: string }> | undefined)?.map((e) => e.detail).join('; ')
    throw new GoLiveError(`Klaviyo said ${res.status}${errs ? `: ${errs}` : ''}`)
  }
  return body
}

/** The only Klaviyo writes in lib/aiTeam. Called from executeAction, after Jayden's Yes. */
async function klaviyoWrite(key: string, call: ActionDetails['calls'][number]): Promise<Json> {
  if (!/^(campaigns\/[A-Za-z0-9_-]+|campaign-send-jobs|flows\/[A-Za-z0-9_-]+)$/.test(call.path)) throw new Error(`Kado won't call ${call.path}`)
  const res = await fetch(`${KLAVIYO}${call.path}`, {
    method: call.method,
    headers: { ...klaviyoHeaders(key), 'content-type': 'application/vnd.api+json', accept: 'application/vnd.api+json' },
    body: JSON.stringify(call.body),
  })
  const body = (await res.json().catch(() => ({}))) as Json
  if (!res.ok) {
    const errs = (body.errors as Array<{ detail?: string }> | undefined)?.map((e) => e.detail).join('; ')
    throw new Error(`Klaviyo said ${res.status}${errs ? `: ${errs}` : ''}`)
  }
  return body
}

const attrs = (body: Json): Json => ((body.data as { attributes?: Json } | undefined)?.attributes ?? {}) as Json

async function audienceName(key: string, id: string): Promise<string> {
  if (!KLAVIYO_ID_RE.test(id)) return id
  for (const kind of ['lists', 'segments'] as const) {
    const body = await klaviyoRead(key, `${kind}/${id}?fields[${kind.slice(0, -1)}]=name`).catch(() => null)
    const name = body ? attrs(body).name : null
    if (typeof name === 'string' && name) return `${name} (${kind === 'lists' ? 'list' : 'segment'})`
  }
  return id
}

/** Klaviyo's last saved recipient estimate, if there is one. Read only. */
async function estimate(key: string, campaignId: string): Promise<number | null> {
  const body = await klaviyoRead(key, `campaign-recipient-estimations/${campaignId}`).catch(() => null)
  const n = body ? attrs(body).estimated_recipient_count : null
  return typeof n === 'number' ? n : null
}

// Going live also drops " - Draft" from the campaign name (Klaviyo can't rename flows by API).
const liveCampaignName = (name: string) => name.trim().replace(/\s*[-|]\s*draft$/i, '').trim()
const campaignSendStrategy = (id: string, strategy: Json, name?: string) => ({
  method: 'PATCH' as const,
  path: `campaigns/${id}`,
  body: { data: { type: 'campaign', id, attributes: { send_strategy: strategy, ...(name && liveCampaignName(name) !== name ? { name: liveCampaignName(name) } : {}) } } },
})
const campaignSendJob = (id: string) => ({ method: 'POST' as const, path: 'campaign-send-jobs', body: { data: { type: 'campaign-send-job', id } } })
const flowStatus = (id: string, status: 'live') => ({ method: 'PATCH' as const, path: `flows/${id}`, body: { data: { type: 'flow', id, attributes: { status } } } })

export interface GoLiveRequest {
  clientId: string
  kind: string
  targetId: string
  sendAtEt?: string | null
  note?: string | null
}

export interface RequestContext {
  agent: AgentKey
  channel: string
  threadTs: string
  askedBy: string
}

/** Checks the campaign or flow and builds what the card says and what Yes will do. Read only. */
export async function planAction(req: GoLiveRequest, now = new Date()): Promise<{ kind: RequestKind; details: ActionDetails }> {
  if (!(REQUEST_KINDS as readonly string[]).includes(req.kind)) throw new GoLiveError(`kind must be one of ${REQUEST_KINDS.join(', ')}`)
  const kind = req.kind as RequestKind
  if (!KLAVIYO_ID_RE.test(req.targetId)) throw new GoLiveError('target_id must be a Klaviyo campaign or flow id')
  const name = await clientName(req.clientId)
  const key = await klaviyoKey(req.clientId)
  const id = req.targetId
  const warnings: string[] = []
  const note = req.note?.trim() ? [`Note from Ava: ${req.note.trim().slice(0, 300)}`] : []

  if (kind === 'flow_set_live') {
    const flow = attrs(await klaviyoRead(key, `flows/${id}?fields[flow]=name,status,archived,trigger_type`))
    const flowName = String(flow.name ?? id)
    if (flow.archived === true) throw new GoLiveError(`Flow "${flowName}" is archived. Unarchive it in Klaviyo first.`)
    if (flow.status === 'live') throw new GoLiveError(`Flow "${flowName}" is already live. Nothing to do.`)
    return {
      kind,
      details: {
        client_name: name,
        target_name: flowName,
        channel: 'flow',
        warnings,
        summary: [
          `*Client:* ${name}`,
          `*Flow:* ${flowName} (now ${String(flow.status ?? 'unknown')}, trigger: ${String(flow.trigger_type ?? 'unknown')})`,
          '*What happens:* Kado sets the flow live in Klaviyo. Klaviyo sets every email and SMS in it live too, and it starts sending to everyone who triggers it.',
          ...note,
        ],
        calls: [flowStatus(id, 'live')],
      },
    }
  }

  const body = await klaviyoRead(key, `campaigns/${id}?include=campaign-messages`)
  const c = attrs(body)
  const campaignName = String(c.name ?? id)
  if (c.archived === true) throw new GoLiveError(`Campaign "${campaignName}" is archived.`)
  if (c.status !== 'Draft') throw new GoLiveError(`Campaign "${campaignName}" is ${String(c.status ?? 'not a draft')}, not a Draft. Only drafts can be sent or scheduled from a card.`)
  const msgs = ((body.included as Array<{ type?: string; attributes?: Json }> | undefined) ?? []).filter((m) => m.type === 'campaign-message')
  const rawChannel = (msgs[0]?.attributes?.definition as Json | undefined)?.channel ?? msgs[0]?.attributes?.channel
  const channel: 'email' | 'sms' = rawChannel === 'sms' ? 'sms' : 'email'
  const aud = (c.audiences ?? {}) as { included?: string[]; excluded?: string[] }
  const included = (aud.included ?? []).slice(0, 10)
  const excluded = (aud.excluded ?? []).slice(0, 10)
  if (!included.length) throw new GoLiveError(`Campaign "${campaignName}" has no audience. Add one in Klaviyo first.`)
  const [inNames, exNames, est] = await Promise.all([
    Promise.all(included.map((a) => audienceName(key, a))),
    Promise.all(excluded.map((a) => audienceName(key, a))),
    estimate(key, id),
  ])

  let when: string
  let sendAt: Date | null = null
  if (kind === 'campaign_schedule') {
    if (!req.sendAtEt) throw new GoLiveError('send_at_et is required to schedule, as "YYYY-MM-DD HH:MM" in ET (24 hour).')
    sendAt = etWallToUtc(req.sendAtEt)
    if (!sendAt) throw new GoLiveError('send_at_et must be a real ET time, "YYYY-MM-DD HH:MM" (24 hour), e.g. "2026-12-30 10:00".')
    if (sendAt.getTime() <= now.getTime() + 5 * 60_000) throw new GoLiveError(`${etStamp(sendAt)} is in the past or under 5 minutes away. Pick a later time.`)
    when = etStamp(sendAt)
  } else {
    when = 'Right away, the moment Jayden presses Yes'
  }
  if (channel === 'sms') {
    const w = smsQuietHoursWarning(sendAt ?? now)
    if (w) warnings.push(kind === 'campaign_send_now' ? `${w} (Checked at the time of this card. It sends when Yes is pressed.)` : w)
  }

  return {
    kind,
    details: {
      client_name: name,
      target_name: campaignName,
      channel,
      warnings,
      ...(sendAt ? { send_at_utc: sendAt.toISOString(), send_at_et: when } : {}),
      summary: [
        `*Client:* ${name}`,
        `*Campaign:* ${campaignName} (${channel === 'sms' ? 'SMS' : 'Email'})`,
        `*Audience:* ${inNames.join(', ')}${exNames.length ? `. Excluding: ${exNames.join(', ')}` : ''}`,
        `*Estimated recipients:* ${est === null ? 'no estimate in Klaviyo yet' : est.toLocaleString('en-US')}`,
        `*Send time:* ${when}`,
        ...note,
      ],
      calls:
        kind === 'campaign_schedule'
          ? [campaignSendStrategy(id, { method: 'static', datetime: sendAt!.toISOString(), options: { is_local: false } }, campaignName), campaignSendJob(id)]
          : [campaignSendStrategy(id, { method: 'immediate' }, campaignName), campaignSendJob(id)],
    },
  }
}

const KIND_LABEL: Record<ActionKind, string> = {
  campaign_send_now: 'Send a campaign now',
  campaign_schedule: 'Schedule a campaign',
  flow_set_live: 'Set a flow live',
  flow_message_set_live: 'Set a flow message live',
}

export function actionId(verb: 'yes' | 'no', id: string): string {
  return `${GO_LIVE_PREFIX}:${verb}:${id}`
}

export function decodeGoLiveAction(v: string | undefined): { verb: 'yes' | 'no'; id: string } | null {
  const m = /^golive:(yes|no):([0-9a-f-]{36})$/i.exec(v ?? '')
  return m ? { verb: m[1] as 'yes' | 'no', id: m[2] } : null
}

const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 3000) } })
const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text: text.slice(0, 3000) }] })

function bodyBlocks(row: Pick<ActionRow, 'kind' | 'details' | 'agent'>): unknown[] {
  const who = row.agent === 'ava' ? 'Ava' : 'Marcus'
  const blocks: unknown[] = [section(`*Go-live request from ${who}: ${KIND_LABEL[row.kind]}*`), section(row.details.summary.join('\n'))]
  if (row.details.warnings.length) blocks.push(section(row.details.warnings.map((w) => `:warning: ${w}`).join('\n')))
  return blocks
}

export function pendingCard(row: Pick<ActionRow, 'id' | 'kind' | 'details' | 'agent' | 'requested_at'>): { text: string; blocks: unknown[] } {
  const expires = new Date(new Date(row.requested_at).getTime() + EXPIRE_HOURS * 3_600_000)
  return {
    text: `Go-live request: ${KIND_LABEL[row.kind]}, ${row.details.target_name} (${row.details.client_name}). Waiting for Jayden.`,
    blocks: [
      ...bodyBlocks(row),
      {
        type: 'actions',
        block_id: `golive:${row.id}`,
        elements: [
          {
            type: 'button',
            action_id: actionId('yes', row.id),
            text: { type: 'plain_text', text: 'Yes, run it' },
            style: 'primary',
            confirm: {
              title: { type: 'plain_text', text: 'Run this in Klaviyo?' },
              text: { type: 'mrkdwn', text: `${KIND_LABEL[row.kind]}: ${row.details.target_name} for ${row.details.client_name}. This can't be undone from Slack.`.slice(0, 300) },
              confirm: { type: 'plain_text', text: 'Yes, run it' },
              deny: { type: 'plain_text', text: 'Cancel' },
            },
          },
          { type: 'button', action_id: actionId('no', row.id), text: { type: 'plain_text', text: 'No' }, style: 'danger' },
        ],
      },
      context(`Only Jayden's Yes runs this, and Kado does the running. Nothing has happened yet. Expires ${etStamp(expires)}.`),
    ],
  }
}

export function decidedCard(row: ActionRow, whoName: string): { text: string; blocks: unknown[] } {
  const at = row.decided_at ? etStamp(row.decided_at) : etStamp(new Date())
  const line =
    row.status === 'done'
      ? `:white_check_mark: *Done.* Approved by ${whoName}, ${at}. ${resultLine(row)}`
      : row.status === 'failed'
        ? `:x: *Failed.* Approved by ${whoName}, ${at}. ${row.error ?? ''} Ask Ava for a new card once it's fixed.`
        : row.status === 'rejected'
          ? `:no_entry_sign: *Not run.* ${whoName} pressed No, ${at}.`
          : row.status === 'expired'
            ? ':hourglass: *Expired.* Nobody pressed Yes within 24 hours, so nothing ran. Ask Ava for a new card.'
            : `:hourglass_flowing_sand: *Running.* Approved by ${whoName}, ${at}.`
  return { text: `${KIND_LABEL[row.kind]}, ${row.details.target_name}: ${row.status}`, blocks: [...bodyBlocks(row), section(line)] }
}

function resultLine(row: ActionRow): string {
  if (row.kind === 'flow_set_live') {
    const note = (row.result as { note?: string } | null)?.note
    return `The flow is live in Klaviyo.${note ? ` ${note}` : ''}`
  }
  const job = row.result as { send_job_status?: string } | null
  const status = job?.send_job_status ? ` (Klaviyo send job: ${job.send_job_status})` : ''
  return row.kind === 'campaign_schedule'
    ? `Scheduled in Klaviyo for ${row.details.send_at_et ?? 'the time above'}${status}.`
    : `Sending now in Klaviyo${status}.`
}

async function slack(agent: AgentKey, method: string, body: Json): Promise<{ ok: boolean; ts?: string; channel?: string; error?: string }> {
  const token = agentToken(agent)
  if (!token) return { ok: false, error: `AI_TEAM_${agent.toUpperCase()}_BOT_TOKEN not set` }
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }).catch(() => null)
  if (!res) return { ok: false, error: 'Slack unreachable' }
  return (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as { ok: boolean; ts?: string; error?: string }
}

async function redraw(row: ActionRow, card: { text: string; blocks: unknown[] }): Promise<void> {
  if (!row.channel || !row.message_ts) return
  const r = await slack(row.agent, 'chat.update', { channel: row.channel, ts: row.message_ts, text: card.text, blocks: card.blocks })
  if (!r.ok) console.error('[ai-team] go-live card update failed', row.id, r.error)
}

/**
 * The request_go_live tool: check, save and post the card. Runs nothing in
 * Klaviyo except reads. Returns what the agent should tell people.
 */
export async function requestGoLive(req: GoLiveRequest, ctx: RequestContext): Promise<{ status: string; action_id: string; summary: string[]; warnings: string[] }> {
  if (ctx.agent !== 'ava') throw new GoLiveError('Only Ava can ask for a go-live card.')
  if (!ctx.channel) throw new GoLiveError('No Slack thread to post the card in.')
  const { kind, details } = await planAction(req)
  details.requested_by = ctx.askedBy
  details.thread_ts = ctx.threadTs
  // A stale card for the same campaign or flow can't block a new one.
  await db.query(
    `UPDATE ai_team_actions SET status = 'expired', decided_at = NOW()
     WHERE client_id = $1 AND target_id = $2 AND status = 'pending' AND requested_at < NOW() - INTERVAL '${EXPIRE_HOURS} hours'`,
    [req.clientId, req.targetId]
  )
  // A run cut off by a Kado restart stays 'running' forever. After 15 minutes, mark it
  // failed so it stops blocking. planAction has already re-checked Klaviyo (the campaign is
  // still a Draft, the flow isn't live), so a send that did go through can't be repeated.
  await db.query(
    `UPDATE ai_team_actions SET status = 'failed', error = 'Interrupted (Kado restarted mid-run). Checked Klaviyo again before the new card.'
     WHERE client_id = $1 AND target_id = $2 AND status IN ('approved', 'running') AND decided_at < NOW() - INTERVAL '15 minutes'`,
    [req.clientId, req.targetId]
  )
  let row: ActionRow
  try {
    const { rows } = await db.query<ActionRow>(
      `INSERT INTO ai_team_actions (agent, client_id, kind, target_id, details, channel) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [ctx.agent, req.clientId, kind, req.targetId, JSON.stringify(details), ctx.channel]
    )
    row = rows[0]
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new GoLiveError('There is already an open card for this campaign or flow. Point Jayden to that one.')
    throw e
  }
  const card = pendingCard(row)
  const posted = await slack(ctx.agent, 'chat.postMessage', {
    channel: ctx.channel,
    ...(ctx.threadTs ? { thread_ts: ctx.threadTs } : {}),
    text: card.text,
    blocks: card.blocks,
    unfurl_links: false,
    unfurl_media: false,
  })
  if (!posted.ok || !posted.ts) {
    await db.query(`UPDATE ai_team_actions SET status = 'failed', error = $2 WHERE id = $1 AND status = 'pending'`, [row.id, `Card not posted: ${posted.error ?? 'unknown'}`])
    throw new GoLiveError(`Slack refused the card (${posted.error ?? 'unknown'}). Nothing was saved to run.`)
  }
  await db.query(`UPDATE ai_team_actions SET message_ts = $2, channel = $3 WHERE id = $1`, [row.id, posted.ts, posted.channel ?? ctx.channel])
  return { status: 'Card posted, waiting for Jayden. Nothing has been sent, scheduled or set live.', action_id: row.id, summary: details.summary, warnings: details.warnings }
}

export type DecideResult = { ok: true } | { ok: false; message: string }

export const ONLY_BOSS = 'Only Jayden can approve this.'

async function getRow(id: string): Promise<ActionRow | null> {
  const { rows } = await db.query<ActionRow>(`SELECT * FROM ai_team_actions WHERE id = $1`, [id])
  return rows[0] ?? null
}

function notPending(row: ActionRow | null): string {
  if (!row) return 'This card no longer exists.'
  switch (row.status) {
    case 'done':
      return 'Already done. Nothing more to run.'
    case 'approved':
    case 'running':
      return 'Already running.'
    case 'rejected':
      return 'This was turned down, so it will not run.'
    case 'expired':
      return 'This card expired (over 24 hours old). Ask Ava for a new one.'
    case 'failed':
      return 'This one failed. Ask Ava for a new card.'
    default:
      return `This card is ${row.status}.`
  }
}

/** Expires the card if it's over 24 hours old. True if it did. */
async function expireIfOld(id: string): Promise<boolean> {
  const { rows } = await db.query<ActionRow>(
    `UPDATE ai_team_actions SET status = 'expired', decided_at = NOW()
     WHERE id = $1 AND status = 'pending' AND requested_at < NOW() - INTERVAL '${EXPIRE_HOURS} hours' RETURNING *`,
    [id]
  )
  if (!rows[0]) return false
  await redraw(rows[0], decidedCard(rows[0], 'nobody'))
  return true
}

/** Jayden pressed Yes. The boss check is here too, so nothing else can reach the executor. */
export async function approveAction(id: string, slackUserId: string): Promise<DecideResult> {
  const boss = teamConfig().boss
  if (!boss || slackUserId !== boss) return { ok: false, message: ONLY_BOSS }
  if (await expireIfOld(id)) return { ok: false, message: notPending({ status: 'expired' } as ActionRow) }
  const { rows } = await db.query<ActionRow>(
    `UPDATE ai_team_actions SET status = 'approved', decided_at = NOW(), decided_by = $2
     WHERE id = $1 AND status = 'pending' AND requested_at >= NOW() - INTERVAL '${EXPIRE_HOURS} hours' RETURNING *`,
    [id, slackUserId]
  )
  const claimed = rows[0]
  if (!claimed) return { ok: false, message: notPending(await getRow(id)) }
  const who = await userName(claimed.agent, slackUserId).catch(() => 'Jayden')
  await db.query(`UPDATE ai_team_actions SET status = 'running' WHERE id = $1`, [id])
  claimed.status = 'running'
  await redraw(claimed, decidedCard(claimed, who))
  let final: ActionRow
  try {
    const result = await executeAction(claimed)
    const { rows: done } = await db.query<ActionRow>(`UPDATE ai_team_actions SET status = 'done', result = $2 WHERE id = $1 RETURNING *`, [id, JSON.stringify(result)])
    final = done[0] ?? { ...claimed, status: 'done', result }
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500)
    const { rows: failed } = await db.query<ActionRow>(`UPDATE ai_team_actions SET status = 'failed', error = $2 WHERE id = $1 RETURNING *`, [id, msg])
    final = failed[0] ?? { ...claimed, status: 'failed', error: msg }
  }
  await redraw(final, decidedCard(final, who))
  return final.status === 'done' ? { ok: true } : { ok: false, message: `It failed: ${final.error ?? 'unknown error'}` }
}

/** Jayden pressed No. */
export async function rejectAction(id: string, slackUserId: string): Promise<DecideResult> {
  const boss = teamConfig().boss
  if (!boss || slackUserId !== boss) return { ok: false, message: ONLY_BOSS }
  if (await expireIfOld(id)) return { ok: false, message: notPending({ status: 'expired' } as ActionRow) }
  const { rows } = await db.query<ActionRow>(
    `UPDATE ai_team_actions SET status = 'rejected', decided_at = NOW(), decided_by = $2 WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id, slackUserId]
  )
  if (!rows[0]) return { ok: false, message: notPending(await getRow(id)) }
  await redraw(rows[0], decidedCard(rows[0], await userName(rows[0].agent, slackUserId).catch(() => 'Jayden')))
  return { ok: true }
}

/**
 * Runs the saved Klaviyo calls. Not exported: only approveAction (after the
 * boss check and the atomic claim) may call it. Checks the campaign or flow
 * is still in the state the card showed before writing anything.
 */
async function executeAction(row: ActionRow): Promise<Json> {
  const key = await klaviyoKey(row.client_id)
  const id = row.target_id
  if (row.kind === 'flow_set_live') {
    const flow = attrs(await klaviyoRead(key, `flows/${id}?fields[flow]=status,archived`))
    if (flow.archived === true) throw new Error('The flow was archived after the card was posted.')
    if (flow.status === 'live') return { flow_status: 'live', note: 'Already live, nothing changed.' }
  } else if (row.kind === 'campaign_send_now' || row.kind === 'campaign_schedule') {
    const c = attrs(await klaviyoRead(key, `campaigns/${id}?fields[campaign]=status,archived`))
    if (c.status !== 'Draft') throw new Error(`The campaign is ${String(c.status)} now, not a Draft, so Kado didn't touch it.`)
    if (row.kind === 'campaign_schedule') {
      const at = row.details.send_at_utc ? new Date(row.details.send_at_utc) : null
      if (!at || at.getTime() <= Date.now() + 60_000) throw new Error('The send time has passed. Nothing was scheduled.')
    }
  } else {
    throw new Error(`Kado can't run ${row.kind} yet.`)
  }
  let last: Json = {}
  for (const call of row.details.calls) last = await klaviyoWrite(key, call)
  if (row.kind === 'flow_set_live') {
    const name = row.details.target_name ?? ''
    return {
      flow_status: String(attrs(last).status ?? 'live'),
      ...(/\s*[-|]\s*draft$/i.test(name) ? { note: `Rename the flow in Klaviyo to remove " - Draft" (Klaviyo doesn't let apps rename flows).` } : {}),
    }
  }
  const job = last.data as { id?: string; attributes?: { status?: string } } | undefined
  return { send_job_id: job?.id ?? id, send_job_status: job?.attributes?.status ?? 'queued' }
}

interface GoLivePayload {
  type?: string
  user?: { id?: string }
  actions?: Array<{ action_id?: string }>
  response_url?: string
}

export function isGoLivePayload(p: GoLivePayload): boolean {
  return p.type === 'block_actions' && (p.actions?.[0]?.action_id ?? '').startsWith(`${GO_LIVE_PREFIX}:`)
}

async function ephemeral(responseUrl: string | undefined, text: string): Promise<void> {
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text }),
  }).catch((err) => console.error('[ai-team] response_url post failed', err))
}

/**
 * A Yes or No press, from routes/aiTeam.ts. Slack wants an answer within 3
 * seconds, so this returns right away and the work runs afterwards. Anyone but
 * the boss gets a message only they see, and nothing changes.
 */
export function handleGoLivePayload(p: GoLivePayload, defer: (fn: () => Promise<void>) => void = (fn) => setImmediate(() => void fn())): void {
  const a = decodeGoLiveAction(p.actions?.[0]?.action_id)
  if (!a) return
  const userId = p.user?.id ?? ''
  const boss = teamConfig().boss
  if (!boss || userId !== boss) {
    defer(() => ephemeral(p.response_url, ONLY_BOSS))
    return
  }
  defer(async () => {
    const r = await (a.verb === 'yes' ? approveAction(a.id, userId) : rejectAction(a.id, userId)).catch((e): DecideResult => {
      console.error('[ai-team] go-live action failed', a.id, e)
      return { ok: false, message: 'Kado hit an error. Check the card before you try again.' }
    })
    if (!r.ok) await ephemeral(p.response_url, r.message)
  })
}

/** The request_go_live tool, registered in tools.ts. Ava only (roster.ts). */
export const requestGoLiveTool = {
  def: {
    name: 'request_go_live',
    description:
      "Ask Jayden to send a Klaviyo campaign now, schedule it, or set a flow live. Kado checks it, then posts a card in this thread showing exactly what will happen, with Yes and No buttons. Only Jayden's Yes runs it, and Kado does the running. Nothing is sent, scheduled or set live by this tool. Never say it's sent, scheduled or live until the card shows Done.",
    input_schema: {
      type: 'object' as const,
      properties: {
        client_id: { type: 'string', description: 'Kado client id, from list_clients' },
        kind: { type: 'string', enum: [...REQUEST_KINDS] },
        target_id: { type: 'string', description: 'The Klaviyo campaign id (klaviyo_campaigns, must be a Draft) or flow id (klaviyo_flows)' },
        send_at_et: { type: 'string', description: 'For campaign_schedule only: "YYYY-MM-DD HH:MM", 24 hour, US Eastern (ET)' },
        note: { type: 'string', description: 'Optional one line for Jayden, e.g. why this time' },
      },
      required: ['client_id', 'kind', 'target_id'],
      additionalProperties: false,
    },
  },
  run: async (input: Record<string, unknown>, ctx: RequestContext) => {
    const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '')
    return requestGoLive({ clientId: s('client_id'), kind: s('kind'), targetId: s('target_id'), sendAtEt: s('send_at_et') || null, note: s('note') || null }, ctx)
  },
}
