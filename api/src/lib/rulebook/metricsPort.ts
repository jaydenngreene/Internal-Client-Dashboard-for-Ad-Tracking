import { db } from '../../db'

// STAND-IN for lib/metrics (Agent 3, fix/data-time). The rulebook imports its
// dates, windows and decision numbers ONLY from this file, which mirrors the
// agreed Agent 1 <-> Agent 3 interface. When lib/metrics lands this file
// becomes re-exports from '../metrics/*' and the SQL below is deleted.
//
// Until then the account totals use a labeled last-paid-click SQL fallback:
// a purchase counts for Kado when the buyer's most recent paid session
// (utm_medium paid/cpc/ppc/paid_social, or a Meta click id) started within the
// 7 days before it. No blend factor.

/** YYYY-MM-DD in America/New_York. */
export type EtDate = string

export interface DateWindow {
  from: EtDate
  to: EtDate
  days: number
  /** True when the window ends ET today minus 2 (purchases have settled). */
  settled: boolean
}

/** One entity over one window, as lib/metrics/adStats.ts returns it. */
export interface AdDecisionRow {
  level: 'ad' | 'adset' | 'campaign'
  id: string
  name: string | null
  adsetId: string | null
  campaignId: string | null
  campaignName: string | null
  spend: number
  impressions: number
  linkClicks: number
  addToCarts: number
  frequency7d: number | null
  /** Whole purchases, last paid click within 7 days. */
  kadoPurchases: number
  kadoRevenue: number
  /** Meta 7-day click + 1-day view. */
  metaPurchases: number
  metaRevenue: number
  /** False when Meta's attribution window for this object isn't 7dc+1dv (or unknown). */
  metaWindowKnown: boolean
  daysWithSpend: number
  firstSpendDate: EtDate | null
  live: boolean
  learning: boolean
}

/** Account totals over a window (TEST_ campaigns left out for target math). */
export interface AccountDecisionTotals {
  spend: number
  kadoPurchases: number
  kadoRevenue: number
  metaPurchases: number
  metaRevenue: number
  metaWindowKnown: boolean
}

const ET = 'America/New_York'

export function etToday(now: Date = new Date()): EtDate {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ET, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}

export function addDays(d: EtDate, n: number): EtDate {
  const t = new Date(`${d}T00:00:00Z`)
  t.setUTCDate(t.getUTCDate() + n)
  return t.toISOString().slice(0, 10)
}

export function etYesterday(now: Date = new Date()): EtDate {
  return addDays(etToday(now), -1)
}

/** Whole days from a to b (b - a). */
export function daysBetween(a: EtDate, b: EtDate): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)
}

/** Window ending ET today minus 2: turn off, pause and cut decisions. */
export function settledWindow(days: number, now: Date = new Date()): DateWindow {
  const to = addDays(etToday(now), -2)
  return { from: addDays(to, -(days - 1)), to, days, settled: true }
}

/** Window ending ET yesterday: raises may use it. */
export function windowEndingYesterday(days: number, now: Date = new Date()): DateWindow {
  const to = etYesterday(now)
  return { from: addDays(to, -(days - 1)), to, days, settled: false }
}

/** The window of the same length right before w. */
export function priorWindow(w: DateWindow): DateWindow {
  const to = addDays(w.from, -1)
  return { from: addDays(to, -(w.days - 1)), to, days: w.days, settled: w.settled }
}

const PAID_MEDIUMS = ['paid', 'cpc', 'ppc', 'paid_social']

/**
 * STAND-IN (last-paid-click SQL fallback). Account totals over w, with TEST_
 * campaigns left out. Replaced by lib/metrics getAccountDecisionTotals.
 */
export async function getAccountDecisionTotals(clientId: string, w: DateWindow): Promise<AccountDecisionTotals> {
  const [spendRes, kadoRes] = await Promise.all([
    db.query<{ spend: string; meta_purchases: string; meta_revenue: string }>(
      `SELECT COALESCE(SUM(spend), 0) AS spend,
              COALESCE(SUM(platform_purchases) FILTER (WHERE platform IN ('facebook', 'facebook_ads', 'meta')), 0) AS meta_purchases,
              COALESCE(SUM(platform_purchase_value) FILTER (WHERE platform IN ('facebook', 'facebook_ads', 'meta')), 0) AS meta_revenue
       FROM ad_costs
       WHERE client_id = $1 AND date BETWEEN $2 AND $3 AND COALESCE(campaign_name, '') NOT ILIKE 'TEST\\_%'`,
      [clientId, w.from, w.to]
    ),
    db.query<{ purchases: string; revenue: string }>(
      `WITH p AS (
         SELECT p.id, p.email, p.revenue, p.purchased_at FROM purchases p
         WHERE p.client_id = $1 AND NOT COALESCE(p.refunded, false)
           AND (p.purchased_at AT TIME ZONE 'America/New_York')::date BETWEEN $2 AND $3
       ), touched AS (
         SELECT p.id AS purchase_id, s.* FROM p
         JOIN identities i ON i.client_id = $1 AND LOWER(i.email) = LOWER(p.email)
         JOIN sessions s ON s.visitor_id = i.visitor_id
         UNION
         SELECT p.id AS purchase_id, s.* FROM p
         JOIN attributions a ON a.purchase_id = p.id
         JOIN sessions s ON s.id = a.session_id
       ), last_paid AS (
         SELECT DISTINCT ON (p.id) p.id, p.revenue, t.utm_campaign
         FROM p JOIN touched t ON t.purchase_id = p.id
         WHERE (LOWER(COALESCE(t.utm_medium, '')) = ANY($4) OR t.fbclid IS NOT NULL)
           AND t.started_at <= p.purchased_at AND t.started_at >= p.purchased_at - INTERVAL '7 days'
         ORDER BY p.id, t.started_at DESC
       )
       SELECT COUNT(*) AS purchases, COALESCE(SUM(revenue), 0) AS revenue FROM last_paid
       WHERE COALESCE(utm_campaign, '') NOT ILIKE 'TEST\\_%'
         AND COALESCE(utm_campaign, '') NOT IN (
           SELECT DISTINCT campaign_id FROM ad_costs WHERE client_id = $1 AND campaign_id IS NOT NULL AND campaign_name ILIKE 'TEST\\_%')`,
      [clientId, w.from, w.to, PAID_MEDIUMS]
    ),
  ])
  const s = spendRes.rows[0]
  const k = kadoRes.rows[0]
  return {
    spend: parseFloat(s?.spend ?? '0'),
    kadoPurchases: parseInt(k?.purchases ?? '0', 10),
    kadoRevenue: parseFloat(k?.revenue ?? '0'),
    metaPurchases: Math.round(parseFloat(s?.meta_purchases ?? '0')),
    metaRevenue: parseFloat(s?.meta_revenue ?? '0'),
    // The stand-in can't read Meta's attribution setting; lib/metrics can.
    metaWindowKnown: true,
  }
}
