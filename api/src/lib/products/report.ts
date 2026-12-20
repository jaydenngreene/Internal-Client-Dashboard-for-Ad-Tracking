import { db } from '../../db'
import { etDayRangeUtc } from '../metrics/etDate'

// Products page (2026-12-20): top sellers for a date range and the latest items
// sold, from every saved Shopify order line (order_line_items, filled by the
// orders webhook and the costs backfill). Team-facing only. No customer names.
//
// Sales = each line's price x quantity minus its discounts (gift cards left
// out, fully refunded orders left out). Product cost = the line's saved unit
// cost x quantity; lines with no cost use the client's COGS % when it's set.

export type CostBasis = 'real' | 'partly_cogs_pct' | 'cogs_pct' | 'unknown'

export interface ProductAggRow {
  key: string
  title: string
  units: number
  orders: number
  sales: number
  /** Sum of unit cost x quantity over lines that have a unit cost. */
  costKnown: number
  /** Sales of lines with no unit cost. */
  salesNoCost: number
  /** Sales of lines with a unit cost. */
  salesWithCost: number
}

export interface ProductRow {
  key: string
  title: string
  units: number
  orders: number
  sales: number
  /** null when some lines have no cost and no COGS % is set. */
  productCost: number | null
  profitAfterCost: number | null
  /** % of all product sales in the range. */
  shareOfSales: number
  costBasis: CostBasis
}

export interface RecentSale {
  purchasedAt: string
  /** "Dec 19, 4:12 PM ET" */
  when: string
  title: string
  variantTitle: string | null
  quantity: number
  sales: number
  /** Where Kado traced the order to (last paid click within 7 days), or null. */
  source: { platform: string; campaignName: string | null; adName: string | null; matchLevel: string } | null
}

export interface ProductsReport {
  /** The client has Shopify orders at all. */
  shopify: boolean
  from: string
  to: string
  totals: { units: number; orders: number; sales: number; products: number }
  top: ProductRow[]
  recent: RecentSale[]
}

export const TOP_LIMIT = 50
export const RECENT_LIMIT = 25

const round2 = (n: number) => Math.round(n * 100) / 100

/** Pure: product cost, profit and share for each aggregated product. Sorted by sales. */
export function buildProductRows(rows: ProductAggRow[], cogsPercent: number | null): ProductRow[] {
  const total = rows.reduce((s, r) => s + r.sales, 0)
  return rows
    .map((r) => {
      let productCost: number | null
      let costBasis: CostBasis
      const hasNoCost = r.salesNoCost > 0
      const hasCost = r.salesWithCost > 0 || r.costKnown > 0
      if (!hasNoCost) {
        productCost = r.costKnown
        costBasis = 'real'
      } else if (cogsPercent !== null) {
        productCost = r.costKnown + (r.salesNoCost * cogsPercent) / 100
        costBasis = hasCost ? 'partly_cogs_pct' : 'cogs_pct'
      } else {
        productCost = null
        costBasis = 'unknown'
      }
      return {
        key: r.key,
        title: r.title,
        units: r.units,
        orders: r.orders,
        sales: round2(r.sales),
        productCost: productCost === null ? null : round2(productCost),
        profitAfterCost: productCost === null ? null : round2(r.sales - productCost),
        shareOfSales: total > 0 ? Math.round((r.sales / total) * 1000) / 10 : 0,
        costBasis,
      }
    })
    .sort((a, b) => b.sales - a.sales || b.units - a.units || a.title.localeCompare(b.title))
}

/** Pure: "Dec 19, 4:12 PM ET". */
export function etWhen(d: Date | string): string {
  const date = typeof d === 'string' ? new Date(d) : d
  return (
    date.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET'
  )
}

// One line's sales after its discounts.
const LINE_SALES = `(l.quantity * l.unit_price - l.line_discount)`
// A real, kept Shopify sale line.
const LINE_FILTER = `l.client_id = $1 AND NOT l.gift_card AND p.processor = 'shopify' AND NOT COALESCE(p.refunded, false)`

const num = (v: unknown) => {
  const n = parseFloat(String(v ?? 0))
  return Number.isFinite(n) ? n : 0
}

export async function getProductsReport(clientId: string, from: string, to: string): Promise<ProductsReport> {
  const { start, end } = etDayRangeUtc(from, to)

  const { rows: shopRows } = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM purchases WHERE client_id = $1 AND processor = 'shopify') AS ok`,
    [clientId]
  )
  const shopify = shopRows[0]?.ok === true
  const empty: ProductsReport = { shopify, from, to, totals: { units: 0, orders: 0, sales: 0, products: 0 }, top: [], recent: [] }
  if (!shopify) return empty

  // Grouped by Shopify product; lines with no product id (deleted products)
  // by their title. The newest title wins, so a renamed product reads current.
  const { rows: agg } = await db.query<{
    key: string; title: string | null; units: string; orders: string; sales: string
    cost_known: string; sales_no_cost: string; sales_with_cost: string
  }>(
    `SELECT COALESCE(l.product_id, 'title:' || LOWER(TRIM(COALESCE(l.title, '')))) AS key,
            (ARRAY_AGG(l.title ORDER BY l.purchased_at DESC))[1] AS title,
            SUM(l.quantity) AS units,
            COUNT(DISTINCT l.purchase_id) AS orders,
            SUM(${LINE_SALES}) AS sales,
            COALESCE(SUM(l.unit_cost_at_sale * l.quantity) FILTER (WHERE l.unit_cost_at_sale IS NOT NULL), 0) AS cost_known,
            COALESCE(SUM(${LINE_SALES}) FILTER (WHERE l.unit_cost_at_sale IS NULL), 0) AS sales_no_cost,
            COALESCE(SUM(${LINE_SALES}) FILTER (WHERE l.unit_cost_at_sale IS NOT NULL), 0) AS sales_with_cost
     FROM order_line_items l
     JOIN purchases p ON p.id = l.purchase_id
     WHERE ${LINE_FILTER} AND l.purchased_at >= $2 AND l.purchased_at < $3
     GROUP BY 1`,
    [clientId, start, end]
  )
  const { rows: totalRows } = await db.query<{ orders: string }>(
    `SELECT COUNT(DISTINCT l.purchase_id) AS orders
     FROM order_line_items l JOIN purchases p ON p.id = l.purchase_id
     WHERE ${LINE_FILTER} AND l.purchased_at >= $2 AND l.purchased_at < $3`,
    [clientId, start, end]
  )
  const { rows: cogsRows } = await db.query<{ cogs_percent: string | null }>(`SELECT cogs_percent FROM clients WHERE id = $1`, [clientId])
  const cogs = cogsRows[0]?.cogs_percent == null ? null : num(cogsRows[0].cogs_percent)

  const all = buildProductRows(
    agg.map((r) => ({
      key: r.key,
      title: r.title?.trim() || '(no product name)',
      units: num(r.units),
      orders: num(r.orders),
      sales: num(r.sales),
      costKnown: num(r.cost_known),
      salesNoCost: num(r.sales_no_cost),
      salesWithCost: num(r.sales_with_cost),
    })),
    cogs
  )

  // Latest lines sold, whatever the date range, with the ad Kado traced the
  // order to and that ad's latest synced names.
  const { rows: recentRows } = await db.query<{
    purchased_at: Date; title: string | null; variant_title: string | null; quantity: number; sales: string
    platform: string | null; match_level: string | null; campaign_name: string | null; ad_name: string | null
  }>(
    `SELECT l.purchased_at, l.title, l.variant_title, l.quantity, ${LINE_SALES} AS sales,
            da.platform, da.match_level, n.campaign_name, n.ad_name
     FROM order_line_items l
     JOIN purchases p ON p.id = l.purchase_id
     LEFT JOIN decision_attributions da ON da.purchase_id = l.purchase_id
     LEFT JOIN LATERAL (
       SELECT ac.campaign_name, CASE WHEN da.ad_id IS NOT NULL THEN ac.ad_name END AS ad_name
       FROM ad_costs ac
       WHERE ac.client_id = l.client_id
         AND ((da.ad_id IS NOT NULL AND ac.ad_id = da.ad_id)
           OR (da.ad_id IS NULL AND da.campaign_id IS NOT NULL AND ac.campaign_id = da.campaign_id))
       ORDER BY ac.date DESC
       LIMIT 1
     ) n ON da.purchase_id IS NOT NULL
     WHERE ${LINE_FILTER}
     ORDER BY l.purchased_at DESC, l.id
     LIMIT ${RECENT_LIMIT}`,
    [clientId]
  )

  return {
    shopify,
    from,
    to,
    totals: {
      units: all.reduce((s, r) => s + r.units, 0),
      orders: num(totalRows[0]?.orders),
      sales: round2(all.reduce((s, r) => s + r.sales, 0)),
      products: all.length,
    },
    top: all.slice(0, TOP_LIMIT),
    recent: recentRows.map((r) => ({
      purchasedAt: new Date(r.purchased_at).toISOString(),
      when: etWhen(r.purchased_at),
      title: r.title?.trim() || '(no product name)',
      variantTitle: r.variant_title?.trim() && r.variant_title.trim() !== 'Default Title' ? r.variant_title.trim() : null,
      quantity: Number(r.quantity) || 0,
      sales: round2(num(r.sales)),
      source: r.platform ? { platform: r.platform, campaignName: r.campaign_name, adName: r.ad_name, matchLevel: r.match_level ?? 'unmatched_paid' } : null,
    })),
  }
}
