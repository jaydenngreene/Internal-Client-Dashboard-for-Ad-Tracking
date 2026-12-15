import { describe, it, expect } from 'vitest'
import { monthlyPlan, resolveInputs, weeklyPlan } from '../creativeTesting/plan'
import { isValidName, namePart, testAdName, testAdsetName, testCampaignName, weekCode, winnerAdsetName } from '../creativeTesting/naming'
import { checkAgainstLog, checkInsideAdset, closestExisting, ConceptShape, formatAllowed } from '../creativeTesting/uniqueness'
import { judge, median, nextAngleStatus } from '../creativeTesting/decisions'

describe('Step 1: volume from budget and CPA (the spec worked examples)', () => {
  it.each([
    [5400, 30, 90, 20, 4, 5, 42.86],
    [6000, 50, 60, 13, 4, 3, 42.86],
    [3200, 30, 53, 12, 4, 3, 25.71],
    [2400, 40, 30, 6, 2, 3, 34.29],
  ])('$%i at $%i CPA', (budget, cpa, perMonth, capacity, slots, ads, daily) => {
    const p = monthlyPlan(budget, cpa)
    expect(p.adsPerMonth).toBe(perMonth)
    expect(p.weeklyCapacity).toBe(capacity)
    expect(p.weekly).toEqual({ slots, adsPerAdset: ads, total: slots * ads })
    expect(p.adsetDailyBudget).toBe(daily)
    expect(p.tooLow).toBeNull()
  })

  it('flags a budget too low for weekly testing and shows the fix', () => {
    const p = monthlyPlan(1500, 40)
    expect(p.adsPerMonth).toBe(18)
    expect(p.weeklyCapacity).toBe(4)
    expect(p.weekly).toBeNull()
    expect(p.tooLow?.budgetFor2x3Weekly).toBe(2079) // 6 x 4.33 x 2 x 40
  })

  it('allows up to 6 slots above 20 ads a week', () => {
    expect(weeklyPlan(25)).toEqual({ slots: 6, adsPerAdset: 4, total: 24 })
    expect(weeklyPlan(20)).toEqual({ slots: 4, adsPerAdset: 5, total: 20 })
    expect(weeklyPlan(9)).toEqual({ slots: 3, adsPerAdset: 3, total: 9 })
  })

  it('uses actual 30-day CPA when higher, and 25% of the current 3-day spend rate when no test budget', () => {
    const r = resolveInputs({ goalCpa: 30, actualCpa30d: 36.5, hasThirtyDaysOfData: true, testBudget: null, dailySpendRecent: 147 })
    expect(r.targetCpa).toBe(36.5)
    expect(r.testBudget).toBe(1117) // $147/day x 30.4 x 25%
    expect(r.notes).toHaveLength(2)
    // Real 30-day CPA wins even when it's lower than the typed target.
    expect(resolveInputs({ goalCpa: 30, actualCpa30d: 25, hasThirtyDaysOfData: true, testBudget: 4000, dailySpendRecent: 1 }).targetCpa).toBe(25)
    expect(resolveInputs({ goalCpa: 30, actualCpa30d: 90, hasThirtyDaysOfData: false, testBudget: 4000, dailySpendRecent: 1 }).targetCpa).toBe(30)
  })
})

describe('Step 3: naming', () => {
  it('builds the spec names', () => {
    expect(weekCode('2026-12-14')).toBe('26W51')
    expect(weekCode('2027-01-01')).toBe('26W53') // ISO week belongs to 2026
    expect(weekCode('2027-01-04')).toBe('27W01')
    expect(testCampaignName('COLD', 'Oko')).toBe('TEST_COLD_Oko')
    expect(testCampaignName('COLD', 'Nothing But Buckets')).toBe('TEST_COLD_Nothing_But_Buckets')
    expect(testAdsetName({ launchDate: '2026-12-14', audience: 'COLD', slot: 1, angle: 'bloat pain' })).toBe('T_26W51_COLD_A1_Bloat_Pain')
    expect(testAdName({ launchDate: '2026-12-14', audience: 'COLD', slot: 1, n: 3, format: 'comparison', hook: 'question' })).toBe('T_26W51_COLD_A1_03_Comparison_Question')
    expect(winnerAdsetName('COLD', '2026-12-09')).toBe('WIN_COLD_2612_W2')
  })

  it('cleans name parts and rejects symbols', () => {
    expect(namePart('Us vs. them & more')).toBe('Us_Vs_Them_More')
    expect(namePart('HBCU pride')).toBe('HBCU_Pride')
    expect(isValidName('T_26W51_RT_ATC_A1_Guarantee')).toBe(true)
    for (const bad of ['T 26W51', 'T-26W51', 'T_26W51_', 'a&b', 'a.b', 'a__b']) expect(isValidName(bad)).toBe(false)
  })
})

const ad = (o: Partial<ConceptShape> & { conceptId: string }): ConceptShape => ({
  audience: 'COLD', angle: 'School pride', format: 'big_headline', hook: 'bold_claim', presentation: 'hero_cutout', scene: null, offer: 'none', products: ['famu'], ...o,
})

describe('Step 4: uniqueness', () => {
  it('Check 1: ads in one ad set differ on 2+ dimensions, and a color swap never counts', () => {
    const a = ad({ conceptId: 'A' })
    expect(checkInsideAdset([a, ad({ conceptId: 'B', format: 'review', hook: 'customer_quote', products: ['ncat'] })])).toEqual([])
    expect(checkInsideAdset([a, ad({ conceptId: 'C', hook: 'question', products: ['ncat'] })])[0]).toMatch(/differ only on hook/)
    expect(checkInsideAdset([a, ad({ conceptId: 'D', format: 'stat', hook: 'stat' })])[0]).toMatch(/same products/)
  })

  it('Check 2: format + hook can repeat across angles but not within one angle and audience', () => {
    const log = [ad({ conceptId: 'OLD' })]
    expect(checkAgainstLog(ad({ conceptId: 'NEW' }), log)).toMatch(/OLD/)
    expect(checkAgainstLog(ad({ conceptId: 'NEW', angle: 'Gifting' }), log)).toBeNull()
    expect(checkAgainstLog(ad({ conceptId: 'NEW', audience: 'RT_ATC' }), log)).toBeNull()
  })

  it('names the closest existing ad and what differs', () => {
    const log = [ad({ conceptId: 'FAR', format: 'meme', hook: 'pov', presentation: 'lifestyle_scene', scene: 'tailgate' }), ad({ conceptId: 'NEAR', hook: 'question' })]
    expect(closestExisting(ad({ conceptId: 'NEW' }), log)).toEqual({ conceptId: 'NEAR', differs: ['hook'] })
  })

  it('counts a different angle as a difference, and only compares within the audience', () => {
    const log = [ad({ conceptId: 'OLD' })]
    expect(closestExisting(ad({ conceptId: 'NEW', angle: 'Gifting', hook: 'callout' }), log)).toEqual({ conceptId: 'OLD', differs: ['angle', 'hook'] })
    expect(closestExisting(ad({ conceptId: 'NEW', audience: 'RT_ATC' }), log)).toBeNull()
  })

  it('blocks before / after and unapproved comparison in regulated categories', () => {
    expect(formatAllowed('before_after', { regulated: true, comparisonApproved: true })).not.toBeNull()
    expect(formatAllowed('comparison', { regulated: true, comparisonApproved: false })).not.toBeNull()
    expect(formatAllowed('comparison', { regulated: true, comparisonApproved: true })).toBeNull()
    expect(formatAllowed('before_after', { regulated: false, comparisonApproved: false })).toBeNull()
  })
})

describe('Step 6: kill, watch, graduate', () => {
  const bar = { targetCpa: 30, targetRoas: null, medianLinkCtr: 1.5, today: '2026-12-20' }
  const r = (o: Partial<Parameters<typeof judge>[0]>) => ({ spend: 0, purchases: 0, revenue: 0, impressions: 10000, linkClicks: 150, addToCarts: 0, watchSince: null, launchDate: '2026-12-10', ...o })

  it('waits until the spend threshold', () => {
    expect(judge(r({ spend: 20 }), bar).verdict).toBe('pending')
    expect(judge(r({ spend: 45, addToCarts: 1 }), bar).verdict).toBe('pending')
  })
  it('early kills a weak clicker with no add to cart at 1x', () => {
    expect(judge(r({ spend: 31, linkClicks: 100 }), bar).verdict).toBe('early_kill') // 1.0% vs 1.5% median
    expect(judge(r({ spend: 31, linkClicks: 120 }), bar).verdict).toBe('pending') // 1.2%: only 20% below
  })
  it('kills 0 purchases or CPA 50%+ over at 2x', () => {
    expect(judge(r({ spend: 60, addToCarts: 3 }), bar).verdict).toBe('kill')
    expect(judge(r({ spend: 92, purchases: 2 }), bar).verdict).toBe('kill') // $46 CPA
  })
  it('crowns 3+ purchases at or under target CPA', () => {
    expect(judge(r({ spend: 90, purchases: 3 }), bar).verdict).toBe('winner')
    expect(judge(r({ spend: 60, purchases: 2 }), bar).verdict).toBe('watch') // on target, but 2 can be luck
    expect(judge(r({ spend: 60, purchases: 1 }), bar).verdict).toBe('kill') // 1 purchase = $60 CPA, 100% over
    expect(judge(r({ spend: 66, purchases: 2, revenue: 0 }), bar).verdict).toBe('watch') // $33 CPA: close, not a winner
  })
  it('watches borderline ads for 3 days, then decides', () => {
    expect(judge(r({ spend: 70, purchases: 2, linkClicks: 200 }), bar).verdict).toBe('watch') // $35 CPA
    expect(judge(r({ spend: 70, purchases: 2, watchSince: '2026-12-17' }), bar).verdict).toBe('kill')
    expect(judge(r({ spend: 70, purchases: 2, watchSince: '2026-12-18' }), bar).verdict).toBe('watch')
  })
  it('accepts ROAS at or over target instead of CPA', () => {
    expect(judge(r({ spend: 100, purchases: 3, revenue: 300 }), { ...bar, targetRoas: 3 }).verdict).toBe('winner')
  })
  it('a winner must still be hitting it in the last 3 days', () => {
    // Hot start, then 3 days at $40 spent and 0 purchases: Watch, not Winner.
    const fading = r({ spend: 90, purchases: 3, recent: { spend: 40, purchases: 0, revenue: 0 } })
    expect(judge(fading, bar).verdict).toBe('watch')
    expect(judge({ ...fading, watchSince: '2026-12-17' }, bar).verdict).toBe('kill')
    // Still on target lately: Winner.
    expect(judge(r({ spend: 90, purchases: 3, recent: { spend: 40, purchases: 2, revenue: 120 } }), bar).verdict).toBe('winner')
    // Too little recent spend to read: judged on the whole test.
    expect(judge(r({ spend: 90, purchases: 3, recent: { spend: 10, purchases: 0, revenue: 0 } }), bar).verdict).toBe('winner')
  })
  it('median', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([1, 2, 3, 4])).toBe(2.5)
    expect(median([])).toBeNull()
  })
})

describe('Step 2: angle statuses', () => {
  it('a new angle gets 2 weeks', () => {
    expect(nextAngleStatus('testing', [{ winners: 0 }])).toBe('testing')
    expect(nextAngleStatus('testing', [{ winners: 0 }, { winners: 1 }])).toBe('proven')
    expect(nextAngleStatus('testing', [{ winners: 0 }, { winners: 0 }])).toBe('retired')
  })
  it('a proven angle retires after 2 weeks in a row with no winner', () => {
    expect(nextAngleStatus('proven', [{ winners: 2 }, { winners: 0 }])).toBe('proven')
    expect(nextAngleStatus('proven', [{ winners: 2 }, { winners: 0 }, { winners: 0 }])).toBe('retired')
  })
})

import { checkImageSize } from '../creativeTesting/imageChecks'

describe('image checks: the aspect ratio that actually came back', () => {
  it('accepts the real Nano Banana 3 and 2.1 outputs from the FAMU test', () => {
    expect(checkImageSize(1817, 2272, 'feed')).toBeNull()
    expect(checkImageSize(1856, 2304, 'feed')).toBeNull()
    expect(checkImageSize(1080, 1920, 'story')).toBeNull()
  })
  it('rejects a 3:4 image sent as 4:5, and anything too small', () => {
    expect(checkImageSize(1536, 2048, 'feed')).toMatch(/not 4:5/)
    expect(checkImageSize(1080, 1350, 'story')).toMatch(/not 9:16/)
    expect(checkImageSize(800, 1000, 'feed')).toMatch(/minimum/)
  })
})

describe('volume mode: ~2x what the budget can judge, weekly, Meta picks', () => {
  it('NBB default ($1,134, $25.91 CPA): 3 angles x 3 ads weekly, the budget split evenly', () => {
    const p = monthlyPlan(1134, 25.91, 'volume')
    expect(p.mode).toBe('volume')
    expect(p.adsPerMonth).toBe(21)
    expect(p.weekly).toEqual({ slots: 3, adsPerAdset: 3, total: 9 })
    expect(p.adsetDailyBudget).toBeCloseTo(12.43, 2)
    expect(p.tooLow).toBeNull()
  })
  it('BlackB4U and DW defaults: 2 x 3 weekly', () => {
    expect(monthlyPlan(707, 29.42, 'volume').weekly).toEqual({ slots: 2, adsPerAdset: 3, total: 6 })
    const dw = monthlyPlan(485, 19.9, 'volume')
    expect(dw.weekly).toEqual({ slots: 2, adsPerAdset: 3, total: 6 })
    expect(dw.adsetDailyBudget).toBeCloseTo(7.98, 2)
  })
  it('falls back to standard when ad sets would get under $5/day', () => {
    const p = monthlyPlan(200, 30, 'volume')
    expect(p.mode).toBe('standard')
    expect(p.weekly).toBeNull()
  })
  it('standard is unchanged', () => {
    expect(monthlyPlan(1134, 25.91).mode).toBe('standard')
    expect(monthlyPlan(1134, 25.91).weekly).toBeNull()
  })
  const bar = { targetCpa: 30, targetRoas: null, medianLinkCtr: 1, today: '2026-12-21', mode: 'volume' as const }
  const r = { spend: 20, purchases: 0, revenue: 0, impressions: 2000, linkClicks: 20, addToCarts: 1, watchSince: null }
  it('under-spent after its week: unread, not killed', () => {
    expect(judge({ ...r, launchDate: '2026-12-14' }, bar).verdict).toBe('unread')
    expect(judge({ ...r, spend: 45, launchDate: '2026-12-14' }, bar).verdict).toBe('unread')
  })
  it('still inside its week: pending', () => {
    expect(judge({ ...r, launchDate: '2026-12-17' }, bar).verdict).toBe('pending')
  })
  it('standard mode never calls unread', () => {
    expect(judge({ ...r, launchDate: '2026-12-14' }, { ...bar, mode: 'standard' }).verdict).toBe('pending')
  })
  it('enough spend is judged normally', () => {
    expect(judge({ ...r, spend: 65, launchDate: '2026-12-14' }, bar).verdict).toBe('kill')
  })
  it('weeks with no real read do not count for angles', () => {
    expect(nextAngleStatus('testing', [{ winners: 0, read: false }])).toBe('testing')
    expect(nextAngleStatus('testing', [{ winners: 0, read: false }, { winners: 0 }])).toBe('testing')
    expect(nextAngleStatus('testing', [{ winners: 0 }, { winners: 0 }])).toBe('retired')
  })
})

describe('business type rules (lead gen, local service, info)', () => {
  const base = { targetCpa: 30, targetRoas: null, medianLinkCtr: 1.5, today: '2026-12-20' }
  const lead = { ...base, minDaysBeforeKill: 3, words: ['lead', 'leads'] as [string, string] }
  const r = (o: Partial<Parameters<typeof judge>[0]>) => ({ spend: 0, purchases: 0, revenue: 0, impressions: 10000, linkClicks: 150, addToCarts: 0, watchSince: null, ...o })

  it('waits out the lag before any kill, then kills', () => {
    const d = judge(r({ spend: 60, launchDate: '2026-12-18' }), lead)
    expect(d.verdict).toBe('pending')
    expect(d.reason).toContain('Earliest kill 2026-12-21')
    expect(judge(r({ spend: 60, launchDate: '2026-12-16' }), lead).verdict).toBe('kill')
  })
  it('ecommerce: no kill in the first 72 hours (one rulebook), then the kill', () => {
    expect(judge(r({ spend: 60, launchDate: '2026-12-19' }), base).verdict).toBe('pending')
    expect(judge(r({ spend: 60, launchDate: '2026-12-17' }), base).verdict).toBe('kill')
  })
  it('names the real conversion in the reason', () => {
    expect(judge(r({ spend: 60, launchDate: '2026-12-01' }), lead).reason).toContain('0 leads')
  })
  it('cheap leads that never show are not winners', () => {
    const q = { ...lead, qualityRate: 0.4, qualityTag: 'showed' }
    const cheap = r({ spend: 90, purchases: 6, launchDate: '2026-12-01', quality: { leads: 6, good: 0 } })
    expect(judge(cheap, q).verdict).toBe('watch')
    expect(judge({ ...cheap, watchSince: '2026-12-16' }, q).verdict).toBe('kill')
    expect(judge(r({ spend: 90, purchases: 6, launchDate: '2026-12-01', quality: { leads: 6, good: 3 } }), q).verdict).toBe('winner')
    // Too few traced leads to judge quality: volume decides.
    expect(judge(r({ spend: 90, purchases: 6, launchDate: '2026-12-01', quality: { leads: 3, good: 0 } }), q).verdict).toBe('winner')
  })
})

import { testingProfile } from '../creativeTesting/businessType'
describe('testingProfile', () => {
  it('routes by business type', () => {
    expect(testingProfile('ecommerce').conversion).toBe('purchase')
    expect(testingProfile('info_product').conversion).toBe('schedule')
    expect(testingProfile('call').conversion).toBe('lead')
    expect(testingProfile('call').minDaysBeforeKill).toBe(4)
    expect(testingProfile('info_product', 'purchase').conversion).toBe('purchase')
    expect(testingProfile(null).type).toBe('other')
  })
})
