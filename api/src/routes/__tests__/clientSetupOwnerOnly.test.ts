import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const query = vi.fn()
vi.mock('../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../../lib/budgetChanges', () => ({ kadoActor: vi.fn(async () => ({ label: 'Someone' })) }))

import { clientSetupRoutes } from '../clientSetup'
import { SETUP_ITEMS } from '../../lib/clientSetup'

function app(role: string) {
  const a = Fastify()
  a.decorateRequest('userId', undefined)
  a.decorateRequest('clientRole', undefined)
  a.addHook('preHandler', async (req) => {
    req.userId = 'u1'
    req.clientRole = role as never
  })
  a.register(clientSetupRoutes)
  return a
}

describe('gcg-agents rules step is Jayden only', () => {
  beforeEach(() => {
    query.mockReset()
    query.mockResolvedValue({ rows: [], rowCount: 1 })
  })

  it('says so on the item', () => {
    const item = SETUP_ITEMS.find((i) => i.key === 'agent_rules')!
    expect(item.owner).toBe('Jayden only')
    expect(item.ownerOnly).toBe(true)
    expect(item.fix).toBe(
      'Jayden: save the rules file to E:\\Clients\\<client>\\context\\rules.md, then copy it to gcg-agents clients/<client>/rules.md with client.json (Kado client id, #gcg- channel name and id).'
    )
  })

  it('403 for anyone but the owner, even admins', async () => {
    for (const role of ['admin', 'account_lead', 'media_buyer']) {
      const res = await app(role).inject({ method: 'PATCH', url: '/clients/c1/setup/items/agent_rules', payload: { status: 'done' } })
      expect(res.statusCode).toBe(403)
      expect(res.json().error).toMatch(/Jayden only/)
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('the owner can tick it; other items stay open to the team', async () => {
    expect((await app('owner').inject({ method: 'PATCH', url: '/clients/c1/setup/items/agent_rules', payload: { status: 'done' } })).statusCode).toBe(200)
    expect((await app('media_buyer').inject({ method: 'PATCH', url: '/clients/c1/setup/items/brand_assets', payload: { status: 'done' } })).statusCode).toBe(200)
  })
})
