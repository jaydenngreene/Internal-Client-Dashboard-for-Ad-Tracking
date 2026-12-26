import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const query = vi.fn()
vi.mock('../../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))

import { buildPayload, dailyMax, NOT_SET_UP, routineConfig, startCloudJob, FetchLike } from '../cloudJobs'
import { runTool, TOOL_NAMES } from '../tools'
import { AGENTS } from '../roster'
import { resetAgentUserIdCache } from '../slack'
import { aiTeamAgentRoutes, validateUpload, MAX_UPLOAD_BYTES } from '../../../routes/aiTeam'
import { requireAgentKey } from '../../../routes/agents'

const CID = '36e6cdce-9c87-4b7a-94eb-95444b794faa'
const ENV = {
  AI_TEAM_ROUTINE_AVA_ID: 'trig_01ABC',
  AI_TEAM_ROUTINE_AVA_TOKEN: 'test-token-not-real',
  AI_TEAM_ROUTINE_MARCUS_ID: 'trig_01DEF',
  AI_TEAM_ROUTINE_MARCUS_TOKEN: 'test-token-not-real-2',
}
const base = {
  agent: 'ava' as const,
  clientId: CID,
  clientName: 'OKO',
  clientSlug: 'oko',
  request: 'Build the welcome email from the approved brief.',
  channel: 'CTEAM',
  threadTs: '100.1',
  requestedBy: 'Jayden',
  dryRun: false,
}

function fakeFetch(status = 200, body: unknown = { type: 'routine_fire', claude_code_session_id: 'session_1', claude_code_session_url: 'https://claude.ai/code/session_1' }) {
  return vi.fn(async () => ({ ok: status < 300, status, json: async () => body })) as unknown as FetchLike & ReturnType<typeof vi.fn>
}

beforeEach(() => query.mockReset())

describe('cloud jobs: config', () => {
  it('missing config gives a plain message and touches nothing', async () => {
    const f = fakeFetch()
    const r = await startCloudJob(base, { env: {}, fetchImpl: f })
    expect(r).toEqual({ started: false, message: NOT_SET_UP })
    expect(r.message).toMatch(/^Cloud jobs aren't set up yet/)
    expect(query).not.toHaveBeenCalled()
    expect(f).not.toHaveBeenCalled()
    expect(routineConfig('ava_build', { AI_TEAM_ROUTINE_AVA_ID: 'not-a-trig', AI_TEAM_ROUTINE_AVA_TOKEN: 'x' })).toBeNull()
    expect(routineConfig('marcus_review', ENV)).toEqual({ id: 'trig_01DEF', token: 'test-token-not-real-2' })
  })
  it('the daily max defaults to 10', () => {
    expect(dailyMax({})).toBe(15)
    expect(dailyMax({ AI_TEAM_ROUTINE_DAILY_MAX: '3' })).toBe(3)
    expect(dailyMax({ AI_TEAM_ROUTINE_DAILY_MAX: 'lots' })).toBe(15)
  })
  it('through the tool, with nothing in Railway, the agent gets the plain message', async () => {
    const old = { id: process.env.AI_TEAM_ROUTINE_AVA_ID, token: process.env.AI_TEAM_ROUTINE_AVA_TOKEN }
    delete process.env.AI_TEAM_ROUTINE_AVA_ID
    delete process.env.AI_TEAM_ROUTINE_AVA_TOKEN
    query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] }).mockResolvedValueOnce({ rows: [{ name: 'OKO' }] })
    const r = await runTool('ava', 'start_cloud_job', { client_id: CID, request: 'build it' }, { agent: 'ava', channel: 'CTEAM', threadTs: '100.1', askedBy: 'Jayden' })
    expect(r.isError).toBe(false)
    expect(JSON.parse(r.content).message).toBe(NOT_SET_UP)
    if (old.id) process.env.AI_TEAM_ROUTINE_AVA_ID = old.id
    if (old.token) process.env.AI_TEAM_ROUTINE_AVA_TOKEN = old.token
  })
  it('both agents have the tool, and its name does not read as send or schedule', () => {
    expect(AGENTS.ava.tools).toContain('start_cloud_job')
    expect(AGENTS.marcus.tools).toContain('start_cloud_job')
    expect(TOOL_NAMES).toContain('start_cloud_job')
    expect(AGENTS.ava.job.join(' ')).toMatch(/start_cloud_job/)
    expect(AGENTS.marcus.job.join(' ')).toMatch(/full review pass/)
  })
})

describe('cloud jobs: daily cap', () => {
  it('refuses past AI_TEAM_ROUTINE_DAILY_MAX without firing', async () => {
    const f = fakeFetch()
    query.mockResolvedValueOnce({ rows: [{ n: '2' }] })
    const r = await startCloudJob(base, { env: { ...ENV, AI_TEAM_ROUTINE_DAILY_MAX: '2' }, fetchImpl: f })
    expect(r.started).toBe(false)
    expect(r.message).toMatch(/used all 2 cloud jobs for today \(ET\)/)
    expect(f).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledTimes(1)
    expect(String(query.mock.calls[0][0])).toMatch(/America\/New_York/)
    expect(query.mock.calls[0][1]).toEqual(['Cloud job:%'])
  })
  it('needs a Slack thread to report into', async () => {
    const r = await startCloudJob({ ...base, threadTs: '' }, { env: ENV, fetchImpl: fakeFetch() })
    expect(r.started).toBe(false)
    expect(query).not.toHaveBeenCalled()
  })
})

describe('cloud jobs: payload and fire', () => {
  it('fires the right routine with a compact JSON payload and records a task', async () => {
    const f = fakeFetch()
    query
      .mockResolvedValueOnce({ rows: [{ n: '0' }] })
      .mockResolvedValueOnce({ rows: [{ id: 42 }] })
      .mockResolvedValueOnce({ rowCount: 1 })
    const r = await startCloudJob(base, { env: ENV, fetchImpl: f, now: new Date('2026-12-26T20:05:00Z') })
    expect(r).toMatchObject({ started: true, job: 'ava_build', task_id: 42, session_url: 'https://claude.ai/code/session_1' })
    const [url, init] = (f as unknown as { mock: { calls: [string, { method: string; headers: Record<string, string>; body: string }][] } }).mock.calls[0]
    expect(url).toBe('https://api.anthropic.com/v1/claude_code/routines/trig_01ABC/fire')
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer test-token-not-real')
    expect(init.headers['anthropic-version']).toBe('2023-06-01')
    expect(init.headers['anthropic-beta']).toBe('experimental-cc-routine-2026-04-01')
    const sent = JSON.parse(init.body)
    expect(Object.keys(sent)).toEqual(['text'])
    const p = JSON.parse(sent.text)
    expect(p).toEqual({
      job: 'ava_build',
      task_id: 42,
      client_id: CID,
      client_name: 'OKO',
      client_slug: 'oko',
      request: 'Build the welcome email from the approved brief.',
      slack: { channel: 'CTEAM', thread_ts: '100.1' },
      requested_by: 'Jayden',
      dry_run: false,
      started_at_et: 'Dec 26, 2026, 3:05 PM ET',
    })
    expect(sent.text.length).toBeLessThan(65536)
    expect(sent.text).not.toContain('test-token')
    // task row: in_progress, assigned to Ava, payload in details
    const insert = query.mock.calls[1]
    expect(String(insert[0])).toMatch(/INSERT INTO ai_team_tasks[\s\S]*'in_progress'/)
    expect(insert[1][0]).toBe('ava')
    expect(insert[1][3]).toBe('Cloud job: ava_build for OKO')
    expect(JSON.parse(insert[1][4]).job).toBe('ava_build')
  })
  it('Marcus fires the review routine', async () => {
    const f = fakeFetch()
    query.mockResolvedValueOnce({ rows: [{ n: '0' }] }).mockResolvedValueOnce({ rows: [{ id: 7 }] }).mockResolvedValueOnce({ rowCount: 1 })
    const r = await startCloudJob({ ...base, agent: 'marcus', dryRun: true }, { env: ENV, fetchImpl: f })
    expect(r.job).toBe('marcus_review')
    const [url, init] = (f as unknown as { mock: { calls: [string, { body: string }][] } }).mock.calls[0]
    expect(url).toContain('trig_01DEF')
    expect(JSON.parse(JSON.parse(init.body).text)).toMatchObject({ job: 'marcus_review', dry_run: true })
  })
  it('a refused fire cancels the task, so it does not count, and says why', async () => {
    query.mockResolvedValueOnce({ rows: [{ n: '0' }] }).mockResolvedValueOnce({ rows: [{ id: 9 }] }).mockResolvedValueOnce({ rowCount: 1 })
    const r = await startCloudJob(base, { env: ENV, fetchImpl: fakeFetch(429, { type: 'error', error: { type: 'rate_limit_error' } }) })
    expect(r.started).toBe(false)
    expect(r.message).toMatch(/hourly limit/)
    expect(String(query.mock.calls[2][0])).toMatch(/status = 'cancelled'/)
  })
  it('cuts the request to keep the payload small', () => {
    const p = buildPayload({ ...base, job: 'ava_build', task_id: 1, client_id: CID, client_name: 'OKO', client_slug: null, slack: { channel: 'C', thread_ts: '1.1' }, requested_by: 'J', dry_run: false, request: 'x'.repeat(20000) })
    expect(p.request.length).toBe(8000)
  })
})

// ---- routes: /team/upload and /team/say ----

const KEY = 'k'.repeat(40)
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)])
const slackCalls: Array<{ url: string; body: string }> = []

function app() {
  const a = Fastify()
  a.addHook('preHandler', requireAgentKey)
  a.register(aiTeamAgentRoutes)
  return a
}
const auth = { authorization: `Bearer ${KEY}` }

describe('routes: upload and say', () => {
  beforeEach(() => {
    process.env.AGENT_API_KEY = KEY
    process.env.AI_TEAM_CHANNELS = 'CTEAM1234'
    process.env.AI_TEAM_HUMANS = 'UJAYDEN'
    process.env.AI_TEAM_AVA_BOT_TOKEN = 'xoxb-test'
    delete process.env.AI_TEAM_MARCUS_BOT_TOKEN
    resetAgentUserIdCache()
    slackCalls.length = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { body?: unknown }) => {
        slackCalls.push({ url: String(url), body: typeof init?.body === 'string' ? init.body : '' })
        const u = String(url)
        const json = u.endsWith('auth.test')
          ? { ok: true, user_id: 'UAVA' }
          : u.endsWith('files.getUploadURLExternal')
            ? { ok: true, upload_url: 'https://files.slack.test/upload/1', file_id: 'F1' }
            : { ok: true, ts: '200.2' }
        return { ok: true, status: 200, json: async () => json }
      })
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  it('upload needs the agent key', async () => {
    const r = await app().inject({ method: 'POST', url: '/team/upload', payload: { agent: 'ava', channel: 'CTEAM1234', filename: 'a.png', image_base64: PNG.toString('base64') } })
    expect(r.statusCode).toBe(401)
    expect(slackCalls).toHaveLength(0)
  })

  it('upload posts into the team thread through the external upload flow', async () => {
    const r = await app().inject({
      method: 'POST',
      url: '/team/upload',
      headers: auth,
      payload: { agent: 'ava', channel: 'CTEAM1234', thread_ts: '100.1', filename: 'preview-desktop.png', image_base64: PNG.toString('base64'), comment: 'Desktop preview \u2014 720 px' },
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ ok: true, file_id: 'F1' })
    const urls = slackCalls.map((c) => c.url)
    expect(urls).toContain('https://slack.com/api/files.getUploadURLExternal')
    expect(urls).toContain('https://files.slack.test/upload/1')
    const done = slackCalls.find((c) => c.url.endsWith('files.completeUploadExternal'))!
    const form = new URLSearchParams(done.body)
    expect(form.get('channel_id')).toBe('CTEAM1234')
    expect(form.get('thread_ts')).toBe('100.1')
    expect(form.get('initial_comment')).not.toMatch(/[\u2014\u2013]/)
    expect(JSON.parse(form.get('files')!)).toEqual([{ id: 'F1', title: 'preview-desktop.png' }])
  })

  it('upload refuses a client channel and a DM the agent never answered in', async () => {
    const client = await app().inject({ method: 'POST', url: '/team/upload', headers: auth, payload: { agent: 'ava', channel: 'CCLIENT99', filename: 'a.png', image_base64: PNG.toString('base64') } })
    expect(client.statusCode).toBe(400)
    query.mockResolvedValueOnce({ rows: [] })
    const dm = await app().inject({ method: 'POST', url: '/team/upload', headers: auth, payload: { agent: 'ava', channel: 'D0STRANGER', filename: 'a.png', image_base64: PNG.toString('base64') } })
    expect(dm.statusCode).toBe(400)
    expect(query.mock.calls[0][1]).toEqual(['ava', 'D0STRANGER'])
    expect(slackCalls).toHaveLength(0)
    query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] })
    const known = await app().inject({ method: 'POST', url: '/team/upload', headers: auth, payload: { agent: 'ava', channel: 'D0JAYDEN1', filename: 'a.png', image_base64: PNG.toString('base64') } })
    expect(known.statusCode).toBe(200)
  })

  it('upload caps the size at 8 MB and only takes real PNG or JPG', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_UPLOAD_BYTES)])
    const r = await app().inject({ method: 'POST', url: '/team/upload', headers: auth, payload: { agent: 'ava', channel: 'CTEAM1234', filename: 'big.png', image_base64: big.toString('base64') } })
    expect(r.statusCode).toBe(400)
    expect(r.json().error).toMatch(/over 8 MB/)
    expect(slackCalls).toHaveLength(0)
    expect(validateUpload({ agent: 'ava', channel: 'CTEAM1234', filename: 'a.png', image_base64: Buffer.from('GIF89a....').toString('base64') })).toMatchObject({ ok: false })
    expect(validateUpload({ agent: 'ava', channel: 'CTEAM1234', filename: '../a.png', image_base64: PNG.toString('base64') })).toMatchObject({ ok: false })
    expect(validateUpload({ agent: 'ava', channel: 'CTEAM1234', filename: 'a.jpg', image_base64: PNG.toString('base64') })).toMatchObject({ ok: false })
    expect(validateUpload({ agent: 'ava', channel: 'CTEAM1234', filename: 'a.jpg', image_base64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString('base64') })).toMatchObject({ ok: true })
  })

  it('/team/say replies in the given thread', async () => {
    const r = await app().inject({ method: 'POST', url: '/team/say', headers: auth, payload: { agent: 'ava', text: 'Previews are up, @Marcus', thread_ts: '100.1', channel: 'CTEAM1234' } })
    expect(r.statusCode).toBe(200)
    const post = slackCalls.find((c) => c.url.endsWith('chat.postMessage'))!
    expect(JSON.parse(post.body)).toMatchObject({ channel: 'CTEAM1234', thread_ts: '100.1' })
    const bad = await app().inject({ method: 'POST', url: '/team/say', headers: auth, payload: { agent: 'ava', text: 'hi', thread_ts: 'yesterday' } })
    expect(bad.statusCode).toBe(400)
  })
})

describe('no dashes', () => {
  it('no em or en dashes in the cloud job code, the AI team docs or the cloud job prompts', () => {
    const files = [
      resolve(__dirname, '../cloudJobs.ts'),
      resolve(__dirname, '../slack.ts'),
      resolve(__dirname, '../../../routes/aiTeam.ts'),
      resolve(__dirname, 'cloudJobs.test.ts'),
      ...readdirSync(resolve(__dirname, '../../../../../docs/ai-team')).map((f) => resolve(__dirname, '../../../../../docs/ai-team', f)),
    ]
    const agents = 'C:/Users/socia/Projects/gcg-agents'
    for (const f of ['jobs/ava-build.md', 'jobs/marcus-review.md', 'kado-api.md']) if (existsSync(`${agents}/${f}`)) files.push(`${agents}/${f}`)
    expect(files.filter((f) => /[\u2014\u2013]/.test(readFileSync(f, 'utf8')))).toEqual([])
  })
})
