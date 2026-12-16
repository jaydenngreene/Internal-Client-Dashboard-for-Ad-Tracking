import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))

import { consolidationAdvice, daysInMonth, fitRaise, fundingPlan, headroom, monthlyBudgetRaise, neededForNewAdset } from '../budget'

describe('headroom', () => {
  it('monthly budget minus spend so far and the live run rate for the rest of the month', () => {
    // Dec 14: 18 days left including today. $3,000 spent + $100/day x 18 = $4,800 projected.
    const h = headroom({ monthlyBudget: 6000, spentMtd: 3000, runRateDaily: 100, today: '2026-12-14' })
    expect(h).toMatchObject({ known: true, daysLeft: 18, projectedMonth: 4800, remaining: 1200, pacing: 'under' })
    expect(h.headroomDaily).toBeCloseTo(66.67)
  })
  it('pacing within 5% is on track, over 5% is over', () => {
    expect(headroom({ monthlyBudget: 4800, spentMtd: 3000, runRateDaily: 100, today: '2026-12-14' }).pacing).toBe('on_track')
    expect(headroom({ monthlyBudget: 4500, spentMtd: 3000, runRateDaily: 100, today: '2026-12-14' }).pacing).toBe('over')
  })
  it('no budget set: says so', () => {
    const h = headroom({ monthlyBudget: null, spentMtd: 3000, runRateDaily: 100, today: '2026-12-14' })
    expect(h.known).toBe(false)
    expect(h.message).toBe('No ad budget set in Settings.')
  })
  it('month lengths', () => {
    expect(daysInMonth('2027-02-10')).toBe(28)
    expect(daysInMonth('2026-12-01')).toBe(31)
  })
})

describe('raises against headroom', () => {
  const h = headroom({ monthlyBudget: 6000, spentMtd: 3000, runRateDaily: 100, today: '2026-12-14' }) // $66.67/day room
  it('fits: approve', () => {
    expect(fitRaise(20, h)).toMatchObject({ fits: true, options: ['approve', 'dismiss'] })
  })
  it("doesn't fit: still shows, with Shift / Raise the monthly budget / Dismiss", () => {
    const f = fitRaise(80, h)
    expect(f).toMatchObject({ fits: false, options: ['shift', 'raise_monthly_budget', 'dismiss'] })
    expect(f.shortByDaily).toBeCloseTo(13.33)
  })
  it('no budget: shows with the note', () => {
    expect(fitRaise(20, headroom({ monthlyBudget: null, spentMtd: 0, runRateDaily: 0, today: '2026-12-14' }))).toMatchObject({ fits: null, note: 'No ad budget set in Settings.' })
  })
})

describe('funding a new ad set', () => {
  it('3 ads at $25 CPA need $22/day for 7 days', () => {
    expect(neededForNewAdset(3, 25)).toEqual({ ads: 3, perDay: 22, days: 7, total: 154 })
  })
  it('order: headroom, freed money, shifts (20%, never winners, 72h cooldown), then added budget', () => {
    const p = fundingPlan({
      ads: 3,
      targetCpa: 25,
      headroomDaily: 5,
      freed: [{ id: 'p1', name: 'Paused_Set', daily: 4 }],
      shiftSources: [
        { id: 'w', name: 'Winner_Set', daily: 200, isWinner: true, hoursSinceChange: null },
        { id: 'r', name: 'Recent_Set', daily: 100, isWinner: false, hoursSinceChange: 10 },
        { id: 's', name: 'Steady_Set', daily: 25, isWinner: false, hoursSinceChange: 100 },
      ],
    })
    expect(p.steps).toEqual([
      { kind: 'headroom', amountDaily: 5 },
      { kind: 'freed', id: 'p1', name: 'Paused_Set', amountDaily: 4 },
      { kind: 'shift', id: 's', name: 'Steady_Set', amountDaily: 5, move: 'cut', fromDaily: 25, toDaily: 20, cpa: null, loser: false },
      { kind: 'add_budget', amountDaily: 8 },
    ])
    expect(p.fullyFunded).toBe(false)
    expect(p.canLaunch).toBe(false)
    expect(p.options).toEqual(['raise_monthly_budget', 'fewer_ads', 'longer_test', 'dismiss'])
    expect(p.coveredDaily).toBe(14)
    expect(p.fewerAds).toBeNull() // 2 ads need $15/day, only $14 covered
  })
  it('shifts never count as funded until someone moves the money (2026-12-16)', () => {
    const p = fundingPlan({
      ads: 3, targetCpa: 25, headroomDaily: 0, freed: [],
      shiftSources: [{ id: 'big', name: 'Big_Set', daily: 500, isWinner: false, hoursSinceChange: null }],
    })
    expect(p.fullyFunded).toBe(true) // the plan covers it on paper
    expect(p.fundedNow).toBe(false)
    expect(p.canLaunch).toBe(false)
    const now = fundingPlan({ ads: 3, targetCpa: 25, headroomDaily: 10, freed: [{ id: 'f', name: 'Cut_Today', daily: 12 }], shiftSources: [] })
    expect(now).toMatchObject({ fundedNow: true, canLaunch: true })
  })

  it('losers first, worst CPA vs target first (no sales = worst), then the rest by size; never winners, Learning or cooldown', () => {
    const p = fundingPlan({
      ads: 10, targetCpa: 25, headroomDaily: 0, freed: [],
      shiftSources: [
        { id: 'big', name: 'Big_Ok', daily: 400, isWinner: false, hoursSinceChange: null },
        { id: 'cut1', name: 'Cut_1.5x', daily: 100, isWinner: false, hoursSinceChange: null, loser: { action: 'cut', cutTo: 80 }, cpa: 37.5 },
        { id: 'off', name: 'Off_No_Sales', daily: 10, isWinner: false, hoursSinceChange: null, loser: { action: 'turn_off', cutTo: null }, cpa: null },
        { id: 'pause2x', name: 'Pause_2x', daily: 30, isWinner: false, hoursSinceChange: null, loser: { action: 'pause', cutTo: null }, cpa: 50 },
        { id: 'win', name: 'Winner', daily: 900, isWinner: true, hoursSinceChange: null },
        { id: 'learn', name: 'Learning', daily: 900, isWinner: false, hoursSinceChange: null, learning: true },
        { id: 'cool', name: 'Cooling', daily: 900, isWinner: false, hoursSinceChange: 30, loser: { action: 'pause', cutTo: null }, cpa: 99 },
      ],
    })
    const shifts = p.steps.filter((x) => x.kind === 'shift')
    expect(shifts.map((x) => x.id)).toEqual(['off', 'pause2x', 'cut1', 'big'])
    // Amounts: a turn_off/pause loser gives its whole budget, a cut loser its cut, the rest 20%.
    expect(shifts.map((x) => [x.amountDaily, x.move, x.toDaily])).toEqual([
      [10, 'pause', 0],
      [30, 'pause', 0],
      [20, 'cut', 80],
      [12, 'cut', 388], // 10 ads x 2 x $25 / 7 = $72/day: 72 - 10 - 30 - 20 = 12 left, under its $80 (20%)
    ])
    expect(p.fundedNow).toBe(false)
  })

  it('requiredDaily: the ad set\'s own budget when it is more than the rule minimum', () => {
    const p = fundingPlan({ ads: 3, targetCpa: 25, headroomDaily: 30, freed: [], shiftSources: [], requiredDaily: 40 })
    expect(p.needed.perDay).toBe(22)
    expect(p).toMatchObject({ coveredDaily: 30, gapDaily: 10, fundedNow: false })
  })

  it('fully funded: one Approve plus "Add budget instead"', () => {
    const p = fundingPlan({ ads: 3, targetCpa: 25, headroomDaily: 50, freed: [], shiftSources: [] })
    expect(p).toMatchObject({ fullyFunded: true, canLaunch: true, gapDaily: 0, options: ['approve', 'add_budget_instead'] })
    expect(p.steps).toEqual([{ kind: 'headroom', amountDaily: 22 }])
  })
  it('gap options: fewer ads (at least 2) and a longer test', () => {
    // $15/day covered. 3 ads need $22; 2 ads need $15 (ceil 14.29).
    const p = fundingPlan({ ads: 3, targetCpa: 25, headroomDaily: 15, freed: [], shiftSources: [] })
    expect(p.fewerAds).toBe(2)
    expect(p.longerTestDays).toBe(10) // $150 total / $15 a day
    const none = fundingPlan({ ads: 3, targetCpa: 25, headroomDaily: 10, freed: [], shiftSources: [] })
    expect(none.fewerAds).toBeNull() // even 2 ads need $15
    expect(fundingPlan({ ads: 3, targetCpa: 25, headroomDaily: null, freed: [], shiftSources: [] }).longerTestDays).toBeNull()
  })
})

describe('who can raise the monthly budget', () => {
  it('admins, account leads and the owner', () => {
    for (const r of ['owner', 'admin', 'account_lead'] as const) expect(monthlyBudgetRaise(r).allowed).toBe(true)
  })
  it('media buyers are asked to get an account lead, who is pinged', () => {
    expect(monthlyBudgetRaise('media_buyer')).toMatchObject({ allowed: false, pingAccountLead: true })
    expect(monthlyBudgetRaise('media_buyer').message).toContain('Ask an account lead')
    expect(monthlyBudgetRaise(null)).toMatchObject({ allowed: false, pingAccountLead: false })
  })
})

describe('small budgets', () => {
  it('suggest consolidating under target CPA x 50 / 7 per ad set per day', () => {
    // $30 CPA: $214.29/day per ad set. $300/day funds 1, so 3 ad sets is too many.
    const c = consolidationAdvice(300, 30, 3)
    expect(c).toMatchObject({ suggest: true, maxAdsets: 1, perAdsetDaily: 214.29 })
    expect(consolidationAdvice(450, 30, 2).suggest).toBe(false)
  })
})
