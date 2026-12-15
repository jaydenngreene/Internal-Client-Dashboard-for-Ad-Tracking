import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const query = vi.fn()
vi.mock('../../db', () => ({
  db: { query: (...a: unknown[]) => query(...a) },
  assertDbTimezone: async () => ({ dbTimezone: 'America/New_York', ok: true }),
}))
vi.mock('../creativeAgent', () => ({ creativeAgentRoutes: async () => {} }))

import { agentRoutes } from '../agents'
import { trackingMutedSql } from '../../lib/prelaunch'

const KEY = 'k'.repeat(40)
const auth = { authorization: `Bearer ${KEY}` }

async function get(url: string) {
  const app = Fastify()
  await app.register(agentRoutes)
  return app.inject({ url, headers: auth })
}

// The health-check agent skips tracking problems for muted pre-launch clients
// (gcg-agents jobs/health-check.md), so both lists carry the two fields.
describe('agent API pre-launch fields', () => {
  beforeEach(() => {
    process.env.AGENT_API_KEY = KEY
    query.mockReset()
  })

  it('/clients returns pre_launch and tracking_muted', async () => {
    query.mockResolvedValue({ rows: [{ id: 'c1', name: 'oko', timezone: null, pre_launch: true, tracking_muted: true, has_team_channel: true, page_names: null, page_id: null }] })
    const res = await get('/clients')
    expect(res.statusCode).toBe(200)
    expect(res.json()[0]).toMatchObject({ id: 'c1', pre_launch: true, tracking_muted: true })
    const sql = String(query.mock.calls[0][0])
    expect(sql).toContain('c.pre_launch')
    expect(sql).toContain(`${trackingMutedSql('c')} AS tracking_muted`)
  })

  it('/health returns pre_launch and tracking_muted per client', async () => {
    query.mockImplementation(async (sql: string) =>
      sql.includes('FROM clients c') ? { rows: [{ id: 'c1', name: 'oko', pre_launch: true, tracking_muted: false }] } : { rows: [] }
    )
    const res = await get('/health')
    expect(res.statusCode).toBe(200)
    expect(res.json().clients[0]).toMatchObject({ pre_launch: true, tracking_muted: false })
    // fix/data-time: DB time zone and the net-sales guard are on agent health too.
    expect(res.json()).toMatchObject({ dbTimezone: 'America/New_York', dbTimezoneOk: true, revenueBasisRequested: 'total_price', revenueBasisEffective: 'total_price' })
    expect(res.json()).toHaveProperty('revenueBasisUncovered')
    const sql = String(query.mock.calls.find((c) => String(c[0]).includes('FROM clients c'))![0])
    expect(sql).toContain(`${trackingMutedSql('c')} AS tracking_muted`)
  })
})
