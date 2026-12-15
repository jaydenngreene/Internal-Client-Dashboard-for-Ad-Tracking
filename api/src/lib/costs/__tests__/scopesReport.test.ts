import { describe, expect, it, vi, beforeEach } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
vi.mock('../../../jobs/shopifyAnalytics/run', () => ({ shopifyAuth: vi.fn(async () => ({ domain: 'shop.myshopify.com', token: 'test' })) }))
import { db } from '../../../db'
import { adminGraphql, canReadUnitCosts, missingCostScopes, missingScopeText, type FetchLike } from '../shopifyAdmin'
import { syncClientCosts } from '../sync'
import { costLines, unitsCoverage } from '../report'
import { validateCostPatch } from '../settings'

const EM_DASH = /—/

/** A fake Shopify: answers the scopes query, records every query sent. */
function fakeShopify(scopes: string[]) {
  const sent: string[] = []
  const f: FetchLike = async (_url, init) => {
    const { query } = JSON.parse(init.body) as { query: string }
    sent.push(query)
    let data: unknown = {}
    if (/currentAppInstallation/.test(query)) data = { currentAppInstallation: { accessScopes: scopes.map((handle) => ({ handle })) } }
    else if (/productVariants/.test(query)) data = { productVariants: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'gid://shopify/ProductVariant/1', title: 'Default Title', product: { id: 'gid://shopify/Product/2', title: 'Cap' }, inventoryItem: { unitCost: { amount: '4.30', currencyCode: 'USD' } } }] } }
    else if (/nodes\(ids/.test(query)) data = { nodes: [] }
    return { ok: true, status: 200, json: async () => ({ data }) }
  }
  return { f, sent }
}

describe('missing Shopify scopes', () => {
  it('lists the cost scopes the app lacks, in order', () => {
    expect(missingCostScopes(['read_orders', 'read_reports'])).toEqual(['read_products', 'read_inventory', 'read_all_orders'])
    expect(missingCostScopes(['read_orders', 'read_products', 'read_inventory', 'read_all_orders'])).toEqual([])
    expect(canReadUnitCosts(['read_products'])).toBe(false)
    expect(canReadUnitCosts(['read_products', 'read_inventory'])).toBe(true)
  })
  it('says what is missing and what Kado does instead', () => {
    expect(missingScopeText(['read_products', 'read_inventory', 'read_all_orders'])).toBe(
      "Kado's Shopify app is missing read_products and read_inventory, so product costs can't be read and the COGS % is used; missing read_all_orders, so only about the last 60 days of orders can be backfilled."
    )
    expect(missingScopeText([])).toBeNull()
  })
  it('Admin GraphQL is read-only: mutations are refused before sending', async () => {
    const f = vi.fn()
    await expect(adminGraphql({ domain: 'x.myshopify.com', token: 't' }, 'mutation { productUpdate(input: {}) { userErrors { message } } }', {}, f as unknown as FetchLike)).rejects.toThrow(/read-only/)
    expect(f).not.toHaveBeenCalled()
  })
})

describe('missing-scope degradation in the daily cost sync', () => {
  const q = vi.mocked(db.query)
  beforeEach(() => {
    q.mockReset()
    q.mockResolvedValue({ rows: [], rowCount: 0 } as never)
  })
  it('without read_products / read_inventory: no variant sync, fees still checked, missing scopes recorded', async () => {
    const s = fakeShopify(['read_orders', 'read_reports'])
    const r = await syncClientCosts('c1', s.f)
    expect(r.error).toBeUndefined()
    expect(r.variants).toBeNull()
    expect(r.missingScopes).toEqual(['read_products', 'read_inventory', 'read_all_orders'])
    expect(s.sent.some((x) => /productVariants/.test(x))).toBe(false)
    const state = q.mock.calls.find(([sql]) => /INSERT INTO shopify_cost_sync_state/.test(String(sql)))!
    expect(state[1]).toEqual(['c1', ['read_orders', 'read_reports'], ['read_products', 'read_inventory', 'read_all_orders'], null, null, 0, null])
  })
  it('with them: variant costs are synced and lines without a cost are filled', async () => {
    const s = fakeShopify(['read_orders', 'read_products', 'read_inventory'])
    const r = await syncClientCosts('c1', s.f)
    expect(r).toMatchObject({ variants: 1, withCost: 1, missingScopes: ['read_all_orders'] })
    expect(q.mock.calls.some(([sql]) => /INSERT INTO variant_costs/.test(String(sql)))).toBe(true)
    expect(q.mock.calls.some(([sql]) => /UPDATE order_line_items l SET unit_cost_at_sale = n.cost/.test(String(sql)))).toBe(true)
  })
})

describe('brief and /daily cost lines', () => {
  const base = {
    breakEven: { roas: 1.6, source: 'real_orders' as const, orders: 143, unitsCostedPct: 62.5, ordersWithActualFeePct: 91, reason: null },
    missingCost: { top: [{ title: 'Hoodie (Large)', units: 9, pct: 5.1 }, { title: 'Cap', units: 1, pct: 0.6 }], more: 3, totalUnits: 176 },
    missingScopes: ['read_products', 'read_inventory'],
    shopifyApp: true,
    coverage: unitsCoverage([
      { units: 100, source: 'shopify' },
      { units: 10, source: 'estimated_current' },
      { units: 66, source: 'fallback_pct' },
    ]),
  }
  it('break-even source, % of units with a cost, top products with no cost, the missing scope', () => {
    const lines = costLines(base)
    expect(lines[0]).toBe('Break-even 1.60x from 143 real orders (last 30 settled days). Unit costs: 56.8% cost at sale, 5.7% estimated from current cost; 37.5% use the COGS %.')
    expect(lines[1]).toBe('No Shopify cost, COGS % used: Hoodie (Large) 9 units (5.1%), Cap 1 unit (0.6%), +3 more.')
    expect(lines[2]).toMatch(/missing read_products and read_inventory/)
  })
  it('margin source says why real orders were not used', () => {
    expect(costLines({ ...base, breakEven: { ...base.breakEven, source: 'margins', reason: '12 real orders with line items in the last 30 settled days (needs 20)' } })[0]).toBe(
      'Break-even 1.60x from the margin % settings (12 real orders with line items in the last 30 settled days (needs 20)).'
    )
  })
  it('no Shopify app (IKO today): no scope line', () => {
    expect(costLines({ ...base, shopifyApp: false }).some((l) => /Shopify app/.test(l))).toBe(false)
  })
  it('no em dashes in any user text', () => {
    const all = [
      ...costLines(base),
      ...costLines({ ...base, breakEven: { ...base.breakEven, source: 'margins', reason: 'x' } }),
      missingScopeText(['read_products', 'read_inventory', 'read_all_orders'])!,
    ]
    for (const l of all) expect(l).not.toMatch(EM_DASH)
  })
})

describe('cost settings PATCH validation', () => {
  it('accepts the agency fee and per item fulfillment, clears with null', () => {
    expect(validateCostPatch({ agency_fee_type: 'both', agency_rev_share_pct: 8, agency_rev_share_base: 'gross', agency_retainer_monthly: '2500', fulfillment_cost_per_item: null })).toEqual({
      values: { agency_fee_type: 'both', agency_rev_share_pct: 8, agency_rev_share_base: 'gross', agency_retainer_monthly: 2500, fulfillment_cost_per_item: null },
    })
  })
  it('refuses unknown keys, bad types and out of range values', () => {
    const r = validateCostPatch({ agency_fee_type: 'percent', agency_rev_share_pct: 150, cogs_percent: 3, 'x; DROP TABLE clients': 1 })
    expect('errors' in r && r.errors).toEqual([
      'agency_fee_type must be one of none, rev_share, retainer, both',
      'agency_rev_share_pct must be a number from 0 to 100',
      'Unknown setting: cogs_percent',
      'Unknown setting: x; DROP TABLE clients',
    ])
    expect(validateCostPatch(null)).toEqual({ errors: ['Body must be an object'] })
  })
})
