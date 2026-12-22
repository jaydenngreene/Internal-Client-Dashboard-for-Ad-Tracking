import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Budgets card (2026-12-21). Meta, the database, the change log and the
// exchange rate are all fakes: nothing here reaches Meta, Slack or a database.

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))
vi.mock('../../lib/sop/meta', () => ({ metaFor: vi.fn(), setDailyBudgetCents: vi.fn(async () => undefined) }))
vi.mock('../../lib/creativeTesting/metaBuilder', async (orig) => ({ ...(await orig<typeof import('../../lib/creativeTesting/metaBuilder')>()), metaGraph: vi.fn() }))
vi.mock('../../lib/budgetChanges', () => ({
  recordBudgetChange: vi.fn(async () => 'bc1'),
  kadoActor: vi.fn(async () => ({ label: 'Jordan Buyer', via: 'dashboard' })),
}))
vi.mock('../../lib/currency', () => ({
  getClientCurrency: vi.fn(async () => 'USD'),
  convertToBaseCurrency: vi.fn(async (n: number) => n * 0.5),
}))

import { db } from '../../db'
import { metaFor, setDailyBudgetCents } from '../../lib/sop/meta'
import { metaGraph } from '../../lib/creativeTesting/metaBuilder'
import { recordBudgetChange } from '../../lib/budgetChanges'
import { convertToBaseCurrency } from '../../lib/currency'
import { requireOwnership, RESOLVERS } from '../../lib/ownership'
import { neededFor, permits } from '../../lib/access'
import { newBudgetCents, ownerTiming, parseChange } from '../../lib/manualBudgets'
import { budgetRoutes } from '../budgets'

const CLIENT = '11111111-2222-4333-8444-555555555555'
const USER = '99999999-2222-4333-8444-555555555555'
const HOUR = 3600000

const dbQuery = db.query as unknown as ReturnType<typeof vi.fn>
const graph = metaGraph as unknown as ReturnType<typeof vi.fn>
const metaForFn = metaFor as unknown as ReturnType<typeof vi.fn>
const setBudget = setDailyBudgetCents as unknown as ReturnType<typeof vi.fn>
const record = recordBudgetChange as unknown as ReturnType<typeof vi.fn>

let role: string | null
/** budget_changes rows: object_id, hours ago, who, via. */
let changes: { object_id: string; hoursAgo: number; changed_by: string; via: string }[]
let snapshots: { object_id: string; first_seen_at: Date }[]
/** What Meta holds, by id. */
let meta: Record<string, Record<string, any>>

function fakeDb() {
  dbQuery.mockImplementation(async (sql: string, params: any[] = []) => {
    if (sql.includes('owner_user_id = $2 AS is_owner')) return { rows: params[0] === CLIENT ? [{ is_owner: false, collab_role: role, team_role: null }] : [] }
    if (sql.includes('FROM client_rule_settings')) return { rows: [] }
    if (sql.includes('DISTINCT ON (object_id)')) {
      const latest = new Map<string, (typeof changes)[number]>()
      for (const c of changes) if ((params[1] as string[]).includes(c.object_id) && (!latest.has(c.object_id) || latest.get(c.object_id)!.hoursAgo > c.hoursAgo)) latest.set(c.object_id, c)
      return { rows: [...latest.values()].map((c) => ({ object_id: c.object_id, created_at: new Date(Date.now() - c.hoursAgo * HOUR), changed_by: c.changed_by, via: c.via })) }
    }
    if (sql.includes('FROM budget_changes') && sql.includes("INTERVAL '14 days'")) {
      return {
        rows: changes
          .filter((c) => (params[1] as string[]).includes(c.object_id) && c.hoursAgo < 14 * 24)
          .map((c) => ({ object_id: c.object_id, created_at: new Date(Date.now() - c.hoursAgo * HOUR), before_daily: '50', after_daily: '55' })),
      }
    }
    if (sql.includes('FROM budget_snapshots')) return { rows: snapshots.filter((s) => (params[1] as string[]).includes(s.object_id)) }
    return { rows: [] }
  })
}

function fakeMeta() {
  graph.mockImplementation(async (method: string, path: string, _t: string, params: Record<string, unknown> = {}) => {
    if (method !== 'GET') throw new Error('tests only read from Meta through metaGraph')
    if (path === 'act_123/campaigns') return { data: Object.values(meta).filter((o) => o.kind === 'campaign') }
    if (path === 'act_123/adsets') return { data: Object.values(meta).filter((o) => o.kind === 'adset') }
    const o = meta[path]
    if (!o) throw new Error('Unsupported get request')
    if (params.metadata) return { id: o.id, metadata: { type: o.kind } }
    const out: Record<string, any> = { id: o.id, name: o.name, account_id: o.account_id ?? '123', daily_budget: o.daily_budget, lifetime_budget: o.lifetime_budget }
    if (o.kind === 'adset') {
      const c = meta[o.campaign_id]
      out.campaign = { id: c.id, name: c.name, daily_budget: c.daily_budget, lifetime_budget: c.lifetime_budget }
    }
    return out
  })
}

async function app() {
  const a = Fastify()
  a.decorateRequest('userId', undefined)
  a.addHook('preHandler', async (req) => {
    ;(req as unknown as { userId: string }).userId = USER
  })
  a.addHook('preHandler', requireOwnership)
  await a.register(budgetRoutes)
  return a
}

const post = async (body: Record<string, unknown>) => (await app()).inject({ method: 'POST', url: `/clients/${CLIENT}/budgets/change`, payload: body })

beforeEach(() => {
  vi.clearAllMocks()
  role = 'media_buyer'
  changes = []
  snapshots = []
  meta = {
    '100001': { kind: 'campaign', id: '100001', name: 'CBO Scale', daily_budget: '10000' },
    '100002': { kind: 'campaign', id: '100002', name: 'Prospecting ABO' },
    '100003': { kind: 'campaign', id: '100003', name: 'Promo Lifetime', lifetime_budget: '500000' },
    '200001': { kind: 'adset', id: '200001', name: 'Broad US', campaign_id: '100002', daily_budget: '5000' },
    '200002': { kind: 'adset', id: '200002', name: 'Lookalike', campaign_id: '100002', daily_budget: '3000' },
    '200003': { kind: 'adset', id: '200003', name: 'In CBO', campaign_id: '100001' },
    '200004': { kind: 'adset', id: '200004', name: 'Lifetime set', campaign_id: '100002', lifetime_budget: '90000' },
  }
  metaForFn.mockResolvedValue({ config: {}, token: 'tok', account: 'act_123' })
  fakeDb()
  fakeMeta()
})

describe('newBudgetCents (the button math)', () => {
  it('each button from $50.00', () => {
    expect(newBudgetCents(5000, { mode: 'pct', pct: 10 })).toEqual({ ok: true, cents: 5500 })
    expect(newBudgetCents(5000, { mode: 'pct', pct: 20 })).toEqual({ ok: true, cents: 6000 })
    expect(newBudgetCents(5000, { mode: 'pct', pct: -10 })).toEqual({ ok: true, cents: 4500 })
    expect(newBudgetCents(5000, { mode: 'pct', pct: -20 })).toEqual({ ok: true, cents: 4000 })
  })

  it('rounds to the cent', () => {
    expect(newBudgetCents(3333, { mode: 'pct', pct: 10 })).toEqual({ ok: true, cents: 3666 }) // 3666.3
    expect(newBudgetCents(3335, { mode: 'pct', pct: -10 })).toEqual({ ok: true, cents: 3002 }) // 3001.5
    expect(newBudgetCents(5000, { mode: 'amount', daily: 44.444 })).toEqual({ ok: true, cents: 4444 })
  })

  it("refuses zero, negative, under Meta's $1/day, and no change", () => {
    expect(newBudgetCents(5000, { mode: 'amount', daily: 0 }).ok).toBe(false)
    expect(newBudgetCents(5000, { mode: 'amount', daily: -5 }).ok).toBe(false)
    expect(newBudgetCents(5000, { mode: 'amount', daily: 0.99 })).toMatchObject({ ok: false, message: expect.stringContaining('1.00') })
    expect(newBudgetCents(105, { mode: 'pct', pct: -10 }).ok).toBe(false) // 0.95
    expect(newBudgetCents(5000, { mode: 'amount', daily: 1 })).toEqual({ ok: true, cents: 100 })
    expect(newBudgetCents(5000, { mode: 'amount', daily: 50 }).ok).toBe(false)
  })
})

describe('parseChange', () => {
  it('takes only the four steps and a number', () => {
    expect(parseChange({ objectId: '200001', mode: 'pct', pct: 15 })).toMatch(/10, 20, -10 or -20/)
    expect(parseChange({ objectId: 'abc', mode: 'pct', pct: 10 })).toMatch(/Meta id/)
    expect(parseChange({ objectId: '200001', mode: 'amount', daily: '40' })).toMatch(/number/)
    expect(parseChange({ objectId: '200001', mode: 'pct', pct: -20, override: true })).toMatchObject({ mode: 'pct', pct: -20, override: true })
  })
})

describe('ownerTiming', () => {
  const now = new Date('2026-12-21T20:00:00Z')
  it('days since the last change and the cooldown', () => {
    const t = ownerTiming({ object_id: '1', created_at: new Date(now.getTime() - 36 * HOUR), changed_by: 'Sam', via: 'ads_manager' }, undefined, now)
    expect(t.lastChange).toMatchObject({ by: 'Sam', via: 'ads_manager', daysAgo: 1.5, hoursAgo: 36 })
    expect(t.cooldown.inCooldown).toBe(true)
    expect(t.cooldown.label).toBe('Next change allowed Wed Dec 23, 3:00 AM ET')
    const old = ownerTiming({ object_id: '1', created_at: new Date(now.getTime() - 80 * HOUR), changed_by: 'Sam', via: 'dashboard' }, undefined, now)
    expect(old.cooldown).toEqual({ inCooldown: false, nextAt: null, label: null })
  })
  it('no change on record: since when Kado has been watching', () => {
    const t = ownerTiming(undefined, new Date('2026-12-14T15:00:00Z'), now)
    expect(t.lastChange).toBeNull()
    expect(t.watchingSinceLabel).toBe('Mon Dec 14, 10:00 AM ET')
    expect(ownerTiming(undefined, undefined, now).watchingSince).toBeNull()
  })
})

describe('GET /clients/:id/budgets', () => {
  it('lists CBO campaigns as one budget and ABO ad sets on their own, read only from Meta', async () => {
    changes = [{ object_id: '200001', hoursAgo: 20, changed_by: 'Jordan Buyer', via: 'dashboard' }, { object_id: '200001', hoursAgo: 100, changed_by: 'Old', via: 'slack' }]
    snapshots = [{ object_id: '200002', first_seen_at: new Date('2026-12-14T15:00:00Z') }]
    const res = await (await app()).inject({ method: 'GET', url: `/clients/${CLIENT}/budgets` })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.connected).toBe(true)
    expect(body.rules).toEqual({ cooldownHours: 72, maxChangePct: 0.2 })
    const byName = Object.fromEntries(body.campaigns.map((c: any) => [c.name, c]))
    expect(byName['CBO Scale']).toMatchObject({ cbo: true, adsetCount: 1, adsets: [], owner: { objectId: '100001', level: 'campaign', daily: 100, lifetime: false } })
    expect(byName['Promo Lifetime']).toMatchObject({ cbo: true, owner: { daily: null, lifetime: true } })
    expect(byName['Prospecting ABO'].owner).toBeNull()
    const sets = Object.fromEntries(byName['Prospecting ABO'].adsets.map((a: any) => [a.name, a]))
    expect(sets['Broad US']).toMatchObject({ daily: 50, lastChange: { by: 'Jordan Buyer', via: 'dashboard', daysAgo: 0.8 }, cooldown: { inCooldown: true } })
    expect(sets['Lookalike']).toMatchObject({ daily: 30, lastChange: null, watchingSinceLabel: 'Mon Dec 14, 10:00 AM ET' })
    expect(sets['Lifetime set']).toMatchObject({ daily: null, lifetime: true })
    expect(graph.mock.calls.every(([m]) => m === 'GET')).toBe(true)
  })

  it('says when Meta is not connected', async () => {
    metaForFn.mockResolvedValue(null)
    const res = await (await app()).inject({ method: 'GET', url: `/clients/${CLIENT}/budgets` })
    expect(res.json()).toMatchObject({ connected: false, campaigns: [] })
  })
})

describe('POST /clients/:id/budgets/change', () => {
  it('+10% re-reads the live budget from Meta, changes it, records it via dashboard', async () => {
    // The page thought it was $40; Meta says $50. Without `expected`, the live number wins.
    const res = await post({ objectId: '200001', level: 'adset', mode: 'pct', pct: 10 })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ objectId: '200001', name: 'Broad US', before: 50, after: 55, changedBy: 'Jordan Buyer', notes: [] })
    expect(res.json().atLabel).toMatch(/ ET$/)
    expect(graph).toHaveBeenCalledWith('GET', '200001', 'tok', expect.objectContaining({ fields: expect.stringContaining('daily_budget') }))
    expect(setBudget).toHaveBeenCalledWith(expect.objectContaining({ account: 'act_123' }), '200001', 5500)
    expect(record).toHaveBeenCalledWith(expect.objectContaining({
      clientId: CLIENT, platform: 'facebook_ads', objectId: '200001', objectName: 'Broad US', level: 'adset', beforeDaily: 50, afterDaily: 55,
      by: { label: 'Jordan Buyer', via: 'dashboard' }, note: null,
    }))
  })

  it('each button on a CBO campaign', async () => {
    for (const [pct, after] of [[10, 11000], [20, 12000], [-10, 9000], [-20, 8000]] as const) {
      setBudget.mockClear()
      const res = await post({ objectId: '100001', level: 'campaign', mode: 'pct', pct })
      expect(res.statusCode).toBe(200)
      expect(setBudget).toHaveBeenCalledWith(expect.anything(), '100001', after)
    }
  })

  it('finds the level in Meta when the page leaves it out', async () => {
    const res = await post({ objectId: '100001', mode: 'pct', pct: -10 })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ level: 'campaign', after: 90 })
  })

  it('refuses an ad set in a CBO campaign, and a campaign that is not CBO', async () => {
    let res = await post({ objectId: '200003', level: 'adset', mode: 'pct', pct: 10 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'cbo', error: expect.stringContaining('CBO Scale') })
    res = await post({ objectId: '100002', level: 'campaign', mode: 'pct', pct: 10 })
    expect(res.statusCode).toBe(409)
    expect(res.json().reason).toBe('not_cbo')
    expect(setBudget).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
  })

  it('refuses lifetime budgets and objects from another ad account', async () => {
    expect((await post({ objectId: '200004', level: 'adset', mode: 'pct', pct: 10 })).json().reason).toBe('lifetime')
    expect((await post({ objectId: '100003', level: 'campaign', mode: 'pct', pct: 10 })).json().reason).toBe('lifetime')
    meta['200001'].account_id = '999'
    expect((await post({ objectId: '200001', level: 'adset', mode: 'pct', pct: 10 })).statusCode).toBe(404)
    expect(setBudget).not.toHaveBeenCalled()
  })

  it('refuses under $1/day and zero', async () => {
    let res = await post({ objectId: '200001', level: 'adset', mode: 'amount', daily: 0.5 })
    expect(res.statusCode).toBe(400)
    res = await post({ objectId: '200001', level: 'adset', mode: 'amount', daily: 0 })
    expect(res.statusCode).toBe(400)
    expect(setBudget).not.toHaveBeenCalled()
  })

  it('stops when the budget changed since the page loaded', async () => {
    const res = await post({ objectId: '200001', level: 'adset', mode: 'pct', pct: 10, expected: 40 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'stale', currentDaily: 50 })
    expect(setBudget).not.toHaveBeenCalled()
  })

  it('inside the cooldown: 409 with the label, nothing changed', async () => {
    changes = [{ object_id: '200001', hoursAgo: 24, changed_by: 'Sam', via: 'ads_manager' }]
    const res = await post({ objectId: '200001', level: 'adset', mode: 'pct', pct: 10 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'cooldown', reasons: ['cooldown'], label: expect.stringMatching(/^Next change allowed .* ET$/), before: 50, after: 55 })
    expect(res.json().error).toMatch(/Nothing was changed\.$/)
    expect(setBudget).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
  })

  it('"Change anyway" inside the cooldown changes it and notes it in the change log', async () => {
    changes = [{ object_id: '200001', hoursAgo: 24, changed_by: 'Sam', via: 'ads_manager' }]
    const res = await post({ objectId: '200001', level: 'adset', mode: 'pct', pct: -10, override: true })
    expect(res.statusCode).toBe(200)
    expect(res.json().notes).toEqual(['Changed inside the cooldown'])
    expect(setBudget).toHaveBeenCalledWith(expect.anything(), '200001', 4500)
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ note: 'Changed inside the cooldown', by: { label: 'Jordan Buyer', via: 'dashboard' } }))
  })

  it('a custom amount over 20% needs "Change anyway"; then both rules are noted', async () => {
    let res = await post({ objectId: '200001', level: 'adset', mode: 'amount', daily: 75 })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ reason: 'too_big', reasons: ['too_big'], error: expect.stringContaining('50%') })
    expect(setBudget).not.toHaveBeenCalled()

    changes = [{ object_id: '200001', hoursAgo: 10, changed_by: 'Sam', via: 'slack' }]
    res = await post({ objectId: '200001', level: 'adset', mode: 'amount', daily: 75 })
    expect(res.json().reasons).toEqual(['cooldown', 'too_big'])
    res = await post({ objectId: '200001', level: 'adset', mode: 'amount', daily: 75, override: true })
    expect(res.statusCode).toBe(200)
    expect(setBudget).toHaveBeenCalledWith(expect.anything(), '200001', 7500)
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ note: 'Changed inside the cooldown. Bigger than the 20% step', beforeDaily: 50, afterDaily: 75 }))
  })

  it('a custom amount within 20% goes straight through', async () => {
    const res = await post({ objectId: '200001', level: 'adset', mode: 'amount', daily: 58.5 })
    expect(res.statusCode).toBe(200)
    expect(setBudget).toHaveBeenCalledWith(expect.anything(), '200001', 5850)
  })

  it('writes to Meta in the account currency and records in the base currency', async () => {
    metaForFn.mockResolvedValue({ config: { currency: 'CAD' }, token: 'tok', account: 'act_123' })
    const res = await post({ objectId: '200001', level: 'adset', mode: 'pct', pct: 20 })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ currency: 'CAD', before: 50, after: 60 })
    expect(setBudget).toHaveBeenCalledWith(expect.anything(), '200001', 6000)
    expect(convertToBaseCurrency).toHaveBeenCalledWith(50, 'CAD', 'USD')
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ beforeDaily: 25, afterDaily: 30 }))
  })

  it('bad bodies are 400s', async () => {
    expect((await post({ objectId: '200001', mode: 'pct', pct: 30 })).statusCode).toBe(400)
    expect((await post({ objectId: '200001', mode: 'what' })).statusCode).toBe(400)
  })
})

describe('access', () => {
  it('viewers and creative strategists get 403 and nothing changes', async () => {
    for (const r of ['viewer', 'creative_strategist']) {
      role = r
      const res = await post({ objectId: '200001', level: 'adset', mode: 'pct', pct: 10 })
      expect(res.statusCode).toBe(403)
    }
    expect(setBudget).not.toHaveBeenCalled()
    expect(graph).not.toHaveBeenCalled()
  })

  it('viewers can still see the list', async () => {
    role = 'viewer'
    expect((await (await app()).inject({ method: 'GET', url: `/clients/${CLIENT}/budgets` })).statusCode).toBe(200)
  })

  it('people not on the client get nothing', async () => {
    role = null
    expect((await post({ objectId: '200001', level: 'adset', mode: 'pct', pct: 10 })).statusCode).toBeGreaterThanOrEqual(403)
    expect(setBudget).not.toHaveBeenCalled()
  })

  it('both routes are registered for ownership and the change is media buyer and up', () => {
    expect(RESOLVERS['/clients/:id/budgets']).toBe('client')
    expect(RESOLVERS['/clients/:id/budgets/change']).toBe('client')
    const need = neededFor('POST', '/clients/:id/budgets/change')
    expect(need).toBe('media_buyer')
    expect(permits('media_buyer', need)).toBe(true)
    expect(permits('account_lead', need)).toBe(true)
    expect(permits('creative_strategist', need)).toBe(false)
    expect(permits('viewer', need)).toBe(false)
  })
})
