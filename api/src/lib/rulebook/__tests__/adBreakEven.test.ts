import { describe, expect, it } from 'vitest'
import { at, ctx, entity, target } from '../__fixtures__'
import { adContext, targetForAd } from '../adBreakEven'
import { judgeEntities, type Entities } from '../evaluate'
import { resolveRulebookTarget } from '../target'
import { adBreakEvens, chooseClientBreakEven, summarizeOrders, type CostSettings, type OrderCostRow } from '../../costs/math'

// Per-ad break-even (fix/costs, phase 2).

// An ad at 2.2x ROAS and CPA 100% over target: under the client's break-even
// (2.0) the hold rule protects it; under its own break-even (2.5) it doesn't.
const ad = entity({
  level: 'ad',
  id: 'a1',
  name: 'UGC_Hoodie',
  adsetId: 's1',
  firstSpendDate: '2026-10-01',
  windows: { settled7: at(300, 60, 2.2), settled14: at(600, 60, 2.2), fresh7: at(300, 60, 2.2), fresh14: at(600, 60, 2.2), fresh3: at(120, 60, 2.2) },
})
const c = ctx({ ecommerce: true, target: { cpa: 30, roas: 3, breakEvenRoas: 2, holdRoas: 2, preFloor: { roas: 3, cpa: 30 } } })
const ents = (extra: Partial<Entities> = {}): Entities => ({ ads: [ad], adsets: [], campaigns: [], budgetLevel: new Map(), ...extra })

const S: CostSettings = { cogsPercent: null, feePercent: 3, fulfillmentFlat: 5, fulfillmentPerItem: null }
const orders = (adId: string, n: number, unitCost: number): OrderCostRow[] =>
  Array.from({ length: n }, (_, i) => ({ purchaseId: `${adId}-${i}`, sales: 90, grossSales: 90, netSales: 90, totalCharged: 95, lines: [{ quantity: 1, unitPrice: 90, lineDiscount: 0, unitCost }], actualFee: 2.7, adId }))

describe('per-ad break-even in the rulebook', () => {
  it('no map: the client break-even, verdicts unchanged (no extra fact)', () => {
    const v = judgeEntities(ents(), c)
    expect(v.map((x) => x.action)).toEqual(['hold'])
    expect(v[0].numbers.find((f) => f.key === 'breakEvenRoas')).toBeUndefined()
  })
  it(`the ad's own break-even moves the hold floor: protected at the client's 2.0, turned off at its own 2.5`, () => {
    const v = judgeEntities(ents(), c, new Map([['a1', { scope: 'ad' as const, roas: 2.5, orders: 6, aov: 90 }]]))
    expect(v[0].action).toBe('turn_off')
    expect(v[0].numbers.find((f) => f.key === 'breakEvenRoas')).toEqual({ key: 'breakEvenRoas', label: "this ad's break-even ROAS (its products, 6 orders)", value: 2.5, unit: 'roas' })
  })
  it('4 vs 5 attributed orders: 4 keeps the client break-even, 5 gets its own (end to end from orders)', () => {
    // Unit cost 50 on a $90 sale: 90 - 50 - 2.70 - 5 = 32.30 contribution -> 2.79x.
    const four = adBreakEvens(orders('a1', 4, 50), S, 2)
    const vFour = judgeEntities(ents(), c, four)
    expect(vFour[0].action).toBe('hold')
    expect(vFour[0].numbers.find((f) => f.key === 'holdRoas')?.label).toBe('client break-even ROAS (ad has 4 of 5 orders)')
    const five = adBreakEvens(orders('a1', 5, 50), S, 2)
    expect(five.get('a1')!.roas).toBeCloseTo(90 / 32.3)
    const vFive = judgeEntities(ents(), c, five)
    expect(vFive[0].action).toBe('turn_off')
    expect(vFive[0].numbers.find((f) => f.key === 'breakEvenRoas')?.label).toBe("this ad's break-even ROAS (its products, 5 orders)")
  })
  it('the turn-off floor: a target under the ad break-even is raised to it (CPA from the ad AOV)', () => {
    const t = targetForAd(target({ roas: 2.2, cpa: 40, preFloor: { roas: 2.2, cpa: 40 } }), { scope: 'ad', roas: 3, orders: 7, aov: 120 })
    expect(t).toMatchObject({ roas: 3, cpa: 40, holdRoas: 3, breakEvenRoas: 3, breakEvenKnown: true, flooredAtBreakEven: true })
    // An ad cheaper to make than the client average: its floor is lower, the target stays.
    const low = targetForAd(target({ roas: 2.5, cpa: 36, breakEvenRoas: 2.5, holdRoas: 2.5, flooredAtBreakEven: true, preFloor: { roas: 1.8, cpa: 50 } }), { scope: 'ad', roas: 1.6, orders: 9, aov: 90 })
    expect(low).toMatchObject({ roas: 1.8, cpa: 50, holdRoas: 1.6, flooredAtBreakEven: false })
    // Target is break-even itself: the ad's.
    expect(targetForAd(target({ source: 'break_even', roas: 2, cpa: 45 }), { scope: 'ad', roas: 2.4, orders: 5, aov: 96 })).toMatchObject({ roas: 2.4, cpa: 40 })
  })
  it('ad set budget rules keep the client break-even', () => {
    const set = entity({ level: 'adset', id: 's1', adsetId: 's1', windows: ad.windows, dailyBudget: 100 })
    const map = new Map([['a1', { scope: 'ad' as const, roas: 2.5, orders: 6, aov: 90 }], ['s1', { scope: 'ad' as const, roas: 2.5, orders: 6, aov: 90 }]])
    const v = judgeEntities({ ads: [], adsets: [set], campaigns: [], budgetLevel: new Map() }, c, map)
    const budget = v.find((x) => x.level === 'adset')!
    // 2.2x is above the client's 2.0: held, not cut, whatever the ads' own numbers are.
    expect(budget.action).toBe('hold')
    expect(budget.numbers.find((f) => f.key === 'breakEvenRoas')).toBeUndefined()
  })
  it('adContext: unknown ad in the map gets the client break-even, labelled', () => {
    const x = adContext(c, 'zz', new Map())
    expect(x.target).toBe(c.target)
    expect(x.breakEvenUsed).toEqual({ scope: 'client', roas: 2, orders: 0 })
    expect(adContext(c, 'zz', null)).toBe(c)
  })
})

describe('client break-even source in the target', () => {
  const base = {
    manualRoas: null, manualCpa: null, margins: { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 0 },
    real30: { spend: 1000, purchases: 20, revenue: 1500 }, decisionSource: 'kado' as const, window: null, settings: { holdDefaultRoas: 2.5 },
  }
  const rows = Array.from({ length: 20 }, (_, i) => ({ purchaseId: `p${i}`, sales: 100, grossSales: 100, netSales: 100, totalCharged: 100, lines: [{ quantity: 1, unitPrice: 100, lineDiscount: 0, unitCost: 20 }], actualFee: 3 }))
  it('20+ real orders: break-even from them, source real_orders, breakEvenKnown', () => {
    const real = chooseClientBreakEven(summarizeOrders(rows, { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 0, fulfillmentPerItem: null }), null)
    const t = resolveRulebookTarget({ ...base, realBreakEven: real })
    expect(t.breakEvenSource).toBe('real_orders')
    expect(t.breakEvenRoas).toBeCloseTo(100 / 77)
    expect(t.breakEvenKnown).toBe(true)
    expect(t.breakEvenDetail).toMatchObject({ orders: 20, unitsCostedPct: 100, reason: null })
    expect(t.preFloor).toEqual({ roas: 1.5, cpa: 50 })
  })
  it('not enough orders: the margin-% formula, as before', () => {
    const real = chooseClientBreakEven(summarizeOrders(rows.slice(0, 19), { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 0, fulfillmentPerItem: null }), null)
    const t = resolveRulebookTarget({ ...base, realBreakEven: real })
    expect(t.breakEvenSource).toBe('margins')
    expect(t.breakEvenRoas).toBeCloseTo(1 / 0.67)
    expect(t.breakEvenDetail?.reason).toMatch(/needs 20/)
  })
  it('nothing known: unknown, breakEvenKnown false, hold falls back to the default', () => {
    const t = resolveRulebookTarget({ ...base, margins: { cogsPercent: 0, feePercent: 0, fulfillmentFlat: 0 }, realBreakEven: null })
    expect(t).toMatchObject({ breakEvenSource: 'unknown', breakEvenKnown: false, holdRoas: 2.5, breakEvenRoas: null })
  })
})
