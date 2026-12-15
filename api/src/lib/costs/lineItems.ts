import { db } from '../../db'
import { actualPaymentFee, type FeeTransaction } from './math'
import { SALE_WINDOW_HOURS } from './lineCost'
import { adminGraphql, type FetchLike, type ShopifyAuth } from './shopifyAdmin'

// Order line items (2026-12-14, fix/costs, migration 160). Every line of every
// Shopify order, from the orders webhook (REST shape) and the backfill and
// daily catch-up (Admin GraphQL shape). Upserts are keyed on
// (client_id, shopify_line_id), so a webhook retry or a re-run of the
// backfill never adds a line twice. purchases.product (the first line's
// title) is unchanged.

export interface ParsedLine {
  shopifyLineId: string
  productId: string | null
  variantId: string | null
  sku: string | null
  title: string | null
  variantTitle: string | null
  quantity: number
  unitPrice: number
  lineDiscount: number
  giftCard: boolean
  /** The variant's Shopify unit cost read with the order (GraphQL with read_products + read_inventory). Cost at sale only when read within SALE_WINDOW_HOURS. */
  unitCost: number | null
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''))
  return Number.isFinite(n) ? n : 0
}
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}
const idStr = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v).split('/').pop() ?? null)
const r2 = (n: number) => Math.round(n * 100) / 100

export interface RestLineItem {
  id: number | string
  product_id?: number | string | null
  variant_id?: number | string | null
  sku?: string | null
  title?: string | null
  variant_title?: string | null
  quantity?: number | null
  price?: string | number | null
  gift_card?: boolean | null
  total_discount?: string | number | null
  discount_allocations?: Array<{ amount?: string | number | null }> | null
}

/** Pure: the orders webhook's line_items. */
export function parseRestLineItems(lines: RestLineItem[] | null | undefined): ParsedLine[] {
  return (lines ?? [])
    .filter((l) => l && l.id !== undefined && l.id !== null)
    .map((l) => {
      const allocated = (l.discount_allocations ?? []).reduce((s, d) => s + num(d?.amount), 0)
      return {
        shopifyLineId: String(l.id),
        productId: idStr(l.product_id),
        variantId: idStr(l.variant_id),
        sku: l.sku || null,
        title: l.title ?? null,
        variantTitle: l.variant_title ?? null,
        quantity: Math.max(0, Math.round(num(l.quantity ?? 1))),
        unitPrice: r2(num(l.price)),
        lineDiscount: r2(l.discount_allocations && l.discount_allocations.length ? allocated : num(l.total_discount)),
        giftCard: l.gift_card === true,
        unitCost: null,
      }
    })
}

type Money = { shopMoney?: { amount?: string | null } | null } | null | undefined
const amt = (m: Money) => m?.shopMoney?.amount ?? null

export interface GqlLineItem {
  id: string
  sku?: string | null
  title?: string | null
  variantTitle?: string | null
  quantity?: number | null
  isGiftCard?: boolean | null
  originalUnitPriceSet?: Money
  discountAllocations?: Array<{ allocatedAmountSet?: Money }> | null
  variant?: { id?: string | null; inventoryItem?: { unitCost?: { amount?: string | null } | null } | null } | null
  product?: { id?: string | null } | null
}

export interface GqlCostOrder {
  id: string
  createdAt?: string
  lineItems?: { nodes: GqlLineItem[] } | null
  transactions?: Array<{
    kind?: string | null
    status?: string | null
    gateway?: string | null
    fees?: Array<{ amount?: { amount?: string | null } | null }> | null
  }> | null
}

/** Pure: Admin GraphQL order lines. Product and variant ids and costs only come with read_products. */
export function parseGraphqlLineItems(o: Pick<GqlCostOrder, 'lineItems'>): ParsedLine[] {
  return (o.lineItems?.nodes ?? []).map((l) => ({
    shopifyLineId: idStr(l.id)!,
    productId: idStr(l.product?.id),
    variantId: idStr(l.variant?.id),
    sku: l.sku || null,
    title: l.title ?? null,
    variantTitle: l.variantTitle ?? null,
    quantity: Math.max(0, Math.round(num(l.quantity ?? 1))),
    unitPrice: r2(num(amt(l.originalUnitPriceSet))),
    lineDiscount: r2((l.discountAllocations ?? []).reduce((s, d) => s + num(amt(d.allocatedAmountSet)), 0)),
    giftCard: l.isGiftCard === true,
    unitCost: numOrNull(l.variant?.inventoryItem?.unitCost?.amount),
  }))
}

/** Pure: the order's actual Shopify Payments fee, or null. */
export function graphqlOrderFee(o: Pick<GqlCostOrder, 'transactions'>): { amount: number; gateways: string[] } | null {
  return actualPaymentFee((o.transactions ?? []) as FeeTransaction[])
}

/** The order query. Variant ids and unit costs are asked for only when the scopes allow it. */
export function costOrderQuery(withProducts: boolean): string {
  const variant = withProducts ? ' variant { id inventoryItem { unitCost { amount } } } product { id }' : ''
  return `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order {
  id createdAt
  lineItems(first: 100) { nodes { id sku title variantTitle quantity isGiftCard
    originalUnitPriceSet { shopMoney { amount } }
    discountAllocations { allocatedAmountSet { shopMoney { amount } } }${variant} } }
  transactions(first: 20) { kind status gateway fees { amount { amount } } }
} } }`
}

export async function fetchCostOrders(auth: ShopifyAuth, orderIds: string[], withProducts: boolean, f?: FetchLike): Promise<Map<string, GqlCostOrder>> {
  const d = await adminGraphql<{ nodes: Array<GqlCostOrder | null> }>(
    auth,
    costOrderQuery(withProducts),
    { ids: orderIds.map((id) => `gid://shopify/Order/${id}`) },
    f
  )
  const out = new Map<string, GqlCostOrder>()
  for (const n of d.nodes ?? []) if (n && n.id) out.set(n.id.split('/').pop()!, n)
  return out
}

type Query = (sql: string, params: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number | null }>
const defaultQuery: Query = (sql, params) => db.query(sql, params)

/** Manual cost for a title: the exact variant first, then the whole title. $client, $title, $variant_title. */
export const TITLE_COST_LOOKUP = (client: string, title: string, variant: string) =>
  `SELECT t.unit_cost FROM client_title_costs t WHERE t.client_id = ${client} AND t.title_key = kado_title_key(${title})
     AND t.variant_key IN (kado_variant_key(${variant}), '') ORDER BY (t.variant_key = '') LIMIT 1`

/**
 * Median of a product's CURRENT variant costs: rows the last variant sync
 * touched (updated within a day of the client's newest variant_costs row), so
 * variants deleted in Shopify are left out. $client, $product.
 */
export const PRODUCT_MEDIAN_LOOKUP = (client: string, product: string) =>
  `SELECT COALESCE(
     (SELECT ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY pm.unit_cost))::numeric, 4) FROM variant_costs pm
       WHERE pm.client_id = ${client} AND pm.product_id = ${product} AND pm.unit_cost IS NOT NULL
         AND pm.updated_at >= (SELECT MAX(z.updated_at) FROM variant_costs z WHERE z.client_id = ${client}) - interval '1 day'),
     ${PRODUCT_LINES_MEDIAN(client, product)})`

/**
 * Second source for the product estimate, when variant_costs has nothing
 * for the product (stores without read_products): the median unit cost of
 * the product's other order lines that have a cost at sale or a variant
 * estimate. Product and manual estimates are not inputs, so the refresh
 * stays idempotent.
 */
export const PRODUCT_LINES_MEDIAN = (client: string, product: string) =>
  `(SELECT ROUND((percentile_cont(0.5) WITHIN GROUP (ORDER BY k.unit_cost_at_sale))::numeric, 4) FROM order_line_items k
     WHERE k.client_id = ${client} AND k.product_id = ${product} AND k.unit_cost_at_sale IS NOT NULL
       AND k.cost_source IN ('shopify', 'estimated_current'))`

// Precedence (lineCost.ts resolveLineCost): cost at sale (a Shopify cost read
// within SALE_WINDOW_HOURS of the order) > the variant's current cost
// (estimated_current) > the median of the product's current variant costs
// when the variant is gone (estimated_product) > the manual title cost (lines with no product id) >
// the COGS % (fallback_pct). A saved cost at sale is never replaced.
export const UPSERT_LINE_SQL = `INSERT INTO order_line_items
   (purchase_id, client_id, shopify_line_id, product_id, variant_id, sku, title, variant_title, quantity, unit_price, line_discount, gift_card,
    unit_cost_at_sale, cost_source, purchased_at)
 SELECT $1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::int, $10::numeric, $11::numeric, $12::boolean,
        CASE WHEN x.at_sale AND COALESCE($13::numeric, x.vc) IS NOT NULL THEN COALESCE($13::numeric, x.vc)
             WHEN COALESCE(x.vc, $13::numeric) IS NOT NULL THEN COALESCE(x.vc, $13::numeric)
             WHEN x.pm IS NOT NULL THEN x.pm
             ELSE x.manual END,
        CASE WHEN x.at_sale AND COALESCE($13::numeric, x.vc) IS NOT NULL THEN 'shopify'
             WHEN COALESCE(x.vc, $13::numeric) IS NOT NULL THEN 'estimated_current'
             WHEN x.pm IS NOT NULL THEN 'estimated_product'
             WHEN x.manual IS NOT NULL THEN 'manual_title'
             ELSE 'fallback_pct' END,
        $14::timestamptz
 FROM (SELECT ($14::timestamptz >= NOW() - interval '${SALE_WINDOW_HOURS} hours') AS at_sale,
              (SELECT unit_cost FROM variant_costs vc WHERE vc.client_id = $2::uuid AND vc.variant_id = $5::text) AS vc,
              -- The product estimate only when the variant is gone (no variant_costs row for it).
              CASE WHEN $4::text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM variant_costs ve WHERE ve.client_id = $2::uuid AND ve.variant_id = $5::text)
                   THEN (${PRODUCT_MEDIAN_LOOKUP('$2::uuid', '$4::text')}) END AS pm,
              CASE WHEN $4::text IS NULL THEN (${TITLE_COST_LOOKUP('$2::uuid', '$7::text', '$8::text')}) END AS manual) x
 ON CONFLICT (client_id, shopify_line_id) DO UPDATE SET
   purchase_id = EXCLUDED.purchase_id,
   product_id = COALESCE(EXCLUDED.product_id, order_line_items.product_id),
   variant_id = COALESCE(EXCLUDED.variant_id, order_line_items.variant_id),
   sku = EXCLUDED.sku, title = EXCLUDED.title, variant_title = EXCLUDED.variant_title,
   quantity = EXCLUDED.quantity, unit_price = EXCLUDED.unit_price, line_discount = EXCLUDED.line_discount, gift_card = EXCLUDED.gift_card,
   -- A cost at sale is kept. A saved estimate is kept when nothing as good is
   -- found now (no variant data): the 3:50 AM ET refresh settles it with full data.
   unit_cost_at_sale = CASE WHEN order_line_items.cost_source = 'shopify'
                              OR (order_line_items.cost_source = 'estimated_current' AND EXCLUDED.cost_source IN ('estimated_product', 'manual_title', 'fallback_pct'))
                              OR (order_line_items.cost_source = 'estimated_product' AND EXCLUDED.cost_source = 'fallback_pct')
                            THEN order_line_items.unit_cost_at_sale ELSE EXCLUDED.unit_cost_at_sale END,
   cost_source = CASE WHEN order_line_items.cost_source = 'shopify'
                        OR (order_line_items.cost_source = 'estimated_current' AND EXCLUDED.cost_source IN ('estimated_product', 'manual_title', 'fallback_pct'))
                        OR (order_line_items.cost_source = 'estimated_product' AND EXCLUDED.cost_source = 'fallback_pct')
                      THEN order_line_items.cost_source ELSE EXCLUDED.cost_source END,
   updated_at = NOW()`

/** Save an order's lines. Idempotent: re-saving the same order updates in place. A saved cost at sale is kept. */
export async function upsertLineItems(clientId: string, purchaseId: string, purchasedAt: Date | string, lines: ParsedLine[], q: Query = defaultQuery): Promise<number> {
  let n = 0
  for (const l of lines) {
    if (!l.shopifyLineId) continue
    await q(UPSERT_LINE_SQL, [
      purchaseId,
      clientId,
      l.shopifyLineId,
      l.productId,
      l.variantId,
      l.sku,
      l.title,
      l.variantTitle,
      l.quantity,
      l.unitPrice,
      l.lineDiscount,
      l.giftCard,
      l.unitCost,
      purchasedAt,
    ])
    n++
  }
  return n
}

export const UPSERT_FEE_SQL = `INSERT INTO order_payment_fees (purchase_id, client_id, fee_amount, fee_source, gateways, checked_at)
 VALUES ($1, $2, $3, $4, $5, NOW())
 ON CONFLICT (purchase_id) DO UPDATE SET
   fee_amount = CASE WHEN order_payment_fees.fee_source = 'shopify_payments' AND EXCLUDED.fee_source <> 'shopify_payments' THEN order_payment_fees.fee_amount ELSE EXCLUDED.fee_amount END,
   fee_source = CASE WHEN order_payment_fees.fee_source = 'shopify_payments' THEN 'shopify_payments' ELSE EXCLUDED.fee_source END,
   gateways = COALESCE(EXCLUDED.gateways, order_payment_fees.gateways),
   checked_at = NOW()`

/** Store the order's fee and its source. An actual fee already saved is never replaced by the fallback. */
export async function upsertOrderFee(clientId: string, purchaseId: string, fee: { amount: number; gateways: string[] } | null, q: Query = defaultQuery): Promise<void> {
  await q(UPSERT_FEE_SQL, [purchaseId, clientId, fee ? fee.amount : null, fee ? 'shopify_payments' : 'fallback_pct', fee?.gateways.join(',') || null])
}

/** Orders webhook: save every line of the order just recorded. Never throws. */
export async function saveWebhookOrderLines(clientId: string, orderId: string, lines: RestLineItem[] | null | undefined, q: Query = defaultQuery): Promise<number> {
  try {
    const parsed = parseRestLineItems(lines)
    if (!parsed.length) return 0
    const { rows } = (await q(`SELECT id, purchased_at FROM purchases WHERE client_id = $1 AND order_id = $2`, [clientId, orderId])) as { rows: Array<{ id: string; purchased_at: Date }> }
    const p = rows[0]
    if (!p) return 0
    return await upsertLineItems(clientId, p.id, p.purchased_at, parsed, q)
  } catch (err) {
    console.error(`[costs] saving order lines failed for client=${clientId}:`, (err as Error).message)
    return 0
  }
}
