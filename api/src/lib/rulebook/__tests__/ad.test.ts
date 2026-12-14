import { describe, expect, it } from 'vitest'
import { judgeAd, isTested } from '../rules/ad'
import { ctx, entity, stats } from '../__fixtures__'

// Target CPA $30 throughout. Settled windows end Dec 12 (today Dec 14 minus 2).
const ad = (w: Parameters<typeof entity>[0] = {}) => entity({ level: 'ad', id: 'a1', name: 'Hoodie_UGC', ...w })

describe('tested', () => {
  it('is spend of at least 2x target CPA', () => {
    expect(isTested(60, 30, { testedCpaMultiple: 2 })).toBe(true)
    expect(isTested(59.99, 30, { testedCpaMultiple: 2 })).toBe(false)
    expect(isTested(100, null, { testedCpaMultiple: 2 })).toBe(false)
  })
})

describe('single ad: 0 purchases after 7 settled days', () => {
  it('turns off at exactly 2x CPA with 0 purchases', () => {
    const v = judgeAd(ad({ windows: { settled7: stats({ spend: 60 }), settled14: stats({ spend: 60 }) } }), ctx())
    expect(v?.ruleId).toBe('ad_no_sales')
    expect(v?.action).toBe('turn_off')
  })
  it('does nothing just under 2x CPA', () => {
    expect(judgeAd(ad({ windows: { settled7: stats({ spend: 59.99 }), settled14: stats({ spend: 59.99 }) } }), ctx())).toBeNull()
  })
  it('needs 7 settled days live: launched Dec 6 counts (Dec 6 to 12), Dec 7 does not', () => {
    const w = { settled7: stats({ spend: 60 }), settled14: stats({ spend: 60 }) }
    expect(judgeAd(ad({ firstSpendDate: '2026-12-06', windows: w }), ctx())?.ruleId).toBe('ad_no_sales')
    // Dec 7: only 6 settled days, so it is a watch instead (tested, infinitely over).
    expect(judgeAd(ad({ firstSpendDate: '2026-12-07', windows: w }), ctx())?.ruleId).toBe('ad_watch')
  })
})

describe('single ad: CPA 50%+ over target on 7 and 14 days', () => {
  const w = { settled14: stats({ spend: 90, purchases: 2, revenue: 100 }), settled7: stats({ spend: 45, purchases: 1, revenue: 50 }) }
  it('turns off at exactly 50% over with 14-day spend of 3x CPA', () => {
    const v = judgeAd(ad({ windows: w }), ctx())
    expect(v?.ruleId).toBe('ad_cpa_over')
    expect(v?.numbers.find((f) => f.key === 'over14')?.value).toBeCloseTo(0.5)
  })
  it('needs 14-day spend of 3x CPA', () => {
    const v = judgeAd(ad({ windows: { settled14: stats({ spend: 89, purchases: 1 }), settled7: stats({ spend: 60, purchases: 1 }) } }), ctx())
    expect(v?.ruleId).toBe('ad_watch')
  })
  it('needs both windows over', () => {
    const v = judgeAd(ad({ windows: { settled14: stats({ spend: 120, purchases: 4 }), settled7: stats({ spend: 60, purchases: 1 }) } }), ctx())
    expect(v?.ruleId).toBe('ad_watch')
  })
  it('just under 50% on 7 days is a watch, not a turn off', () => {
    const v = judgeAd(ad({ windows: { settled14: stats({ spend: 90, purchases: 2 }), settled7: stats({ spend: 89.9, purchases: 2 }) } }), ctx())
    expect(v?.ruleId).toBe('ad_watch')
  })
})

describe('single ad: watch', () => {
  it('7-day CPA exactly 20% over, once tested', () => {
    expect(judgeAd(ad({ windows: { settled7: stats({ spend: 72, purchases: 2 }), settled14: stats({ spend: 72, purchases: 2 }) } }), ctx())?.action).toBe('watch')
  })
  it('just under 20% over: nothing', () => {
    expect(judgeAd(ad({ windows: { settled7: stats({ spend: 71.8, purchases: 2 }), settled14: stats({ spend: 71.8, purchases: 2 }) } }), ctx())).toBeNull()
  })
  it('not tested yet: nothing', () => {
    expect(judgeAd(ad({ windows: { settled7: stats({ spend: 50, purchases: 1 }), settled14: stats({ spend: 50, purchases: 1 }) } }), ctx())).toBeNull()
  })
})

describe('single ad: hold and learning', () => {
  const losing = { settled14: stats({ spend: 90, purchases: 2, revenue: 200 }), settled7: stats({ spend: 45, purchases: 1, revenue: 100 }) }
  it('never turns off while the hold rule applies (ecommerce, 7-day ROAS at break-even)', () => {
    // 7-day ROAS 100/45 = 2.22, break-even 2.0.
    const v = judgeAd(ad({ windows: losing }), ctx({ ecommerce: true }))
    expect(v?.action).toBe('hold')
    expect(v?.blocked).toBe('turn_off')
    expect(v?.options).toEqual(['make_new_versions'])
    expect(v?.recheckOn).toBe('2026-12-21')
  })
  it('hold bar is 2.50 when margins are missing', () => {
    const v = judgeAd(ad({ windows: losing }), ctx({ ecommerce: true, target: { breakEvenRoas: null, breakEvenKnown: false, holdRoas: 2.5 } }))
    expect(v?.action).toBe('turn_off')
  })
  it('no hold outside ecommerce', () => {
    expect(judgeAd(ad({ windows: losing }), ctx({ ecommerce: false }))?.action).toBe('turn_off')
  })
  it('no verdict within 3 days of launch', () => {
    const v = judgeAd(ad({ firstSpendDate: '2026-12-12', windows: losing }), ctx())
    expect(v?.action).toBe('learning')
  })
  it('the learning exception: 0 purchases on 3x CPA', () => {
    const v = judgeAd(ad({ firstSpendDate: '2026-12-12', windows: { settled7: stats({ spend: 90 }) } }), ctx())
    expect(v?.ruleId).toBe('learning_no_sales')
    expect(v?.action).toBe('turn_off')
  })
})

describe('decision source', () => {
  it('decides on Meta numbers when tracking is broken, with Kado shown beside', () => {
    const w = { settled7: stats({ spend: 60, purchases: 0, metaPurchases: 3, metaRevenue: 300 }), settled14: stats({ spend: 60, purchases: 0, metaPurchases: 3, metaRevenue: 300 }) }
    expect(judgeAd(ad({ windows: w }), ctx({ source: 'kado' }))?.ruleId).toBe('ad_no_sales')
    expect(judgeAd(ad({ windows: w }), ctx({ source: 'meta' }))).toBeNull()
    const v = judgeAd(ad({ windows: w }), ctx({ source: 'kado' }))!
    expect(v.source).toBe('kado')
    expect(v.otherSource).toBe('meta')
    expect(v.otherNumbers.find((f) => f.key === 'purchases7day')?.value).toBe(3)
  })
  it('no target CPA: no verdict', () => {
    expect(judgeAd(ad({ windows: { settled7: stats({ spend: 600 }) } }), ctx({ target: { cpa: null } }))).toBeNull()
  })
})
