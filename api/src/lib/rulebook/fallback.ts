import { db } from '../../db'
import { fetchFacebookAdsets, fetchFacebookCampaignBudgets, fetchFacebookActiveAds } from '../../jobs/adCosts/facebook'
import type { EtDate } from './metricsPort'

// STAND-IN for Agent 3's lib/metrics getDailyAdRows and getLearningStatus,
// until fix/data-time merges. Labeled "last-paid-click SQL fallback" wherever
// its numbers are shown. Same shapes as lib/metrics, so the swap on rebase is
// an import change.
//
// Kado purchases here: the buyer's most recent paid session (utm_medium paid,
// cpc, ppc or paid_social, or a Meta click id) that started within the 7 days
// before the purchase. Matched to an ad by utm_content (ad id or name), else
// an ad set by utm_term, else a campaign by utm_campaign. No blend factor.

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
  metaPurchases: number
  metaRevenue: number
  metaWindowKnown: boolean
  kadoPurchases: number
  kadoRevenue: number
}

export interface PaidPurchase {
  date: EtDate
  revenue: number
  fbclid: boolean
  utmSource: string | null
  utmCampaign: string | null
  utmTerm: string | null
  utmContent: string | null
}

export const PAID_MEDIUMS = ['paid', 'cpc', 'ppc', 'paid_social']

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase()
const META_SOURCES = new Set(['facebook', 'fb', 'ig', 'instagram', 'meta', 'facebook_ads', 'an', 'msg'])

/** Pure: put each paid purchase on the ad-day row it matches, or an extra ad set / campaign row. */
export function matchPaidPurchases(spendRows: DailyAdRow[], purchases: PaidPurchase[]): DailyAdRow[] {
  const out = spendRows.map((r) => ({ ...r }))
  const meta = out.filter((r) => r.platform === 'facebook_ads')
  const extra = new Map<string, DailyAdRow>()
  const blank = (p: PaidPurchase, r: Partial<DailyAdRow>): DailyAdRow => ({
    date: p.date, platform: 'facebook_ads', campaignId: null, campaignName: null, adsetId: null, adsetName: null, adId: null, adName: null,
    spend: 0, impressions: 0, linkClicks: 0, addToCarts: 0, frequency: null, metaPurchases: 0, metaRevenue: 0, metaWindowKnown: false,
    kadoPurchases: 0, kadoRevenue: 0, ...r,
  })
  for (const p of purchases) {
    if (!p.fbclid && !META_SOURCES.has(norm(p.utmSource))) continue
    const c = norm(p.utmCampaign), t = norm(p.utmTerm), a = norm(p.utmContent)
    const inCampaign = c ? meta.filter((r) => norm(r.campaignId) === c || norm(r.campaignName) === c) : meta
    const byAd = a ? inCampaign.filter((r) => norm(r.adId) === a || norm(r.adName) === a) : []
    // Prefer that day's row for the ad, else any of its rows (the click could be days earlier).
    const ad = byAd.find((r) => r.date === p.date) ?? byAd[0]
    if (ad) {
      const row = out.find((r) => r.platform === ad.platform && r.adId === ad.adId && r.date === p.date)
      if (row) {
        row.kadoPurchases += 1
        row.kadoRevenue += p.revenue
      } else {
        const key = `ad::${ad.adId}::${p.date}`
        const x = extra.get(key) ?? blank(p, { campaignId: ad.campaignId, campaignName: ad.campaignName, adsetId: ad.adsetId, adsetName: ad.adsetName, adId: ad.adId, adName: ad.adName })
        x.kadoPurchases += 1
        x.kadoRevenue += p.revenue
        extra.set(key, x)
      }
      continue
    }
    const set = t ? inCampaign.find((r) => norm(r.adsetId) === t || norm(r.adsetName) === t) : undefined
    const camp = set ?? (c ? inCampaign[0] : undefined)
    if (!camp) continue
    const key = set ? `set::${set.adsetId}::${p.date}` : `camp::${camp.campaignId}::${p.date}`
    const x = extra.get(key) ?? blank(p, { campaignId: camp.campaignId, campaignName: camp.campaignName, ...(set ? { adsetId: set.adsetId, adsetName: set.adsetName } : {}) })
    x.kadoPurchases += 1
    x.kadoRevenue += p.revenue
    extra.set(key, x)
  }
  return [...out, ...extra.values()].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0))
}

const n = (v: unknown) => {
  const x = typeof v === 'number' ? v : parseFloat(String(v ?? ''))
  return Number.isFinite(x) ? x : 0
}

/** Paid purchases (last paid click within 7 days) by ET purchase day. */
export async function getPaidPurchases(clientId: string, from: EtDate, to: EtDate): Promise<PaidPurchase[]> {
  const { rows } = await db.query<{ date: string; revenue: string; fbclid: boolean; utm_source: string | null; utm_campaign: string | null; utm_term: string | null; utm_content: string | null }>(
    `WITH p AS (
       SELECT p.id, p.email, p.revenue, p.purchased_at FROM purchases p
       WHERE p.client_id = $1 AND NOT COALESCE(p.refunded, false)
         AND (p.purchased_at AT TIME ZONE 'America/New_York')::date BETWEEN $2 AND $3
     ), touched AS (
       SELECT p.id AS purchase_id, s.started_at, s.utm_medium, s.utm_source, s.utm_campaign, s.utm_term, s.utm_content, s.fbclid FROM p
       JOIN identities i ON i.client_id = $1 AND LOWER(i.email) = LOWER(p.email)
       JOIN sessions s ON s.visitor_id = i.visitor_id
       UNION
       SELECT p.id, s.started_at, s.utm_medium, s.utm_source, s.utm_campaign, s.utm_term, s.utm_content, s.fbclid FROM p
       JOIN attributions a ON a.purchase_id = p.id
       JOIN sessions s ON s.id = a.session_id
     )
     SELECT DISTINCT ON (p.id) (p.purchased_at AT TIME ZONE 'America/New_York')::date::text AS date, p.revenue,
            t.fbclid IS NOT NULL AS fbclid, t.utm_source, t.utm_campaign, t.utm_term, t.utm_content
     FROM p JOIN touched t ON t.purchase_id = p.id
     WHERE (LOWER(COALESCE(t.utm_medium, '')) = ANY($4) OR t.fbclid IS NOT NULL)
       AND t.started_at <= p.purchased_at AND t.started_at >= p.purchased_at - INTERVAL '7 days'
     ORDER BY p.id, t.started_at DESC`,
    [clientId, from, to, PAID_MEDIUMS]
  )
  return rows.map((r) => ({ date: r.date, revenue: n(r.revenue), fbclid: r.fbclid, utmSource: r.utm_source, utmCampaign: r.utm_campaign, utmTerm: r.utm_term, utmContent: r.utm_content }))
}

/** STAND-IN getDailyAdRows: one row per ad per ET day, plus Kado-only rows. */
export async function getDailyAdRows(clientId: string, from: EtDate, to: EtDate): Promise<DailyAdRow[]> {
  const [spendRes, paid] = await Promise.all([
    db.query<Record<string, string | null>>(
      `SELECT date::text AS date, platform, campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name,
              spend, impressions, link_clicks, add_to_carts, frequency, platform_purchases, platform_purchase_value
       FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 ORDER BY date, platform, ad_id`,
      [clientId, from, to]
    ),
    getPaidPurchases(clientId, from, to),
  ])
  const spendRows: DailyAdRow[] = spendRes.rows.map((r) => ({
    date: r.date!,
    platform: r.platform!,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    adsetId: r.adset_id,
    adsetName: r.adset_name,
    adId: r.ad_id,
    adName: r.ad_name,
    spend: n(r.spend),
    impressions: Math.round(n(r.impressions)),
    linkClicks: Math.round(n(r.link_clicks)),
    addToCarts: Math.round(n(r.add_to_carts)),
    frequency: r.frequency === null ? null : n(r.frequency),
    metaPurchases: Math.round(n(r.platform_purchases)),
    metaRevenue: n(r.platform_purchase_value),
    // The stand-in can't read the window; Meta's account default is used as is.
    metaWindowKnown: r.platform === 'facebook_ads',
    kadoPurchases: 0,
    kadoRevenue: 0,
  }))
  return matchPaidPurchases(spendRows, paid)
}

export type LearningState = 'learning' | 'limited' | 'learned' | 'unknown'

/** Same shape as lib/metrics LearningInfo. */
export interface LearningInfo {
  state: LearningState
  lastSignificantEdit: Date | null
  createdDate: EtDate | null
  dailyBudget: number | null
  budgetLevel: 'campaign' | 'adset' | null
  warm: boolean
  stale: boolean
  recentlyEdited: boolean
  effectiveStatus: string | null
}

export interface MetaState {
  /** null when Meta couldn't be read: unknown, never "everything is off". */
  liveAds: Set<string> | null
  liveAdsets: Set<string> | null
  learning: Map<string, LearningInfo>
  campaignBudgets: Map<string, number | null>
}

/** STAND-IN getLearningStatus plus live ads and campaign budgets, read from Meta (GET only). */
export async function getMetaState(clientId: string): Promise<MetaState> {
  const out: MetaState = { liveAds: null, liveAdsets: null, learning: new Map(), campaignBudgets: new Map() }
  const [{ rows: integ }, { rows: warmRows }] = await Promise.all([
    db.query<{ config: Record<string, string> }>(`SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`, [clientId]),
    db.query<{ entity_id: string; uses_custom_audience: boolean | null }>(
      `SELECT entity_id, uses_custom_audience FROM meta_delivery_status WHERE client_id = $1 AND level = 'adset'`,
      [clientId]
    ),
  ])
  const warm = new Map(warmRows.map((r) => [r.entity_id, r.uses_custom_audience === true]))
  for (const r of integ) {
    const token = r.config?.access_token
    const account = r.config?.ad_account_id
    if (!token || !account) continue
    try {
      const [ads, sets, camps] = await Promise.all([
        fetchFacebookActiveAds(token, account),
        fetchFacebookAdsets(token, account),
        fetchFacebookCampaignBudgets(token, account),
      ])
      out.liveAds = out.liveAds ?? new Set()
      out.liveAdsets = out.liveAdsets ?? new Set()
      for (const a of ads) out.liveAds.add(a.adId)
      for (const c of camps) out.campaignBudgets.set(c.campaignId, c.budgetLevel === 'campaign' ? c.dailyBudget : null)
      for (const s of sets) {
        out.liveAdsets.add(s.adsetId)
        out.learning.set(s.adsetId, {
          state: s.learning === 'learning' ? 'learning' : s.learning === 'limited' ? 'limited' : s.learning === 'done' ? 'learned' : 'unknown',
          lastSignificantEdit: s.lastBigEdit ? new Date(`${s.lastBigEdit}T12:00:00Z`) : null,
          createdDate: s.created,
          dailyBudget: s.dailyBudget,
          budgetLevel: s.dailyBudget !== null ? 'adset' : 'campaign',
          warm: warm.get(s.adsetId) ?? false,
          stale: false,
          recentlyEdited: false,
          effectiveStatus: 'ACTIVE',
        })
      }
    } catch (err) {
      console.warn(`[rulebook] Meta state read failed for client=${clientId}:`, err instanceof Error ? err.message : err)
    }
  }
  return out
}
