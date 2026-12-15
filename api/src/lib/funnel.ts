import { db } from '../db'
import { getRuleSettings, getRulebookTarget } from './rulebook'
import { addDays, etToday } from './metrics/etDate'
import { funnelAlerts, funnelTable, funnelTableText, type FunnelAlert, type FunnelNumbers } from './rulebook/rules/funnel'
import { getStorefrontStats } from './storefrontStats'
import { getStoreRevenue } from './metrics/storeRevenue'
import { makeWindow } from './metrics/windows'
import { SLACK_COLORS } from './slackPost'
import { getSlackConfig } from './slackUpdates'
import { postColored } from './slackPost'

// Funnel alerts and the weekly funnel table (SOP 2026-12-14). The rules are
// rulebook/rules/funnel.ts. Ecommerce clients only. ET days throughout.
//   - runFunnelAlerts (daily ET cron): the two funnel signals on the last 7
//     days through yesterday, each posted at most once a week in gcg-<brand>.
//   - funnelWeeklySection: the table for the TEAM weekly update (last Mon to
//     Sun vs the week before), weakest step named.

/** Ad side (Meta and other platforms) plus store side for an ET date range. */
export async function getFunnelNumbers(clientId: string, from: string, to: string): Promise<FunnelNumbers> {
  const [ads, store, orders] = await Promise.all([
    db.query<{ spend: string | null; impressions: string | null; link_clicks: string | null }>(
      `SELECT COALESCE(SUM(spend), 0) AS spend, COALESCE(SUM(impressions), 0) AS impressions, COALESCE(SUM(COALESCE(link_clicks, clicks)), 0) AS link_clicks
       FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3`,
      [clientId, from, to]
    ),
    getStorefrontStats(clientId, from, to),
    // Store revenue on the active basis (METRICS_REVENUE_BASIS), refunds out, ET days.
    getStoreRevenue(clientId, makeWindow(from, to)),
  ])
  const a = ads.rows[0]
  return {
    adSpend: Number(a?.spend ?? 0),
    impressions: Number(a?.impressions ?? 0),
    linkClicks: Number(a?.link_clicks ?? 0),
    sessions: store.sessions,
    addToCarts: store.addToCarts,
    checkouts: store.checkouts,
    orders: orders.orders,
    revenue: orders.revenue,
  }
}

/** Monday of the ET week d is in. */
export function weekStart(d: string): string {
  const day = new Date(`${d}T12:00:00Z`).getUTCDay() // 0 Sun
  return addDays(d, -((day + 6) % 7))
}

export function alertText(a: FunnelAlert): string {
  return `*${a.title}* (last 7 days)\n${a.line}\n${a.next}`
}

/** One client: post each funnel alert at most once per ET week. Returns how many posted. */
export async function funnelAlertsFor(clientId: string, now: Date = new Date()): Promise<number> {
  const today = etToday(now)
  const to = addDays(today, -1)
  const from = addDays(to, -6)
  const settings = await getRuleSettings(clientId)
  const [n, target] = await Promise.all([getFunnelNumbers(clientId, from, to), getRulebookTarget(clientId, { settings, now })])
  const alerts = funnelAlerts(n, target.cpa, settings)
  if (!alerts.length) return 0
  const { teamUrl } = await getSlackConfig(clientId)
  if (!teamUrl) return 0
  let posted = 0
  for (const a of alerts) {
    const { rowCount } = await db.query(
      `INSERT INTO pace_alerts (client_id, kind, period_start, message) VALUES ($1, $2, $3, $4) ON CONFLICT (client_id, kind, period_start) DO NOTHING`,
      [clientId, a.id, weekStart(today), a.line]
    )
    if (!rowCount) continue
    await postColored(teamUrl, { color: SLACK_COLORS.followUp, title: `Funnel: ${a.title}`, body: alertText(a) })
    posted++
  }
  return posted
}

export async function runFunnelAlerts(now: Date = new Date()): Promise<number> {
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM clients WHERE niche = 'ecommerce' AND NOT COALESCE(is_demo, false)`)
  let n = 0
  for (const c of rows) {
    try {
      n += await funnelAlertsFor(c.id, now)
    } catch (err) {
      console.error(`[funnel] ${c.id} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return n
}

/**
 * The weekly funnel table for the TEAM weekly update: the last full ET week
 * (Mon to Sun) vs the week before. Null for non-ecommerce clients.
 */
export async function funnelWeeklySection(clientId: string, today: string): Promise<string | null> {
  const { rows } = await db.query<{ niche: string | null }>(`SELECT niche FROM clients WHERE id = $1`, [clientId])
  if (rows[0]?.niche !== 'ecommerce') return null
  const thisFrom = addDays(weekStart(today), -7)
  const thisTo = addDays(thisFrom, 6)
  const lastFrom = addDays(thisFrom, -7)
  const lastTo = addDays(thisFrom, -1)
  const [a, b] = await Promise.all([getFunnelNumbers(clientId, thisFrom, thisTo), getFunnelNumbers(clientId, lastFrom, lastTo)])
  return `*Funnel* (this week vs last)\n${funnelTableText(funnelTable(a, b))}`
}
