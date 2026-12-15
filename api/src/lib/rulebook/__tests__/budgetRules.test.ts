import { describe, expect, it } from 'vitest'
import { judgeBudget } from '../rules/budget'
import { ctx, entity, hoursAgo, stats } from '../__fixtures__'

// Ad sets / campaigns. Target CPA $30, daily budget $100.
const over20 = { settled14: stats({ spend: 108, purchases: 3, revenue: 250 }), settled7: stats({ spend: 72, purchases: 2, revenue: 160 }) } // CPA $36 both
const over50 = { settled14: stats({ spend: 135, purchases: 3, revenue: 250 }), settled7: stats({ spend: 90, purchases: 2, revenue: 160 }) } // CPA $45 both
const fine = { settled14: stats({ spend: 300, purchases: 12, revenue: 1200 }), settled7: stats({ spend: 150, purchases: 6, revenue: 600 }) }

describe('cut 20%', () => {
  it('CPA exactly 20% over on 7 and 14 days with 14-day spend of 3x+ CPA', () => {
    const v = judgeBudget(entity({ windows: over20 }), ctx())
    expect(v?.ruleId).toBe('budget_cut')
    expect(v?.action).toBe('cut')
    expect(v?.step).toBe(0.2)
    expect(v?.newDailyBudget).toBe(80)
  })
  it('needs 14-day spend of at least 3x CPA', () => {
    const w = { settled14: stats({ spend: 89, purchases: 2 }), settled7: stats({ spend: 72, purchases: 2 }) }
    expect(judgeBudget(entity({ windows: w }), ctx())).toBeNull()
  })
  it('just under 20% over: nothing', () => {
    const w = { settled14: stats({ spend: 107.7, purchases: 3 }), settled7: stats({ spend: 72, purchases: 2 }) }
    expect(judgeBudget(entity({ windows: w }), ctx())).toBeNull()
  })
  it('needs both windows over', () => {
    const w = { settled14: stats({ spend: 108, purchases: 4 }), settled7: stats({ spend: 72, purchases: 2 }) }
    expect(judgeBudget(entity({ windows: w }), ctx())).toBeNull()
  })
  it('50%+ over still cuts first (a cut always comes before a pause)', () => {
    const v = judgeBudget(entity({ windows: over50 }), ctx())
    expect(v?.ruleId).toBe('budget_cut')
    expect(v?.action).toBe('cut')
  })
  it('the last 3 days never trigger a cut or pause on their own', () => {
    const v = judgeBudget(entity({ windows: { ...fine, fresh3: stats({ spend: 300, purchases: 0 }) } }), ctx())
    expect(v).toBeNull()
  })
})

describe('after a cut', () => {
  const cut = (h: number) => [{ at: hoursAgo(h), before: 100, after: 80 }]
  it('waits while the cut is under 3 days old', () => {
    const v = judgeBudget(entity({ dailyBudget: 80, budgetChanges: cut(71), windows: over50 }), ctx())
    expect(v?.ruleId).toBe('budget_cut_settling')
    expect(v?.action).toBe('wait')
  })
  it('pauses when still 20%+ over 3 days after the cut', () => {
    const v = judgeBudget(entity({ dailyBudget: 80, budgetChanges: cut(72), windows: over20 }), ctx())
    expect(v?.ruleId).toBe('budget_pause')
    expect(v?.action).toBe('pause')
  })
  it('the pause bar is the pauseOverPct setting (20% by default, was 50%)', () => {
    const e = entity({ dailyBudget: 80, budgetChanges: cut(72), windows: over20 })
    expect(judgeBudget(e, ctx({ settings: { pauseOverPct: 0.5 } }))).toBeNull()
    expect(judgeBudget(e, ctx({ settings: { pauseOverPct: 0.2 } }))?.action).toBe('pause')
  })
  it('the hold still protects a pause above break-even', () => {
    // 7-day ROAS 2.5: above break-even (2.0), under target (3.0): held.
    const w = { settled14: stats({ spend: 108, purchases: 3, revenue: 300 }), settled7: stats({ spend: 72, purchases: 2, revenue: 180 }) }
    const v = judgeBudget(entity({ dailyBudget: 80, budgetChanges: cut(72), windows: w }), ctx({ ecommerce: true }))
    expect(v).toMatchObject({ action: 'hold', blocked: 'pause' })
  })
  it('nothing when the cut worked', () => {
    expect(judgeBudget(entity({ dailyBudget: 80, budgetChanges: cut(80), windows: fine }), ctx())).toBeNull()
  })
  it('a cut older than 14 days does not count: cut again first', () => {
    expect(judgeBudget(entity({ budgetChanges: cut(15 * 24), windows: over50 }), ctx())?.action).toBe('cut')
  })
})

describe('roll back a raise that went bad', () => {
  it('rolls back to the budget before the raise', () => {
    const v = judgeBudget(entity({ budgetChanges: [{ at: hoursAgo(96), before: 85, after: 100 }], windows: over20 }), ctx())
    expect(v?.ruleId).toBe('budget_rollback')
    expect(v?.action).toBe('rollback')
    expect(v?.newDailyBudget).toBe(85)
    expect(v?.step).toBeCloseTo(0.15)
  })
  it('never more than 20% in one change', () => {
    const v = judgeBudget(entity({ budgetChanges: [{ at: hoursAgo(96), before: 50, after: 100 }], windows: over20 }), ctx())
    expect(v?.newDailyBudget).toBe(80)
  })
  it('then pauses 3 days later if still over', () => {
    const changes = [{ at: hoursAgo(200), before: 85, after: 100 }, { at: hoursAgo(80), before: 100, after: 85 }]
    expect(judgeBudget(entity({ dailyBudget: 85, budgetChanges: changes, windows: over20 }), ctx())?.action).toBe('pause')
  })
})

describe('cooldown, hold and learning', () => {
  it('72h cooldown after any change stops a cut', () => {
    const v = judgeBudget(entity({ budgetChanges: [{ at: hoursAgo(10), before: 90, after: 100 }], windows: over20 }), ctx())
    expect(v?.action).toBe('cooldown')
    expect(v?.blocked).toBe('rollback')
  })
  it('hold (ecommerce): 7-day ROAS at or above break-even means no cut', () => {
    const w = { settled14: stats({ spend: 108, purchases: 3, revenue: 300 }), settled7: stats({ spend: 72, purchases: 2, revenue: 144 }) } // 7-day ROAS exactly 2.00
    const v = judgeBudget(entity({ windows: w }), ctx({ ecommerce: true }))
    expect(v?.action).toBe('hold')
    expect(v?.blocked).toBe('cut')
    const below = { ...w, settled7: stats({ spend: 72, purchases: 2, revenue: 143 }) }
    expect(judgeBudget(entity({ windows: below }), ctx({ ecommerce: true }))?.action).toBe('cut')
  })
  it('no verdict while Meta shows Learning', () => {
    expect(judgeBudget(entity({ learning: true, windows: over50 }), ctx())?.action).toBe('learning')
  })
  it('no verdict within 3 days of a significant edit', () => {
    expect(judgeBudget(entity({ lastSignificantEdit: '2026-12-12', windows: over50 }), ctx())?.action).toBe('learning')
    expect(judgeBudget(entity({ lastSignificantEdit: '2026-12-11', windows: over50 }), ctx())?.action).toBe('cut')
  })
  it('learning exception: 0 purchases on 3x CPA pauses', () => {
    const v = judgeBudget(entity({ learning: true, windows: { settled7: stats({ spend: 90 }) } }), ctx())
    expect(v?.ruleId).toBe('learning_no_sales')
    expect(v?.action).toBe('pause')
    expect(judgeBudget(entity({ learning: true, windows: { settled7: stats({ spend: 89.99 }) } }), ctx())?.action).toBe('learning')
  })
})
