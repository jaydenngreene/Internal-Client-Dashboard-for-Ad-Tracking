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
  const old = { hoursSinceSale: 500, hasProductId: true }
  it('a deleted variant uses the median of the product\'s current variant costs', () => {
    expect(medianCost([12, 10, 30])).toBe(12)
    expect(medianCost([10, 12.5, null, 14, 30])).toBe(13.25)
    expect(medianCost([])).toBeNull()
    expect(resolveLineCost({ ...old, currentVariantCost: null, productMedianCost: medianCost([10, 12, 14]) })).toEqual({ unitCost: 12, source: 'estimated_product' })
  })
  it('a variant that exists (with a cost) still wins', () => {
    expect(resolveLineCost({ ...old, currentVariantCost: 9, productMedianCost: 12 })).toEqual({ unitCost: 9, source: 'estimated_current' })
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
  it('labelled "estimated from current cost" and counted with the estimates', () => {
    expect(COST_SOURCE_LABEL.estimated_product).toBe('estimated from current cost')
    const c = orderCogs([{ quantity: 2, unitPrice: 50, lineDiscount: 0, unitCost: 12, costSource: 'estimated_product' }], 30)
    expect(c).toMatchObject({ unitsCosted: 2, unitsEstimated: 2 })
    const cov = unitsCoverage([{ units: 1, source: 'estimated_product' }, { units: 1, source: 'estimated_current' }, { units: 2, source: 'shopify' }])
    expect(cov.text).toBe('Unit costs: 50% cost at sale, 50% estimated from current cost.')
  })
})

describe('the SQL keeps the same order', () => {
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
    expect(REFRESH_LINE_COSTS_SQL).toMatch(/COALESCE\(cur, pm, manual\) AS cost/)
    expect(REFRESH_LINE_COSTS_SQL.match(/l\.cost_source <> 'shopify'/g)).toHaveLength(2)
  })
  it('migration 164 widens the CHECK and seeds nothing', () => {
    const sql = readFileSync(join(api, 'migrations', '164_cost_source_estimated_product.sql'), 'utf8')
    expect(sql).toMatch(/CHECK \(cost_source IN \('shopify', 'estimated_current', 'estimated_product', 'manual_title', 'fallback_pct'\)\)/)
    expect(sql).not.toMatch(/UPDATE|INSERT|CONCURRENTLY|\u2014/i)
  })
})
