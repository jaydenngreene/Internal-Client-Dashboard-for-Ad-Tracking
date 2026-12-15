import { describe, it, expect } from 'vitest'
import { buildEntities, applyBlend, SpendRow, RevenueRow, EntityPerf, roasOf } from '../performance'
import { breakEvenRoas, ClientTarget } from '../targets'
import { outcomeVerdict } from '../rules'

const spend = (o: Partial<SpendRow>): SpendRow => ({
  platform: 'facebook_ads',
  campaign_id: 'c1',
  campaign_name: 'Prospecting',
  adset_id: 's1',
  adset_name: 'Broad',
  ad_id: 'a1',
  ad_name: 'UGC Hook',
  spend: 100,
  impressions: 10000,
  clicks: 100,
  avg_frequency: null,
  ...o,
})
const rev = (o: Partial<RevenueRow>): RevenueRow => ({
  source: 'facebook',
  utm_campaign: 'Prospecting',
  utm_term: null,
  utm_content: 'UGC Hook',
  revenue: 300,
  sales: 3,
  ...o,
})
const paid = new Set(['facebook'])

describe('buildEntities matching', () => {
  it('splits a same-named ad across ad sets by spend instead of copying revenue to each', () => {
    const built = buildEntities(
      [
        spend({ adset_id: 's1', adset_name: 'Broad', ad_id: 'a1', spend: 300 }),
        spend({ adset_id: 's2', adset_name: 'LAL', ad_id: 'a2', spend: 100 }),
      ],
      [rev({ revenue: 400, sales: 4 })],
      paid
    )
    const a1 = [...built.ads.values()].find((a) => a.adId === 'a1')!
    const a2 = [...built.ads.values()].find((a) => a.adId === 'a2')!
    expect(a1.tracedRevenue).toBeCloseTo(300)
    expect(a2.tracedRevenue).toBeCloseTo(100)
    // Totals never inflate.
    const campaign = [...built.campaigns.values()][0]
    expect(campaign.tracedRevenue).toBeCloseTo(400)
  })

  it('uses utm_term to pin the ad set when present', () => {
    const built = buildEntities(
      [
        spend({ adset_id: 's1', adset_name: 'Broad', ad_id: 'a1', spend: 300 }),
        spend({ adset_id: 's2', adset_name: 'LAL', ad_id: 'a2', spend: 100 }),
      ],
      [rev({ utm_term: 's2', revenue: 400 })],
      paid
    )
    expect([...built.ads.values()].find((a) => a.adId === 'a2')!.tracedRevenue).toBeCloseTo(400)
    expect([...built.ads.values()].find((a) => a.adId === 'a1')!.tracedRevenue).toBe(0)
  })

  it('never credits another platform or campaign with the same ad name', () => {
    const built = buildEntities(
      [spend({}), spend({ platform: 'tiktok_ads', campaign_id: 't1', ad_id: 't-a1' }), spend({ campaign_id: 'c2', campaign_name: 'Retargeting', ad_id: 'a9' })],
      [rev({ revenue: 500 })],
      paid
    )
    const byId = (id: string) => [...built.ads.values()].find((a) => a.adId === id)!
    expect(byId('a1').tracedRevenue).toBeCloseTo(500)
    expect(byId('t-a1').tracedRevenue).toBe(0)
    expect(byId('a9').tracedRevenue).toBe(0)
  })

  it('matches utm_campaign/utm_content holding raw ids', () => {
    const built = buildEntities([spend({})], [rev({ utm_campaign: 'c1', utm_content: 'a1', revenue: 120 })], paid)
    expect([...built.ads.values()][0].tracedRevenue).toBeCloseTo(120)
  })

  it('credits only the campaign when no ad can be identified', () => {
    const built = buildEntities([spend({})], [rev({ utm_content: 'unknown ad', revenue: 80 })], paid)
    expect([...built.campaigns.values()][0].tracedRevenue).toBeCloseTo(80)
    expect([...built.ads.values()][0].tracedRevenue).toBe(0)
  })

  it('blends to store totals with one store-wide factor', () => {
    const built = buildEntities([spend({ spend: 100 })], [rev({ revenue: 200, sales: 2 }), rev({ source: 'google', utm_campaign: 'x', revenue: 999 })], paid)
    const { revenueFactor } = applyBlend(built, 500, 5)
    expect(revenueFactor).toBeCloseTo(2.5) // non-paid source excluded from the denominator
    const ad = [...built.ads.values()][0]
    expect(ad.blendedRevenue).toBeCloseTo(500)
    expect(roasOf(ad)).toBeCloseTo(5)
  })
})

describe('targets', () => {
  it('computes break-even ROAS from margins', () => {
    // 30% COGS + 3% fees + $5 fulfillment on $50 AOV -> margin 0.57 -> 1.754x
    expect(breakEvenRoas(30, 3, 5, 50)).toBeCloseTo(1 / 0.57)
    expect(breakEvenRoas(0, 0, 0, 50)).toBeNull()
    expect(breakEvenRoas(97, 0, 0, 50)).toBeNull() // margin too thin to judge
  })

  // Target resolution (manual, real 30 days, break-even floor) is tested in
  // lib/rulebook/__tests__/target.test.ts.
})

const target: ClientTarget = {
  targetRoas: 2,
  targetCpa: 30,
  source: 'break_even',
  breakEvenRoas: 2,
  breakEvenKnown: true,
  holdRoas: 2,
  aov: 60,
  decisionSource: 'kado',
  label: 'break-even',
}
const entity = (spendAmt: number, revenue: number, sales: number): EntityPerf => ({
  key: 'k',
  level: 'ad',
  platform: 'facebook_ads',
  campaignId: 'c1',
  campaignName: 'C',
  adsetId: 's1',
  adsetName: 'S',
  adId: 'a1',
  adName: 'A',
  spend: spendAmt,
  impressions: 10000,
  clicks: 100,
  avgFrequency: null,
  tracedRevenue: revenue,
  tracedSales: sales,
  blendedRevenue: revenue,
  blendedSales: sales,
})

// shouldPause, budgetVerdict, the 3-day brake, early winners and the keep bar
// moved to the one rulebook (lib/rulebook/__tests__), 2026-12-14.

describe('outcomeVerdict', () => {
  it('classifies beyond a noise threshold', () => {
    expect(outcomeVerdict(100, 200, 500)).toBe('helped')
    expect(outcomeVerdict(100, 20, 500)).toBe('hurt')
    expect(outcomeVerdict(100, 103, 500)).toBe('neutral')
  })
})
