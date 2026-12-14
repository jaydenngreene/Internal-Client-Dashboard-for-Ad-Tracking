import { db } from '../../db'

// TEMPORARY local copy of Agent 3's lib/metrics getBlendedMer (fix/data-time),
// same signature, so the swap on rebase is one import line:
//   import { getBlendedMer } from '../metrics'
// Until then: store sales = order revenue with refunded orders left out (not
// yet the net-sales definition), ad spend = ad platforms only. Custom costs
// are reported separately and never in the ratio.
//
// The ONE client-facing ROAS (2026-12-14): store sales / total ad spend,
// labeled "Return on ad spend". Everything a client sees uses this.

export type EtDate = string // YYYY-MM-DD, America/New_York

export interface DateWindow {
  from: EtDate
  to: EtDate
  days: number
  settled: boolean
}

export interface BlendedMer {
  netSales: number
  orders: number
  newCustomers: number
  adSpend: number
  customCosts: number
  mer: number | null
}

export const CLIENT_ROAS_LABEL = 'Return on ad spend'

export function windowOf(from: EtDate, to: EtDate): DateWindow {
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1
  return { from, to, days, settled: false }
}

export function merOf(netSales: number, adSpend: number): number | null {
  return adSpend > 0 ? netSales / adSpend : null
}

export async function getBlendedMer(clientId: string, w: DateWindow): Promise<BlendedMer> {
  const { rows } = await db.query<{ sales: string; orders: string; nc: string; ad_spend: string; custom: string }>(
    `WITH firsts AS (
       SELECT COALESCE(NULLIF(email, ''), phone) AS ckey, MIN(purchased_at) AS first_at
       FROM purchases WHERE client_id = $1 AND NOT refunded AND COALESCE(NULLIF(email, ''), phone) IS NOT NULL GROUP BY 1
     ),
     store AS (
       SELECT COALESCE(SUM(p.revenue), 0) AS sales, COUNT(*) AS orders,
              COUNT(*) FILTER (WHERE f.first_at = p.purchased_at) AS nc
       FROM purchases p LEFT JOIN firsts f ON f.ckey = COALESCE(NULLIF(p.email, ''), p.phone)
       WHERE p.client_id = $1 AND NOT p.refunded
         AND (p.purchased_at AT TIME ZONE 'America/New_York')::date BETWEEN $2::date AND $3::date
     )
     SELECT store.sales, store.orders, store.nc,
       (SELECT COALESCE(SUM(spend), 0) FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2::date AND $3::date) AS ad_spend,
       (SELECT COALESCE(SUM(spend), 0) FROM custom_costs WHERE client_id = $1 AND date BETWEEN $2::date AND $3::date) AS custom
     FROM store`,
    [clientId, w.from, w.to]
  )
  const r = rows[0]
  const netSales = Number(r?.sales ?? 0)
  const adSpend = Number(r?.ad_spend ?? 0)
  return {
    netSales,
    orders: Number(r?.orders ?? 0),
    newCustomers: Number(r?.nc ?? 0),
    adSpend,
    customCosts: Number(r?.custom ?? 0),
    mer: merOf(netSales, adSpend),
  }
}

/** "$3.20 in sales for every $1 spent". */
export function formatClientRoas(mer: number | null): string {
  return mer === null ? 'n/a' : `$${mer.toFixed(2)} in sales for every $1 spent`
}
