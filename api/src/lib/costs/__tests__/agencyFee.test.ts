import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { breakEvenIncludingAgencyFee, daysInMonth, describeAgencyFee, parseAgencyFee, retainerForRange, revShareForOrder, type AgencyFeeSettings } from '../agencyFee'
import { chooseClientBreakEven, summarizeOrders, type CostSettings, type OrderCostRow } from '../math'
import { computeGuide, guideText } from '../guide'
import { computeInternalProfit } from '../internalProfit'
import { resolveRulebookTarget } from '../../rulebook/target'

/** Code that uses the agency fee: its columns, or an import of the fee, guide or internal profit modules. */
const USES_AGENCY_FEE = /agency_fee_type|agency_rev_share|agency_retainer|from '[^']*(agencyFee|internalProfit|costs\/guide|\.\/guide)'|AgencyFeeSettings|revShareForOrder|retainerForRange/

const revShare: AgencyFeeSettings = { type: 'rev_share', revSharePct: 10, revShareBase: 'net', retainerMonthly: null }
const retainer: AgencyFeeSettings = { type: 'retainer', revSharePct: null, revShareBase: 'net', retainerMonthly: 3100 }
const both: AgencyFeeSettings = { type: 'both', revSharePct: 10, revShareBase: 'gross', retainerMonthly: 3100 }
const S: CostSettings = { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 5, fulfillmentPerItem: null }
const order = (o: Partial<OrderCostRow> = {}): OrderCostRow => ({
  purchaseId: 'p', sales: 100, grossSales: 120, netSales: 100, totalCharged: 108,
  lines: [{ quantity: 2, unitPrice: 50, lineDiscount: 0, unitCost: 10 }], actualFee: 3, ...o,
})

describe('agency fee math', () => {
  it('rev share on gross or net sales, per order', () => {
    expect(revShareForOrder(revShare, order())).toBe(10)
    expect(revShareForOrder({ ...revShare, revShareBase: 'gross' }, order())).toBe(12)
    expect(revShareForOrder(retainer, order())).toBe(0)
    expect(revShareForOrder({ ...revShare, type: 'none' }, order())).toBe(0)
  })
  it('retainer per month, prorated by ET days for part of a month', () => {
    expect(daysInMonth('2026-12-14')).toBe(31)
    expect(retainerForRange(retainer, '2026-12-01', '2026-12-31')).toBe(3100)
    expect(retainerForRange(retainer, '2026-12-01', '2026-12-10')).toBe(1000)
    // 2 days of November (30 days) + 3 days of December (31 days)
    expect(retainerForRange(retainer, '2026-11-29', '2026-12-03')).toBeCloseTo((3100 * 2) / 30 + (3100 * 3) / 31, 2)
    expect(retainerForRange(revShare, '2026-12-01', '2026-12-31')).toBe(0)
  })
  it('both = rev share plus retainer', () => {
    const p = computeInternalProfit([order()], S, both, 20, '2026-12-01', '2026-12-10')
    expect(p.agencyRevShare).toBe(12)
    expect(p.agencyRetainer).toBe(1000)
    expect(p.agencyFee).toBe(1012)
    expect(p.profit).toBeCloseTo(p.profitBeforeAgencyFee - 1012, 2)
  })
  it('settings parse and describe', () => {
    expect(parseAgencyFee({ agency_fee_type: 'both', agency_rev_share_pct: '8', agency_rev_share_base: 'gross', agency_retainer_monthly: '2500' })).toEqual({ type: 'both', revSharePct: 8, revShareBase: 'gross', retainerMonthly: 2500 })
    expect(parseAgencyFee(null).type).toBe('none')
    expect(describeAgencyFee(both)).toBe('10% of gross sales plus $3100.00 a month')
  })
})

describe('the agency fee is excluded from break-even (user correction 2026-12-14)', () => {
  const rows = Array.from({ length: 25 }, () => order())
  it('the client break-even is the same with no agency fee and with a large one', () => {
    // chooseClientBreakEven takes no agency input at all: the same orders give the same number.
    const be = chooseClientBreakEven(summarizeOrders(rows, S), null)
    expect(be.source).toBe('real_orders')
    expect(be.roas).toBeCloseTo(100 / 72)
    const guide = computeGuide({ breakEven: be.roas, breakEvenSource: be.source, rows, settings: S, agency: { ...both, retainerMonthly: 310 }, window: { from: '2026-11-13', to: '2026-12-12' }, unitsCostedPct: 100 })
    expect(guide.breakEven).toBe(be.roas)
    expect(guide.breakEvenIncludingAgencyFee!).toBeGreaterThan(be.roas!)
  })
  it('the rulebook target has no agency input and reads no agency column', () => {
    const t = resolveRulebookTarget({
      manualRoas: null, manualCpa: null, margins: { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 0 },
      real30: { spend: 100, purchases: 2, revenue: 200 }, decisionSource: 'kado', window: null, settings: { holdDefaultRoas: 2.5 },
    })
    expect(Object.keys(t).some((k) => /agency/i.test(k))).toBe(false)
    const src = readFileSync(join(__dirname, '..', '..', 'rulebook', 'target.ts'), 'utf8')
    // Comments may mention it; code may not: no agency columns, no import of the fee module.
    expect(src).not.toMatch(USES_AGENCY_FEE)
  })
  it('no rule, the rulebook or the break-even code imports the agency fee', () => {
    const files: string[] = []
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f)
        if (statSync(p).isDirectory()) {
          if (f !== '__tests__') walk(p)
        } else if (p.endsWith('.ts')) files.push(p)
      }
    }
    walk(join(__dirname, '..', '..', 'rulebook'))
    walk(join(__dirname, '..', '..', 'recommendations'))
    for (const f of ['math.ts', 'breakEven.ts', 'report.ts', 'lineItems.ts', 'sync.ts', 'lineCost.ts', 'titleCosts.ts']) files.push(join(__dirname, '..', f))
    files.push(join(__dirname, '..', '..', '..', 'jobs', 'rulebookEvaluate', 'run.ts'))
    const hits = files.filter((f) => USES_AGENCY_FEE.test(readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
  })
  it('guide text: unknown when there is not enough data', () => {
    expect(guideText(null, null)).toBe('Break-even: unknown. Break-even including agency fee: unknown.')
    expect(guideText(1.6, 1.85)).toBe('Break-even: 1.60x. Break-even including agency fee: 1.85x.')
    const g = computeGuide({ breakEven: null, breakEvenSource: 'unknown', rows: [], settings: S, agency: both, window: { from: '2026-11-13', to: '2026-12-12' }, unitsCostedPct: null })
    expect(g.text).toBe('Break-even: unknown. Break-even including agency fee: unknown.')
    expect(g.note).toMatch(/not used in any rule/)
  })
  it('no agency fee: Y equals X; margin-% break-even takes the fee share of sales', () => {
    const none = computeGuide({ breakEven: 2, breakEvenSource: 'margins', rows: [order()], settings: S, agency: { ...both, type: 'none' }, window: { from: '2026-12-01', to: '2026-12-01' }, unitsCostedPct: null })
    expect(none.breakEvenIncludingAgencyFee).toBe(2)
    const rs = computeGuide({ breakEven: 2, breakEvenSource: 'margins', rows: [order()], settings: S, agency: revShare, window: { from: '2026-12-01', to: '2026-12-01' }, unitsCostedPct: null })
    // margin 0.5 - 10% of net sales = 0.4
    expect(rs.breakEvenIncludingAgencyFee).toBeCloseTo(2.5)
  })
  it('breakEvenIncludingAgencyFee spreads the retainer over the window orders', () => {
    expect(breakEvenIncludingAgencyFee({ sales: 1000, contribution: 500, orders: 10 }, 0, 100)).toBeCloseTo(2.5)
    expect(breakEvenIncludingAgencyFee({ sales: 1000, contribution: 60, orders: 10 }, 0, 20)).toBeNull()
  })
})

// Never shown to clients: no client-facing surface may touch the agency fee or
// internal profit. Covers Agent 2's clientDrafts and clientFacing modules
// (Agent 2's own clientFacingGuard test stays as well).
describe('guard: the agency fee is never client-facing', () => {
  const api = join(__dirname, '..', '..', '..')
  const root = join(api, '..', '..')
  const surfaces = [
    join(api, 'routes', 'publicShare.ts'),
    join(api, 'routes', 'publicIca.ts'),
    join(api, 'jobs', 'scheduledReports'),
    join(api, 'lib', 'overviewSummary.ts'),
    join(api, 'lib', 'email.ts'),
    join(api, 'lib', 'slackUpdates.ts'),
    join(api, 'lib', 'clientDrafts'),
    join(api, 'lib', 'clientFacing'),
    join(root, 'dashboard', 'src', 'app', 'share'),
  ]
  const FORBIDDEN = /agencyFee|agency_fee|agency_rev_share|agency_retainer|internalProfit|real-profit|getInternalProfit|breakEvenIncludingAgencyFee|costs\/guide/
  // fix/costs-2: no product cost text either: unit cost sources, manual title
  // costs, the internal brand flag, the team cost report and cost settings UI.
  const COST_TEXT = /costs\/report|costs\/lineCost|costs\/titleCosts|title-costs|client_title_costs|unit_cost_at_sale|cost_source|estimated from current cost|manual cost by title|internal_brand|internalBrand|cost-settings|costs-api|getCostReport/
  it('publicShare, the report email, client drafts and the share page never mention it', () => {
    const files: string[] = []
    const walk = (p: string) => {
      if (!existsSync(p)) return
      if (statSync(p).isDirectory()) for (const f of readdirSync(p)) walk(join(p, f))
      else if (/\.(ts|tsx)$/.test(p) && !/__tests__/.test(p)) files.push(p)
    }
    surfaces.forEach(walk)
    expect(files.length).toBeGreaterThan(3)
    // Agent 2's client-facing modules are in main now: they must be covered, not skipped.
    expect(files.some((f) => /clientDrafts[\\/]send\.ts$/.test(f))).toBe(true)
    expect(files.some((f) => /clientFacing[\\/]/.test(f))).toBe(true)
    const hits = files.filter((f) => FORBIDDEN.test(readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
    const costHits = files.filter((f) => COST_TEXT.test(readFileSync(f, 'utf8')))
    expect(costHits).toEqual([])
  })
  it('the guard patterns catch what they should', () => {
    expect(COST_TEXT.test("import { getCostReport } from '../lib/costs/report'")).toBe(true)
    expect(COST_TEXT.test('Unit costs: 10% estimated from current cost.')).toBe(true)
    expect(COST_TEXT.test('SELECT internal_brand FROM clients')).toBe(true)
    expect(FORBIDDEN.test('agency_rev_share_pct')).toBe(true)
  })
})
