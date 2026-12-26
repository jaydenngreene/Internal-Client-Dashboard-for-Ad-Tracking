import { describe, it, expect, vi, beforeEach } from 'vitest'

// The client's weekly update (2026-12-21, Jayden: "clients get these every
// week, it's their stats"): the Dec 7-13 format, posted straight to the
// client channel, plus the catch-up for this week's update that never went out.

const sendNow = vi.fn(async (..._a: unknown[]) => 'sent' as const)
vi.mock('../clientDrafts', () => ({
  createClientDraft: vi.fn(),
  sendClientDraftNow: (...a: unknown[]) => sendNow(...a),
}))
const unsent = vi.fn(async (..._a: unknown[]) => null as unknown)
vi.mock('../clientDrafts/store', () => ({ unsentDraft: (...a: unknown[]) => unsent(...a) }))

const cfg = { teamUrl: 'slack-channel:C_GCG' as string | null, clientUrl: 'slack-channel:C_CLIENT' as string | null }
const posts: { url: string; text: string; images?: unknown[] }[] = []
const colored: { url: string; title: string }[] = []
vi.mock('../slackPost', async (orig) => ({
  ...(await orig<typeof import('../slackPost')>()),
  slackUrls: () => ({ ...cfg }),
  postSlack: vi.fn(async (url: string, text: string, images?: unknown[]) => void posts.push({ url, text, images })),
  postColored: vi.fn(async (url: string, m: { title: string }) => void colored.push({ url, title: m.title })),
}))

vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string) => {
      if (/FROM client_integrations/.test(sql)) return { rows: [{ config: {} }] }
      if (/FROM clients WHERE id/.test(sql)) return { rows: [{ name: 'BlackB4U', cogs_percent: null, payment_fee_percent: null, fulfillment_cost_flat: null }] }
      return { rows: [] }
    }),
  },
}))

const mers: Record<string, unknown> = {
  '2026-12-14': { netSales: 2854, orders: 21, newCustomers: 18, adSpend: 668, customCosts: 0, mer: 4.27 },
  '2026-12-07': { netSales: 3100, orders: 29, newCustomers: 25, adSpend: 700, customCosts: 0, mer: 4.43 },
}
const merWindows: string[] = []
vi.mock('../metrics/roas', async (orig) => ({
  ...(await orig<typeof import('../metrics/roas')>()),
  getBlendedMer: vi.fn(async (_c: string, w: { from: string }) => {
    merWindows.push(w.from)
    return mers[w.from] ?? { netSales: 0, orders: 0, newCustomers: 0, adSpend: 0, customCosts: 0, mer: null }
  }),
}))

const totals = (revenue: number) => ({ revenue, profit: 100, spend: 668, orders: 21, newCustomers: 18, returningCustomers: 3 })
const paceFrom: string[] = []
vi.mock('../pace', async (orig) => ({
  ...(await orig<typeof import('../pace')>()),
  getPaceReport: vi.fn(async (_c: string, from: string) => {
    paceFrom.push(from)
    return {
      current: { totals: totals(2854), blendedRoas: 4.27, perDay: null, projected: null },
      previous: { totals: totals(3100), blendedRoas: 4.43 },
      change: {},
      trend: { revenue: 0, profit: 0, newCustomers: 0 },
      periods: [
        { from: '2026-11-23', totals: totals(2000) },
        { from: '2026-11-30', totals: totals(2500) },
        { from: '2026-12-07', totals: totals(3100) },
        { from: '2026-12-14', totals: totals(2854) },
      ],
      daily: [],
      goal: null,
    }
  }),
}))

const cart = (people: number) => ({
  source: 'shopify', sessions: 3000, conversionRate: 1, people: { people, newPeople: 1779, returningPeople: 330 },
  addToCarts: 50, checkouts: 30, abandonRate: 40, boughtLaterPct: 0,
})
let visitors = [2109, 2100]
vi.mock('../storefrontStats', () => ({
  getStorefrontStats: vi.fn(async (_c: string, from: string) => cart(visitors[from === '2026-12-14' ? 0 : 1])),
}))
vi.mock('../recommendations/performance', async (orig) => ({
  ...(await orig<typeof import('../recommendations/performance')>()),
  getWindowPerformance: vi.fn(async () => ({ ads: new Map() })),
  todayIn: () => '2026-12-21',
}))
vi.mock('../funnel', () => ({ funnelWeeklySection: vi.fn(async () => null) }))
let netNote = false
vi.mock('../clientFacing/revenueBasis', async (orig) => ({
  ...(await orig<typeof import('../clientFacing/revenueBasis')>()),
  needsNetSalesNote: vi.fn(async () => netNote),
}))

import { buildWeeklyUpdate, catchUpClientWeekly, sendWeeklyUpdate } from '../slackUpdates'

beforeEach(() => {
  process.env.DASHBOARD_URL = 'https://kado.example.com'
  cfg.teamUrl = 'slack-channel:C_GCG'
  cfg.clientUrl = 'slack-channel:C_CLIENT'
  posts.length = 0
  colored.length = 0
  merWindows.length = 0
  paceFrom.length = 0
  visitors = [2109, 2100]
  netNote = false
  sendNow.mockClear().mockResolvedValue('sent')
  unsent.mockReset().mockResolvedValue(null)
})

describe('client weekly update format (as clients got it up to Dec 13)', () => {
  it('sales, orders, customers, average order, spend and return on ad spend, visitors, footnote', async () => {
    const u = await buildWeeklyUpdate('c1', '2026-12-21')
    expect(u.client.title).toBe('*BlackB4U: weekly update, Dec 14 to Dec 20*')
    expect(u.client.body).toBe(
      [
        '• Sales: *$2,854*, down 8% from the week before',
        '• Orders: *21*, down 28% from the week before',
        '• New customers: *18*  ·  Returning customers: *3*',
        '• Average order: $136',
        '• Ad spend: $668  ·  Return on ad spend: *$4.27* in sales for every $1 spent',
        '• People who visited the site: *2,109*, about the same as the week before  ·  New visitors: *1,779*  ·  Returning visitors: *330*',
        '',
        '_Sales = total store sales (refunds excluded). Return on ad spend = total sales ÷ ad spend._',
      ].join('\n')
    )
    expect(merWindows).toEqual(['2026-12-14', '2026-12-07'])
  })

  it('has the 4-week sales chart, and nothing team-only (no profit, no ads)', async () => {
    const u = await buildWeeklyUpdate('c1', '2026-12-21')
    expect(u.clientImages).toHaveLength(1)
    expect(u.clientImages[0].alt).toBe('BlackB4U: sales for the last 4 weeks')
    expect(u.client.body).not.toMatch(/profit|cart|ROAS/i)
  })

  it('no visitors tracked: the visitors line is left out', async () => {
    visitors = [0, 0]
    const u = await buildWeeklyUpdate('c1', '2026-12-21')
    expect(u.client.body).not.toMatch(/visited/)
  })
})

describe('sendWeeklyUpdate', () => {
  it('team report first, then the client update straight to the client channel (once per week key)', async () => {
    const r = await sendWeeklyUpdate('c1')
    expect(r).toEqual({ team: true, client: 'sent' })
    expect(colored[0].title).toMatch(/weekly update, Dec 14 to Dec 20\*  _\(team only\)_/)
    const [clientId, input] = sendNow.mock.calls[0] as [string, { kind: string; dedupeKey: string; text: string; payload: { images: unknown[] } }]
    expect(clientId).toBe('c1')
    expect(input.kind).toBe('weekly_summary')
    expect(input.dedupeKey).toBe('2026-12-14')
    expect(input.text.startsWith('*BlackB4U: weekly update, Dec 14 to Dec 20*\n\n• Sales: *$2,854*')).toBe(true)
    expect(input.payload.images).toHaveLength(1)
    expect(posts.at(-1)!.text).toBe('_Client update for Dec 14 to Dec 20 was posted to the client channel._')
  })

  it('the one-time net sales line sits above the footnote and is recorded', async () => {
    netNote = true
    await sendWeeklyUpdate('c1')
    const input = sendNow.mock.calls[0][1] as { text: string; payload: { notes: string[] } }
    expect(input.text).toMatch(/visitors: \*330\*\n\n_.+_\n\n_Sales = /)
    expect(input.payload.notes).toEqual(['net_sales_basis'])
  })

  it('a test only previews in the team channel and sends nothing', async () => {
    const r = await sendWeeklyUpdate('c1', { test: true })
    expect(r.client).toBe('preview')
    expect(sendNow).not.toHaveBeenCalled()
    expect(posts.every((p) => p.url === 'slack-channel:C_GCG')).toBe(true)
    expect(posts[0].images).toHaveLength(1)
  })
})

describe('catchUpClientWeekly', () => {
  it("sends this week's unsent update, built for last Mon to Sun, on any day of the week", async () => {
    unsent.mockResolvedValue({ id: 'd1', status: 'manual' })
    expect(await catchUpClientWeekly('c1', '2026-12-23')).toBe('sent') // Wednesday
    expect(unsent).toHaveBeenCalledWith('c1', 'weekly_summary', '2026-12-14')
    expect((sendNow.mock.calls[0][1] as { dedupeKey: string }).dedupeKey).toBe('2026-12-14')
    expect(paceFrom[0]).toBe('2026-12-14')
  })

  it('Monday itself looks at the week that just ended', async () => {
    unsent.mockResolvedValue({ id: 'd1', status: 'pending' })
    await catchUpClientWeekly('c1', '2026-12-21')
    expect(unsent).toHaveBeenCalledWith('c1', 'weekly_summary', '2026-12-14')
  })

  it('nothing unsent (already sent, skipped or no update this week): does nothing', async () => {
    expect(await catchUpClientWeekly('c1', '2026-12-21')).toBeNull()
    expect(sendNow).not.toHaveBeenCalled()
  })

  it('no client channel: does nothing', async () => {
    unsent.mockResolvedValue({ id: 'd1', status: 'manual' })
    cfg.clientUrl = null
    expect(await catchUpClientWeekly('c1', '2026-12-21')).toBeNull()
    expect(sendNow).not.toHaveBeenCalled()
  })
})
