import { describe, it, expect } from 'vitest'
import { buildEntities, applyBlend, SpendRow, RevenueRow, EntityPerf, roasOf } from '../performance'
import { breakEvenRoas, resolveTarget, ClientTarget, HistoryWindow, pickBaseline, revenueBelowBaseline } from '../targets'
import { shouldPause, budgetVerdict, isKeeper, raisePace, outcomeVerdict, holdForRevenueFloor } from '../rules'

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

  const history: HistoryWindow[] = [
    { days: 30, revenue: 20000, spend: 8000 }, // 2.5x
    { days: 60, revenue: 36000, spend: 16000 }, // 2.25x
  ]
  const base = { manualRoas: null, manualCpa: null, cogsPercent: 30, feePercent: 3, fulfillmentFlat: 0, aov: 60, history, revenueLast14: 8000 }

  it('resolves in priority order', () => {
    expect(resolveTarget({ ...base, manualRoas: 2 }).source).toBe('manual_roas')
    const cpa = resolveTarget({ ...base, manualCpa: 30 })
    expect(cpa.source).toBe('manual_cpa')
    expect(cpa.targetRoas).toBeCloseTo(2)
    expect(resolveTarget(base).source).toBe('historical')
    expect(resolveTarget({ ...base, history: [] }).source).toBe('break_even')
    expect(resolveTarget({ ...base, history: [], cogsPercent: 0, feePercent: 0 }).source).toBe('none')
  })

  it('historical target is the BETTER of the 30 and 60 day windows', () => {
    const t = resolveTarget(base)
    expect(t.targetRoas).toBeCloseTo(2.5)
    expect(t.baselineWindowDays).toBe(30)
    expect(t.baselineMonthlyRevenue).toBeCloseTo(20000)
    expect(pickBaseline([{ days: 30, revenue: 10000, spend: 5000 }, { days: 60, revenue: 30000, spend: 10000 }])?.days).toBe(60)
  })

  it('never targets below break-even', () => {
    // 60% COGS + 3% fees -> break-even 2.70x, above the 2.5x history.
    const t = resolveTarget({ ...base, cogsPercent: 60 })
    expect(t.source).toBe('break_even')
    expect(t.targetRoas).toBeCloseTo(1 / 0.37)
  })

  it('flags revenue pacing below baseline', () => {
    // 8,000 over 14 days = ~17.1k/month pace vs a 20k baseline.
    expect(revenueBelowBaseline(resolveTarget(base))).toBe(true)
    expect(revenueBelowBaseline(resolveTarget({ ...base, revenueLast14: 5000 }))).toBe(true)
    expect(revenueBelowBaseline(resolveTarget({ ...base, revenueLast14: 12000 }))).toBe(false)
  })
})

const target: ClientTarget = {
  targetRoas: 2,
  targetCpa: 30,
  source: 'break_even',
  breakEvenRoas: 2,
  aov: 60,
  baselineWindowDays: 30,
  baselineRoas: 2,
  baselineMonthlyRevenue: 20000,
  revenuePace30d: 21000,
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

describe('shouldPause', () => {
  it('flags an ad below target on both windows with enough spend', () => {
    expect(shouldPause(entity(200, 150, 2.5), entity(100, 60, 1), target, 90)).not.toBeNull()
  })
  it('ignores an ad with too little spend to judge', () => {
    expect(shouldPause(entity(40, 0, 0), entity(30, 0, 0), target, 90)).toBeNull()
  })
  it('ignores an ad that recovered in the last 7 days', () => {
    expect(shouldPause(entity(200, 250, 3), entity(100, 220, 3), target, 90)).toBeNull()
  })
  it('ignores an ad that is above target', () => {
    expect(shouldPause(entity(200, 500, 8), entity(100, 260, 4), target, 90)).toBeNull()
  })
})

describe('budgetVerdict', () => {
  it('scales a winner with stable CPA', () => {
    const v = budgetVerdict(entity(1000, 3200, 20), entity(500, 1500, 10), target, 90)
    expect(v?.action).toBe('increase')
    expect(v?.step).toBe(0.2)
  })
  it('does not scale when recent CPA is drifting up (saturating)', () => {
    expect(budgetVerdict(entity(1000, 3200, 20), entity(500, 1200, 7), target, 90)).toBeNull()
  })
  it('does not scale on too few sales', () => {
    expect(budgetVerdict(entity(100, 400, 2), entity(50, 200, 1), target, 90)).toBeNull()
  })
  it('cuts a loser with enough spend', () => {
    expect(budgetVerdict(entity(500, 400, 5), entity(250, 180, 2), target, 90)?.action).toBe('decrease')
  })
})

describe('3-day brake on raises', () => {
  // Target 2x / $30 CPA. A clear winner: 3.2x over 14 days, 3x over 7.
  const win = (last3?: EntityPerf) => budgetVerdict(entity(1000, 3200, 20), entity(500, 1500, 10), target, 90, last3)
  it('full raise when the last 3 days are on target', () => {
    expect(win(entity(200, 500, 7))).toMatchObject({ action: 'increase', step: 0.2, pace: 'on' })
  })
  it('10% only when they slowed but are at least half of target', () => {
    expect(win(entity(200, 300, 4))).toMatchObject({ action: 'increase', step: 0.1, pace: 'slow' })
    expect(win(entity(200, 200, 3))?.pace).toBe('slow') // exactly half
  })
  it('waits on a winner with no sales in 3 days, and never turns that into a cut or pause', () => {
    const dead = entity(200, 0, 0)
    expect(win(dead)).toBeNull()
    expect(raisePace(dead, target, 90)).toBe('wait')
    expect(shouldPause(entity(1000, 3200, 20), entity(500, 1500, 10), target, 90)).toBeNull()
  })
  it('ignores the 3 days when they have too little spend to judge', () => {
    expect(win(entity(80, 0, 0))).toMatchObject({ step: 0.2, pace: 'unknown' }) // under 3 x $30
    expect(win()).toMatchObject({ step: 0.2, pace: 'unknown' })
  })
  it('does not make a raise out of 3 hot days', () => {
    expect(budgetVerdict(entity(1000, 2100, 20), entity(500, 1050, 10), target, 90, entity(200, 1500, 9))).toBeNull()
  })
})

describe('early winner', () => {
  // Target 2x / $30 CPA. 14 days at 1.9x, last 7 at 2.8x.
  const early = (last3?: EntityPerf, recent = entity(500, 1400, 12)) => budgetVerdict(entity(1000, 1900, 18), recent, target, 90, last3)
  it('a strong 7 days gets 10% even when the 14 days are not there yet', () => {
    expect(early(entity(200, 450, 5))).toMatchObject({ action: 'increase', step: 0.1, early: true })
    expect(early()).toMatchObject({ step: 0.1, early: true, pace: 'unknown' })
  })
  it('waits if the last 3 days are under target at all', () => {
    expect(early(entity(200, 380, 4))).toBeNull()
    expect(early(entity(200, 0, 0))).toBeNull()
  })
  it('needs 5+ sales and 1.2x target over 7 days', () => {
    expect(early(undefined, entity(100, 300, 4))).toBeNull()
    expect(early(undefined, entity(500, 1150, 12))).toBeNull()
  })
  it('a proven winner is not called early', () => {
    expect(budgetVerdict(entity(1000, 3200, 20), entity(500, 1500, 10), target, 90)?.early).toBeUndefined()
  })
})

describe('keep bar (2.50x over 7 days is never paused or cut)', () => {
  // BlackB4U, 2026-12-12: 7.38x target, Howard_Hoodie 3.19x over 14 days and 2.94x over 7.
  const high: ClientTarget = { ...target, targetRoas: 7.38, targetCpa: 16.45, source: 'historical', breakEvenRoas: null }
  it('leaves a 2.94x ad and a 2.98x ad set alone under a 7.38x target', () => {
    expect(shouldPause(entity(434, 1385, 14.1), entity(233, 685, 7), high, 90)).toBeNull()
    expect(budgetVerdict(entity(670, 2452, 20.5), entity(332, 989, 9), high, 90)).toBeNull()
  })
  it('still flags one under the bar', () => {
    expect(shouldPause(entity(434, 1000, 10), entity(233, 560, 5), high, 90)).not.toBeNull()
    expect(budgetVerdict(entity(670, 1500, 12), entity(332, 800, 6), high, 90)?.action).toBe('decrease')
  })
  it('does not protect an ad under break-even', () => {
    expect(isKeeper(2.5, { breakEvenRoas: null })).toBe(true)
    expect(isKeeper(2.6, { breakEvenRoas: 3 })).toBe(false)
    expect(isKeeper(null, { breakEvenRoas: null })).toBe(false)
  })
})

describe('outcomeVerdict', () => {
  it('classifies beyond a noise threshold', () => {
    expect(outcomeVerdict(100, 200, 500)).toBe('helped')
    expect(outcomeVerdict(100, 20, 500)).toBe('hurt')
    expect(outcomeVerdict(100, 103, 500)).toBe('neutral')
  })
})

describe('holdForRevenueFloor', () => {
  const below = { ...target, baselineMonthlyRevenue: 25000, revenuePace30d: 22000, breakEvenRoas: 1.1, targetRoas: 2.78 }
  it('holds cuts on a profitable entity while revenue is below baseline', () => {
    expect(holdForRevenueFloor(1.52, below)).toBe(true)
  })
  it('still allows cutting something below break-even', () => {
    expect(holdForRevenueFloor(1.0, below)).toBe(false)
  })
  it('uses half the target when no margins are set', () => {
    const noMargins = { ...below, breakEvenRoas: null, targetRoas: 8.25 }
    expect(holdForRevenueFloor(5.65, noMargins)).toBe(true)
    expect(holdForRevenueFloor(3.0, noMargins)).toBe(false)
  })
  it('does nothing when revenue is at or above baseline', () => {
    expect(holdForRevenueFloor(1.52, { ...below, revenuePace30d: 26000 })).toBe(false)
  })
})
