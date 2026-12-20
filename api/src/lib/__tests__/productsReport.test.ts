import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

vi.mock('../../db', () => ({ db: { query: vi.fn(async () => ({ rows: [] })) } }))

import { db } from '../../db'
import { buildProductRows, etWhen, getProductsReport, TOP_LIMIT, type ProductAggRow } from '../products/report'
import { productRoutes } from '../../routes/products'
import { neededFor } from '../access'
import { RESOLVERS } from '../ownership'

const CLIENT = '6d09ce49-0000-4000-8000-000000000001'
const query = db.query as unknown as ReturnType<typeof vi.fn>

const agg = (o: Partial<ProductAggRow> & { key: string }): ProductAggRow => ({
  title: o.key, units: 1, orders: 1, sales: 0, costKnown: 0, salesNoCost: 0, salesWithCost: 0, ...o,
})

describe('products: cost and profit per product', () => {
  it('uses real unit costs, falls back to the COGS % and says which', () => {
    const rows = buildProductRows(
      [
        agg({ key: 'real', units: 10, sales: 200, costKnown: 50, salesWithCost: 200 }),
        agg({ key: 'mixed', units: 4, sales: 100, costKnown: 10, salesWithCost: 40, salesNoCost: 60 }),
        agg({ key: 'pct', units: 2, sales: 100, salesNoCost: 100 }),
      ],
      20
    )
    expect(rows.map((r) => r.key)).toEqual(['real', 'mixed', 'pct'])
    expect(rows[0]).toMatchObject({ productCost: 50, profitAfterCost: 150, costBasis: 'real', shareOfSales: 50 })
    expect(rows[1]).toMatchObject({ productCost: 22, profitAfterCost: 78, costBasis: 'partly_cogs_pct', shareOfSales: 25 })
    expect(rows[2]).toMatchObject({ productCost: 20, profitAfterCost: 80, costBasis: 'cogs_pct' })
  })

  it('leaves cost and profit blank when a line has no cost and no COGS % is set', () => {
    const [r] = buildProductRows([agg({ key: 'x', sales: 30, costKnown: 5, salesWithCost: 10, salesNoCost: 20 })], null)
    expect(r).toMatchObject({ productCost: null, profitAfterCost: null, costBasis: 'unknown' })
  })

  it('sorts by sales, then units, and handles an empty range', () => {
    const rows = buildProductRows([agg({ key: 'a', sales: 10, units: 1 }), agg({ key: 'b', sales: 10, units: 3 }), agg({ key: 'c', sales: 50 })], 10)
    expect(rows.map((r) => r.key)).toEqual(['c', 'b', 'a'])
    expect(buildProductRows([], 10)).toEqual([])
  })

  it('shows times in Eastern, standard and daylight', () => {
    expect(etWhen('2026-12-20T18:04:00Z')).toBe('Dec 20, 1:04 PM ET')
    expect(etWhen('2026-07-04T16:30:00Z')).toBe('Jul 4, 12:30 PM ET')
  })
})

describe('products report', () => {
  beforeEach(() => query.mockReset())

  it('stops early for a client with no Shopify orders', async () => {
    query.mockResolvedValueOnce({ rows: [{ ok: false }] })
    const r = await getProductsReport(CLIENT, '2026-12-01', '2026-12-19')
    expect(r).toMatchObject({ shopify: false, top: [], recent: [], totals: { orders: 0 } })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('builds top sellers and recent sales, read-only, on ET days, no customer details', async () => {
    const aggRows = Array.from({ length: TOP_LIMIT + 5 }, (_, i) => ({
      key: `p${i}`, title: i === 0 ? '  ' : `Hat ${i}`, units: '2', orders: '1', sales: String(100 - i),
      cost_known: '10', sales_no_cost: '0', sales_with_cost: String(100 - i),
    }))
    query
      .mockResolvedValueOnce({ rows: [{ ok: true }] })
      .mockResolvedValueOnce({ rows: aggRows })
      .mockResolvedValueOnce({ rows: [{ orders: '40' }] })
      .mockResolvedValueOnce({ rows: [{ cogs_percent: '15' }] })
      .mockResolvedValueOnce({
        rows: [
          { purchased_at: new Date('2026-12-20T18:04:00Z'), title: 'Hat 1', variant_title: 'Default Title', quantity: 2, sales: '40.00', platform: 'facebook_ads', match_level: 'ad_id', campaign_name: 'TOF', ad_name: 'UGC A' },
          { purchased_at: new Date('2026-12-20T17:00:00Z'), title: 'Hat 2', variant_title: 'Red', quantity: 1, sales: '20', platform: null, match_level: null, campaign_name: null, ad_name: null },
        ],
      })
    const r = await getProductsReport(CLIENT, '2026-12-01', '2026-12-19')
    expect(r.top).toHaveLength(TOP_LIMIT)
    expect(r.totals).toMatchObject({ products: TOP_LIMIT + 5, orders: 40, units: (TOP_LIMIT + 5) * 2 })
    expect(r.top[0].title).toBe('(no product name)')
    expect(r.recent[0]).toMatchObject({ when: 'Dec 20, 1:04 PM ET', variantTitle: null, source: { campaignName: 'TOF', adName: 'UGC A' } })
    expect(r.recent[1]).toMatchObject({ variantTitle: 'Red', source: null })

    const sqls = query.mock.calls.map((c) => String(c[0]))
    for (const s of sqls) expect(s).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i)
    expect(sqls.join(' ')).not.toMatch(/email|first_name|last_name|customer/i)
    // Dec 1 00:00 ET = 05:00 UTC
    expect((query.mock.calls[1][1] as unknown[])[1]).toEqual(new Date('2026-12-01T05:00:00Z'))
  })
})

describe('products route', () => {
  beforeEach(() => query.mockReset())

  it('is a GET for anyone on the client and checks the dates', async () => {
    expect(RESOLVERS['/clients/:id/products']).toBe('client')
    expect(neededFor('GET', '/clients/:id/products')).toBe('view')
    const app = Fastify()
    await app.register(productRoutes)
    const bad = await app.inject({ method: 'GET', url: `/clients/${CLIENT}/products?from=2026-12-19&to=2026-12-01` })
    expect(bad.statusCode).toBe(400)
    const junk = await app.inject({ method: 'GET', url: `/clients/${CLIENT}/products?from=yesterday&to=2026-12-01` })
    expect(junk.statusCode).toBe(400)
    query.mockResolvedValueOnce({ rows: [{ ok: false }] })
    const ok = await app.inject({ method: 'GET', url: `/clients/${CLIENT}/products?from=2026-12-01&to=2026-12-19` })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ shopify: false, from: '2026-12-01', to: '2026-12-19' })
  })
})
