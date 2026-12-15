import { db } from '../../db'
import { etDayRangeUtc } from '../metrics/etDate'
import { revenueSql } from '../metrics/storeRevenue'
import { settledWindow, type DateWindow } from '../metrics/windows'
import {
  adBreakEvens,
  chooseClientBreakEven,
  type AdBreakEven,
  type ClientBreakEven,
  type CostLine,
  type CostSettings,
  type OrderCostRow,
  summarizeOrders,
} from './math'

// Break-even from real orders (2026-12-14, fix/costs). The last 30 settled ET
// days (ending ET today minus 2) of Shopify orders that have line items.
// contribution = sales on the active revenue basis - COGS (Shopify costs plus
// the COGS % on lines without one) - payment fees (actual, else %) -
// fulfillment ($ per order + $ per item). Break-even ROAS = sales /
// contribution. The agency fee is never part of it.
//
// Fewer than 20 such orders (MIN_ORDERS_CLIENT), or products with no cost and
// no COGS % set: the rulebook keeps the margin-% formula (lib/rulebook/target.ts).

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = parseFloat(String(v))
  return Number.isFinite(n) ? n : null
}

export async function loadCostSettings(clientId: string): Promise<CostSettings> {
  const { rows } = await db.query<{ cogs_percent: string | null; payment_fee_percent: string | null; fulfillment_cost_flat: string | null; fulfillment_cost_per_item: string | null }>(
    `SELECT cogs_percent, payment_fee_percent, fulfillment_cost_flat, fulfillment_cost_per_item FROM clients WHERE id = $1`,
    [clientId]
  )
  const r = rows[0]
  return {
    cogsPercent: num(r?.cogs_percent),
    feePercent: num(r?.payment_fee_percent),
    fulfillmentFlat: num(r?.fulfillment_cost_flat),
    fulfillmentPerItem: num(r?.fulfillment_cost_per_item),
  }
}

interface OrderRow {
  id: string
  sales: string | null
  gross_sales: string | null
  net_sales: string | null
  revenue: string | null
  fee_amount: string | null
  ad_id: string | null
  lines: Array<{ q: number; p: string | number; d: string | number; c: string | number | null; s?: string | null; g: boolean; t: string | null; v: string | null }>
}

/** Pure: a SQL row to the math's order shape. */
export function toOrderCostRow(r: OrderRow): OrderCostRow {
  const lines: CostLine[] = (r.lines ?? []).map((l) => ({
    quantity: Number(l.q) || 0,
    unitPrice: num(l.p) ?? 0,
    lineDiscount: num(l.d) ?? 0,
    unitCost: num(l.c),
    costSource: (l.s as CostLine['costSource']) ?? null,
    giftCard: l.g === true,
    title: l.t,
    variantTitle: l.v,
  }))
  return {
    purchaseId: r.id,
    sales: num(r.sales) ?? 0,
    grossSales: num(r.gross_sales),
    netSales: num(r.net_sales),
    totalCharged: num(r.revenue) ?? 0,
    lines,
    actualFee: num(r.fee_amount),
    adId: r.ad_id,
  }
}

/** Real Shopify orders in an ET window (not fully refunded), with lines, actual fee and the decision-attributed ad. */
export async function loadOrderCostRows(clientId: string, w: Pick<DateWindow, 'from' | 'to'>): Promise<OrderCostRow[]> {
  const { start, end } = etDayRangeUtc(w.from, w.to)
  const { rows } = await db.query<OrderRow>(
    `SELECT p.id, ${revenueSql('p')} AS sales, p.gross_sales, p.net_sales, p.revenue,
            f.fee_amount, da.ad_id,
            COALESCE(json_agg(json_build_object('q', l.quantity, 'p', l.unit_price, 'd', l.line_discount, 'c', l.unit_cost_at_sale, 's', l.cost_source,
                                                'g', l.gift_card, 't', l.title, 'v', l.variant_title))
                     FILTER (WHERE l.id IS NOT NULL), '[]'::json) AS lines
     FROM purchases p
     LEFT JOIN order_line_items l ON l.purchase_id = p.id
     LEFT JOIN order_payment_fees f ON f.purchase_id = p.id AND f.fee_source = 'shopify_payments'
     LEFT JOIN decision_attributions da ON da.purchase_id = p.id AND da.ad_id IS NOT NULL
     WHERE p.client_id = $1 AND p.processor = 'shopify' AND NOT p.refunded
       AND p.purchased_at >= $2 AND p.purchased_at < $3
     GROUP BY p.id, f.fee_amount, da.ad_id`,
    [clientId, start, end]
  )
  return rows.map(toOrderCostRow)
}

export interface BreakEvenDeps {
  now?: Date
  settings?: CostSettings
  rows?: OrderCostRow[]
}

/** The real-order break-even for the last 30 settled ET days (margin fallback left to the caller: marginRoas). */
export async function getClientBreakEven(clientId: string, marginRoas: number | null, deps: BreakEvenDeps = {}): Promise<ClientBreakEven> {
  const w = settledWindow(30, deps.now ?? new Date())
  const [settings, rows] = await Promise.all([deps.settings ?? loadCostSettings(clientId), deps.rows ?? loadOrderCostRows(clientId, w)])
  return chooseClientBreakEven(summarizeOrders(rows, settings), marginRoas)
}

/** Per-ad break-even (BlackB4U first): ads with 5+ attributed orders in the last 30 settled days get their own. */
export async function getAdBreakEvens(clientId: string, clientRoas: number | null, deps: BreakEvenDeps = {}): Promise<Map<string, AdBreakEven>> {
  const w = settledWindow(30, deps.now ?? new Date())
  const [settings, rows] = await Promise.all([deps.settings ?? loadCostSettings(clientId), deps.rows ?? loadOrderCostRows(clientId, w)])
  return adBreakEvens(rows, settings, clientRoas)
}
