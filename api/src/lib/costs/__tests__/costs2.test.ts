import { readFileSync } from 'fs'
import { join } from 'path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
vi.mock('../../../jobs/shopifyAnalytics/run', () => ({ shopifyAuth: vi.fn() }))
import { db } from '../../../db'
import { shopifyAuth } from '../../../jobs/shopifyAnalytics/run'
import { COST_SOURCE_LABEL, costCoverageText, matchTitleCost, normalizeTitle, normalizeVariant, resolveLineCost, SALE_WINDOW_HOURS } from '../lineCost'
import { chooseClientBreakEven, orderCogs, summarizeOrders, type CostSettings, type OrderCostRow } from '../math'
import { toOrderCostRow } from '../breakEven'
import { costLines, unitsCoverage } from '../report'
import { REFRESH_LINE_COSTS_SQL, syncClientCosts } from '../sync'
import { UPSERT_LINE_SQL } from '../lineItems'
import { buildTitleCostRows, validateTitleCost } from '../titleCosts'
import { parseAgencyFee, retainerForRange, revShareForOrder } from '../agencyFee'
import { computeGuide } from '../guide'
import { computeInternalProfit } from '../internalProfit'
import { costPatchToSave, validateCostPatch } from '../settings'

const api = join(__dirname, '..', '..', '..', '..')
const read = (...p: string[]) => readFileSync(join(api, ...p), 'utf8')
const EM_DASH = /—/

describe('unit cost precedence: cost at sale > current variant cost > manual title > COGS %', () => {
  const base = { hoursSinceSale: 500, hasProductId: true }
  it('a saved cost at sale is never replaced, whatever the current cost is now', () => {
    expect(resolveLineCost({ ...base, saved: { unitCost: 12, source: 'shopify' }, currentVariantCost: 20, readNow: 21, manualTitleCost: 5 })).toEqual({ unitCost: 12, source: 'shopify' })
  })
  it('a Shopify cost read within 48 hours of the order is the cost at sale', () => {
    expect(SALE_WINDOW_HOURS).toBe(48)
    expect(resolveLineCost({ ...base, hoursSinceSale: 3, readNow: 9 })).toEqual({ unitCost: 9, source: 'shopify' })
    expect(resolveLineCost({ ...base, hoursSinceSale: 47, currentVariantCost: 8 })).toEqual({ unitCost: 8, source: 'shopify' })
  })
  it('later, the current variant cost is an estimate (labelled), and it follows the current cost', () => {
    expect(resolveLineCost({ ...base, currentVariantCost: 8 })).toEqual({ unitCost: 8, source: 'estimated_current' })
    expect(resolveLineCost({ ...base, saved: { unitCost: 8, source: 'estimated_current' }, currentVariantCost: 9.5 })).toEqual({ unitCost: 9.5, source: 'estimated_current' })
    expect(resolveLineCost({ ...base, readNow: 7 })).toEqual({ unitCost: 7, source: 'estimated_current' })
  })
  it('the current variant cost wins over a manual title cost', () => {
    expect(resolveLineCost({ ...base, hasProductId: false, currentVariantCost: 8, manualTitleCost: 5 })).toEqual({ unitCost: 8, source: 'estimated_current' })
  })
  it('the manual title cost only for lines with no product id', () => {
    expect(resolveLineCost({ ...base, hasProductId: false, manualTitleCost: 5 })).toEqual({ unitCost: 5, source: 'manual_title' })
    expect(resolveLineCost({ ...base, hasProductId: true, manualTitleCost: 5 })).toEqual({ unitCost: null, source: 'fallback_pct' })
  })
  it('nothing: the COGS %', () => {
    expect(resolveLineCost({ ...base, hasProductId: false })).toEqual({ unitCost: null, source: 'fallback_pct' })
    expect(resolveLineCost({ ...base, currentVariantCost: null, readNow: NaN })).toEqual({ unitCost: null, source: 'fallback_pct' })
  })
})

describe('the SQL follows the same precedence', () => {
  it('the daily refresh never touches a cost at sale', () => {
    // Both the lines it reads and the lines it writes exclude cost_source 'shopify'.
    expect(REFRESH_LINE_COSTS_SQL.match(/l\.cost_source <> 'shopify'/g)).toHaveLength(2)
    // Only lines whose cost or source changed are written.
    expect(REFRESH_LINE_COSTS_SQL).toMatch(/l\.unit_cost_at_sale IS DISTINCT FROM n\.cost OR l\.cost_source IS DISTINCT FROM n\.source/)
  })
  it('the refresh order: current cost, then the manual title cost (no product id), then the COGS %', () => {
    const sql = REFRESH_LINE_COSTS_SQL
    expect(sql.indexOf("THEN 'estimated_current'")).toBeLessThan(sql.indexOf("THEN 'manual_title'"))
    expect(sql.indexOf("THEN 'manual_title'")).toBeLessThan(sql.indexOf("ELSE 'fallback_pct'"))
    expect(sql).toMatch(/CASE WHEN l\.product_id IS NULL THEN tc\.unit_cost END AS manual/)
    expect(sql).toMatch(/t\.title_key = kado_title_key\(l\.title\)/)
    // An exact variant cost wins over the whole-title cost.
    expect(sql).toMatch(/ORDER BY \(t\.variant_key = ''\) LIMIT 1/)
  })
  it('insert: cost at sale only within the window, else an estimate, else manual, else the COGS %', () => {
    const sql = UPSERT_LINE_SQL
    expect(sql.indexOf("'shopify'")).toBeLessThan(sql.indexOf("'estimated_current'"))
    expect(sql.indexOf("'estimated_current'")).toBeLessThan(sql.indexOf("'manual_title'"))
  })
})

describe('the 3:50 AM ET job', () => {
  const q = db.query as unknown as ReturnType<typeof vi.fn>
  beforeEach(() => {
    q.mockReset()
    q.mockResolvedValue({ rows: [], rowCount: 3 })
  })
  it('refreshes line costs even when Shopify cannot be reached (manual title costs still apply)', async () => {
    ;(shopifyAuth as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(null)
    const r = await syncClientCosts('c1')
    expect(r.error).toMatch(/no Shopify Admin API access/)
    expect(r.linesCosted).toBe(3)
    expect(q.mock.calls.some(([sql]) => sql === REFRESH_LINE_COSTS_SQL)).toBe(true)
  })
})

describe('migration 163', () => {
  const sql = read('migrations', '163_title_costs_internal_brand.sql')
  it('widens cost_source, adds the title cost table and the internal brand flag', () => {
    expect(sql).toMatch(/CHECK \(cost_source IN \('shopify', 'estimated_current', 'manual_title', 'fallback_pct'\)\)/)
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS client_title_costs/)
    for (const c of ['client_id', 'title', 'variant_title', 'unit_cost', 'updated_by', 'updated_at']) expect(sql).toMatch(new RegExp(`\\n  ${c} `))
    expect(sql).toMatch(/UNIQUE \(client_id, title_key, variant_key\)/)
    expect(sql).toMatch(/internal_brand BOOLEAN NOT NULL DEFAULT FALSE/)
  })
  it('seeds nothing and runs in one transaction', () => {
    expect(sql).not.toMatch(/UPDATE clients|INSERT INTO/i)
    expect(sql).not.toMatch(/CONCURRENTLY/i)
  })
  it('the SQL title key matches normalizeTitle (same whitespace class)', () => {
    expect(sql).toContain("regexp_replace(COALESCE(t, ''), '[ \\t\\n\\r\\f\\v]+', ' ', 'g')")
    expect(sql).toContain("WHEN kado_title_key(t) = 'default title' THEN ''")
  })
})

describe('title normalization', () => {
  it('case and whitespace insensitive', () => {
    expect(normalizeTitle('  Officially Licensed   Buffalo Soldiers\tgolf shirt (black) ')).toBe('officially licensed buffalo soldiers golf shirt (black)')
    expect(normalizeTitle('Jackie Robinson KC Monarchs jersey (NHJER2MO-IVY)')).toBe(normalizeTitle('jackie robinson  kc monarchs JERSEY (nhjer2mo-ivy)'))
    expect(normalizeTitle(null)).toBe('')
  })
  it('Default Title counts as no variant', () => {
    expect(normalizeVariant('Default Title')).toBe('')
    expect(normalizeVariant(' XL ')).toBe('xl')
  })
  it('an exact variant cost wins over the whole title; otherwise the whole title covers every variant', () => {
    const costs = [
      { title: 'Buffalo Soldiers golf shirt (black)', variantTitle: null, unitCost: 14 },
      { title: 'BUFFALO SOLDIERS GOLF SHIRT (BLACK)', variantTitle: '2XL', unitCost: 16 },
    ]
    expect(matchTitleCost(costs, 'buffalo soldiers  golf shirt (black)', 'XL')).toBe(14)
    expect(matchTitleCost(costs, 'Buffalo Soldiers golf shirt (black)', '2xl')).toBe(16)
    expect(matchTitleCost(costs, 'Other', null)).toBeNull()
    expect(matchTitleCost(costs, '', null)).toBeNull()
  })
})

describe('Settings list of titles with no product id', () => {
  it('groups spellings of the same title, adds units and gross sales, ET dates, most sales first', () => {
    const rows = buildTitleCostRows(
      [
        { title: 'Golf shirt (black)', variant_title: 'XL', units: 2, sales: 110, first_sold: new Date('2026-01-02T03:00:00Z'), last_sold: new Date('2026-02-01T15:00:00Z') },
        { title: 'golf  SHIRT (black)', variant_title: 'Large', units: 1, sales: 55, first_sold: new Date('2025-12-20T15:00:00Z'), last_sold: new Date('2025-12-20T15:00:00Z') },
        { title: 'Cap', variant_title: 'Default Title', units: 3, sales: 90, first_sold: null, last_sold: null },
      ],
      [{ title: 'GOLF SHIRT (BLACK)', variant_title: null, unit_cost: '14.5', updated_at: null }]
    )
    expect(rows.map((r) => r.title)).toEqual(['Golf shirt (black)', 'Cap'])
    expect(rows[0]).toMatchObject({ units: 3, sales: 165, unitCost: 14.5, firstSold: '2025-12-20', lastSold: '2026-02-01' })
    // 03:00 UTC on Jan 2 is still Jan 1 in ET.
    expect(rows[0].variants.map((v) => v.variantTitle)).toEqual(['XL', 'Large'])
    expect(rows[1].variants).toEqual([{ variantTitle: null, units: 3, sales: 90, unitCost: null }])
  })
  it('validates a manual cost', () => {
    expect(validateTitleCost({ title: ' Cap ', variantTitle: null, unitCost: '4.25' })).toEqual({ value: { title: 'Cap', variantTitle: null, unitCost: 4.25 } })
    expect(validateTitleCost({ title: 'Cap', unitCost: null })).toEqual({ value: { title: 'Cap', variantTitle: null, unitCost: null } })
    expect(validateTitleCost({ title: 'Cap', variantTitle: 'Default Title', unitCost: 1 })).toEqual({ value: { title: 'Cap', variantTitle: null, unitCost: 1 } })
    expect('errors' in validateTitleCost({ title: '  ', unitCost: 1 })).toBe(true)
    expect('errors' in validateTitleCost({ title: 'Cap', unitCost: -1 })).toBe(true)
    expect('errors' in validateTitleCost({ title: 'Cap' })).toBe(true)
    expect('errors' in validateTitleCost({ title: 'Cap', unitCost: 1, client_id: 'x' })).toBe(true)
  })
})

describe('labels: "estimated from current cost"', () => {
  it('the label text', () => {
    expect(COST_SOURCE_LABEL.estimated_current).toBe('estimated from current cost')
    expect(COST_SOURCE_LABEL.manual_title).toBe('manual cost by title')
  })
  it('units are counted by source in the break-even', () => {
    const lines = [
      { quantity: 2, unitPrice: 50, lineDiscount: 0, unitCost: 10, costSource: 'shopify' as const },
      { quantity: 3, unitPrice: 50, lineDiscount: 0, unitCost: 12, costSource: 'estimated_current' as const },
      { quantity: 1, unitPrice: 50, lineDiscount: 0, unitCost: 9, costSource: 'manual_title' as const },
      { quantity: 4, unitPrice: 50, lineDiscount: 0, unitCost: null, costSource: 'fallback_pct' as const },
    ]
    const c = orderCogs(lines, 30)
    expect(c).toMatchObject({ unitsCosted: 6, unitsEstimated: 3, unitsManual: 1, unitsFallback: 4 })
    const S: CostSettings = { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 0, fulfillmentPerItem: null }
    const row: OrderCostRow = { purchaseId: 'p', sales: 500, grossSales: 500, netSales: 500, totalCharged: 500, lines, actualFee: 5 }
    const be = chooseClientBreakEven(summarizeOrders([row], S), 2, 1)
    expect(be).toMatchObject({ unitsCostedPct: 60, unitsEstimatedPct: 30, unitsManualPct: 10 })
  })
  it('the loader carries the source', () => {
    const r = toOrderCostRow({ id: 'p', sales: '10', gross_sales: null, net_sales: null, revenue: '10', fee_amount: null, ad_id: null, lines: [{ q: 1, p: '10', d: 0, c: '4', s: 'estimated_current', g: false, t: 'Cap', v: null }] })
    expect(r.lines[0].costSource).toBe('estimated_current')
    const src = read('src', 'lib', 'costs', 'breakEven.ts')
    expect(src).toMatch(/'s', l\.cost_source/)
  })
  it('the brief and /daily say which costs are estimates', () => {
    const coverage = unitsCoverage([
      { units: 6, source: 'shopify' },
      { units: 3, source: 'estimated_current' },
      { units: 1, source: 'manual_title' },
      { units: 0, source: 'fallback_pct' },
    ])
    expect(coverage.text).toBe('Unit costs: 60% cost at sale, 30% estimated from current cost, 10% manual cost by title.')
    expect(coverage).toMatchObject({ unitsAtSalePct: 60, unitsEstimatedPct: 30, unitsManualPct: 10 })
    const report = {
      breakEven: { roas: 1.5, source: 'margins' as const, orders: 4, unitsCostedPct: 100, ordersWithActualFeePct: 50, reason: '4 real orders' },
      coverage,
      missingCost: { top: [], more: 0, totalUnits: 10 },
      missingScopes: [],
      shopifyApp: true,
    }
    // Margin source: the coverage line is still printed when anything is an estimate.
    expect(costLines(report)).toContain(coverage.text)
    expect(costCoverageText({ shopify: 0, estimated_current: 0, manual_title: 0, fallback_pct: 5 })).toBe('Unit costs: 100% use the COGS %.')
    expect(costCoverageText({ shopify: 0, estimated_current: 0, manual_title: 0, fallback_pct: 0 })).toBeNull()
    for (const l of [...costLines(report), coverage.text!]) expect(l).not.toMatch(EM_DASH)
    expect(read('src', 'routes', 'agents.ts')).toMatch(/unitsEstimatedPct: costs\.coverage\.unitsEstimatedPct/)
  })
  it('Settings shows the label', () => {
    const ui = read('..', 'dashboard', 'src', 'components', 'cost-settings.tsx')
    expect(ui).toMatch(/estimated from current cost/)
    expect(ui).toMatch(/TitleCostsSection/)
    expect(ui).not.toMatch(EM_DASH)
  })
  it('no em dashes in the new files', () => {
    for (const f of ['lineCost.ts', 'titleCosts.ts', 'sync.ts', 'report.ts', 'guide.ts', 'settings.ts']) expect(read('src', 'lib', 'costs', f)).not.toMatch(EM_DASH)
    expect(read('migrations', '163_title_costs_internal_brand.sql')).not.toMatch(EM_DASH)
  })
})

describe('internal brand (our own company)', () => {
  const S: CostSettings = { cogsPercent: 30, feePercent: 3, fulfillmentFlat: 5, fulfillmentPerItem: null }
  const order: OrderCostRow = { purchaseId: 'p', sales: 100, grossSales: 120, netSales: 100, totalCharged: 108, lines: [{ quantity: 2, unitPrice: 50, lineDiscount: 0, unitCost: 10 }], actualFee: 3 }
  const fee = { agency_fee_type: 'both', agency_rev_share_pct: '10', agency_rev_share_base: 'gross', agency_retainer_monthly: '1800' }
  it('no agency fee, whatever the fee columns say', () => {
    expect(parseAgencyFee({ ...fee, internal_brand: true })).toEqual({ type: 'none', revSharePct: null, revShareBase: 'net', retainerMonthly: null })
    expect(parseAgencyFee({ ...fee, internal_brand: false }).type).toBe('both')
  })
  it('internal profit has no agency fee', () => {
    const p = computeInternalProfit([order], S, parseAgencyFee(fee), 20, '2026-12-01', '2026-12-31', true)
    expect(p).toMatchObject({ agencyFee: 0, agencyRevShare: 0, agencyRetainer: 0, internalBrand: true })
    expect(p.profit).toBe(p.profitBeforeAgencyFee)
    expect(computeInternalProfit([order], S, parseAgencyFee(fee), 20, '2026-12-01', '2026-12-31').agencyFee).toBeGreaterThan(0)
  })
  it('the guide shows no agency fee', () => {
    const g = computeGuide({ breakEven: 2, breakEvenSource: 'margins', rows: [order], settings: S, agency: parseAgencyFee(fee), window: { from: '2026-11-01', to: '2026-11-30' }, unitsCostedPct: null, internalBrand: true })
    expect(g.text).toBe('Break-even: 2.00x. Internal brand: no agency fee.')
    expect(g.agencyFee).toBe('none')
    expect(g.note).not.toMatch(/agency fee is not used/)
  })
  it('PATCH: the fee fields are ignored for an internal brand (already, or being set now)', () => {
    const v = validateCostPatch({ internal_brand: true, agency_fee_type: 'rev_share', agency_rev_share_pct: 10, fulfillment_cost_per_item: 1 })
    if ('errors' in v) throw new Error(v.errors.join())
    expect(costPatchToSave(v.values, false)).toEqual({ values: { internal_brand: true, fulfillment_cost_per_item: 1 }, ignored: ['agency_fee_type', 'agency_rev_share_pct'] })
    const w = validateCostPatch({ agency_retainer_monthly: 1800 })
    if ('errors' in w) throw new Error(w.errors.join())
    expect(costPatchToSave(w.values, true)).toEqual({ values: {}, ignored: ['agency_retainer_monthly'] })
    expect(costPatchToSave(w.values, false).values).toEqual({ agency_retainer_monthly: 1800 })
    // Turning the flag off lets the fee be saved again in the same patch.
    const x = validateCostPatch({ internal_brand: false, agency_fee_type: 'retainer' })
    if ('errors' in x) throw new Error(x.errors.join())
    expect(costPatchToSave(x.values, true).ignored).toEqual([])
    expect('errors' in validateCostPatch({ internal_brand: 'yes' })).toBe(true)
  })
  it('left out of "Revenue since GCG" (the GCG revenue report and its totals)', () => {
    const src = read('src', 'routes', 'reports.ts')
    const since = src.slice(src.indexOf('const { rows: sinceRows }'), src.indexOf('const sinceClients'))
    expect(since).toMatch(/AND NOT c\.internal_brand/)
  })
})

describe('agency fee settings support the two client setups', () => {
  it('rev share 10% of GROSS sales (BlackB4U, DW Appeal, IKO)', () => {
    const v = validateCostPatch({ agency_fee_type: 'rev_share', agency_rev_share_pct: 10, agency_rev_share_base: 'gross' })
    expect(v).toEqual({ values: { agency_fee_type: 'rev_share', agency_rev_share_pct: 10, agency_rev_share_base: 'gross' } })
    const s = parseAgencyFee({ agency_fee_type: 'rev_share', agency_rev_share_pct: '10.000', agency_rev_share_base: 'gross', agency_retainer_monthly: null })
    expect(revShareForOrder(s, { sales: 100, grossSales: 120, netSales: 100 })).toBeCloseTo(12)
    expect(retainerForRange(s, '2026-12-01', '2026-12-31')).toBe(0)
  })
  it('a $1,800 a month retainer with no rev share (NBB)', () => {
    const v = validateCostPatch({ agency_fee_type: 'retainer', agency_retainer_monthly: 1800, agency_rev_share_pct: null })
    expect(v).toEqual({ values: { agency_fee_type: 'retainer', agency_retainer_monthly: 1800, agency_rev_share_pct: null } })
    const s = parseAgencyFee({ agency_fee_type: 'retainer', agency_rev_share_pct: null, agency_rev_share_base: 'net', agency_retainer_monthly: '1800.00' })
    expect(retainerForRange(s, '2026-12-01', '2026-12-31')).toBeCloseTo(1800)
    expect(revShareForOrder(s, { sales: 100, grossSales: 120, netSales: 100 })).toBe(0)
  })
})
