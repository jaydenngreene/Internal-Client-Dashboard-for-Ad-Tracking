import { describe, it, expect, vi } from 'vitest'

// Lead, call, SaaS and info product clients (2026-12-26): the weekly update is
// about leads, cost per lead and booked calls, never orders, AOV, carts or
// new vs returning customers.

vi.mock('../clientDrafts', () => ({ createClientDraft: vi.fn(), sendClientDraftNow: vi.fn() }))
vi.mock('../clientDrafts/store', () => ({ unsentDraft: vi.fn() }))
vi.mock('../slackPost', async (orig) => ({
  ...(await orig<typeof import('../slackPost')>()),
  slackUrls: () => ({ teamUrl: 'slack-channel:C_GCG', clientUrl: 'slack-channel:C_CLIENT' }),
  postSlack: vi.fn(),
  postColored: vi.fn(),
}))
vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string) => {
      if (/FROM client_integrations/.test(sql)) return { rows: [{ config: {} }] }
      if (/FROM clients WHERE id/.test(sql)) return { rows: [{ name: 'New Homes Construction', niche: 'lead_gen' }] }
      if (/FROM ad_costs/.test(sql))
        return { rows: [
          { name: 'Hook A', spend: '200', leads: '10' },
          { name: 'Hook B', spend: '120', leads: '0' },
        ] }
      return { rows: [] }
    }),
  },
}))
const totals = (leads: number, sales = 0) => ({
  revenue: sales * 9000, profit: 0, spend: 400, orders: sales, newCustomers: sales, returningCustomers: 0,
  leads, metaLeads: leads + 2, bookedCalls: 3, calls: 0,
})
vi.mock('../pace', async (orig) => ({
  ...(await orig<typeof import('../pace')>()),
  getPaceReport: vi.fn(async () => ({
    current: { totals: totals(20), perDay: null, projected: null },
    previous: { totals: totals(16) },
    change: {},
    trend: {},
    periods: [{ from: '2026-11-30', totals: totals(12) }, { from: '2026-12-07', totals: totals(14) }, { from: '2026-12-14', totals: totals(16) }, { from: '2026-12-21', totals: totals(20) }],
    daily: [],
    goal: null,
  })),
}))
vi.mock('../storefrontStats', () => ({
  getStorefrontStats: vi.fn(async () => ({ source: 'kado', sessions: 900, conversionRate: null, people: { people: 700, newPeople: 600, returningPeople: 100 }, addToCarts: 0, checkouts: null, abandonRate: null, boughtLaterPct: null })),
}))
vi.mock('../recommendations/performance', async (orig) => ({
  ...(await orig<typeof import('../recommendations/performance')>()),
  todayIn: () => '2026-12-28',
}))

import { buildWeeklyUpdate } from '../slackUpdates'
process.env.DASHBOARD_URL = 'https://kado.example.com'

describe('lead gen weekly update', () => {
  it('client gets leads, cost per lead, booked calls and spend; no store numbers', async () => {
    const u = await buildWeeklyUpdate('c1', '2026-12-28')
    expect(u.client.body).toContain('• Leads: *20*')
    expect(u.client.body).toContain('• Cost per lead: *$20')
    expect(u.client.body).toContain('• Booked calls: *3*')
    expect(u.client.body).toContain('Cost per lead = ad spend ÷ leads')
    for (const store of ['Orders', 'Average order', 'Returning customers', 'New customers', 'Sales:', '_Sales = ', 'Sales closed'])
      expect(u.client.body).not.toContain(store)
  })

  it('team gets the best ads by cost per lead and the ads spending with no leads', async () => {
    const u = await buildWeeklyUpdate('c1', '2026-12-28')
    expect(u.team.body).toContain('Hook A: 10 leads at $20')
    expect(u.team.body).toContain('*Spending with no leads*')
    expect(u.team.body).toContain('Hook B: $120')
    for (const store of ['Orders', 'AOV', 'Cart abandonment', 'ROAS']) expect(u.team.body).not.toContain(store)
    expect(u.clientImages).toHaveLength(1)
    expect(u.clientImages[0].alt).toBe('New Homes Construction: leads for the last 4 weeks')
  })
})
