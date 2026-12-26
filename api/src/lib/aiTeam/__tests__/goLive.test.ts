import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import crypto from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import Fastify from 'fastify'

// Go-live cards (lib/aiTeam/goLive.ts). Klaviyo, Slack and the database are
// all fakes here: nothing real is called.

const CLIENT = '11111111-2222-3333-4444-555555555555'
const JAYDEN = 'UJAYDEN'
const DAY = 24 * 3_600_000

interface Row {
  id: string
  agent: string
  client_id: string
  kind: string
  target_id: string
  details: Record<string, unknown>
  status: string
  requested_at: Date
  decided_at: Date | null
  decided_by: string | null
  result: unknown
  error: string | null
  channel: string | null
  message_ts: string | null
}
const rows = new Map<string, Row>()
const writes: string[] = []

function fakeQuery(sql: string, p: unknown[] = []): { rows: unknown[]; rowCount: number } {
  const s = sql.replace(/\s+/g, ' ')
  const out = (r: Row[]) => ({ rows: r.map((x) => ({ ...x, details: { ...x.details } })), rowCount: r.length })
  if (/FROM clients WHERE id/.test(s)) return { rows: p[0] === CLIENT ? [{ name: 'Nothing But Buckets' }] : [], rowCount: 1 }
  if (/FROM client_integrations/.test(s)) return { rows: [{ config: { api_key: 'pk_test_fake' } }], rowCount: 1 }
  if (/^SELECT \* FROM ai_team_actions WHERE id/.test(s)) return out([rows.get(String(p[0]))].filter(Boolean) as Row[])
  if (/^INSERT INTO ai_team_actions/.test(s)) {
    for (const r of rows.values()) if (r.client_id === p[1] && r.target_id === p[3] && ['pending', 'approved', 'running'].includes(r.status)) throw Object.assign(new Error('dup'), { code: '23505' })
    const r: Row = {
      id: crypto.randomUUID(),
      agent: String(p[0]),
      client_id: String(p[1]),
      kind: String(p[2]),
      target_id: String(p[3]),
      details: JSON.parse(String(p[4])),
      status: 'pending',
      requested_at: new Date(),
      decided_at: null,
      decided_by: null,
      result: null,
      error: null,
      channel: String(p[5]),
      message_ts: null,
    }
    rows.set(r.id, r)
    return out([r])
  }
  if (!/^UPDATE ai_team_actions/.test(s)) throw new Error(`unexpected SQL: ${s}`)
  writes.push(s)
  const old = (r: Row) => r.requested_at.getTime() < Date.now() - DAY
  if (/WHERE client_id = \$1 AND target_id = \$2/.test(s) && /SET status = 'failed'/.test(s)) {
    const stale = (r: Row) => !!r.decided_at && r.decided_at.getTime() < Date.now() - 15 * 60_000
    for (const r of rows.values())
      if (r.client_id === p[0] && r.target_id === p[1] && (r.status === 'approved' || r.status === 'running') && stale(r)) r.status = 'failed'
    return { rows: [], rowCount: 0 }
  }
  if (/WHERE client_id = \$1 AND target_id = \$2/.test(s)) {
    for (const r of rows.values()) if (r.client_id === p[0] && r.target_id === p[1] && r.status === 'pending' && old(r)) r.status = 'expired'
    return { rows: [], rowCount: 0 }
  }
  const r = rows.get(String(p[0]))
  if (!r) return out([])
  if (/SET message_ts/.test(s)) {
    r.message_ts = String(p[1])
    r.channel = String(p[2])
    return out([r])
  }
  if (/SET status = 'expired'/.test(s)) {
    if (r.status !== 'pending' || !old(r)) return out([])
    Object.assign(r, { status: 'expired', decided_at: new Date() })
    return out([r])
  }
  if (/SET status = 'approved'/.test(s)) {
    if (r.status !== 'pending' || old(r)) return out([])
    Object.assign(r, { status: 'approved', decided_at: new Date(), decided_by: p[1] })
    return out([r])
  }
  if (/SET status = 'rejected'/.test(s)) {
    if (r.status !== 'pending') return out([])
    Object.assign(r, { status: 'rejected', decided_at: new Date(), decided_by: p[1] })
    return out([r])
  }
  if (/SET status = 'running'/.test(s)) return out([Object.assign(r, { status: 'running' })])
  if (/SET status = 'done'/.test(s)) return out([Object.assign(r, { status: 'done', result: JSON.parse(String(p[1])) })])
  if (/SET status = 'failed'/.test(s)) {
    if (/status = 'pending'/.test(s) && r.status !== 'pending') return out([])
    return out([Object.assign(r, { status: 'failed', error: String(p[1]) })])
  }
  throw new Error(`unexpected UPDATE: ${s}`)
}

vi.mock('../../../db', () => ({ db: { query: vi.fn(async (sql: string, p?: unknown[]) => fakeQuery(sql, p)) } }))

import { runTool } from '../tools'
import { approveAction, rejectAction, etWallToUtc, smsQuietHoursWarning, decodeGoLiveAction, handleGoLivePayload } from '../goLive'
import * as goLive from '../goLive'
import { aiTeamSlackRoutes } from '../../../routes/aiTeam'

interface Call {
  url: string
  method: string
  body: unknown
}
let calls: Call[] = []
let campaign: Record<string, unknown>
let flow: Record<string, unknown>
let channel: 'email' | 'sms'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const fakeFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
  const url = String(input)
  const method = init?.method ?? 'GET'
  const body = init?.body ? JSON.parse(String(init.body)) : undefined
  calls.push({ url, method, body })
  if (url.startsWith('https://hooks.slack.com/')) return json({ ok: true })
  if (url.startsWith('https://slack.com/api/chat.postMessage')) return json({ ok: true, ts: '200.5', channel: body.channel })
  if (url.startsWith('https://slack.com/api/chat.update')) return json({ ok: true, ts: body.ts })
  if (url.startsWith('https://slack.com/api/users.info')) return json({ ok: true, user: { profile: { display_name: 'Jayden' } } })
  if (url.startsWith('https://a.klaviyo.com/api/')) {
    const path = url.slice('https://a.klaviyo.com/api/'.length)
    if (method === 'POST' && path === 'campaign-send-jobs') return json({ data: { type: 'campaign-send-job', id: body.data.id, attributes: { status: 'queued' } } }, 202)
    if (method === 'PATCH' && path.startsWith('campaigns/')) return json({ data: { type: 'campaign', id: body.data.id, attributes: { ...campaign } } })
    if (method === 'PATCH' && path.startsWith('flows/')) return json({ data: { type: 'flow', id: body.data.id, attributes: { status: body.data.attributes.status } } })
    if (method !== 'GET') return json({ errors: [{ detail: 'not in fake' }] }, 400)
    if (path.startsWith('campaigns/')) return json({ data: { id: 'CAMP1', attributes: campaign }, included: [{ type: 'campaign-message', id: 'M1', attributes: { definition: { channel } } }] })
    if (path.startsWith('flows/')) return json({ data: { id: 'FLOW1', attributes: flow } })
    if (path.startsWith('lists/LIST1')) return json({ data: { id: 'LIST1', attributes: { name: 'Newsletter' } } })
    if (path.startsWith('lists/')) return json({ errors: [] }, 404)
    if (path.startsWith('segments/SEG9')) return json({ data: { id: 'SEG9', attributes: { name: 'Bought in 30 days' } } })
    if (path.startsWith('campaign-recipient-estimations/')) return json({ data: { attributes: { estimated_recipient_count: 4210 } } })
    return json({ errors: [] }, 404)
  }
  throw new Error(`unexpected fetch ${url}`)
})

const ctx = { agent: 'ava' as const, channel: 'CTEAM', threadTs: '100.1', askedBy: 'Jayden' }
const klaviyoWrites = () => calls.filter((c) => c.url.includes('klaviyo.com') && c.method !== 'GET')
const inFuture = (days: number) => {
  const d = new Date(Date.now() + days * DAY)
  return `${d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })} 14:00`
}

async function request(input: Record<string, unknown>) {
  const r = await runTool('ava', 'request_go_live', { client_id: CLIENT, target_id: 'CAMP1', ...input }, ctx)
  return { ...r, out: r.isError ? null : (JSON.parse(r.content) as { action_id: string; status: string; warnings: string[] }) }
}

beforeEach(() => {
  rows.clear()
  writes.length = 0
  calls = []
  campaign = { name: 'Holiday drop', status: 'Draft', archived: false, audiences: { included: ['LIST1'], excluded: ['SEG9'] } }
  flow = { name: 'Welcome series', status: 'draft', archived: false, trigger_type: 'Added to List' }
  channel = 'email'
  vi.stubGlobal('fetch', fakeFetch)
  process.env.AI_TEAM_AVA_BOT_TOKEN = 'xoxb-fake'
  process.env.AI_TEAM_AVA_SIGNING_SECRET = 'ava-secret'
  process.env.AI_TEAM_BOSS = JAYDEN
  process.env.AI_TEAM_HUMANS = `${JAYDEN},UOTHER`
})
afterEach(() => vi.unstubAllGlobals())

describe('request_go_live (the tool)', () => {
  it('posts a card with Yes and No in the thread and runs nothing', async () => {
    const r = await request({ kind: 'campaign_schedule', send_at_et: inFuture(3) })
    expect(r.isError).toBe(false)
    expect(r.out!.status).toMatch(/^Card posted, waiting for Jayden/)
    expect(klaviyoWrites()).toEqual([])
    const post = calls.find((c) => c.url.endsWith('chat.postMessage'))!
    const body = post.body as { channel: string; thread_ts: string; blocks: unknown[] }
    expect(body.channel).toBe('CTEAM')
    expect(body.thread_ts).toBe('100.1')
    const text = JSON.stringify(body.blocks)
    expect(text).toContain(`golive:yes:${r.out!.action_id}`)
    expect(text).toContain(`golive:no:${r.out!.action_id}`)
    expect(text).toContain('Nothing But Buckets')
    expect(text).toContain('Holiday drop')
    expect(text).toContain('Newsletter (list)')
    expect(text).toContain('Bought in 30 days (segment)')
    expect(text).toContain('4,210')
    expect(text).toMatch(/2:00 PM ET/)
    expect(text).not.toMatch(/[\u2014\u2013]/)
    const row = rows.get(r.out!.action_id)!
    expect(row.status).toBe('pending')
    expect(row.message_ts).toBe('200.5')
  })
  it('a run cut off by a restart stops blocking after 15 minutes, and a fresh one does not', async () => {
    const first = await request({ kind: 'campaign_schedule', send_at_et: inFuture(3) })
    const row = rows.get(first.out!.action_id)!
    Object.assign(row, { status: 'running', decided_at: new Date(Date.now() - 5 * 60_000) })
    const blocked = await request({ kind: 'campaign_schedule', send_at_et: inFuture(3) })
    expect(blocked.isError).toBe(true)
    row.decided_at = new Date(Date.now() - 20 * 60_000)
    const again = await request({ kind: 'campaign_schedule', send_at_et: inFuture(3) })
    expect(row.status).toBe('failed')
    expect(again.isError).toBe(false)
    expect(klaviyoWrites()).toEqual([])
  })
  it('Marcus does not have it', async () => {
    const r = await runTool('marcus', 'request_go_live', { client_id: CLIENT, kind: 'campaign_send_now', target_id: 'CAMP1' }, { ...ctx, agent: 'marcus' })
    expect(r.isError).toBe(true)
    expect(calls).toEqual([])
  })
  it('refuses a time in the past, a campaign that is not a draft, and a second open card', async () => {
    expect((await request({ kind: 'campaign_schedule', send_at_et: '2020-01-01 10:00' })).content).toMatch(/in the past/)
    expect((await request({ kind: 'campaign_schedule', send_at_et: 'next tuesday' })).content).toMatch(/YYYY-MM-DD HH:MM/)
    campaign.status = 'Scheduled'
    expect((await request({ kind: 'campaign_send_now' })).content).toMatch(/not a Draft/)
    campaign.status = 'Draft'
    expect((await request({ kind: 'campaign_send_now' })).isError).toBe(false)
    expect((await request({ kind: 'campaign_send_now' })).content).toMatch(/already an open card/)
    expect(klaviyoWrites()).toEqual([])
  })
  it('warns on SMS outside 10 AM to 8 PM ET', async () => {
    channel = 'sms'
    const d = new Date(Date.now() + 3 * DAY).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
    const r = await request({ kind: 'campaign_schedule', send_at_et: `${d} 21:30` })
    expect(r.out!.warnings.join(' ')).toMatch(/outside 10 AM to 8 PM ET/)
    expect(smsQuietHoursWarning(etWallToUtc('2026-12-30 12:00')!)).toBeNull()
    expect(smsQuietHoursWarning(etWallToUtc('2026-12-30 20:00')!)).toBeNull()
    expect(smsQuietHoursWarning(etWallToUtc('2026-12-30 09:59')!)).toMatch(/outside/)
  })
  it('reads ET wall times across DST', () => {
    expect(etWallToUtc('2026-12-30 10:00')!.toISOString()).toBe('2026-12-30T15:00:00.000Z')
    expect(etWallToUtc('2026-07-01 10:00')!.toISOString()).toBe('2026-07-01T14:00:00.000Z')
    expect(etWallToUtc('2026-03-08 02:30')).toBeNull()
  })
})

describe('approving', () => {
  it('only Jayden can approve or reject, and nothing changes for anyone else', async () => {
    const { out } = await request({ kind: 'campaign_send_now' })
    calls = []
    writes.length = 0
    expect(await approveAction(out!.action_id, 'UOTHER')).toEqual({ ok: false, message: 'Only Jayden can approve this.' })
    expect(await rejectAction(out!.action_id, 'UOTHER')).toEqual({ ok: false, message: 'Only Jayden can approve this.' })
    expect(rows.get(out!.action_id)!.status).toBe('pending')
    expect(writes).toEqual([])
    expect(calls).toEqual([])
  })
  it('send now: switches the draft to immediate, then creates the send job, and the card shows who and when in ET', async () => {
    const { out } = await request({ kind: 'campaign_send_now' })
    calls = []
    expect(await approveAction(out!.action_id, JAYDEN)).toEqual({ ok: true })
    expect(klaviyoWrites().map((c) => [c.method, c.url.replace('https://a.klaviyo.com/api/', ''), c.body])).toEqual([
      ['PATCH', 'campaigns/CAMP1', { data: { type: 'campaign', id: 'CAMP1', attributes: { send_strategy: { method: 'immediate' } } } }],
      ['POST', 'campaign-send-jobs', { data: { type: 'campaign-send-job', id: 'CAMP1' } }],
    ])
    const row = rows.get(out!.action_id)!
    expect(row.status).toBe('done')
    expect(row.decided_by).toBe(JAYDEN)
    const last = calls.filter((c) => c.url.endsWith('chat.update')).pop()!
    const text = JSON.stringify((last.body as { blocks: unknown[] }).blocks)
    expect(text).toMatch(/Done\.\* Approved by Jayden, .* ET\. Sending now in Klaviyo \(Klaviyo send job: queued\)/)
    expect(JSON.stringify(last.body)).not.toContain('golive:yes')
  })
  it('schedule: static send time in UTC, then the send job', async () => {
    const at = inFuture(2)
    const { out } = await request({ kind: 'campaign_schedule', send_at_et: at })
    calls = []
    await approveAction(out!.action_id, JAYDEN)
    const w = klaviyoWrites()
    expect(w[0].body).toEqual({
      data: { type: 'campaign', id: 'CAMP1', attributes: { send_strategy: { method: 'static', datetime: etWallToUtc(at)!.toISOString(), options: { is_local: false } } } },
    })
    expect(w[1]).toMatchObject({ method: 'POST', url: 'https://a.klaviyo.com/api/campaign-send-jobs', body: { data: { type: 'campaign-send-job', id: 'CAMP1' } } })
    expect(w).toHaveLength(2)
  })
  it('flow set live: one PATCH of the flow status', async () => {
    const r = await runTool('ava', 'request_go_live', { client_id: CLIENT, kind: 'flow_set_live', target_id: 'FLOW1' }, ctx)
    const id = JSON.parse(r.content).action_id
    calls = []
    await approveAction(id, JAYDEN)
    expect(klaviyoWrites().map((c) => [c.method, c.url, c.body])).toEqual([
      ['PATCH', 'https://a.klaviyo.com/api/flows/FLOW1', { data: { type: 'flow', id: 'FLOW1', attributes: { status: 'live' } } }],
    ])
    expect(rows.get(id)!.status).toBe('done')
  })
  it('a double click runs once', async () => {
    const { out } = await request({ kind: 'campaign_send_now' })
    calls = []
    const [a, b] = await Promise.all([approveAction(out!.action_id, JAYDEN), approveAction(out!.action_id, JAYDEN)])
    expect(calls.filter((c) => c.url.endsWith('campaign-send-jobs'))).toHaveLength(1)
    expect([a.ok, b.ok].sort()).toEqual([false, true])
    expect(await approveAction(out!.action_id, JAYDEN)).toEqual({ ok: false, message: 'Already done. Nothing more to run.' })
  })
  it('a card over 24 hours old is refused and marked expired', async () => {
    const { out } = await request({ kind: 'campaign_send_now' })
    rows.get(out!.action_id)!.requested_at = new Date(Date.now() - DAY - 60_000)
    calls = []
    const r = await approveAction(out!.action_id, JAYDEN)
    expect(r).toEqual({ ok: false, message: expect.stringMatching(/expired/) })
    expect(rows.get(out!.action_id)!.status).toBe('expired')
    expect(klaviyoWrites()).toEqual([])
  })
  it('No rejects it and nothing runs', async () => {
    const { out } = await request({ kind: 'campaign_send_now' })
    calls = []
    expect(await rejectAction(out!.action_id, JAYDEN)).toEqual({ ok: true })
    expect(rows.get(out!.action_id)!.status).toBe('rejected')
    expect(klaviyoWrites()).toEqual([])
    expect(JSON.stringify(calls.find((c) => c.url.endsWith('chat.update'))!.body)).toMatch(/Not run/)
    expect((await approveAction(out!.action_id, JAYDEN)).ok).toBe(false)
  })
  it('if the campaign changed after the card, Kado does not write and the card says failed', async () => {
    const { out } = await request({ kind: 'campaign_send_now' })
    campaign.status = 'Sent'
    calls = []
    const r = await approveAction(out!.action_id, JAYDEN)
    expect(r.ok).toBe(false)
    expect(klaviyoWrites()).toEqual([])
    expect(rows.get(out!.action_id)!.status).toBe('failed')
  })
})

const SECRET = 'ava-secret'
function signedForm(payload: unknown, secret = SECRET) {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`
  return { body, headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig } }
}
const press = (verb: 'yes' | 'no', id: string, user: string) => ({
  type: 'block_actions',
  user: { id: user },
  actions: [{ action_id: `golive:${verb}:${id}` }],
  response_url: 'https://hooks.slack.com/actions/T/1/x',
})
const tick = () => new Promise((r) => setTimeout(r, 20))

describe('interactions route', () => {
  it('checks the signature with the agent app secret, 404 for an unknown agent', async () => {
    const app = Fastify()
    app.register(aiTeamSlackRoutes)
    const f = signedForm(press('yes', crypto.randomUUID(), JAYDEN))
    expect((await app.inject({ method: 'POST', url: '/slack/team/ava/interactions', payload: f.body, headers: { ...f.headers, 'x-slack-signature': 'v0=bad' } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/slack/team/marcus/interactions', payload: f.body, headers: f.headers })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/slack/team/bob/interactions', payload: f.body, headers: f.headers })).statusCode).toBe(404)
  })
  it('someone else pressing Yes gets "Only Jayden can approve this" and nothing changes', async () => {
    const { out } = await request({ kind: 'campaign_send_now' })
    calls = []
    writes.length = 0
    const app = Fastify()
    app.register(aiTeamSlackRoutes)
    const f = signedForm(press('yes', out!.action_id, 'UOTHER'))
    expect((await app.inject({ method: 'POST', url: '/slack/team/ava/interactions', payload: f.body, headers: f.headers })).statusCode).toBe(200)
    await tick()
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toMatch(/^https:\/\/hooks\.slack\.com\//)
    expect(calls[0].body).toMatchObject({ response_type: 'ephemeral', text: 'Only Jayden can approve this.' })
    expect(writes).toEqual([])
    expect(rows.get(out!.action_id)!.status).toBe('pending')
  })
  it("Jayden's Yes answers Slack first, then runs it", async () => {
    const { out } = await request({ kind: 'campaign_send_now' })
    calls = []
    const app = Fastify()
    app.register(aiTeamSlackRoutes)
    const f = signedForm(press('yes', out!.action_id, JAYDEN))
    const res = await app.inject({ method: 'POST', url: '/slack/team/ava/interactions', payload: f.body, headers: f.headers })
    expect(res.statusCode).toBe(200)
    expect(klaviyoWrites()).toEqual([])
    await tick()
    expect(calls.filter((c) => c.url.endsWith('campaign-send-jobs'))).toHaveLength(1)
    expect(rows.get(out!.action_id)!.status).toBe('done')
  })
  it('decodes only golive action ids with a uuid', () => {
    expect(decodeGoLiveAction('golive:yes:11111111-2222-3333-4444-555555555555')).toEqual({ verb: 'yes', id: '11111111-2222-3333-4444-555555555555' })
    expect(decodeGoLiveAction('golive:yes:abc')).toBeNull()
    const defer = vi.fn()
    handleGoLivePayload({ type: 'block_actions', user: { id: JAYDEN }, actions: [{ action_id: 'cdraft:approve:x' }] }, defer)
    expect(defer).not.toHaveBeenCalled()
  })
})

describe('guard', () => {
  const dir = resolve(__dirname, '..')
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))
  const read = (f: string) => readFileSync(resolve(dir, f), 'utf8')
  it("the executor isn't exported, and only goLive.ts and the interactions route reach approve", () => {
    expect(Object.keys(goLive)).not.toContain('executeAction')
    expect(Object.keys(goLive)).not.toContain('klaviyoWrite')
    for (const f of files.filter((x) => x !== 'goLive.ts')) expect(read(f)).not.toMatch(/approveAction|rejectAction|executeAction|klaviyoWrite|handleGoLivePayload/)
    const route = readFileSync(resolve(dir, '../../routes/aiTeam.ts'), 'utf8')
    expect(route).not.toMatch(/approveAction|executeAction/)
    expect(route).toMatch(/handleGoLivePayload/)
    // Inside goLive.ts: executeAction is called once, inside approveAction, after the boss check and the claim.
    const src = read('goLive.ts')
    const uses = [...src.matchAll(/executeAction\(/g)].map((m) => m.index!)
    expect(uses).toHaveLength(2) // the call and the definition
    const approve = src.indexOf('export async function approveAction')
    const nextFn = src.indexOf('export async function rejectAction')
    const call = uses.find((i) => !src.slice(i - 20, i).includes('function'))!
    expect(call).toBeGreaterThan(approve)
    expect(call).toBeLessThan(nextFn)
    const body = src.slice(approve, call)
    expect(body.indexOf('slackUserId !== boss')).toBeGreaterThan(-1)
    expect(body.indexOf('slackUserId !== boss')).toBeLessThan(body.indexOf("status = 'approved'"))
  })
  it('goLive.ts never deletes, touches subscriptions, suppressions or forms, or cancels a send', () => {
    const src = read('goLive.ts')
    expect(src).not.toMatch(/'DELETE'|subscription|suppress|forms\/|form-versions|publish|campaign-send-jobs\//i)
    expect(src).not.toMatch(/[\u2014\u2013]/)
  })
})
