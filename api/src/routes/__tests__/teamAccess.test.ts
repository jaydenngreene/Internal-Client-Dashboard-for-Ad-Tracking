import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
const ctx = { ownerUserId: 'owner', role: 'owner' as string }
vi.mock('../../lib/access', async (orig) => ({
  ...(await orig<typeof import('../../lib/access')>()),
  getAgencyContext: vi.fn(async () => ctx),
}))

import { parseAccessIds, teamRoutes } from '../team'

describe('parseAccessIds', () => {
  it('checks the email and Business ID, blank clears, missing leaves alone', () => {
    expect(parseAccessIds({ access_email: ' Lead@Example.com ', meta_business_id: '1234 5678-9012' })).toEqual({
      values: { access_email: 'lead@example.com', meta_business_id: '123456789012' },
    })
    expect(parseAccessIds({ access_email: '', meta_business_id: null })).toEqual({ values: { access_email: null, meta_business_id: null } })
    expect(parseAccessIds({})).toEqual({ values: {} })
    expect(parseAccessIds({ access_email: 'nope' })).toHaveProperty('error')
    expect(parseAccessIds({ meta_business_id: 'abc123' })).toHaveProperty('error')
    expect(parseAccessIds({ meta_business_id: 1234567890 })).toHaveProperty('error')
  })
})

describe('PATCH /team/access/:userId', () => {
  const app = Fastify()
  app.decorateRequest('userId', undefined)
  app.addHook('preHandler', async (req) => {
    req.userId = String(req.headers['x-user'])
  })
  app.register(teamRoutes)
  beforeEach(() => query.mockReset())

  it('only the owner edits, and only his own (clients add only him)', async () => {
    ctx.role = 'admin'
    const own = await app.inject({ method: 'PATCH', url: '/team/access/me1', headers: { 'x-user': 'me1' }, payload: { access_email: 'lead@example.com' } })
    expect(own.statusCode).toBe(403)
    expect(query).not.toHaveBeenCalled()

    ctx.role = 'owner'
    const other = await app.inject({ method: 'PATCH', url: '/team/access/u2', headers: { 'x-user': 'owner' }, payload: { meta_business_id: '9876543210' } })
    expect(other.statusCode).toBe(403)

    query.mockResolvedValueOnce({ rows: [{ access_email: null, meta_business_id: '9876543210' }] })
    const byOwner = await app.inject({ method: 'PATCH', url: '/team/access/owner', headers: { 'x-user': 'owner' }, payload: { meta_business_id: '9876543210' } })
    expect(byOwner.statusCode).toBe(200)
    expect(byOwner.json()).toEqual({ access_email: null, meta_business_id: '9876543210' })
    expect(query.mock.calls[0][1]).toEqual(['owner', '9876543210'])
  })
})
