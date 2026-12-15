import { db } from '../../db'
import { shopifyAuth } from '../../jobs/shopifyAnalytics/run'
import { etDayRangeUtc } from '../metrics/etDate'
import { settledWindow } from '../metrics/windows'
import { revenueBasis } from '../metrics/storeRevenue'
import { breakEvenRoas, getRulebookTarget } from '../rulebook/target'
import { fetchCostOrders, graphqlOrderFee, parseGraphqlLineItems, upsertLineItems, upsertOrderFee, type ParsedLine } from '../costs/lineItems'
import { adBreakEvens, chooseClientBreakEven, MIN_ORDERS_AD, summarizeOrders, type CostSettings, type OrderCostRow } from '../costs/math'
import { computeDecisionAttribution } from '../decisionAttribution'
import { canReadUnitCosts, getAccessScopes, missingCostScopes, type FetchLike } from '../costs/shopifyAdmin'

// Real costs backfill (2026-12-14, fix/costs). DRY RUN BY DEFAULT.
//   npm run backfill --workspace api -- costs [--days N] [--client <id>] [--write]
// Reads each Kado Shopify purchase's order with Admin GraphQL (queries only):
// every line item, and the order's transactions for the actual Shopify
// Payments fee. --write saves order_line_items and order_payment_fees
// (idempotent upserts). Without read_all_orders Shopify only returns about the
// last 60 days, so the default window is 60 days; with it, all history.
// Unit costs come with the order only when the app has read_products and
// read_inventory. The dry run also prints the break-even it would compute
// today next to the current margin-% one, and (per ad) how many ads would get
// their own break-even.

const BATCH = 50
const DEFAULT_DAYS_WITHOUT_ALL_ORDERS = 60

export interface CostBackfillSummary {
  client: string
  clientId: string
  missingScopes: string[]
  days: number | 'all'
  purchases: number
  ordersFound: number
  lines: number
  linesWithCost: number
  units: number
  unitsWithCost: number
  ordersWithActualFee: number
  /** Last 30 settled ET days, from the orders read. */
  breakEvenRealOrders: number | null
  breakEvenSource: string
  breakEvenOrders: number
  breakEvenReason: string | null
  /** What the rulebook uses today (margin % formula). */
  breakEvenMarginsToday: number | null
  adsWithOrders: number
  /** Ads with 5+ attributed orders in the window (own break-even once costs are known). */
  adsWith5PlusOrders: number
  adsWithOwnBreakEven: number
  adBreakEvenRange: [number, number] | null
  error?: string
}

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const x = parseFloat(String(v))
  return Number.isFinite(x) ? x : null
}

export async function backfillShopifyCosts(opts: { write: boolean; days: number; clientId: string | null; fetchImpl?: FetchLike; now?: Date }): Promise<CostBackfillSummary[]> {
  const now = opts.now ?? new Date()
  const { rows: clients } = await db.query<{ client_id: string; name: string; cogs_percent: string | null; payment_fee_percent: string | null; fulfillment_cost_flat: string | null }>(
    `SELECT ci.client_id, c.name, c.cogs_percent, c.payment_fee_percent, c.fulfillment_cost_flat
     FROM client_integrations ci JOIN clients c ON c.id = ci.client_id
     WHERE ci.platform = 'shopify' AND NOT c.is_demo AND ($1::uuid IS NULL OR ci.client_id = $1)
       AND (ci.config ? 'admin_api_token' OR ci.config ? 'app_client_secret')
     ORDER BY c.name`,
    [opts.clientId]
  )
  const w30 = settledWindow(30, now)
  const r30 = etDayRangeUtc(w30.from, w30.to)
  const basis = revenueBasis()
  const out: CostBackfillSummary[] = []
  for (const c of clients) {
    const s: CostBackfillSummary = {
      client: c.name, clientId: c.client_id, missingScopes: [], days: 'all', purchases: 0, ordersFound: 0, lines: 0, linesWithCost: 0, units: 0, unitsWithCost: 0,
      ordersWithActualFee: 0, breakEvenRealOrders: null, breakEvenSource: 'unknown', breakEvenOrders: 0, breakEvenReason: null, breakEvenMarginsToday: null,
      adsWithOrders: 0, adsWith5PlusOrders: 0, adsWithOwnBreakEven: 0, adBreakEvenRange: null,
    }
    try {
      const auth = await shopifyAuth(c.client_id)
      if (!auth) throw new Error('no Shopify Admin API access')
      const scopes = await getAccessScopes(auth, opts.fetchImpl)
      s.missingScopes = missingCostScopes(scopes)
      const withProducts = canReadUnitCosts(scopes)
      const days = opts.days > 0 ? opts.days : scopes.includes('read_all_orders') ? 0 : DEFAULT_DAYS_WITHOUT_ALL_ORDERS
      s.days = days || 'all'
      const { rows: purchases } = await db.query<{ id: string; order_id: string; purchased_at: Date; revenue: string; net_sales: string | null; gross_sales: string | null; refunded: boolean; ad_id: string | null }>(
        `SELECT p.id, p.order_id, p.purchased_at, p.revenue, p.net_sales, p.gross_sales, p.refunded, da.ad_id
         FROM purchases p LEFT JOIN decision_attributions da ON da.purchase_id = p.id AND da.ad_id IS NOT NULL
         WHERE p.client_id = $1 AND p.processor = 'shopify' AND p.order_id ~ '^[0-9]+$'
           AND ($2::int = 0 OR p.purchased_at >= NOW() - ($2 || ' days')::interval)
         ORDER BY p.purchased_at`,
        [c.client_id, days]
      )
      s.purchases = purchases.length
      const settings: CostSettings = { cogsPercent: n(c.cogs_percent), feePercent: n(c.payment_fee_percent), fulfillmentFlat: n(c.fulfillment_cost_flat), fulfillmentPerItem: null }
      const window: OrderCostRow[] = []
      for (let i = 0; i < purchases.length; i += BATCH) {
        const batch = purchases.slice(i, i + BATCH)
        const orders = await fetchCostOrders(auth, batch.map((p) => p.order_id), withProducts, opts.fetchImpl)
        for (const p of batch) {
          const o = orders.get(p.order_id)
          if (!o) continue
          s.ordersFound++
          const lines: ParsedLine[] = parseGraphqlLineItems(o)
          const fee = graphqlOrderFee(o)
          s.lines += lines.length
          for (const l of lines) {
            if (l.giftCard) continue
            s.units += l.quantity
            if (l.unitCost !== null) {
              s.linesWithCost++
              s.unitsWithCost += l.quantity
            }
          }
          if (fee) s.ordersWithActualFee++
          const at = new Date(p.purchased_at)
          if (!p.refunded && at >= r30.start && at < r30.end) {
            const net = n(p.net_sales)
            // Dry run before decision attribution is stored: work it out in memory (nothing written).
            let adId = p.ad_id
            if (!adId && !opts.write) adId = (await computeDecisionAttribution(c.client_id, p.id, { dryRun: true }).catch(() => null))?.match?.adId ?? null
            window.push({
              purchaseId: p.id,
              sales: basis === 'net_sales' ? net ?? n(p.revenue) ?? 0 : n(p.revenue) ?? 0,
              grossSales: n(p.gross_sales),
              netSales: net,
              totalCharged: n(p.revenue) ?? 0,
              lines: lines.map((l) => ({ quantity: l.quantity, unitPrice: l.unitPrice, lineDiscount: l.lineDiscount, unitCost: l.unitCost, giftCard: l.giftCard })),
              actualFee: fee ? fee.amount : null,
              adId,
            })
          }
          if (opts.write) {
            await upsertLineItems(c.client_id, p.id, p.purchased_at, lines)
            await upsertOrderFee(c.client_id, p.id, fee)
          }
        }
      }
      // Today's rulebook break-even (margin %): the real-order tables may not exist yet, which falls back cleanly.
      // Before the rulebook tables exist on this database, the same margin formula on these orders' AOV.
      const target = await getRulebookTarget(c.client_id, { now, breakEven: async () => null }).catch(() => null)
      const aov = window.length ? window.reduce((t, r) => t + r.sales, 0) / window.length : null
      s.breakEvenMarginsToday = target ? target.breakEvenRoas : breakEvenRoas(settings.cogsPercent ?? 0, settings.feePercent ?? 0, settings.fulfillmentFlat ?? 0, aov)
      const be = chooseClientBreakEven(summarizeOrders(window, settings), s.breakEvenMarginsToday)
      s.breakEvenRealOrders = be.source === 'real_orders' ? be.roas : null
      s.breakEvenSource = be.source
      s.breakEvenOrders = be.orders
      s.breakEvenReason = be.reason
      const ads = adBreakEvens(window, settings, be.roas)
      const own = [...ads.values()].filter((a) => a.scope === 'ad' && a.roas !== null).map((a) => a.roas as number)
      s.adsWithOrders = ads.size
      s.adsWith5PlusOrders = [...ads.values()].filter((a) => a.orders >= MIN_ORDERS_AD).length
      s.adsWithOwnBreakEven = own.length
      s.adBreakEvenRange = own.length ? [Math.min(...own), Math.max(...own)] : null
    } catch (err) {
      s.error = (err as Error).message.slice(0, 300)
    }
    out.push(s)
  }
  return out
}

export const AD_ORDER_MINIMUM = MIN_ORDERS_AD
