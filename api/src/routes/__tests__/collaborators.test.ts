import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))

import { clientRoutes } from '../clients'

// Collaborator routes as an account lead (2026-12-11). Route policy (lib/access)
// lets account leads in; the handlers stop them granting or touching anyone
// ranked above account lead. The caller's role arrives as req.clientRole.
const C = '11111111-2222-4333-8444-555555555555'

function app(role: string) {
  const a = Fastify()
  a.decorateRequest('userId', undefined)
  a.decorateRequest('clientRole', undefined)
  a.addHook('preHandler', async (req) => {
    req.userId = 'lead'
    req.clientRole = role as never
  })
  a.register(clientRoutes)
  return a
}

/** Answers getClientRole's query with the target's role, everything else with `rest`. */
function targetRole(role: string | null, rest: Record<string, unknown> = { rows: [], rowCount: 1 }) {
  query.mockImplementation(async (q: unknown) => {
    const sql = typeof q === 'string' ? q : JSON.stringify(q ?? '')
    if (sql.includes('AS collab_role')) return { rows: [{ is_owner: role === 'owner', collab_role: role === 'owner' ? null : role, team_role: null }] }
    if (sql.includes('SELECT id FROM users WHERE email')) return { rows: [{ id: 'u2' }] }
    if (sql.startsWith('SELECT owner_user_id FROM clients')) return { rows: [{ owner_user_id: 'owner' }] }
    return rest
  })
}

describe('collaborators as an account lead', () => {
  beforeEach(() => query.mockReset())

  it('adds people up to account lead, not admins', async () => {
    const a = app('account_lead')
    targetRole(null)
    const ok = await a.inject({ method: 'POST', url: `/clients/${C}/collaborators`, payload: { email: 'buyer@partnerwithgcg.com', role: 'media_buyer' } })
    expect(ok.statusCode).toBe(201)
    const admin = await a.inject({ method: 'POST', url: `/clients/${C}/collaborators`, payload: { email: 'buyer@partnerwithgcg.com', role: 'admin' } })
    expect(admin.statusCode).toBe(403)
    expect(admin.json().error).toMatch(/up to account lead/)
  })

  it("can't change or remove an admin, can remove a media buyer", async () => {
    const a = app('account_lead')
    targetRole('admin')
    expect((await a.inject({ method: 'PATCH', url: `/clients/${C}/collaborators/u2`, payload: { role: 'viewer' } })).statusCode).toBe(403)
    expect((await a.inject({ method: 'DELETE', url: `/clients/${C}/collaborators/u2` })).statusCode).toBe(403)
    targetRole('media_buyer')
    expect((await a.inject({ method: 'PATCH', url: `/clients/${C}/collaborators/u2`, payload: { role: 'account_lead' } })).statusCode).toBe(200)
    expect((await a.inject({ method: 'DELETE', url: `/clients/${C}/collaborators/u2` })).statusCode).toBe(204)
  })

  it('admins can still grant admin', async () => {
    const a = app('admin')
    targetRole(null)
    expect((await a.inject({ method: 'POST', url: `/clients/${C}/collaborators`, payload: { email: 'x@partnerwithgcg.com', role: 'admin' } })).statusCode).toBe(201)
  })

  it('refuses anyone who is not on a GCG email domain (2026-12-14)', async () => {
    const a = app('admin')
    targetRole(null)
    const res = await a.inject({ method: 'POST', url: `/clients/${C}/collaborators`, payload: { email: 'owner@clientbrand.com', role: 'viewer', first_name: 'A', last_name: 'B' } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/GCG team only/)
    expect(query.mock.calls.some((c) => String(c[0]).includes('client_collaborators') || String(c[0]).includes('team_invites'))).toBe(false)
  })
})
