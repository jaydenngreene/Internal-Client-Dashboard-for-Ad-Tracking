import { describe, expect, it } from 'vitest'
import { judgeTestAd, lateSaleFyi, TestAdInput } from '../rules/test'
import { ctx, stats } from '../__fixtures__'

// Target CPA $30, ROAS 3.00. Median link CTR 1.00%.
const t = (o: Partial<TestAdInput> & { spend?: number; purchases?: number; revenue?: number; ctr?: number; atc?: number }): TestAdInput => ({
  id: 'ad1',
  name: 'T_26W51_COLD_V1_01_Big_Headline',
  stats: stats({ spend: o.spend ?? 0, purchases: o.purchases ?? 0, revenue: o.revenue ?? 0, impressions: 10000, linkClicks: 10000 * (o.ctr ?? 0.012), addToCarts: o.atc ?? 1 }),
  recent3: null,
  hoursLive: 100,
  launchDate: '2026-12-09',
  watchSince: null,
  medianLinkCtr: 0.01,
  ...o,
})

describe('TEST ads', () => {
  it('pending under 1x target CPA', () => {
    expect(judgeTestAd(t({ spend: 29 }), ctx()).ruleId).toBe('test_pending')
  })
  it('early kill from 1x CPA: no add to cart, link CTR 30%+ under the median, even before 72h', () => {
    const v = judgeTestAd(t({ spend: 30, atc: 0, ctr: 0.007, hoursLive: 10 }), ctx({ ecommerce: true }))
    expect(v.action).toBe('early_kill')
    expect(judgeTestAd(t({ spend: 30, atc: 0, ctr: 0.0071 }), ctx()).ruleId).toBe('test_pending')
  })
  it('0 purchases on 2x CPA is a kill', () => {
    expect(judgeTestAd(t({ spend: 60 }), ctx()).ruleId).toBe('test_no_sales')
  })
  it('ecommerce: no kill before 72 hours', () => {
    const v = judgeTestAd(t({ spend: 60, hoursLive: 71 }), ctx({ ecommerce: true }))
    expect(v.ruleId).toBe('test_wait_72h')
    expect(v.blocked).toBe('kill')
    expect(judgeTestAd(t({ spend: 60, hoursLive: 72 }), ctx({ ecommerce: true })).action).toBe('kill')
  })
  it('CPA 50%+ over is a kill', () => {
    expect(judgeTestAd(t({ spend: 90, purchases: 2 }), ctx()).ruleId).toBe('test_cpa_over')
  })
  it('watch: CPA 20 to 50% over target', () => {
    expect(judgeTestAd(t({ spend: 72, purchases: 2 }), ctx()).ruleId).toBe('test_watch_over')
    expect(judgeTestAd(t({ spend: 89.9, purchases: 2 }), ctx()).ruleId).toBe('test_watch_over')
  })
  it('watch: on target with 1 to 2 purchases', () => {
    expect(judgeTestAd(t({ spend: 60, purchases: 2, revenue: 100 }), ctx()).ruleId).toBe('test_watch_few')
    expect(judgeTestAd(t({ spend: 60, purchases: 2 }), ctx()).action).toBe('watch')
  })
  it('within 20% of target: watch', () => {
    expect(judgeTestAd(t({ spend: 66, purchases: 2 }), ctx()).ruleId).toBe('test_watch_near')
  })
  it('winner: 3+ purchases on target, still hitting it in the last 3 days', () => {
    expect(judgeTestAd(t({ spend: 90, purchases: 3 }), ctx()).ruleId).toBe('test_winner')
    const slipping = t({ spend: 90, purchases: 3, recent3: stats({ spend: 30 }) })
    expect(judgeTestAd(slipping, ctx()).ruleId).toBe('test_watch_slipping')
    expect(judgeTestAd({ ...slipping, watchSince: '2026-12-11' }, ctx()).ruleId).toBe('test_faded')
  })
  it('watched 3 days and still not a winner: kill', () => {
    expect(judgeTestAd(t({ spend: 72, purchases: 2, watchSince: '2026-12-11' }), ctx()).ruleId).toBe('test_watch_expired')
    expect(judgeTestAd(t({ spend: 72, purchases: 2, watchSince: '2026-12-12' }), ctx()).ruleId).toBe('test_watch_over')
  })
  it('late-conversion business types: no kill before their wait', () => {
    const v = judgeTestAd(t({ spend: 60, minDaysBeforeKill: 7, launchDate: '2026-12-10' }), ctx())
    expect(v.ruleId).toBe('test_late_conversions')
  })
  it('same decision number as everything else, the other source beside it', () => {
    const a = t({ spend: 60, stats: stats({ spend: 60, purchases: 0, metaPurchases: 3, metaRevenue: 270, impressions: 10000, linkClicks: 120, addToCarts: 2 }) })
    expect(judgeTestAd(a, ctx({ source: 'kado' })).action).toBe('kill')
    const m = judgeTestAd(a, ctx({ source: 'meta' }))
    expect(m.action).toBe('winner')
    expect(m.otherSource).toBe('kado')
    expect(m.otherNumbers.find((f) => f.key === 'purchasestest')?.value).toBe(0)
  })
  it('volume mode: under 2x CPA after its week is unread, not a loser', () => {
    expect(judgeTestAd(t({ spend: 40, purchases: 0, mode: 'volume', launchDate: '2026-12-07' }), ctx()).ruleId).toBe('test_unread')
  })
})

describe('no automatic turn-back-on', () => {
  it('a late sale makes an FYI with a Turn back on button', () => {
    const v = lateSaleFyi(t({ spend: 90, purchases: 3 }), ctx())
    expect(v?.action).toBe('turn_back_on_fyi')
    expect(v?.options).toEqual(['turn_back_on'])
  })
  it('still a loser: no FYI', () => {
    expect(lateSaleFyi(t({ spend: 90 }), ctx())).toBeNull()
  })
})
