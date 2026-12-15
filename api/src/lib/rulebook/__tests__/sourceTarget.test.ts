import { describe, expect, it, vi } from 'vitest'

const query = vi.fn()
vi.mock('../../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))

import { chooseSource, numbersFor, sourceChanged } from '../source'
import { breakEvenRoas, getRulebookTarget, resolveRulebookTarget, TargetInputs, targetDrift, withoutTestCampaigns, REAL_TARGET_LINE } from '../target'
import { cardText } from '../cards'
import { RULE_DEFAULTS } from '../defaults'
import { stats } from '../__fixtures__'

describe('decision source (tracking check)', () => {
  const s = RULE_DEFAULTS
  it('Kado decides while it tracks at least 50% of Meta purchases', () => {
    expect(chooseSource({ kadoPurchases: 5, metaPurchases: 10 }, s).source).toBe('kado')
  })
  it('under 50%: Meta decides until tracking recovers', () => {
    const c = chooseSource({ kadoPurchases: 4, metaPurchases: 10 }, s)
    expect(c.source).toBe('meta')
    expect(c.trackingOk).toBe(false)
    expect(c.reason).toContain('4 of Meta')
  })
  it('no Meta purchases or an unknown Meta window: Kado', () => {
    expect(chooseSource({ kadoPurchases: 0, metaPurchases: 0 }, s).source).toBe('kado')
    expect(chooseSource({ kadoPurchases: 0, metaPurchases: 9, metaWindowKnown: false }, s).source).toBe('kado')
  })
  it('the warning posts once per state change', () => {
    expect(sourceChanged(null, 'kado')).toBe(false)
    expect(sourceChanged(null, 'meta')).toBe(true)
    expect(sourceChanged('kado', 'meta')).toBe(true)
    expect(sourceChanged('meta', 'meta')).toBe(false)
    expect(sourceChanged('meta', 'kado')).toBe(true)
  })
  it('whole purchases, no blend factor', () => {
    const n = numbersFor(stats({ spend: 100, purchases: 3, revenue: 240, metaPurchases: 4, metaRevenue: 400 }), 'kado')
    expect(n).toMatchObject({ purchases: 3, revenue: 240, roas: 2.4 })
    expect(n.cpa).toBeCloseTo(33.333)
    expect(numbersFor(stats({ spend: 100, metaPurchases: 4.4 }), 'meta').purchases).toBe(4)
  })
})

describe('target', () => {
  const base: TargetInputs = {
    manualRoas: null,
    manualCpa: null,
    margins: { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 0 },
    real30: { spend: 3000, purchases: 100, revenue: 9000 }, // CPA $30, ROAS 3.00, AOV $90
    decisionSource: 'kado',
    window: { from: '2026-11-13', to: '2026-12-12' },
    settings: { holdDefaultRoas: 2.5 },
  }
  it('break-even ROAS = 1 / contribution margin', () => {
    expect(breakEvenRoas(30, 3, 5, 50)).toBeCloseTo(1 / 0.57)
    expect(breakEvenRoas(0, 0, 0, 50)).toBeNull()
  })
  it('manual target in Settings first', () => {
    const t = resolveRulebookTarget({ ...base, manualRoas: 4 })
    expect(t).toMatchObject({ source: 'manual_roas', roas: 4 })
    expect(t.cpa).toBeCloseTo(22.5) // AOV 90 / 4
    const c = resolveRulebookTarget({ ...base, manualCpa: 25 })
    expect(c).toMatchObject({ source: 'manual_cpa', cpa: 25 })
    expect(c.roas).toBeCloseTo(3.6)
  })
  it('else the real settled 30-day CPA/ROAS (no "best 30/60-day")', () => {
    const t = resolveRulebookTarget(base)
    expect(t).toMatchObject({ source: 'real_30d', cpa: 30, roas: 3, decisionSource: 'kado' })
    expect(t.label).toContain('last 30 settled days on Kado')
  })
  it('break-even is the floor under every target, manual included', () => {
    // 60% COGS + 3% fees: break-even 2.70.
    const t = resolveRulebookTarget({ ...base, manualRoas: 2, margins: { cogsPercent: 60, feePercent: 3, fulfillmentFlat: 0 } })
    expect(t.roas).toBeCloseTo(1 / 0.37)
    expect(t.flooredAtBreakEven).toBe(true)
    expect(t.cpa).toBeCloseTo(90 * 0.37)
    expect(t.holdRoas).toBeCloseTo(1 / 0.37)
  })
  it('margins missing: break-even unknown, hold bar 2.50', () => {
    const t = resolveRulebookTarget({ ...base, margins: { cogsPercent: 0, feePercent: 0, fulfillmentFlat: 0 } })
    expect(t.breakEvenKnown).toBe(false)
    expect(t.breakEvenRoas).toBeNull()
    expect(t.holdRoas).toBe(2.5)
  })
  it('no sales and no margins: no target', () => {
    const t = resolveRulebookTarget({ ...base, real30: null, margins: { cogsPercent: 0, feePercent: 0, fulfillmentFlat: 0 } })
    expect(t.source).toBe('none')
    expect(t.cpa).toBeNull()
  })
  it('getRulebookTarget reads settled windows and switches to Meta when tracking is broken', async () => {
    query.mockResolvedValueOnce({ rows: [{ target_roas: null, target_cpa: null, cogs_percent: '30', payment_fee_percent: '3', fulfillment_cost_flat: null }] })
    const windows: string[] = []
    const totals = vi.fn(async (_c: string, w: { from: string; to: string; days: number }) => {
      windows.push(`${w.days}:${w.from}..${w.to}`)
      return w.days === 30
        ? { spend: 3000, kadoPurchases: 20, kadoRevenue: 1800, metaPurchases: 100, metaRevenue: 9000, metaWindowKnown: true, unmatchedPaidPurchases: 0 }
        : { spend: 700, kadoPurchases: 4, kadoRevenue: 360, metaPurchases: 20, metaRevenue: 1800, metaWindowKnown: true, unmatchedPaidPurchases: 0 }
    })
    const t = await getRulebookTarget('c1', { totals, settings: RULE_DEFAULTS, now: new Date('2026-12-14T15:00:00Z') })
    expect(windows).toContain('30:2026-11-13..2026-12-12')
    expect(windows).toContain('7:2026-12-06..2026-12-12')
    expect(t.decisionSource).toBe('meta')
    expect(t).toMatchObject({ source: 'real_30d', cpa: 30, roas: 3 })
  })
})

describe('target drift (real 30-day target fell 15%+ in 60 days)', () => {
  it('warns at 15% or more, only when both targets are the real 30 days', () => {
    const d = targetDrift({ source: 'real_30d', roas: 2.55 }, { source: 'real_30d', roas: 3 })
    expect(d).toEqual({ from: 3, to: 2.55, text: "Target has dropped from 3.00x to 2.55x because the account's own average fell. Set a manual target in Settings." })
    expect(targetDrift({ source: 'real_30d', roas: 2.56 }, { source: 'real_30d', roas: 3 })).toBeNull()
    expect(targetDrift({ source: 'manual_roas', roas: 2 }, { source: 'real_30d', roas: 3 })).toBeNull()
    expect(targetDrift({ source: 'real_30d', roas: 2 }, { source: 'manual_roas', roas: 3 })).toBeNull()
    expect(targetDrift({ source: 'real_30d', roas: 2 }, null)).toBeNull()
  })
})

describe('decision F: TEST_ campaigns left out of the target numbers', () => {
  it('subtracts TEST_ campaigns from the lib/metrics account totals', () => {
    const all = { spend: 1000, kadoPurchases: 20, kadoRevenue: 2000, metaPurchases: 25, metaRevenue: 2500, metaWindowKnown: true, unmatchedPaidPurchases: 2 }
    const camp = (name: string, spend: number, k: number) => ({ name, campaignName: name, spend, kadoPurchases: k, kadoRevenue: k * 100, metaPurchases: k, metaRevenue: k * 100 })
    const t = withoutTestCampaigns(all, [camp('TEST_COLD_W50', 200, 3), camp('Prospecting', 800, 17), camp('test_lower', 50, 1)])
    expect(t).toEqual({ spend: 750, kadoPurchases: 16, kadoRevenue: 1600, metaPurchases: 21, metaRevenue: 2100, metaWindowKnown: true, unmatchedPaidPurchases: 2 })
  })
})

describe('real 30-day target card line', () => {
  const v = { ruleId: 'ad_turn_off', action: 'turn_off', level: 'ad', entityId: 'a1', entityName: 'UGC_1', numbers: [], otherNumbers: [], source: 'kado', blocked: null } as any
  it('every card on the real 30-day target says so; manual targets do not', () => {
    expect(cardText(v, { breakEvenKnown: true, source: 'real_30d' })).toContain(REAL_TARGET_LINE)
    expect(cardText(v, { breakEvenKnown: true, source: 'manual_roas' })).not.toContain(REAL_TARGET_LINE)
    expect(REAL_TARGET_LINE).toBe('Target: real 30-day (no manual target)')
  })
})
