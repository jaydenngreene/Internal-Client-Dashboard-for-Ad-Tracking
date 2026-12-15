import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { costOrderQuery, graphqlOrderFee, parseGraphqlLineItems, parseRestLineItems, saveWebhookOrderLines, upsertLineItems, upsertOrderFee, UPSERT_LINE_SQL } from '../lineItems'

const rest = [
  { id: 111, product_id: 9, variant_id: 77, sku: 'CAP-1', title: 'Cap', variant_title: null, quantity: 2, price: '30.00', discount_allocations: [{ amount: '5.00' }, { amount: '1.50' }] },
  { id: 112, product_id: 10, variant_id: 78, sku: '', title: 'Gift card', variant_title: '$25', quantity: 1, price: '25.00', gift_card: true, total_discount: '0.00' },
]

describe('line item parsing', () => {
  it('REST (orders webhook): ids, quantity, price, every discount on the line', () => {
    const [cap, gift] = parseRestLineItems(rest)
    expect(cap).toEqual({
      shopifyLineId: '111', productId: '9', variantId: '77', sku: 'CAP-1', title: 'Cap', variantTitle: null,
      quantity: 2, unitPrice: 30, lineDiscount: 6.5, giftCard: false, unitCost: null,
    })
    expect(gift.giftCard).toBe(true)
    expect(gift.sku).toBeNull()
  })
  it('REST without allocations falls back to total_discount', () => {
    expect(parseRestLineItems([{ id: 1, price: '10', quantity: 1, total_discount: '2.00' }])[0].lineDiscount).toBe(2)
  })
  it('Admin GraphQL: gids become ids; cost and variant only when read_products was granted', () => {
    const withProducts = parseGraphqlLineItems({
      lineItems: { nodes: [{
        id: 'gid://shopify/LineItem/5', sku: 'H-L', title: 'Hoodie', variantTitle: 'Large', quantity: 1,
        originalUnitPriceSet: { shopMoney: { amount: '89.00' } },
        discountAllocations: [{ allocatedAmountSet: { shopMoney: { amount: '8.90' } } }],
        variant: { id: 'gid://shopify/ProductVariant/42', inventoryItem: { unitCost: { amount: '31.25' } } },
        product: { id: 'gid://shopify/Product/7' },
      }] },
    })
    expect(withProducts[0]).toMatchObject({ shopifyLineId: '5', variantId: '42', productId: '7', unitPrice: 89, lineDiscount: 8.9, unitCost: 31.25 })
    const without = parseGraphqlLineItems({ lineItems: { nodes: [{ id: 'gid://shopify/LineItem/6', title: 'Cap', quantity: 3, originalUnitPriceSet: { shopMoney: { amount: '30.0' } } }] } })
    expect(without[0]).toMatchObject({ variantId: null, productId: null, unitCost: null, quantity: 3 })
  })
  it('the order query asks for variants and costs only with read_products + read_inventory', () => {
    expect(costOrderQuery(false)).not.toMatch(/variant \{|inventoryItem|product \{/)
    expect(costOrderQuery(true)).toMatch(/inventoryItem \{ unitCost/)
    expect(costOrderQuery(true)).toMatch(/transactions\(first: 20\) \{ kind status gateway fees/)
  })
  it('the fee comes from the order transactions', () => {
    expect(graphqlOrderFee({ transactions: [{ kind: 'SALE', status: 'SUCCESS', gateway: 'shopify_payments', fees: [{ amount: { amount: '2.91' } }] }] })).toEqual({ amount: 2.91, gateways: ['shopify_payments'] })
    expect(graphqlOrderFee({ transactions: [{ kind: 'AUTHORIZATION', status: 'SUCCESS', gateway: 'shopify_payments', fees: [] }] })).toBeNull()
  })
})

/** An in-memory order_line_items keyed like the real unique index (client_id, shopify_line_id). */
function fakeTable() {
  const rows = new Map<string, unknown[]>()
  const q = vi.fn(async (sql: string, params: unknown[]) => {
    expect(sql).toBe(UPSERT_LINE_SQL)
    rows.set(`${params[1]}:${params[2]}`, params)
    return { rows: [] }
  })
  return { rows, q }
}

describe('upsert idempotence', () => {
  it('the SQL upserts on (client_id, shopify_line_id) and never replaces a cost at sale', () => {
    expect(UPSERT_LINE_SQL).toMatch(/ON CONFLICT \(client_id, shopify_line_id\) DO UPDATE/)
    expect(UPSERT_LINE_SQL).toMatch(/unit_cost_at_sale = CASE WHEN order_line_items\.cost_source = 'shopify'\s+OR/)
    expect(UPSERT_LINE_SQL).toMatch(/cost_source = CASE WHEN order_line_items\.cost_source = 'shopify'\s+OR/)
    expect(UPSERT_LINE_SQL).toMatch(/order_line_items\.cost_source = 'estimated_current' AND EXCLUDED\.cost_source IN \('estimated_product', 'manual_title', 'fallback_pct'\)/)
    // Cost at sale only within 48 hours of the order; later it is an estimate from the current cost.
    expect(UPSERT_LINE_SQL).toMatch(/interval '48 hours'\) AS at_sale/)
    expect(UPSERT_LINE_SQL).toMatch(/WHEN COALESCE\(x\.vc, \$13::numeric\) IS NOT NULL THEN 'estimated_current'/)
    // The manual title cost only for lines with no product id.
    expect(UPSERT_LINE_SQL).toMatch(/CASE WHEN \$4::text IS NULL THEN \(SELECT t\.unit_cost FROM client_title_costs/)
  })
  it('saving the same order twice (webhook retry, backfill re-run) leaves one row per line', async () => {
    const t = fakeTable()
    const lines = parseRestLineItems(rest)
    await upsertLineItems('c1', 'p1', '2026-12-10T15:00:00Z', lines, t.q)
    await upsertLineItems('c1', 'p1', '2026-12-10T15:00:00Z', lines, t.q)
    expect(t.rows.size).toBe(2)
    expect(t.q).toHaveBeenCalledTimes(4)
  })
  it('the fee upsert never replaces an actual fee with the fallback', async () => {
    const q = vi.fn(async () => ({ rows: [] }))
    await upsertOrderFee('c1', 'p1', null, q)
    expect(q).toHaveBeenCalledWith(expect.stringMatching(/WHEN order_payment_fees\.fee_source = 'shopify_payments' THEN 'shopify_payments'/), ['p1', 'c1', null, 'fallback_pct', null])
    await upsertOrderFee('c1', 'p1', { amount: 2.5, gateways: ['shopify_payments'] }, q)
    expect(q).toHaveBeenLastCalledWith(expect.any(String), ['p1', 'c1', 2.5, 'shopify_payments', 'shopify_payments'])
  })
})

describe('orders webhook', () => {
  it('finds the purchase just recorded and saves every line', async () => {
    const calls: string[] = []
    const q = vi.fn(async (sql: string) => {
      calls.push(sql)
      return /FROM purchases/.test(sql) ? { rows: [{ id: 'p1', purchased_at: new Date('2026-12-10T15:00:00Z') }] } : { rows: [] }
    })
    expect(await saveWebhookOrderLines('c1', '1001', rest, q)).toBe(2)
    expect(calls.filter((s) => s === UPSERT_LINE_SQL)).toHaveLength(2)
  })
  it('never throws (a failure is logged, the webhook still answers 200)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const q = vi.fn(async () => {
      throw new Error('relation "order_line_items" does not exist')
    })
    await expect(saveWebhookOrderLines('c1', '1001', rest, q)).resolves.toBe(0)
    err.mockRestore()
  })
  it('no purchase row (cancelled or skipped order): nothing saved', async () => {
    const q = vi.fn(async () => ({ rows: [] }))
    expect(await saveWebhookOrderLines('c1', '1001', rest, q)).toBe(0)
  })
})
