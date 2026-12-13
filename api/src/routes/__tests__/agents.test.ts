import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'
import { agentRoutes, validatePost } from '../agents'
import { getSlackConfig } from '../../lib/slackUpdates'
import { postColored, SLACK_COLORS } from '../../lib/slackPost'
import { buildDailyBrief } from '../../lib/dailyBrief'

vi.mock('../../db', () => ({ db: { query: vi.fn().mockResolvedValue({ rows: [] }) } }))
vi.mock('../../lib/slackUpdates', () => ({ getSlackConfig: vi.fn(), getCartStats: vi.fn() }))
vi.mock('../../lib/dailyBrief', async (orig) => ({
  ...(await orig<typeof import('../../lib/dailyBrief')>()),
  buildDailyBrief: vi.fn(),
}))
vi.mock('../../lib/slackPost', async (orig) => ({
  ...(await orig<typeof import('../../lib/slackPost')>()),
  postColored: vi.fn().mockResolvedValue(undefined),
}))

const KEY = 'k'.repeat(40)

async function buildApp() {
  const app = Fastify()
  await app.register(agentRoutes, { prefix: '/api/v1/agents' })
  await app.ready()
  return app
}

const auth = { authorization: `Bearer ${KEY}` }

describe('agent API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.AGENT_API_KEY = KEY
  })
  afterEach(() => {
    delete process.env.AGENT_API_KEY
    delete process.env.SLACK_DEV_WEBHOOK_URL
  })

  it('401s without the key, with a wrong key, and when the key is unset or too short', async () => {
    const app = await buildApp()
    expect((await app.inject({ url: '/api/v1/agents/clients' })).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/v1/agents/clients', headers: { authorization: `Bearer ${'x'.repeat(40)}` } })).statusCode).toBe(401)
    process.env.AGENT_API_KEY = 'short'
    expect((await app.inject({ url: '/api/v1/agents/clients', headers: { authorization: 'Bearer short' } })).statusCode).toBe(401)
    delete process.env.AGENT_API_KEY
    expect((await app.inject({ url: '/api/v1/agents/clients', headers: auth })).statusCode).toBe(401)
  })

  it('lists clients with the right key', async () => {
    const app = await buildApp()
    const res = await app.inject({ url: '/api/v1/agents/clients', headers: auth })
    expect(res.statusCode).toBe(200)
  })

  it('posts to the TEAM webhook only, with the named color', async () => {
    vi.mocked(getSlackConfig).mockResolvedValue({ teamUrl: 'https://team', clientUrl: 'https://client', clientAutoSend: true })
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/clients/c1/post',
      headers: auth,
      payload: { color: 'daily', title: 'Morning brief', body: 'hello' },
    })
    expect(res.statusCode).toBe(200)
    expect(postColored).toHaveBeenCalledWith('https://team', { color: SLACK_COLORS.daily, title: 'Morning brief', body: 'hello' })
    expect(vi.mocked(postColored).mock.calls.some((c) => c[0] === 'https://client')).toBe(false)
  })

  it('409s when the client has no team channel (never falls back to the client channel)', async () => {
    vi.mocked(getSlackConfig).mockResolvedValue({ teamUrl: null, clientUrl: 'https://client', clientAutoSend: true })
    const app = await buildApp()
    const res = await app.inject({ method: 'POST', url: '/api/v1/agents/clients/c1/post', headers: auth, payload: { color: 'daily', body: 'x' } })
    expect(res.statusCode).toBe(409)
    expect(postColored).not.toHaveBeenCalled()
  })

  it('dev post needs SLACK_DEV_WEBHOOK_URL', async () => {
    const app = await buildApp()
    const payload = { color: 'fyi', body: 'PR opened' }
    expect((await app.inject({ method: 'POST', url: '/api/v1/agents/dev/post', headers: auth, payload })).statusCode).toBe(409)
    process.env.SLACK_DEV_WEBHOOK_URL = 'https://dev'
    expect((await app.inject({ method: 'POST', url: '/api/v1/agents/dev/post', headers: auth, payload })).statusCode).toBe(200)
    expect(postColored).toHaveBeenCalledWith('https://dev', { color: SLACK_COLORS.fyi, title: undefined, body: 'PR opened' })
  })

  it('validatePost rejects unknown colors, raw hex, empty bodies and oversized text', () => {
    expect(validatePost({ color: 'purple', body: 'x' }).ok).toBe(false)
    expect(validatePost({ color: '#7DD3FC', body: 'x' }).ok).toBe(false)
    expect(validatePost({ color: 'daily', body: '  ' }).ok).toBe(false)
    expect(validatePost({ color: 'daily', body: 'x', title: 't'.repeat(301) }).ok).toBe(false)
    expect(validatePost({ color: 'daily', body: 'x'.repeat(12001) }).ok).toBe(false)
    expect(validatePost({ color: 'urgent', body: 'x' })).toEqual({ ok: true, color: SLACK_COLORS.urgent, title: '', body: 'x' })
  })

  it('400s on a bad date', async () => {
    const { db } = await import('../../db')
    vi.mocked(db.query).mockResolvedValueOnce({ rows: [{ name: 'A', timezone: null }] } as never)
    const app = await buildApp()
    const res = await app.inject({ url: '/api/v1/agents/clients/c1/daily?date=yesterday', headers: auth })
    expect(res.statusCode).toBe(400)
  })

  it('brief: dryRun renders without posting; a real post goes to the TEAM channel with blocks', async () => {
    const built = { title: 'T', body: 'plain', blocks: [{ type: 'section' }], images: [], leftOut: [], noButton: [] }
    vi.mocked(buildDailyBrief).mockResolvedValue(built)
    vi.mocked(getSlackConfig).mockResolvedValue({ teamUrl: 'https://team', clientUrl: 'https://client', clientAutoSend: true })
    const app = await buildApp()
    const payload = { headline: 'Steady day', todo: [{ who: 'Media buyer', text: 'Review VSU_UGC' }] }
    const dry = await app.inject({ method: 'POST', url: '/api/v1/agents/clients/c1/brief?dryRun=1', headers: auth, payload })
    expect(dry.statusCode).toBe(200)
    expect(dry.json()).toMatchObject({ posted: false, text: 'plain' })
    expect(postColored).not.toHaveBeenCalled()
    const { db } = await import('../../db')
    vi.mocked(db.query).mockResolvedValueOnce({ rows: [{ timezone: null }] } as never).mockResolvedValueOnce({ rows: [{ spent: true }] } as never)
    const res = await app.inject({ method: 'POST', url: '/api/v1/agents/clients/c1/brief', headers: auth, payload })
    expect(res.statusCode).toBe(200)
    expect(postColored).toHaveBeenCalledWith('https://team', expect.objectContaining({ color: SLACK_COLORS.daily, title: 'T', body: 'plain', blocks: built.blocks, openTag: expect.any(String) }))
  })

  it('brief: 400 on bad input, 409 with no team channel', async () => {
    vi.mocked(buildDailyBrief).mockResolvedValue({ title: 'T', body: 'b', blocks: [], images: [], leftOut: [], noButton: [] })
    vi.mocked(getSlackConfig).mockResolvedValue({ teamUrl: null, clientUrl: 'https://client', clientAutoSend: true })
    const app = await buildApp()
    const bad = await app.inject({ method: 'POST', url: '/api/v1/agents/clients/c1/brief', headers: auth, payload: { todo: [{ who: '', text: '' }] } })
    expect(bad.statusCode).toBe(400)
    const none = await app.inject({ method: 'POST', url: '/api/v1/agents/clients/c1/brief', headers: auth, payload: {} })
    expect(none.statusCode).toBe(409)
    expect(postColored).not.toHaveBeenCalled()
  })
})
