import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

// Resend invite (2026-12-26): a fresh link and email for the same invite.
const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
const ctx = { ownerUserId: 'owner', role: 'owner' as string }
vi.mock('../../lib/access', async (orig) => ({
  ...(await orig<typeof import('../../lib/access')>()),
  getAgencyContext: vi.fn(async () => ctx),
}))
const createInvite = vi.fn(async () => ({ id: 'new', link: 'https://kado/accept-invite?token=t', expiresAt: new Date('2027-01-02T00:00:00Z') }))
vi.mock('../../lib/invites', async (orig) => ({
  ...(await orig<typeof import('../../lib/invites')>()),
  createInvite: (...a: unknown[]) => createInvite(...(a as [])),
}))

import { teamRoutes } from '../team'

const row = { email: 'sam@partnerwithgcg.com', first_name: 'Sam', last_name: 'Lee', role: 'media_buyer', all_clients: false, client_ids: ['c1'] }

function db(opts: { invite?: unknown; member?: boolean } = {}) {
  query.mockImplementation(async (q: unknown) => {
    const sql = String(q)
    if (sql.includes('FROM app_settings')) return { rows: [{ key: 'gcg_email_domains', value: ['partnerwithgcg.com'] }] }
    if (sql.includes('FROM team_invites')) return { rows: opts.invite ? [opts.invite] : [] }
    if (sql.includes('FROM users u WHERE u.email')) return { rows: opts.member ? [{}] : [] }
    return { rows: [] }
  })
}

describe('resend invite', () => {
  const app = Fastify()
  app.decorateRequest('userId', undefined)
  app.addHook('preHandler', async (req) => {
    req.userId = 'me'
  })
  app.register(teamRoutes)
  beforeEach(() => {
    query.mockReset()
    createInvite.mockClear()
    ctx.role = 'owner'
  })

  it('sends a fresh invite with the same name, role and clients', async () => {
    db({ invite: row })
    const res = await app.inject({ method: 'POST', url: '/team/invites/i1/resend' })
    expect(res.statusCode).toBe(201)
    expect(res.json().link).toContain('accept-invite')
    expect(createInvite).toHaveBeenCalledWith(expect.objectContaining({
      ownerUserId: 'owner', invitedBy: 'me', email: row.email, firstName: 'Sam', lastName: 'Lee', role: 'media_buyer', allClients: false, clientIds: ['c1'],
    }))
  })

  it('an accepted or cancelled invite is not found', async () => {
    db()
    const res = await app.inject({ method: 'POST', url: '/team/invites/i1/resend' })
    expect(res.statusCode).toBe(404)
    expect(createInvite).not.toHaveBeenCalled()
  })

  it('someone already on the team is refused', async () => {
    db({ invite: row, member: true })
    expect((await app.inject({ method: 'POST', url: '/team/invites/i1/resend' })).statusCode).toBe(409)
    expect(createInvite).not.toHaveBeenCalled()
  })

  it('only admins can resend', async () => {
    ctx.role = 'media_buyer'
    db({ invite: row })
    const res = await app.inject({ method: 'POST', url: '/team/invites/i1/resend' })
    expect(res.statusCode).toBeGreaterThanOrEqual(403)
    expect(createInvite).not.toHaveBeenCalled()
  })
})
