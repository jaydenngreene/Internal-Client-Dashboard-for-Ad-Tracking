import { describe, expect, it } from 'vitest'
import { judgePair } from '../rules/pair'
import { learningState } from '../rules/learning'
import { ctx, entity, hoursAgo, stats } from '../__fixtures__'

// A slips (settled: 14-day ROAS 3.0, 7-day 2.4, CPA up); B climbs (fresh: 3.6 to 4.0, cheaper) on less spend.
const a = entity({
  id: 'a',
  name: 'Broad_A',
  windows: {
    settled14: stats({ spend: 600, purchases: 20, revenue: 1800 }),
    settled7: stats({ spend: 300, purchases: 8, revenue: 720 }),
    fresh7: stats({ spend: 300, purchases: 8, revenue: 720 }),
    fresh14: stats({ spend: 600, purchases: 20, revenue: 1800 }),
  },
})
const b = entity({
  id: 'b',
  name: 'Lookalike_B',
  dailyBudget: 50,
  windows: {
    fresh14: stats({ spend: 300, purchases: 12, revenue: 1080 }),
    fresh7: stats({ spend: 150, purchases: 7, revenue: 600 }),
    fresh3: stats({ spend: 60, purchases: 3, revenue: 240 }),
  },
})

describe('paired shift', () => {
  it('cuts A and raises B, each up to 20%', () => {
    const v = judgePair(a, b, ctx())
    expect(v?.ruleId).toBe('pair_shift')
    expect(v?.action).toBe('shift')
    expect(v?.step).toBe(0.2) // A's 7-day 2.40 is under target
    expect(v?.newDailyBudget).toBe(80)
    expect(v?.pairWith).toMatchObject({ entityId: 'b', step: 0.2, newDailyBudget: 60 })
  })
  it('never takes money from a winner', () => {
    const winner = { ...a, windows: { ...a.windows, fresh7: stats({ spend: 300, purchases: 10, revenue: 900 }), fresh14: stats({ spend: 600, purchases: 20, revenue: 1800 }) } }
    expect(judgePair(winner, b, ctx())).toBeNull()
  })
  it('only inside one campaign', () => {
    expect(judgePair(a, { ...b, campaignId: 'c2' }, ctx())).toBeNull()
  })
  it('respects the 72h cooldown on either side', () => {
    expect(judgePair(a, { ...b, budgetChanges: [{ at: hoursAgo(5), before: 40, after: 50 }] }, ctx())).toBeNull()
  })
  it('not when the hold protects A (ecommerce, 7-day ROAS at break-even)', () => {
    expect(judgePair(a, b, ctx({ ecommerce: true }))).toBeNull()
  })
})

describe('learning', () => {
  it('within 3 days of launch: Dec 12 is learning on Dec 14, Dec 11 is not', () => {
    expect(learningState(entity({ firstSpendDate: '2026-12-12' }), ctx()).why).toBe('launch')
    expect(learningState(entity({ firstSpendDate: '2026-12-11' }), ctx()).learning).toBe(false)
  })
  it('Meta Learning', () => {
    expect(learningState(entity({ learning: true }), ctx()).why).toBe('meta')
  })
  it('0 purchases on exactly 3x CPA is the exception', () => {
    expect(learningState(entity({ learning: true, windows: { settled7: stats({ spend: 90 }) } }), ctx()).noSales).toBe(true)
    expect(learningState(entity({ learning: true, windows: { settled7: stats({ spend: 90, purchases: 1 }) } }), ctx()).noSales).toBe(false)
  })
})
