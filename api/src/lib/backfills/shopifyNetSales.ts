import { db } from '../../db'
import { shopifyAuth } from '../../jobs/shopifyAnalytics/run'
import { ShopifyOrderMoney, shopifySalesBreakdown, SalesBreakdown, UNCOVERED_SQL } from '../metrics/storeRevenue'

// Net sales backfill for Shopify purchases recorded before migration 127
// (2026-12-14). Reads orders with Admin GraphQL (a query, never a mutation)
// and computes the same breakdown the webhook now stores. --write fills
// purchases.net_sales and friends; the dry run prints old vs new per client.

const API_VERSION = '2025-10'
const BATCH = 50

type Money = { shopMoney?: { amount?: string | null } | null } | null | undefined
export interface GqlOrder {
  id: string
  taxesIncluded?: boolean | null
  currentSubtotalPriceSet?: Money
  currentTotalTaxSet?: Money
  currentTotalDiscountsSet?: Money
  totalShippingPriceSet?: Money
  lineItems?: {
    nodes: Array<{
      isGiftCard?: boolean | null
      quantity?: number | null
      originalUnitPriceSet?: Money
      taxLines?: Array<{ priceSet?: Money }> | null
      discountAllocations?: Array<{ allocatedAmountSet?: Money }> | null
    }>
  } | null
}

const amt = (m: Money): string | null => m?.shopMoney?.amount ?? null

/** Pure: Admin GraphQL order -> the REST-shaped money fields shopifySalesBreakdown reads. */
export function gqlOrderToMoney(o: GqlOrder): ShopifyOrderMoney {
  return {
    current_subtotal_price: amt(o.currentSubtotalPriceSet),
    current_total_tax: amt(o.currentTotalTaxSet),
    current_total_discounts: amt(o.currentTotalDiscountsSet),
    taxes_included: o.taxesIncluded ?? false,
    total_shipping_price_set: { shop_money: { amount: amt(o.totalShippingPriceSet) } },
    line_items: (o.lineItems?.nodes ?? []).map((l) => ({
      price: amt(l.originalUnitPriceSet),
      quantity: l.quantity ?? 1,
      gift_card: l.isGiftCard ?? false,
      tax_lines: (l.taxLines ?? []).map((t) => ({ price: amt(t.priceSet) })),
      discount_allocations: (l.discountAllocations ?? []).map((d) => ({ amount: amt(d.allocatedAmountSet) })),
    })),
  }
}

const ORDER_QUERY = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order {
  id taxesIncluded
  currentSubtotalPriceSet { shopMoney { amount } }
  currentTotalTaxSet { shopMoney { amount } }
  currentTotalDiscountsSet { shopMoney { amount } }
  totalShippingPriceSet { shopMoney { amount } }
  lineItems(first: 100) { nodes { isGiftCard quantity originalUnitPriceSet { shopMoney { amount } }
    taxLines { priceSet { shopMoney { amount } } }
    discountAllocations { allocatedAmountSet { shopMoney { amount } } } } }
} } }`

async function fetchOrders(domain: string, token: string, orderIds: string[]): Promise<GqlOrder[]> {
  const res = await fetch(`https://${domain}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query: ORDER_QUERY, variables: { ids: orderIds.map((id) => `gid://shopify/Order/${id}`) } }),
  })
  if (!res.ok) throw new Error(`Shopify ${domain} responded ${res.status}`)
  const body = (await res.json()) as { data?: { nodes: Array<GqlOrder | null> }; errors?: Array<{ message: string }> }
  if (body.errors?.length) throw new Error(`Shopify ${domain}: ${body.errors.map((e) => e.message).join('; ')}`)
  return (body.data?.nodes ?? []).filter((n): n is GqlOrder => !!n && !!n.id)
}

export interface NetSalesSummary {
  clientId: string
  orders: number
  found: number
  oldRevenue: number
  newNetSales: number
  error?: string
}

export async function backfillShopifyNetSales(opts: { write: boolean; days: number; clientId: string | null }): Promise<NetSalesSummary[]> {
  const { rows: clients } = await db.query<{ client_id: string }>(
    `SELECT client_id FROM client_integrations WHERE platform = 'shopify' AND ($1::uuid IS NULL OR client_id = $1)`,
    [opts.clientId]
  )
  const out: NetSalesSummary[] = []
  for (const { client_id } of clients) {
    const s: NetSalesSummary = { clientId: client_id, orders: 0, found: 0, oldRevenue: 0, newNetSales: 0 }
    try {
      const auth = await shopifyAuth(client_id)
      if (!auth) throw new Error('no Shopify Admin API access')
      const { rows: purchases } = await db.query<{ id: string; order_id: string; revenue: string; refunded: boolean }>(
        `SELECT id, order_id, revenue, refunded FROM purchases
         WHERE client_id = $1 AND processor = 'shopify' AND order_id ~ '^[0-9]+$' AND net_sales IS NULL
           AND ($2::int = 0 OR purchased_at >= NOW() - ($2 || ' days')::interval)`,
        [client_id, opts.days]
      )
      s.orders = purchases.length
      for (let i = 0; i < purchases.length; i += BATCH) {
        const batch = purchases.slice(i, i + BATCH)
        const orders = new Map((await fetchOrders(auth.domain, auth.token, batch.map((p) => p.order_id))).map((o) => [o.id.split('/').pop()!, o]))
        for (const p of batch) {
          const o = orders.get(p.order_id)
          if (!o) continue
          const b: SalesBreakdown = shopifySalesBreakdown(gqlOrderToMoney(o))
          s.found++
          if (!p.refunded) {
            s.oldRevenue += parseFloat(p.revenue)
            s.newNetSales += b.netSales
          }
          if (opts.write) {
            await db.query(
              `UPDATE purchases SET net_sales = $2, gross_sales = $3, discounts = $4, tax = $5, shipping = $6, taxes_included = $7, revenue_basis = 'net_sales'
               WHERE id = $1 AND net_sales IS NULL`,
              [p.id, b.netSales, b.grossSales, b.discounts, b.tax, b.shipping, b.taxesIncluded]
            )
          }
        }
      }
    } catch (err) {
      s.error = (err as Error).message
    }
    out.push(s)
  }
  return out
}

/**
 * Non-Shopify purchases (Stripe, PayPal, ...) and demo clients' sample rows
 * have no Shopify breakdown: their stored amount is accepted as net sales
 * (revenue_basis 'processor_amount'). Returns the rows (to be) marked.
 */
export async function markProcessorAmounts(opts: { write: boolean; clientId: string | null }): Promise<number> {
  const where = `p.net_sales IS NULL AND ($1::uuid IS NULL OR p.client_id = $1)
    AND (p.processor IS DISTINCT FROM 'shopify' OR EXISTS (SELECT 1 FROM clients c WHERE c.id = p.client_id AND c.is_demo))`
  if (!opts.write) {
    const { rows } = await db.query<{ n: string }>(`SELECT COUNT(*) AS n FROM purchases p WHERE ${where}`, [opts.clientId])
    return parseInt(rows[0]?.n ?? '0', 10)
  }
  const res = await db.query(`UPDATE purchases p SET net_sales = p.revenue, revenue_basis = 'processor_amount' WHERE ${where}`, [opts.clientId])
  return res.rowCount ?? 0
}

export interface CoverageRow {
  clientId: string
  name: string
  purchases: number
  uncovered: number
  /** Up to 5 Kado purchase ids (internal uuids, no order numbers or emails). */
  sample: string[]
}

/** Read-only: purchases still on the old amount, per client. Target: 0 everywhere. */
export async function netSalesCoverage(clientId: string | null = null): Promise<{ rows: CoverageRow[]; total: number; uncovered: number }> {
  const sql = (uncovered: string) =>
    `SELECT p.client_id, c.name, COUNT(*) AS purchases,
            COUNT(*) FILTER (WHERE ${uncovered}) AS uncovered,
            (ARRAY_AGG(p.id::text ORDER BY p.purchased_at DESC) FILTER (WHERE ${uncovered}))[1:5] AS sample
     FROM purchases p JOIN clients c ON c.id = p.client_id
     WHERE ($1::uuid IS NULL OR p.client_id = $1)
     GROUP BY p.client_id, c.name ORDER BY c.name`
  type Row = { client_id: string; name: string; purchases: string; uncovered: string; sample: string[] | null }
  let rows: Row[]
  try {
    rows = (await db.query<Row>(sql(UNCOVERED_SQL), [clientId])).rows
  } catch (err) {
    // Before migration 127 there is no net_sales column: nothing is covered.
    if ((err as { code?: string }).code !== '42703') throw err
    rows = (await db.query<Row>(sql('TRUE'), [clientId])).rows
  }
  const out = rows.map((r) => ({
    clientId: r.client_id,
    name: r.name,
    purchases: parseInt(r.purchases, 10),
    uncovered: parseInt(r.uncovered, 10),
    sample: r.sample ?? [],
  }))
  return { rows: out, total: out.reduce((t, r) => t + r.purchases, 0), uncovered: out.reduce((t, r) => t + r.uncovered, 0) }
}

/** Pure: the --coverage printout. Exit code 0 only when nothing is uncovered. */
export function coverageReport(c: { rows: CoverageRow[]; total: number; uncovered: number }): { lines: string[]; exitCode: number } {
  const pct = c.total ? ((100 * (c.total - c.uncovered)) / c.total).toFixed(1) : '100.0'
  const lines = [
    'Net sales coverage (purchases still on the old amount; target 0):',
    ...c.rows.map((r) => `  ${r.name}: ${r.uncovered} of ${r.purchases} uncovered${r.sample.length ? ` (e.g. purchase ${r.sample.join(', ')})` : ''}`),
    `TOTAL: ${c.uncovered} of ${c.total} uncovered (${pct}% covered). ` +
      (c.uncovered === 0 ? 'OK to set METRICS_REVENUE_BASIS=net_sales.' : 'NOT ready: the switch will refuse and stay on total_price.'),
  ]
  return { lines, exitCode: c.uncovered === 0 ? 0 : 1 }
}
