import { describe, expect, it } from 'vitest'
import { isEarlyWinner, isNewWinningAd, isScaleCandidate, isWinner, judgeRaise, judgeWinner } from '../rules/winner'
import { ctx, entity, hoursAgo, stats } from '../__fixtures__'

// Target ROAS 3.00, CPA $30. Winner windows run through ET yesterday.
const w = (r14: number, p14: number, r7: number, p7: number, extra: Record<string, unknown> = {}) => ({
  fresh14: stats({ spend: 600, purchases: p14, revenue: 600 * r14 }),
  fresh7: stats({ spend: 300, purchases: p7, revenue: 300 * r7 }),
  ...extra,
})

describe('winner', () => {
  it('ROAS at or above target on 14 and 7 days with 5+ purchases in 14', () => {
    expect(isWinner(entity({ windows: w(3, 5, 3, 3) }), ctx())).toBe(true)
  })
  it('4 purchases in 14 days is not a winner', () => {
    expect(isWinner(entity({ windows: w(3, 4, 3, 3) }), ctx())).toBe(false)
  })
  it('7-day ROAS just under target is not a winner', () => {
    expect(isWinner(entity({ windows: w(3, 5, 2.99, 3) }), ctx())).toBe(false)
  })
  it('uses the decision source: Meta numbers when tracking is broken', () => {
    const e = entity({ windows: { fresh14: stats({ spend: 600, purchases: 1, revenue: 300, metaPurchases: 8, metaRevenue: 2000 }), fresh7: stats({ spend: 300, purchases: 1, revenue: 100, metaPurchases: 4, metaRevenue: 1000 }) } })
    expect(isWinner(e, ctx())).toBe(false)
    expect(isWinner(e, ctx({ source: 'meta' }))).toBe(true)
  })
})

describe('new winning ad', () => {
  const ad = (first: string) => entity({ level: 'ad', firstSpendDate: first, windows: w(3, 5, 3, 3) })
  it('a winner live 21 days or less', () => {
    expect(isNewWinningAd(ad('2026-11-23'), ctx())).toBe(true)
    expect(judgeWinner(ad('2026-11-23'), ctx())?.ruleId).toBe('new_winner')
  })
  it('22 days live is a winner, not a new one', () => {
    expect(isNewWinningAd(ad('2026-11-22'), ctx())).toBe(false)
    expect(judgeWinner(ad('2026-11-22'), ctx())?.ruleId).toBe('winner')
  })
})

describe('scale candidate and raises', () => {
  const scale = (fresh3: ReturnType<typeof stats>) => entity({ windows: w(3.6, 20, 3.3, 10, { fresh3 }) })
  it('needs 14-day ROAS 1.2x and 7-day 1.1x target', () => {
    expect(isScaleCandidate(entity({ windows: w(3.6, 20, 3.3, 10) }), ctx())).toBe(true)
    expect(isScaleCandidate(entity({ windows: w(3.59, 20, 3.3, 10) }), ctx())).toBe(false)
    expect(isScaleCandidate(entity({ windows: w(3.6, 20, 3.29, 10) }), ctx())).toBe(false)
  })
  it('7-day CPA no more than 15% worse than 14-day', () => {
    const ok = { fresh14: stats({ spend: 600, purchases: 20, revenue: 2160 }), fresh7: stats({ spend: 345, purchases: 10, revenue: 1138.5 }) }
    expect(isScaleCandidate(entity({ windows: ok }), ctx())).toBe(true)
    const drift = { ...ok, fresh7: stats({ spend: 346, purchases: 10, revenue: 1141.8 }) }
    expect(isScaleCandidate(entity({ windows: drift }), ctx())).toBe(false)
  })
  it('last 3 days on target: raise 20%', () => {
    const v = judgeRaise(scale(stats({ spend: 90, purchases: 3, revenue: 270 })), ctx())
    expect(v?.ruleId).toBe('scale_raise_on_target')
    expect(v?.step).toBe(0.2)
    expect(v?.newDailyBudget).toBe(120)
  })
  it('last 3 days at least half of target: raise 10%', () => {
    const v = judgeRaise(scale(stats({ spend: 90, purchases: 1, revenue: 135 })), ctx())
    expect(v?.ruleId).toBe('scale_raise_slow')
    expect(v?.step).toBe(0.1)
  })
  it('under half after 3x CPA of spend: wait', () => {
    const v = judgeRaise(scale(stats({ spend: 90, purchases: 1, revenue: 134 })), ctx())
    expect(v?.ruleId).toBe('scale_wait')
    expect(v?.action).toBe('wait')
  })
  it('under half on less than 3x CPA: too thin to read, raise 10%', () => {
    const v = judgeRaise(scale(stats({ spend: 89, purchases: 0, revenue: 0 })), ctx())
    expect(v?.ruleId).toBe('scale_raise_thin')
    expect(v?.step).toBe(0.1)
  })
  it('max 20% per change', () => {
    expect(judgeRaise(scale(stats({ spend: 90, purchases: 3, revenue: 270 })), ctx({ settings: { maxChangePct: 0.15 } }))?.step).toBe(0.15)
  })
  it('72h cooldown', () => {
    const e = entity({ budgetChanges: [{ at: hoursAgo(71), before: 80, after: 100 }], windows: w(3.6, 20, 3.3, 10, { fresh3: stats({ spend: 90, purchases: 3, revenue: 270 }) }) })
    const v = judgeRaise(e, ctx())
    expect(v?.action).toBe('cooldown')
    expect(v?.blocked).toBe('raise')
    const later = { ...e, budgetChanges: [{ at: hoursAgo(72), before: 80, after: 100 }] }
    expect(judgeRaise(later, ctx())?.action).toBe('raise')
  })
  it('no raise while learning', () => {
    expect(judgeRaise(entity({ learning: true, windows: w(3.6, 20, 3.3, 10) }), ctx())).toBeNull()
  })
})

describe('early winner', () => {
  it('7-day ROAS 1.2x target with 5+ purchases in 7: raise 10%', () => {
    const e = entity({ windows: w(2.5, 8, 3.6, 5) })
    expect(isEarlyWinner(e, ctx())).toBe(true)
    const v = judgeRaise(e, ctx())
    expect(v?.ruleId).toBe('early_winner')
    expect(v?.step).toBe(0.1)
    expect(v?.early).toBe(true)
  })
  it('4 purchases in 7 days is not enough', () => {
    expect(judgeRaise(entity({ windows: w(2.5, 8, 3.6, 4) }), ctx())).toBeNull()
  })
})
