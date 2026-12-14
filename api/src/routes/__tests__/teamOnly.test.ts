import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

// GCG team only (2026-12-14): no path may create or change a Kado login to an
// email outside the allowlist (app_settings.gcg_email_domains).
const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
const ctx = { ownerUserId: 'owner', role: 'owner' as string }
vi.mock('../../lib/access', async (orig) => ({
  ...(await orig<typeof import('../../lib/access')>()),
  getAgencyContext: vi.fn(async () => ctx),
}))
const invite = { id: 'i1', owner_user_id: 'owner', email: 'old@clientbrand.com', first_name: 'A', last_name: 'B', role: 'viewer', all_clients: false, client_ids: [], agency_name: 'GCG' }
vi.mock('../../lib/invites', async (orig) => ({
  ...(await orig<typeof import('../../lib/invites')>()),
  findOpenInvite: vi.fn(async () => invite),
  applyInvite: vi.fn(async () => {}),
}))
vi.mock('../../lib/auth', async (orig) => ({
  ...(await orig<typeof import('../../lib/auth')>()),
  authenticate: async (req: { userId?: string }) => {
    req.userId = 'me'
  },
}))

import { teamRoutes } from '../team'
import { authRoutes } from '../auth'
import { applyInvite } from '../../lib/invites'

const writes = () => query.mock.calls.map((c) => String(c[0])).filter((s) => /INSERT|UPDATE/i.test(s))

function db(extra: (sql: string) => unknown = () => ({ rows: [] })) {
  query.mockImplementation(async (q: unknown) => {
    const sql = String(q)
    if (sql.includes('FROM app_settings')) return { rows: [{ key: 'gcg_email_domains', value: ['partnerwithgcg.com'] }] }
    return extra(sql)
  })
}

describe('team invites', () => {
  const app = Fastify()
  app.decorateRequest('userId', undefined)
  app.addHook('preHandler', async (req) => {
    req.userId = 'owner'
  })
  app.register(teamRoutes)
  beforeEach(() => query.mockReset())

  it('refuses a non-GCG email and writes nothing', async () => {
    db()
    const res = await app.inject({ method: 'POST', url: '/team/invites', payload: { email: 'owner@clientbrand.com', first_name: 'A', last_name: 'B', role: 'viewer' } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/GCG team only/)
    expect(writes()).toEqual([])
  })

  it('allowlist: admins read and save it; bad input is refused', async () => {
    db((sql) => (sql.includes('INSERT INTO app_settings') ? { rows: [], rowCount: 1 } : { rows: [] }))
    expect((await app.inject({ method: 'GET', url: '/team/allowlist' })).json()).toEqual({ domains: ['partnerwithgcg.com'], phones: [] })
    expect((await app.inject({ method: 'PUT', url: '/team/allowlist', payload: { domains: [] } })).statusCode).toBe(400)
    const ok = await app.inject({ method: 'PUT', url: '/team/allowlist', payload: { phones: ['555 123 4567'] } })
    expect(ok.statusCode).toBe(200)
    expect(query.mock.calls.some((c) => String(c[0]).includes('INSERT INTO app_settings') && (c[1] as unknown[])[1] === '["+15551234567"]')).toBe(true)
    ctx.role = 'media_buyer'
    expect((await app.inject({ method: 'PUT', url: '/team/allowlist', payload: { phones: [] } })).statusCode).toBe(403)
    ctx.role = 'owner'
  })
})

describe('auth', () => {
  const app = Fastify()
  app.register(authRoutes)
  beforeEach(() => {
    query.mockReset()
    vi.mocked(applyInvite).mockClear()
  })

  it('accept-invite refuses an invite to a non-GCG email (made before the rule)', async () => {
    db()
    const res = await app.inject({ method: 'POST', url: '/auth/accept-invite', payload: { token: 't', password: 'longenough1' } })
    expect(res.statusCode).toBe(403)
    expect(applyInvite).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  it('profile email change to a non-GCG email is refused', async () => {
    db()
    const res = await app.inject({ method: 'PATCH', url: '/auth/me', headers: { authorization: 'Bearer x' }, payload: { email: 'me@gmail.com' } })
    expect(res.statusCode).toBe(400)
    expect(writes()).toEqual([])
  })
})
