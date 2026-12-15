import { db } from '../../db'
import { etDayRangeUtc } from './etDate'
import { DateWindow } from './windows'

// Store revenue (2026-12-14). Kado stored Shopify's total_price (tax and
// shipping included) as revenue. Net sales is what the store actually sold:
// line items after discounts, without tax, shipping or gift card sales, less
// refunded items. Stored per purchase (migration 127) next to the old revenue.
//
// METRICS_REVENUE_BASIS asks for the basis every report sums:
//   unset / "total_price"  -> purchases.revenue (the old number, default)
//   "net_sales"            -> purchases.net_sales
// Net sales covers every past date at once (no start date), so every month
// compares on the same basis. It is never mixed with revenue (no COALESCE):
// one basis per process at a time.
//
// The guard: net_sales only takes effect when every in-scope purchase has
// net_sales (coverage 0, checked at startup and hourly). Until then the
// effective basis stays total_price, the app logs loudly, and /health and
// /agents/health show revenueBasisRequested / Effective / Uncovered.
//
// In scope = every purchase. Covered = net_sales is set, and a non-Shopify
// purchase also has revenue_basis 'processor_amount' (its processor's amount
// accepted as net sales). Shopify webhooks write net_sales on new orders and
// other processors write processor_amount, so coverage stays 0 once the
// backfill has run (npm run backfill --workspace api -- net-sales).
//
// The since-GCG agency card is the one exception: it stays on ShopifyQL
// gross_sales (jobs/shopifyAnalytics), whatever this flag says.

export type RevenueBasis = 'total_price' | 'net_sales'

/** What the env asks for. Reports use revenueBasis() (the effective one). */
export function requestedRevenueBasis(env: NodeJS.ProcessEnv = process.env): RevenueBasis {
  const v = (env.METRICS_REVENUE_BASIS ?? '').trim().toLowerCase()
  return v === 'net_sales' || v === 'net' ? 'net_sales' : 'total_price'
}

/** Purchases not on net sales yet. 0 = net_sales may take effect. */
export const UNCOVERED_SQL = `(p.net_sales IS NULL OR (p.processor IS DISTINCT FROM 'shopify' AND p.revenue_basis <> 'processor_amount'))`

export interface RevenueBasisStatus {
  revenueBasisRequested: RevenueBasis
  revenueBasisEffective: RevenueBasis
  /** In-scope purchases without net sales; null = not checked (flag off) or check failed. */
  revenueBasisUncovered: number | null
  revenueBasisCheckedAt: string | null
  revenueBasisError: string | null
}

let status: RevenueBasisStatus = {
  revenueBasisRequested: 'total_price',
  revenueBasisEffective: 'total_price',
  revenueBasisUncovered: null,
  revenueBasisCheckedAt: null,
  revenueBasisError: null,
}

/** The basis every report uses right now. total_price until the guard passes. */
export function revenueBasis(): RevenueBasis {
  return status.revenueBasisEffective
}

export function revenueBasisStatus(): RevenueBasisStatus {
  return { ...status }
}

/** Pure: the guard's decision. */
export function decideRevenueBasis(requested: RevenueBasis, uncovered: number | null): RevenueBasis {
  return requested === 'net_sales' && uncovered === 0 ? 'net_sales' : 'total_price'
}

export async function countUncoveredPurchases(): Promise<number> {
  const { rows } = await db.query<{ n: string }>(`SELECT COUNT(*) AS n FROM purchases p WHERE ${UNCOVERED_SQL}`)
  return parseInt(rows[0]?.n ?? '0', 10)
}

/** Re-checks coverage and sets the effective basis. Never throws. */
export async function checkRevenueBasis(env: NodeJS.ProcessEnv = process.env): Promise<RevenueBasisStatus> {
  const requested = requestedRevenueBasis(env)
  const now = new Date().toISOString()
  if (requested !== 'net_sales') {
    status = { revenueBasisRequested: requested, revenueBasisEffective: 'total_price', revenueBasisUncovered: null, revenueBasisCheckedAt: now, revenueBasisError: null }
    return revenueBasisStatus()
  }
  let uncovered: number | null = null
  let error: string | null = null
  try {
    uncovered = await countUncoveredPurchases()
  } catch (err) {
    error = err instanceof Error ? err.message.slice(0, 200) : 'coverage check failed'
  }
  const effective = decideRevenueBasis(requested, uncovered)
  if (effective !== 'net_sales') {
    console.error(
      `[revenue-basis] METRICS_REVENUE_BASIS=net_sales is set but NOT in effect: ` +
        (error ? `coverage check failed (${error})` : `${uncovered} purchase(s) have no net sales`) +
        `. Reports stay on total_price. Run: npm run backfill --workspace api -- net-sales --write, then --coverage.`
    )
  }
  status = { revenueBasisRequested: requested, revenueBasisEffective: effective, revenueBasisUncovered: uncovered, revenueBasisCheckedAt: now, revenueBasisError: error }
  return revenueBasisStatus()
}

let timer: NodeJS.Timeout | null = null
/** Startup + hourly. The result is cached in memory between checks. */
export function startRevenueBasisGuard(): void {
  void checkRevenueBasis()
  if (timer) return
  timer = setInterval(() => void checkRevenueBasis(), 60 * 60 * 1000)
  timer.unref?.()
}

/**
 * The revenue expression for one purchases row. Use it everywhere a query
 * sums purchase revenue: `SUM(${revenueSql('p')})`. Keep the existing
 * `NOT refunded` filters: a fully refunded order drops out on both bases.
 */
export function revenueSql(alias = '', basis: RevenueBasis = revenueBasis()): string {
  const a = alias ? `${alias}.` : ''
  return basis === 'net_sales' ? `${a}net_sales` : `${a}revenue`
}

// ---------------------------------------------------------------- Shopify math

export interface ShopifyMoneyLine {
  price?: string | number | null
  quantity?: number | null
  gift_card?: boolean | null
  total_discount?: string | number | null
  discount_allocations?: Array<{ amount?: string | number | null }> | null
  tax_lines?: Array<{ price?: string | number | null }> | null
}

export interface ShopifyOrderMoney {
  subtotal_price?: string | number | null
  current_subtotal_price?: string | number | null
  total_tax?: string | number | null
  current_total_tax?: string | number | null
  total_discounts?: string | number | null
  current_total_discounts?: string | number | null
  taxes_included?: boolean | null
  total_shipping_price_set?: { shop_money?: { amount?: string | number | null } } | null
  line_items?: ShopifyMoneyLine[] | null
}

export interface SalesBreakdown {
  netSales: number
  grossSales: number
  discounts: number
  tax: number
  shipping: number
  taxesIncluded: boolean
}

const n = (v: unknown): number => {
  const x = typeof v === 'number' ? v : parseFloat(String(v ?? ''))
  return Number.isFinite(x) ? x : 0
}
const has = (v: unknown): boolean => v !== undefined && v !== null && v !== ''
const round2 = (x: number): number => Math.round(x * 100) / 100

function lineDiscount(l: ShopifyMoneyLine): number {
  if (l.discount_allocations && l.discount_allocations.length > 0) return l.discount_allocations.reduce((s, d) => s + n(d.amount), 0)
  return n(l.total_discount)
}
function lineTax(l: ShopifyMoneyLine): number {
  return (l.tax_lines ?? []).reduce((s, t) => s + n(t.price), 0)
}

/**
 * Net sales from a Shopify order (REST webhook shape):
 * subtotal after discounts (current_ when present, so edits and refunds are
 * reflected), minus line item tax when prices include tax, minus gift cards
 * sold. Shipping and tax never count.
 */
export function shopifySalesBreakdown(order: ShopifyOrderMoney): SalesBreakdown {
  const taxesIncluded = order.taxes_included === true
  const lines = order.line_items ?? []
  const subtotal = has(order.current_subtotal_price) ? n(order.current_subtotal_price) : n(order.subtotal_price)
  const totalTax = has(order.current_total_tax) ? n(order.current_total_tax) : n(order.total_tax)
  const anyLineTax = lines.some((l) => (l.tax_lines ?? []).length > 0)
  const itemTax = anyLineTax ? lines.filter((l) => !l.gift_card).reduce((s, l) => s + lineTax(l), 0) : totalTax

  // Gift cards sold are a liability, not a sale. Their price is in the subtotal.
  const giftCards = lines.filter((l) => l.gift_card).reduce((s, l) => s + n(l.price) * (l.quantity ?? 1) - lineDiscount(l), 0)

  const net = Math.max(0, subtotal - (taxesIncluded ? itemTax : 0) - giftCards)
  const discounts = has(order.current_total_discounts) ? n(order.current_total_discounts) : n(order.total_discounts)
  return {
    netSales: round2(net),
    grossSales: round2(net + discounts),
    discounts: round2(discounts),
    tax: round2(totalTax),
    shipping: round2(n(order.total_shipping_price_set?.shop_money?.amount)),
    taxesIncluded,
  }
}

export interface ShopifyRefundLine {
  quantity?: number | null
  subtotal?: string | number | null
  total_tax?: string | number | null
  line_item?: { gift_card?: boolean | null } | null
}

/**
 * How much a Shopify refund takes off net sales: the refunded line items
 * (without tax when prices include it). A shipping-only refund takes nothing
 * off, since shipping was never in net sales.
 */
export function shopifyRefundNetReduction(refundLines: ShopifyRefundLine[] | null | undefined, taxesIncluded: boolean): number {
  let total = 0
  for (const l of refundLines ?? []) {
    if (l.line_item?.gift_card) continue
    total += n(l.subtotal) - (taxesIncluded ? n(l.total_tax) : 0)
  }
  return round2(Math.max(0, total))
}

// ---------------------------------------------------------------- queries

export interface StoreRevenue {
  revenue: number
  orders: number
}

/** Non-refunded store revenue and orders in the window, on the active basis. */
export async function getStoreRevenue(clientId: string, w: DateWindow): Promise<StoreRevenue> {
  const { start, end } = etDayRangeUtc(w.from, w.to)
  const { rows } = await db.query<{ revenue: string; orders: string }>(
    `SELECT COALESCE(SUM(${revenueSql()}), 0) AS revenue, COUNT(*) AS orders
     FROM purchases WHERE client_id = $1 AND NOT refunded AND purchased_at >= $2 AND purchased_at < $3`,
    [clientId, start, end]
  )
  return { revenue: parseFloat(rows[0]?.revenue ?? '0'), orders: parseInt(rows[0]?.orders ?? '0', 10) }
}
