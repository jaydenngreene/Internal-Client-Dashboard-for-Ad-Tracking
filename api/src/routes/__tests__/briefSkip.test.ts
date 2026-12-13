import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const KEY = 'k'.repeat(40)
const hasSpend = vi.fn()
const build = vi.fn()
const post = vi.fn()
vi.mock('../../db', () => ({ db: { query: vi.fn().mockResolvedValue({ rows: [{ timezone: 'America/New_York' }] }) } }))
vi.mock('../../lib/liveAds', async (orig) => ({ ...(await orig<object>()), hasSpend: (...a: unknown[]) => hasSpend(...a) }))
vi.mock('../../lib/dailyBrief', () => ({ validateBriefInput: () => null,  checkTurnOffs: async () => null, buildDailyBrief: (...a: unknown[]) => build(...a) }))
vi.mock('../../lib/slackUpdates', () => ({ getSlackConfig: async () => ({ teamUrl: 'https://x' }), getCartStats: vi.fn() }))
vi.mock('../../lib/slackPost', async (orig) => ({ ...(await orig<object>()), postColored: (...a: unknown[]) => post(...a) }))
vi.mock('../creativeAgent', () => ({ creativeAgentRoutes: async () => {} }))

import { agentRoutes } from '../agents'

async function send(url: string) {
  const app = Fastify()
  await app.register(agentRoutes)
  return app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${KEY}` }, payload: { date: '2026-12-11' } })
}

beforeEach(() => {
  process.env.AGENT_API_KEY = KEY
  hasSpend.mockReset(); build.mockReset(); post.mockReset()
  build.mockResolvedValue({ title: 't', body: 'b', blocks: [], images: [] })
})

describe('morning brief for a client not running ads', () => {
  it('no spend in the 7 days: nothing posted, no to-dos saved', async () => {
    hasSpend.mockResolvedValue(false)
    const res = await send('/clients/c1/brief')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ posted: false, skipped: 'no_ad_spend' })
    expect(hasSpend).toHaveBeenCalledWith('c1', '2026-12-05', '2026-12-11')
    expect(build).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })
  it('with spend it posts as usual', async () => {
    hasSpend.mockResolvedValue(true)
    expect((await send('/clients/c1/brief')).json()).toMatchObject({ posted: 'team' })
    expect(post).toHaveBeenCalledOnce()
  })
})
