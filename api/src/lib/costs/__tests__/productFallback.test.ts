import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { COST_SOURCE_LABEL, medianCost, resolveLineCost } from '../lineCost'
import { orderCogs } from '../math'
import { unitsCoverage } from '../report'
import { PRODUCT_MEDIAN_LOOKUP, UPSERT_LINE_SQL } from '../lineItems'
import { REFRESH_LINE_COSTS_SQL } from '../sync'

const api = join(__dirname, '..', '..', '..', '..')

describe('product-level estimate when the variant was deleted', () => {
  const old = { hoursSinceSale: 500, hasProductId: true, noVariantData: true }
  it('a deleted variant uses the median of the product\'s current variant costs', () => {
    expect(medianCost([12, 10, 30])).toBe(12)
    expect(medianCost([10, 12.5, null, 14, 30])).toBe(13.25)
    expect(medianCost([])).toBeNull()
    expect(resolveLineCost({ ...old, currentVariantCost: null, productMedianCost: medianCost([10, 12, 14]) })).toEqual({ unitCost: 12, source: 'estimated_product' })
  })
  it('a variant that exists (with a cost) still wins', () => {
    expect(resolveLineCost({ ...old, noVariantData: false, currentVariantCost: 9, productMedianCost: 12 })).toEqual({ unitCost: 9, source: 'estimated_current' })
    // The variant exists but its cost was removed: no product estimate, the COGS %.
    expect(resolveLineCost({ ...old, noVariantData: false, currentVariantCost: null, productMedianCost: 12 })).toEqual({ unitCost: null, source: 'fallback_pct' })
  })
  it('a saved cost at sale is never replaced', () => {
    expect(resolveLineCost({ ...old, saved: { unitCost: 7, source: 'shopify' }, productMedianCost: 12 })).toEqual({ unitCost: 7, source: 'shopify' })
  })
  it('the product estimate is never a cost at sale, even for a new order', () => {
    expect(resolveLineCost({ ...old, hoursSinceSale: 2, productMedianCost: 12 })).toEqual({ unitCost: 12, source: 'estimated_product' })
  })
  it('the manual title cost still applies when there is no product id; the product estimate wins over it otherwise', () => {
    expect(resolveLineCost({ ...old, hasProductId: false, productMedianCost: 12, manualTitleCost: 5 })).toEqual({ unitCost: 5, source: 'manual_title' })
    expect(resolveLineCost({ ...old, productMedianCost: 12, manualTitleCost: 5 })).toEqual({ unitCost: 12, source: 'estimated_product' })
  })
  it('a saved estimate is kept when Kado has no variant data now (no read_products), not wiped to the COGS %', () => {
    expect(resolveLineCost({ ...old, saved: { unitCost: 11, source: 'estimated_current' } })).toEqual({ unitCost: 11, source: 'estimated_current' })
    // ...and not replaced by a product estimate.
    expect(resolveLineCost({ ...old, saved: { unitCost: 11, source: 'estimated_current' }, productMedianCost: 14 })).toEqual({ unitCost: 11, source: 'estimated_current' })
    expect(resolveLineCost({ ...old, saved: { unitCost: 11, source: 'estimated_product' } })).toEqual({ unitCost: 11, source: 'estimated_product' })
    // The variant's cost was removed in Shopify (row exists, no cost): back to the COGS %.
    expect(resolveLineCost({ ...old, saved: { unitCost: 11, source: 'estimated_current' }, noVariantData: false, currentVariantCost: null })).toEqual({ unitCost: null, source: 'fallback_pct' })
  })
  it('labelled "estimated from current cost" and counted with the estimates', () => {
    expect(COST_SOURCE_LABEL.estimated_product).toBe('estimated from current cost')
    const c = orderCogs([{ quantity: 2, unitPrice: 50, lineDiscount: 0, unitCost: 12, costSource: 'estimated_product' }], 30)
    expect(c).toMatchObject({ unitsCosted: 2, unitsEstimated: 2 })
    const cov = unitsCoverage([{ units: 1, source: 'estimated_product' }, { units: 1, source: 'estimated_current' }, { units: 2, source: 'shopify' }])
    expect(cov.text).toBe('Unit costs: 50% cost at sale, 50% estimated from current cost.')
  })
})

describe('the SQL keeps the same order', () => {
  it('the product estimate falls back to the product\'s other costed lines (never product or manual estimates)', () => {
    const q = PRODUCT_MEDIAN_LOOKUP('$c', '$p')
    expect(q).toMatch(/FROM order_line_items k/)
    expect(q).toMatch(/k\.cost_source IN \('shopify', 'estimated_current'\)/)
    expect(REFRESH_LINE_COSTS_SQL).toMatch(/WHEN old_source = 'estimated_current' AND no_variant_data AND old_cost IS NOT NULL THEN old_cost/)
    // Only when the variant has no variant_costs row.
    expect(REFRESH_LINE_COSTS_SQL).toMatch(/l\.product_id IS NOT NULL AND vc\.variant_id IS NULL/)
    expect(UPSERT_LINE_SQL).toMatch(/NOT EXISTS \(SELECT 1 FROM variant_costs ve WHERE ve\.client_id = \$2::uuid AND ve\.variant_id = \$5::text\)/)
  })
  it('median of current variants, rounded to the column scale (idempotent refresh)', () => {
    const q = PRODUCT_MEDIAN_LOOKUP('$c', '$p')
    expect(q).toMatch(/ROUND\(\(percentile_cont\(0\.5\) WITHIN GROUP \(ORDER BY pm\.unit_cost\)\)::numeric, 4\)/)
    expect(q).toMatch(/pm\.updated_at >= \(SELECT MAX\(z\.updated_at\) FROM variant_costs z WHERE z\.client_id = \$c\) - interval '1 day'/)
  })
  it('insert and refresh: variant, then product, then manual title', () => {
    for (const sql of [UPSERT_LINE_SQL, REFRESH_LINE_COSTS_SQL]) {
      expect(sql.indexOf("THEN 'estimated_current'")).toBeLessThan(sql.indexOf("THEN 'estimated_product'"))
      expect(sql.indexOf("THEN 'estimated_product'")).toBeLessThan(sql.indexOf("THEN 'manual_title'"))
    }
    const cost = REFRESH_LINE_COSTS_SQL.slice(REFRESH_LINE_COSTS_SQL.indexOf('n AS ('))
    expect(cost.indexOf('THEN cur')).toBeLessThan(cost.indexOf('THEN pm'))
    expect(cost.indexOf('THEN pm')).toBeLessThan(cost.indexOf('ELSE manual END AS cost'))
    expect(REFRESH_LINE_COSTS_SQL.match(/l\.cost_source <> 'shopify'/g)).toHaveLength(2)
  })
  it('migration 164 widens the CHECK and seeds nothing', () => {
    const sql = readFileSync(join(api, 'migrations', '164_cost_source_estimated_product.sql'), 'utf8')
    expect(sql).toMatch(/CHECK \(cost_source IN \('shopify', 'estimated_current', 'estimated_product', 'manual_title', 'fallback_pct'\)\)/)
    expect(sql).not.toMatch(/UPDATE|INSERT|CONCURRENTLY|\u2014/i)
  })
})
