import { db } from '../../db'
import { etDayRangeUtc } from './etDate'
import { getAdSpend, getCustomCosts } from './spend'
import { revenueSql } from './storeRevenue'
import { DateWindow } from './windows'

// Three ROAS numbers, three names (2026-12-14). Everything a person reads
// uses one of these labels and nothing else:
//
//   Kado ROAS: revenue Kado traced to the ad (last paid click within 7 days,
//              lib/metrics/adStats + decision_attributions) / ad spend.
//   Meta ROAS: Meta's own purchase value (7-day click + 1-day view) / ad spend.
//   MER:       all store revenue / all ad spend (custom costs excluded).
//
// "ROAS", "blended ROAS", "true ROAS", "store ROAS" and the rest map onto one
// of these (see docs/TECHNICAL_SPEC.md, "Revenue and ROAS names").

export const ROAS_LABEL = { kado: 'Kado ROAS', meta: 'Meta ROAS', mer: 'MER' } as const
export type RoasKind = keyof typeof ROAS_LABEL

export const ROAS_TOOLTIP: Record<RoasKind, string> = {
  kado: 'Revenue Kado traced to this ad (last paid click within 7 days) divided by ad spend.',
  meta: "Meta's own reported purchase value (7-day click, 1-day view) divided by ad spend.",
  mer: 'All store revenue divided by all ad spend (custom costs not included).',
}

/** "2.41x", or an em-dash-free "n/a" when there is no spend. */
export function formatRoas(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a'
  return `${value.toFixed(digits)}x`
}

/** "Kado ROAS 2.41x" */
export function labelledRoas(kind: RoasKind, value: number | null | undefined): string {
  return `${ROAS_LABEL[kind]} ${formatRoas(value)}`
}

export function roas(revenue: number, spend: number): number | null {
  return spend > 0 ? revenue / spend : null
}

/**
 * Purchases are whole orders. Model credit (0.4 of a sale) and float noise
 * are rounded to the nearest whole purchase before anyone reads it.
 * "1 purchase", "3 purchases".
 */
export function formatPurchases(count: number | null | undefined, noun = 'purchase'): string {
  const whole = wholePurchases(count)
  return `${whole.toLocaleString('en-US')} ${whole === 1 ? noun : `${noun}s`}`
}

export function wholePurchases(count: number | null | undefined): number {
  if (count === null || count === undefined || !Number.isFinite(count)) return 0
  return Math.max(0, Math.round(count))
}

export interface BlendedMer {
  netSales: number
  orders: number
  newCustomers: number
  adSpend: number
  customCosts: number
  /** netSales / adSpend; null with no ad spend. */
  mer: number | null
}

/**
 * Store-wide numbers for a window: revenue on the active basis
 * (METRICS_REVENUE_BASIS), orders, first-time customers, ad spend and custom
 * costs (kept apart), and MER.
 */
export async function getBlendedMer(clientId: string, w: DateWindow): Promise<BlendedMer> {
  const { start, end } = etDayRangeUtc(w.from, w.to)
  const [{ rows }, adSpend, customCosts] = await Promise.all([
    db.query<{ revenue: string; orders: string; new_customers: string }>(
      `SELECT COALESCE(SUM(${revenueSql('p')}), 0) AS revenue,
              COUNT(*) AS orders,
              COUNT(*) FILTER (WHERE NOT EXISTS (
                SELECT 1 FROM purchases e WHERE e.client_id = p.client_id AND e.email = p.email AND e.purchased_at < p.purchased_at
              )) AS new_customers
       FROM purchases p
       WHERE p.client_id = $1 AND NOT p.refunded AND p.purchased_at >= $2 AND p.purchased_at < $3`,
      [clientId, start, end]
    ),
    getAdSpend(clientId, w),
    getCustomCosts(clientId, w),
  ])
  const netSales = parseFloat(rows[0]?.revenue ?? '0')
  return {
    netSales,
    orders: parseInt(rows[0]?.orders ?? '0', 10),
    newCustomers: parseInt(rows[0]?.new_customers ?? '0', 10),
    adSpend,
    customCosts,
    mer: roas(netSales, adSpend),
  }
}
