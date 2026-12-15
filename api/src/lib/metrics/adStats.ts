import { db } from '../../db'
import { getLiveMeta, LiveMeta } from '../liveAds'
import { addDays, EtDate, etDayRangeUtc } from './etDate'
import { getLearningStatus, LearningInfo } from './learning'
import { revenueSql } from './storeRevenue'
import { DateWindow } from './windows'

// The numbers every ad decision reads (2026-12-14). One row per ad, ad set
// or campaign with spend in the window:
//
// - Kado purchases/revenue: decision_attributions (last paid click within 7
//   days, lib/decisionAttribution.ts), by the purchase's ET day. Never the
//   store-wide "blended" factor. A purchase is a whole order (integer).
// - Meta purchases/revenue: Meta's own numbers on 7-day click + 1-day view.
//   metaWindowKnown is false when any row in the window was pulled before the
//   window was sent explicitly (migration 125), so callers can say so.

export type DecisionLevel = 'ad' | 'adset' | 'campaign'

export interface AdDecisionRow {
  level: DecisionLevel
  platform: string
  /** The ad, ad set or campaign id for this row's level. */
  id: string
  name: string | null
  campaignId: string | null
  campaignName: string | null
  adsetId: string | null
  adsetName: string | null
  adId: string | null
  adName: string | null
  spend: number
  impressions: number
  linkClicks: number
  addToCarts: number
  /** Meta's 7-day frequency: ad set and campaign from delivery status; ads from ad_fatigue_daily on the window's last day (else impression-weighted daily frequency). */
  frequency7d: number | null
  kadoPurchases: number
  kadoRevenue: number
  metaPurchases: number
  metaRevenue: number
  metaWindowKnown: boolean
  /** Days with spend > 0, all time through the window's end. */
  daysWithSpend: number
  firstSpendDate: EtDate | null
  /** Running in Meta right now. null = unknown (Meta not reachable, or another platform). */
  live: boolean | null
  /** The ad set's learning info (ads use their ad set's). null for campaigns and non-Meta. */
  learning: LearningInfo | null
}

export interface AdStatsOptions {
  /** Pass a LiveMeta you already have, or null to skip the Meta check. Omitted: Kado asks Meta. */
  live?: LiveMeta | null
  learning?: Map<string, LearningInfo>
  /** Only this platform (e.g. 'facebook_ads'). */
  platform?: string
}

interface SpendAgg {
  platform: string
  id: string
  name: string | null
  campaign_id: string | null
  campaign_name: string | null
  adset_id: string | null
  adset_name: string | null
  ad_id: string | null
  ad_name: string | null
  spend: string
  impressions: string
  link_clicks: string
  add_to_carts: string
  meta_purchases: string
  meta_revenue: string
  window_known: boolean
}

const idCol: Record<DecisionLevel, string> = { ad: 'ad_id', adset: 'adset_id', campaign: 'campaign_id' }

export async function getAdDecisionStats(
  clientId: string,
  w: DateWindow,
  level: DecisionLevel,
  opts: AdStatsOptions = {}
): Promise<AdDecisionRow[]> {
  const col = idCol[level]
  const nameCol = level === 'ad' ? 'ad_name' : level === 'adset' ? 'adset_name' : 'campaign_name'
  const { start, end } = etDayRangeUtc(w.from, w.to)
  const [spendRes, kadoRes, lifeRes, freqRes, live, learning] = await Promise.all([
    db.query<SpendAgg>(
      `SELECT platform, ${col} AS id, MAX(${nameCol}) AS name,
              MAX(campaign_id) AS campaign_id, MAX(campaign_name) AS campaign_name,
              ${level === 'campaign' ? 'NULL' : 'MAX(adset_id)'} AS adset_id, ${level === 'campaign' ? 'NULL' : 'MAX(adset_name)'} AS adset_name,
              ${level === 'ad' ? 'MAX(ad_id)' : 'NULL'} AS ad_id, ${level === 'ad' ? 'MAX(ad_name)' : 'NULL'} AS ad_name,
              SUM(spend) AS spend, SUM(impressions) AS impressions,
              COALESCE(SUM(link_clicks), 0) AS link_clicks, COALESCE(SUM(add_to_carts), 0) AS add_to_carts,
              COALESCE(SUM(platform_purchases), 0) AS meta_purchases, COALESCE(SUM(platform_purchase_value), 0) AS meta_revenue,
              BOOL_AND(platform = 'facebook_ads' AND platform_attribution IS NOT NULL) AS window_known
       FROM ad_costs
       WHERE client_id = $1 AND date BETWEEN $2 AND $3 AND ${col} IS NOT NULL AND ($4::text IS NULL OR platform = $4)
       GROUP BY platform, ${col}
       HAVING SUM(spend) > 0 OR SUM(impressions) > 0`,
      [clientId, w.from, w.to, opts.platform ?? null]
    ),
    db.query<{ platform: string; id: string; purchases: string; revenue: string }>(
      `SELECT d.platform, d.${col} AS id, COUNT(*) AS purchases, COALESCE(SUM(${revenueSql('p')}), 0) AS revenue
       FROM decision_attributions d JOIN purchases p ON p.id = d.purchase_id
       WHERE d.client_id = $1 AND d.purchased_at >= $2 AND d.purchased_at < $3 AND d.${col} IS NOT NULL AND NOT p.refunded
       GROUP BY d.platform, d.${col}`,
      [clientId, start, end]
    ),
    db.query<{ platform: string; id: string; days: string; first: string | null }>(
      `SELECT platform, ${col} AS id, COUNT(DISTINCT date) AS days, MIN(date)::text AS first
       FROM ad_costs WHERE client_id = $1 AND date <= $2 AND spend > 0 AND ${col} IS NOT NULL
       GROUP BY platform, ${col}`,
      [clientId, w.to]
    ),
    level === 'ad'
      ? db.query<{ platform: string; id: string; freq: string | null }>(
          // Meta's real trailing 7-day frequency on the window's last day
          // (ad_fatigue_daily, 2026-12-14); else the old impression-weighted
          // average of daily frequency.
          `SELECT a.platform, a.ad_id AS id,
                  COALESCE(MAX(f.frequency_7d), SUM(a.frequency * a.impressions) / NULLIF(SUM(a.impressions) FILTER (WHERE a.frequency IS NOT NULL), 0)) AS freq
           FROM ad_costs a
           LEFT JOIN ad_fatigue_daily f ON f.client_id = a.client_id AND f.ad_id = a.ad_id AND f.et_date = $3 AND a.platform = 'facebook_ads'
           WHERE a.client_id = $1 AND a.date BETWEEN $2 AND $3 AND a.ad_id IS NOT NULL
           GROUP BY a.platform, a.ad_id`,
          [clientId, addDays(w.to, -6), w.to]
        )
      : db.query<{ platform: string; id: string; freq: string | null; status: string | null }>(
          `SELECT 'facebook_ads' AS platform, entity_id AS id, frequency_7d AS freq, effective_status AS status
           FROM meta_delivery_status WHERE client_id = $1 AND level = $2`,
          [clientId, level]
        ),
    opts.live !== undefined ? Promise.resolve(opts.live) : getLiveMeta(clientId),
    level === 'campaign' ? Promise.resolve(new Map<string, LearningInfo>()) : opts.learning ? Promise.resolve(opts.learning) : getLearningStatus(clientId),
  ])

  const k = (platform: string, id: string) => `${platform}::${id}`
  const kado = new Map(kadoRes.rows.map((r) => [k(r.platform, r.id), r]))
  const life = new Map(lifeRes.rows.map((r) => [k(r.platform, r.id), r]))
  const freq = new Map(freqRes.rows.map((r) => [k(r.platform, r.id), r]))

  return spendRes.rows.map((r) => {
    const key = k(r.platform, r.id)
    const kd = kado.get(key)
    const lf = life.get(key)
    const fr = freq.get(key) as { freq: string | null; status?: string | null } | undefined
    const isMeta = r.platform === 'facebook_ads'
    const learnKey = level === 'adset' ? r.id : r.adset_id
    let isLive: boolean | null = null
    if (isMeta && live) isLive = live[level === 'ad' ? 'ads' : level === 'adset' ? 'adsets' : 'campaigns'].has(r.id)
    else if (isMeta && fr?.status) isLive = fr.status === 'ACTIVE'
    return {
      level,
      platform: r.platform,
      id: r.id,
      name: r.name,
      campaignId: r.campaign_id,
      campaignName: r.campaign_name,
      adsetId: level === 'adset' ? r.id : r.adset_id,
      adsetName: level === 'adset' ? r.name : r.adset_name,
      adId: r.ad_id,
      adName: r.ad_name,
      spend: num(r.spend),
      impressions: Math.round(num(r.impressions)),
      linkClicks: Math.round(num(r.link_clicks)),
      addToCarts: Math.round(num(r.add_to_carts)),
      frequency7d: fr?.freq === null || fr?.freq === undefined ? null : num(fr.freq),
      kadoPurchases: kd ? parseInt(kd.purchases, 10) : 0,
      kadoRevenue: kd ? num(kd.revenue) : 0,
      metaPurchases: Math.round(num(r.meta_purchases)),
      metaRevenue: num(r.meta_revenue),
      metaWindowKnown: r.window_known === true,
      daysWithSpend: lf ? parseInt(lf.days, 10) : 0,
      firstSpendDate: lf?.first ?? null,
      live: isLive,
      learning: isMeta && learnKey ? (learning.get(learnKey) ?? null) : null,
    }
  })
}

export interface AccountDecisionTotals {
  spend: number
  kadoPurchases: number
  kadoRevenue: number
  /** Paid clicks Kado couldn't tie to a campaign. */
  unmatchedPaidPurchases: number
  metaPurchases: number
  metaRevenue: number
  metaWindowKnown: boolean
}

export async function getAccountDecisionTotals(clientId: string, w: DateWindow, platform?: string): Promise<AccountDecisionTotals> {
  const { start, end } = etDayRangeUtc(w.from, w.to)
  const [spendRes, kadoRes] = await Promise.all([
    db.query<{ spend: string; meta_purchases: string; meta_revenue: string; window_known: boolean | null }>(
      `SELECT COALESCE(SUM(spend), 0) AS spend, COALESCE(SUM(platform_purchases), 0) AS meta_purchases,
              COALESCE(SUM(platform_purchase_value), 0) AS meta_revenue,
              BOOL_AND(platform_attribution IS NOT NULL) FILTER (WHERE platform = 'facebook_ads') AS window_known
       FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 AND ($4::text IS NULL OR platform = $4)`,
      [clientId, w.from, w.to, platform ?? null]
    ),
    db.query<{ purchases: string; revenue: string; unmatched: string }>(
      `SELECT COUNT(*) FILTER (WHERE d.match_level <> 'unmatched_paid') AS purchases,
              COALESCE(SUM(${revenueSql('p')}) FILTER (WHERE d.match_level <> 'unmatched_paid'), 0) AS revenue,
              COUNT(*) FILTER (WHERE d.match_level = 'unmatched_paid') AS unmatched
       FROM decision_attributions d JOIN purchases p ON p.id = d.purchase_id
       WHERE d.client_id = $1 AND d.purchased_at >= $2 AND d.purchased_at < $3 AND NOT p.refunded
         AND ($4::text IS NULL OR d.platform = $4)`,
      [clientId, start, end, platform ?? null]
    ),
  ])
  const s = spendRes.rows[0]
  const kd = kadoRes.rows[0]
  return {
    spend: num(s?.spend),
    kadoPurchases: parseInt(kd?.purchases ?? '0', 10),
    kadoRevenue: num(kd?.revenue),
    unmatchedPaidPurchases: parseInt(kd?.unmatched ?? '0', 10),
    metaPurchases: Math.round(num(s?.meta_purchases)),
    metaRevenue: num(s?.meta_revenue),
    metaWindowKnown: s?.window_known === true,
  }
}

export interface DailyAdRow {
  date: EtDate
  platform: string
  campaignId: string | null
  campaignName: string | null
  adsetId: string | null
  adsetName: string | null
  /** null on rows that only carry Kado purchases matched at ad set or campaign level. */
  adId: string | null
  adName: string | null
  spend: number
  impressions: number
  linkClicks: number
  addToCarts: number
  frequency: number | null
  /** Meta's trailing 7-day frequency ending this day (ad_fatigue_daily); null without a row. */
  frequency7d: number | null
  /** This day's link CTR in percent (link clicks / impressions). */
  linkCtr: number | null
  /** Link CTR over the trailing 7 days ending this day, percent (ad_fatigue_daily). */
  linkCtr7d: number | null
  metaPurchases: number
  metaRevenue: number
  metaWindowKnown: boolean
  kadoPurchases: number
  kadoRevenue: number
}

/**
 * One row per ad per ET day, from..to inclusive, with that day's Kado
 * purchases (by purchase day) joined on. Kado purchases matched only to an ad
 * set or campaign come as extra rows with adId null and zero spend, so daily
 * totals still add up. For the rulebook backtest (Agent 1).
 */
export async function getDailyAdRows(clientId: string, from: EtDate, to: EtDate): Promise<DailyAdRow[]> {
  const { start, end } = etDayRangeUtc(from, to)
  const [spendRes, kadoRes] = await Promise.all([
    db.query<{
      date: string
      platform: string
      campaign_id: string | null
      campaign_name: string | null
      adset_id: string | null
      adset_name: string | null
      ad_id: string | null
      ad_name: string | null
      spend: string
      impressions: string
      link_clicks: string | null
      add_to_carts: string | null
      frequency: string | null
      frequency_7d: string | null
      link_ctr_7d: string | null
      platform_purchases: string | null
      platform_purchase_value: string | null
      platform_attribution: string | null
    }>(
      `SELECT a.date::text AS date, a.platform, a.campaign_id, a.campaign_name, a.adset_id, a.adset_name, a.ad_id, a.ad_name,
              a.spend, a.impressions, a.link_clicks, a.add_to_carts, a.frequency, a.platform_purchases, a.platform_purchase_value, a.platform_attribution,
              f.frequency_7d, f.link_ctr_7d
       FROM ad_costs a
       LEFT JOIN ad_fatigue_daily f ON f.client_id = a.client_id AND f.ad_id = a.ad_id AND f.et_date = a.date AND a.platform = 'facebook_ads'
       WHERE a.client_id = $1 AND a.date BETWEEN $2 AND $3
       ORDER BY a.date, a.platform, a.ad_id`,
      [clientId, from, to]
    ),
    db.query<{
      date: string
      platform: string
      campaign_id: string | null
      adset_id: string | null
      ad_id: string | null
      purchases: string
      revenue: string
    }>(
      `SELECT (d.purchased_at AT TIME ZONE 'America/New_York')::date::text AS date, d.platform, d.campaign_id, d.adset_id, d.ad_id,
              COUNT(*) AS purchases, COALESCE(SUM(${revenueSql('p')}), 0) AS revenue
       FROM decision_attributions d JOIN purchases p ON p.id = d.purchase_id
       WHERE d.client_id = $1 AND d.purchased_at >= $2 AND d.purchased_at < $3 AND NOT p.refunded
         AND d.match_level <> 'unmatched_paid'
       GROUP BY 1, 2, 3, 4, 5`,
      [clientId, start, end]
    ),
  ])
  return mergeDailyRows(
    spendRes.rows.map((r) => ({
      date: r.date,
      platform: r.platform,
      campaignId: r.campaign_id,
      campaignName: r.campaign_name,
      adsetId: r.adset_id,
      adsetName: r.adset_name,
      adId: r.ad_id,
      adName: r.ad_name,
      spend: num(r.spend),
      impressions: Math.round(num(r.impressions)),
      linkClicks: Math.round(num(r.link_clicks)),
      addToCarts: Math.round(num(r.add_to_carts)),
      frequency: r.frequency === null ? null : num(r.frequency),
      frequency7d: r.frequency_7d === null || r.frequency_7d === undefined ? null : num(r.frequency_7d),
      linkCtr: num(r.impressions) > 0 ? Math.round((num(r.link_clicks) / num(r.impressions)) * 1e6) / 1e4 : null,
      linkCtr7d: r.link_ctr_7d === null || r.link_ctr_7d === undefined ? null : num(r.link_ctr_7d),
      metaPurchases: Math.round(num(r.platform_purchases)),
      metaRevenue: num(r.platform_purchase_value),
      metaWindowKnown: r.platform === 'facebook_ads' && r.platform_attribution !== null,
      kadoPurchases: 0,
      kadoRevenue: 0,
    })),
    kadoRes.rows.map((r) => ({
      date: r.date,
      platform: r.platform,
      campaignId: r.campaign_id,
      adsetId: r.adset_id,
      adId: r.ad_id,
      purchases: parseInt(r.purchases, 10),
      revenue: num(r.revenue),
    }))
  )
}

export interface DailyKadoRow {
  date: EtDate
  platform: string
  campaignId: string | null
  adsetId: string | null
  adId: string | null
  purchases: number
  revenue: number
}

/** Pure: put each day's Kado purchases on the matching ad-day row, or on an extra row. */
export function mergeDailyRows(spendRows: DailyAdRow[], kadoRows: DailyKadoRow[]): DailyAdRow[] {
  const out = spendRows.map((r) => ({ ...r }))
  const byAdDay = new Map<string, DailyAdRow>()
  for (const r of out) if (r.adId) byAdDay.set(`${r.platform}::${r.adId}::${r.date}`, r)
  for (const kd of kadoRows) {
    const hit = kd.adId ? byAdDay.get(`${kd.platform}::${kd.adId}::${kd.date}`) : undefined
    if (hit) {
      hit.kadoPurchases += kd.purchases
      hit.kadoRevenue += kd.revenue
      continue
    }
    out.push({
      date: kd.date,
      platform: kd.platform,
      campaignId: kd.campaignId,
      campaignName: null,
      adsetId: kd.adsetId,
      adsetName: null,
      adId: kd.adId,
      adName: null,
      spend: 0,
      impressions: 0,
      linkClicks: 0,
      addToCarts: 0,
      frequency: null,
      frequency7d: null,
      linkCtr: null,
      linkCtr7d: null,
      metaPurchases: 0,
      metaRevenue: 0,
      metaWindowKnown: false,
      kadoPurchases: kd.purchases,
      kadoRevenue: kd.revenue,
    })
  }
  return out.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1))
}

function num(v: string | number | null | undefined): number {
  const x = typeof v === 'number' ? v : parseFloat(v ?? '')
  return Number.isFinite(x) ? x : 0
}
