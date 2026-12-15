import { describe, expect, it } from 'vitest'
import { judgeFatigue } from '../rules/fatigue'
import { judgeStarved } from '../rules/starved'
import { mergeSettings } from '../settings'
import { DW_APPEAL_OVERRIDES } from '../defaults'
import { ctx, entity, stats } from '../__fixtures__'

// 2% CTR before, 1.6% now = down exactly 20%.
const win = (freq: number, ctrNow = 0.016, imprNow = 2000, imprBefore = 2000) => ({
  fresh7: stats({ impressions: imprNow, linkClicks: imprNow * ctrNow, frequency7d: freq }),
  prior7: stats({ impressions: imprBefore, linkClicks: imprBefore * 0.02 }),
})

describe('fatigue (one detector)', () => {
  it('cold: frequency 3+ and link CTR down 20%+ with 2,000+ impressions in each window', () => {
    const v = judgeFatigue(entity({ level: 'ad', windows: win(3) }), ctx())
    expect(v?.ruleId).toBe('fatigue')
    expect(v?.numbers.find((f) => f.key === 'ctrDrop')?.value).toBeCloseTo(0.2)
  })
  it('frequency 2.9 is not fatigue (cold)', () => {
    expect(judgeFatigue(entity({ level: 'ad', windows: win(2.9) }), ctx())).toBeNull()
  })
  it('warm needs 5+', () => {
    expect(judgeFatigue(entity({ level: 'ad', warm: true, windows: win(4.9) }), ctx())).toBeNull()
    expect(judgeFatigue(entity({ level: 'ad', warm: true, windows: win(5) }), ctx())?.ruleId).toBe('fatigue')
  })
  it('CTR down 19% is not fatigue', () => {
    expect(judgeFatigue(entity({ level: 'ad', windows: win(4, 0.0162) }), ctx())).toBeNull()
  })
  it('needs 2,000 impressions in each window', () => {
    expect(judgeFatigue(entity({ level: 'ad', windows: win(4, 0.016, 1999) }), ctx())).toBeNull()
    expect(judgeFatigue(entity({ level: 'ad', windows: win(4, 0.016, 2000, 1999) }), ctx())).toBeNull()
  })
  it("DW Appeal's own bars: 2.5 cold, 3.5 warm", () => {
    const dw = mergeSettings(DW_APPEAL_OVERRIDES)
    expect(judgeFatigue(entity({ level: 'ad', windows: win(2.5) }), ctx({ settings: dw }))?.ruleId).toBe('fatigue')
    expect(judgeFatigue(entity({ level: 'ad', warm: true, windows: win(3.4) }), ctx({ settings: dw }))).toBeNull()
    expect(judgeFatigue(entity({ level: 'ad', warm: true, windows: win(3.5) }), ctx({ settings: dw }))?.ruleId).toBe('fatigue')
  })
  it('SCALE ads are due for a refresh at 21 days (per client 14 to 28)', () => {
    const scale = (first: string) => entity({ level: 'ad', campaignName: 'SCALE_COLD_DWAppeal', firstSpendDate: first })
    expect(judgeFatigue(scale('2026-11-23'), ctx())?.ruleId).toBe('scale_refresh')
    expect(judgeFatigue(scale('2026-11-24'), ctx())).toBeNull()
    expect(judgeFatigue(scale('2026-11-30'), ctx({ settings: { scaleRefreshDays: 14 } }))?.ruleId).toBe('scale_refresh')
    expect(judgeFatigue(entity({ level: 'ad', campaignName: 'Prospecting', firstSpendDate: '2026-10-01' }), ctx())).toBeNull()
  })
})

describe('starved', () => {
  const ad = (spend: number, first = '2026-12-11') => entity({ level: 'ad', firstSpendDate: first, windows: { fresh7: stats({ spend }) } })
  it('live 3+ days, under 10% of the ad set and under 0.5x target CPA', () => {
    const v = judgeStarved(ad(14.99), 200, ctx())
    expect(v?.ruleId).toBe('starved')
  })
  it('at 0.5x target CPA ($15) it is not starved', () => {
    expect(judgeStarved(ad(15), 200, ctx())).toBeNull()
  })
  it('at 10% of the ad set it is not starved', () => {
    expect(judgeStarved(ad(10), 100, ctx())).toBeNull()
    expect(judgeStarved(ad(9.99), 100, ctx())?.ruleId).toBe('starved')
  })
  it('needs 3 days live', () => {
    expect(judgeStarved(ad(1, '2026-12-12'), 200, ctx())).toBeNull()
  })
  it('only ads that are live', () => {
    expect(judgeStarved({ ...ad(1), live: false }, 200, ctx())).toBeNull()
  })
})
