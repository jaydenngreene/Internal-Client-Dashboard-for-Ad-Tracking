import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))

import { clientRoutes } from '../clients'
import { RESOLVERS } from '../../lib/ownership'
import { neededFor } from '../../lib/access'

const C = '11111111-2222-4333-8444-555555555555'

function app() {
  const a = Fastify()
  a.decorateRequest('userId', undefined)
  a.addHook('preHandler', async (req) => {
    req.userId = 'u1'
  })
  a.register(clientRoutes)
  return a
}

describe('PATCH /clients/:id/pre-launch', () => {
  beforeEach(() => {
    query.mockReset()
    query.mockImplementation(async (sql: string) =>
      sql.startsWith('UPDATE clients') ? { rows: [{ id: C, pre_launch: true }], rowCount: 1 } : { rows: [], rowCount: 2 }
    )
  })

  it('400s unless pre_launch is a boolean', async () => {
    const res = await app().inject({ method: 'PATCH', url: `/clients/${C}/pre-launch`, payload: { pre_launch: 'yes' } })
    expect(res.statusCode).toBe(400)
    expect(query).not.toHaveBeenCalled()
  })

  it('turning it on saves the flag and dismisses the active tracking signals', async () => {
    const res = await app().inject({ method: 'PATCH', url: `/clients/${C}/pre-launch`, payload: { pre_launch: true } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ pre_launch: true, tracking_signals_dismissed: 2 })
    expect(query.mock.calls[0]).toEqual(['UPDATE clients SET pre_launch = $1 WHERE id = $2 RETURNING *', [true, C]])
    expect(String(query.mock.calls[1][0])).toMatch(/UPDATE tracking_health_signals SET status = 'dismissed'.*status = 'active'/s)
    expect(query.mock.calls[1][1]).toEqual([C])
  })

  it('turning it off touches no signals', async () => {
    const res = await app().inject({ method: 'PATCH', url: `/clients/${C}/pre-launch`, payload: { pre_launch: false } })
    expect(res.statusCode).toBe(200)
    expect(res.json().tracking_signals_dismissed).toBe(0)
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('404s for an unknown client', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 })
    const res = await app().inject({ method: 'PATCH', url: `/clients/${C}/pre-launch`, payload: { pre_launch: true } })
    expect(res.statusCode).toBe(404)
  })

  it('media buyers and up can change it', () => {
    expect(neededFor('PATCH', '/clients/:id/pre-launch')).toBe('media_buyer')
  })
})

// requireOwnership fails closed (500) for a route with no resolver. Every
// route in routes/clients.ts must have one; diagnostic-alerts was missing.
describe('every client route has an ownership resolver', () => {
  it('covers all routes registered by clientRoutes', async () => {
    const a = Fastify()
    const urls: string[] = []
    a.addHook('onRoute', (r) => {
      urls.push(r.url)
    })
    await a.register(clientRoutes)
    await a.ready()
    expect(urls).toContain('/clients/:id/pre-launch')
    expect(urls.filter((u) => RESOLVERS[u] === undefined)).toEqual([])
  })
})
