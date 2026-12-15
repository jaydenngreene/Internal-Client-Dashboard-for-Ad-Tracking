import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { computeInternalProfit } from '../internalProfit'
import { NO_AGENCY_FEE } from '../agencyFee'

describe('internal profit (team only)', () => {
  const S = { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 5, fulfillmentPerItem: 1 }
  it('costed lines, fallback lines and orders saved before line items', () => {
    const p = computeInternalProfit(
      [
        { purchaseId: 'a', sales: 100, grossSales: 100, netSales: 100, totalCharged: 110, lines: [{ quantity: 2, unitPrice: 50, lineDiscount: 0, unitCost: 10 }], actualFee: 3.2 },
        { purchaseId: 'b', sales: 50, grossSales: 50, netSales: 50, totalCharged: 50, lines: [{ quantity: 1, unitPrice: 50, lineDiscount: 0, unitCost: null }], actualFee: null },
        { purchaseId: 'c', sales: 40, grossSales: 40, netSales: 40, totalCharged: 40, lines: [], actualFee: null },
      ],
      S,
      NO_AGENCY_FEE,
      60,
      '2026-12-01',
      '2026-12-07'
    )
    // COGS: 20 (costed) + 15 (30% of 50) + 12 (30% of 40, no lines)
    expect(p.cogs).toBe(47)
    // Fees: 3.20 actual + 3% of 50 + 3% of 40
    expect(p.fees).toBe(5.9)
    // Fulfillment: (5 + 2x1) + (5 + 1) + 5 flat (items unknown)
    expect(p.fulfillment).toBe(18)
    expect(p.profit).toBe(p.profitBeforeAgencyFee)
    expect(p.profitBeforeAgencyFee).toBeCloseTo(190 - 47 - 5.9 - 18 - 60, 2)
    expect(p.coverage).toMatchObject({ ordersWithLines: 2, unitsCostedPct: 66.7, ordersWithActualFeePct: 33.3 })
  })
})

describe('no em dashes in the real-costs code and user text', () => {
  it('lib/costs, the per-ad rulebook module, the cost routes and dashboard pieces', () => {
    const api = join(__dirname, '..', '..', '..')
    const files = [
      ...readdirSync(join(api, 'lib', 'costs')).filter((f) => f.endsWith('.ts')).map((f) => join(api, 'lib', 'costs', f)),
      join(api, 'lib', 'rulebook', 'adBreakEven.ts'),
      join(api, 'routes', 'costs.ts'),
      join(api, 'lib', 'backfills', 'shopifyCosts.ts'),
      join(api, '..', 'migrations', '160_order_line_items.sql'),
      join(api, '..', 'migrations', '161_cost_settings.sql'),
      join(api, '..', '..', 'dashboard', 'src', 'components', 'cost-settings.tsx'),
      join(api, '..', '..', 'dashboard', 'src', 'lib', 'costs-api.ts'),
    ]
    for (const f of files) expect([f, /—/.test(readFileSync(f, 'utf8'))]).toEqual([f, false])
  })
})
