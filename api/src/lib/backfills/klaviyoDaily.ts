import { db } from '../../db'
import { syncKlaviyoDaily } from '../../jobs/klaviyoSync/run'
import { DailyRow } from '../../jobs/klaviyoSync/daily'
import { addDays, etToday } from '../metrics/etDate'

// Klaviyo 90-day daily backfill (2026-12-14). Dry run pulls the daily rows
// and prints them next to the old 30-day rows for one campaign (the
// reconcile step), writing nothing. --write stores basis = 'daily'. Deleting
// the old basis = 'window30' rows is a separate, manual step once a campaign
// reconciles (docs/TECHNICAL_SPEC.md).

export interface KlaviyoBackfillSummary {
  clientId: string
  rows: number
  campaigns: number
  revenue: number
  orders: number
  /** The campaign with the most daily revenue: daily total vs its latest old 30-day row. */
  reconcile: { campaignId: string; name: string | null; dailyRevenue: number; dailyOrders: number; oldRevenue: number | null; oldOrders: number | null; oldDate: string | null } | null
  error?: string
}

export function reconcileTop(rows: DailyRow[]): { campaignId: string; name: string | null; revenue: number; orders: number } | null {
  const by = new Map<string, { campaignId: string; name: string | null; revenue: number; orders: number }>()
  for (const r of rows) {
    const c = by.get(r.campaignId) ?? { campaignId: r.campaignId, name: r.campaignName, revenue: 0, orders: 0 }
    c.revenue += r.revenue
    c.orders += r.orders
    by.set(r.campaignId, c)
  }
  return [...by.values()].sort((a, b) => b.revenue - a.revenue)[0] ?? null
}

export async function backfillKlaviyoDaily(opts: { write: boolean; days: number; clientId: string | null }): Promise<KlaviyoBackfillSummary[]> {
  const { rows: integrations } = await db.query<{ client_id: string; config: { api_key?: string } }>(
    `SELECT client_id, config FROM client_integrations WHERE platform = 'klaviyo' AND ($1::uuid IS NULL OR client_id = $1)`,
    [opts.clientId]
  )
  const to = etToday()
  const from = addDays(to, -(opts.days - 1))
  const out: KlaviyoBackfillSummary[] = []
  for (const i of integrations) {
    const s: KlaviyoBackfillSummary = { clientId: i.client_id, rows: 0, campaigns: 0, revenue: 0, orders: 0, reconcile: null }
    try {
      if (!i.config?.api_key) throw new Error('no Klaviyo API key')
      const rows = await syncKlaviyoDaily(i.client_id, i.config.api_key, from, to, { dryRun: !opts.write })
      s.rows = rows.length
      s.campaigns = new Set(rows.map((r) => r.campaignId)).size
      s.revenue = Math.round(rows.reduce((t, r) => t + r.revenue, 0) * 100) / 100
      s.orders = rows.reduce((t, r) => t + r.orders, 0)
      const top = reconcileTop(rows)
      if (top) {
        const { rows: old } = await db.query<{ revenue: string; orders: string; date: string }>(
          `SELECT revenue, orders, date::text AS date FROM email_campaign_stats
           WHERE client_id = $1 AND campaign_id = $2 AND basis = 'window30' ORDER BY date DESC LIMIT 1`,
          [i.client_id, top.campaignId]
        )
        s.reconcile = {
          campaignId: top.campaignId,
          name: top.name,
          dailyRevenue: Math.round(top.revenue * 100) / 100,
          dailyOrders: top.orders,
          oldRevenue: old[0] ? parseFloat(old[0].revenue) : null,
          oldOrders: old[0] ? parseInt(old[0].orders, 10) : null,
          oldDate: old[0]?.date ?? null,
        }
      }
    } catch (err) {
      s.error = (err as Error).message
    }
    out.push(s)
  }
  return out
}
