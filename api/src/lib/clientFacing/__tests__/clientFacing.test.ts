import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const query = vi.fn()
vi.mock('../../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
const verdicts = vi.fn()
vi.mock('../../rulebook/store', () => ({ getVerdicts: (...a: unknown[]) => verdicts(...a) }))
vi.mock('../../rulebook/cards', async (orig) => ({ ...(await orig<typeof import('../../rulebook/cards')>()), verdictRuleLine: () => 'Rule line.', verdictSourceLine: () => 'Source line.' }))

import { renderWeeklySummary, roasVsTarget, winnerLine, buildWeeklySummary } from '../weeklySummary'
import { testingThemes } from '../testingThemes'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { roas } from '../../metrics/roas'
import { makeWindow } from '../../metrics/windows'
import { draftKindOf, evaluateTeamAlerts, winningAdClientText } from '../../../jobs/slackUpdates/run'
import { scheduledReportHtml } from '../../email'
import { publicShareRoutes } from '../../../routes/publicShare'

const mer = { netSales: 12_480, orders: 140, newCustomers: 96, adSpend: 3_900, customCosts: 500, mer: 3.2 }

describe('one client ROAS', () => {
  it('comes from lib/metrics getBlendedMer (no local copy, no click-attributed revenue)', () => {
    const src = (f: string) => readFileSync(join(__dirname, '..', '..', '..', f), 'utf8')
    expect(existsSync(join(__dirname, '..', 'blendedRoas.ts'))).toBe(false)
    for (const f of ['lib/clientFacing/weeklySummary.ts', 'lib/slackUpdates.ts', 'routes/publicShare.ts', 'jobs/scheduledReports/run.ts']) {
      expect(src(f)).toMatch(/import \{ getBlendedMer[^}]*\} from '[./]*(lib\/)?metrics\/roas'/)
      expect(src(f)).not.toMatch(/attributions|attributed_revenue/)
    }
    // The team weekly update keeps its profit lines; the client paths never do.
    for (const f of ['lib/clientFacing/weeklySummary.ts', 'routes/publicShare.ts', 'jobs/scheduledReports/run.ts']) {
      expect(src(f)).not.toMatch(/trueProfit|computeTrueProfit/)
    }
    expect(roas(100, 0)).toBeNull()
    expect(makeWindow('2026-12-07', '2026-12-13').days).toBe(7)
  })
})

describe('team-only sections stay out of client text', () => {
  it('the funnel table is in the team weekly update only; client code never builds profit, fees or funnel', () => {
    const src = (f: string) => readFileSync(join(__dirname, '..', '..', '..', f), 'utf8')
    expect(src('lib/slackUpdates.ts')).toMatch(/funnelWeeklySection\(clientId, today\)/)
    const clientFiles = ['weeklySummary.ts', 'testingThemes.ts', 'revenueBasis.ts', 'clientRoas.ts'].map((f) => `lib/clientFacing/${f}`)
      .concat(['blocks.ts', 'index.ts', 'send.ts', 'store.ts', 'sweep.ts', 'interactions.ts'].map((f) => `lib/clientDrafts/${f}`))
    for (const f of clientFiles) {
      const code = src(f).replace(/^\s*\/\/.*$/gm, '')
      expect(code, f).not.toMatch(/funnel|profit|agency_fee|agencyFee|fee_percent|\broi\b/i)
    }
  })
})

describe('weekly client summary', () => {
  const base = { clientName: 'Acme', from: '2026-12-07', to: '2026-12-13', mer, targetRoas: 3, winners: [], themes: [] }

  it('has spend, sales, ROAS vs target and new customers; nothing about profit or ROI', () => {
    const t = renderWeeklySummary(base)
    expect(t).toContain('Ad spend: *$3,900*')
    expect(t).toContain('Sales: *$12,480*')
    expect(t).toContain('Return on ad spend: *$3.20* in sales for every $1 spent, at or above the $3.00 target')
    expect(t).toContain('New customers: *96*')
    expect(t).not.toMatch(/profit|roi\b|budget/i)
    expect(t).not.toContain('\u2014')
    expect(roasVsTarget(2.5, 3)).toMatch(/below the \$3\.00 target/)
    expect(roasVsTarget(2.5, null)).not.toMatch(/target/)
    expect(roasVsTarget(null, 3)).toMatch(/n\/a/)
  })

  it('winners by angle and format only, at most 2 testing themes', () => {
    const t = renderWeeklySummary({ ...base, winners: [{ angle: 'Bloat relief', format: 'static_testimonial' }], themes: ['Morning routine', 'Gym bag', 'Third'] })
    expect(t).toContain('A static testimonial ad on the "Bloat relief" angle')
    expect(t).toContain("*What we're testing next*")
    expect(t).toContain('Morning routine')
    expect(t).not.toContain('Third')
    expect(winnerLine({ angle: null, format: null })).toBeNull()
  })

  it('reads graduated winners by angle and format, never ad names', async () => {
    query.mockReset()
    query.mockImplementation(async (q: unknown) => {
      const sql = String(q)
      if (sql.includes('FROM clients')) return { rows: [{ name: 'Acme', target_roas: '3' }] }
      if (sql.includes('FROM purchases')) return { rows: [{ sales: '1000', orders: '10', nc: '4', ad_spend: '250', custom: '0' }] }
      if (sql.includes('creative_concepts')) return { rows: [{ angle: 'Gym', format: 'ugc' }] }
      if (sql.includes('to_regclass')) return { rows: [{ present: false }] }
      return { rows: [{ name: 'Busy mornings' }] }
    })
    const r = await buildWeeklySummary('c1', '2026-12-14')
    expect(r.from).toBe('2026-12-07')
    expect(r.to).toBe('2026-12-13')
    expect(r.text).toContain('A ugc ad on the "Gym" angle')
    expect(r.text).toContain('Busy mornings')
    const concepts = query.mock.calls.map((c) => String(c[0])).find((s) => s.includes('creative_concepts'))!
    expect(concepts).toContain('graduated_at IS NOT NULL')
    expect(concepts).not.toContain('concept_id')
  })
})

describe('testing themes', () => {
  beforeEach(() => query.mockReset())

  it("uses Phase 2's creative_plan_items when the table exists", async () => {
    query.mockResolvedValueOnce({ rows: [{ present: true }] }).mockResolvedValueOnce({ rows: [{ name: 'A' }, { name: 'a' }, { name: 'B' }, { name: 'C' }] })
    expect(await testingThemes('c1', '2026-12-14')).toEqual(['A', 'B'])
    expect(String(query.mock.calls[1][0])).toContain('creative_plan_items')
  })

  it('falls back to next week\'s test ad sets when there is no plan table (or no plan)', async () => {
    query.mockResolvedValueOnce({ rows: [{ present: false }] }).mockResolvedValueOnce({ rows: [{ name: 'Gift' }] })
    expect(await testingThemes('c1', '2026-12-14')).toEqual(['Gift'])
    expect(String(query.mock.calls[1][0])).toContain('creative_adsets')
    query.mockReset()
    query.mockResolvedValueOnce({ rows: [{ present: true }] }).mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ name: 'Gift' }] })
    expect(await testingThemes('c1', '2026-12-14')).toEqual(['Gift'])
  })
})

describe('winning ad alert', () => {
  it('maps alerts to client drafts (spend runaway stays team only)', () => {
    expect(draftKindOf('goal_hit')).toBe('goal_hit')
    expect(draftKindOf('record_week')).toBe('record_week')
    expect(draftKindOf('winning_ad:abc')).toBe('winning_ad')
    expect(draftKindOf('spend_runaway')).toBeNull()
  })

  it("uses the rulebook's new_winner verdict; team copy names the ad, client draft is facts only", async () => {
    query.mockResolvedValue({ rows: [] })
    verdicts.mockResolvedValueOnce([
      {
        level: 'ad', newWinner: true, entityId: 'ad1', entityName: 'Hook A', campaignName: 'Prospecting',
        numbers: [{ key: 'spend14day', value: 640 }, { key: 'purchases14day', value: 12.4 }, { key: 'roas14day', value: 3.1 }, { key: 'daysLive', value: 9 }],
      },
      { level: 'ad', newWinner: false, entityId: 'ad2', entityName: 'Old', numbers: [] },
    ])
    const alerts = await evaluateTeamAlerts({ id: 'c1', name: 'Acme', monthly_revenue_goal: null, monthly_budget_target: null }, '2026-12-14')
    expect(alerts).toHaveLength(1)
    expect(alerts[0].kind).toBe('winning_ad:facebook_ads::ad1')
    expect(alerts[0].message).toContain('"Hook A"')
    expect(alerts[0].clientMessage).toBe(winningAdClientText(9, 12.4, 640))
    expect(alerts[0].clientMessage).not.toMatch(/Hook A|budget|roas|3\.1/i)
  })
})

describe('winning ad client text', () => {
  it('facts only: purchases and spend, no budget, no ROAS, whole purchases', () => {
    const t = winningAdClientText(9, 12.4, 640)
    expect(t).toBe('🚀 *A new ad is off to a strong start.* In its first 9 days it has brought in 12 purchases from $640 in ad spend.')
    expect(t).not.toMatch(/budget|roas|\$\d+\.\d+ back|for every/i)
    expect(winningAdClientText(18, 5, 300)).toMatch(/^.*Over the last 14 days it has brought in 5 purchases/)
    expect(winningAdClientText(1, 1, 50)).toContain('first 1 day it has brought in 1 purchase from')
    expect(winningAdClientText(null, 5, 300)).toContain('Over the last 14 days')
  })
})

describe('report email', () => {
  it('has no profit or ROI and uses the one client ROAS', () => {
    const html = scheduledReportHtml({ clientName: 'Acme', from: '2026-12-07', to: '2026-12-13', adSpend: 3900, sales: 12480, roas: 3.2, orders: 140, currency: 'USD', goalLine: null })
    expect(html).not.toMatch(/Profit|ROI|profit/)
    expect(html).toContain('Return on ad spend: $3.20 in sales for every $1 spent')
    expect(html).toContain('Orders: 140')
  })
})

describe('public share link', () => {
  it('returns sales, ad spend, return on ad spend and orders; no profit or roi keys, no attributed revenue', async () => {
    query.mockReset()
    query.mockImplementation(async (q: unknown) => {
      const sql = String(q)
      if (sql.includes('public_share_token')) return { rows: [{ id: 'c1', name: 'Acme', brand_logo_url: null, brand_accent_color: null }] }
      if (sql.includes('AS new_customers')) return { rows: [{ revenue: '1000', orders: '10', new_customers: '4' }] }
      if (sql.includes('FROM ad_costs') && sql.includes('AS spend')) return { rows: [{ spend: '250' }] }
      if (sql.includes('FROM custom_costs')) return { rows: [{ spend: '400' }] }
      return { rows: [] }
    })
    const app = Fastify()
    await app.register(publicShareRoutes)
    const res = await app.inject({ url: '/public/share/tok/overview?from=2026-12-01&to=2026-12-03' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body).not.toHaveProperty('profit')
    expect(body).not.toHaveProperty('roi')
    expect(body).toMatchObject({ revenue: 1000, cost: 250, roas: 4, orders: 10 })
    expect(query.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/attributions|custom_costs WHERE client_id = \$1 AND date BETWEEN \$2 AND \$3\s*\)\s*combined/)
  })
})
