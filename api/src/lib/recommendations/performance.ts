import { db } from '../../db'
import { revenueSql } from '../metrics/storeRevenue'
import { addDays as metricsAddDays, ET_TZ, etDateOf, etToday } from '../metrics/etDate'

// Shared performance engine for every recommendation job (pause candidates,
// budget recommendations, creative fatigue, outcome tracking). Before this
// existed each job ran its own query with three problems this fixes in one
// place:
//
// 1. BLENDED, not click-traced only. Every job used to judge ads on the revenue
//    Kado could trace to a click, which undercounts real sales (Meta claimed 526
//    purchases vs 532 store orders while traced counts were far lower), so every
//    ROAS read low and recommendations leaned toward pausing/cutting. Blended
//    uses the exact same store-wide factor as the Campaign page
//    (campaignDetail.ts): total non-refunded store revenue / ad-traced revenue,
//    applied to each entity's traced numbers, so rows sum back to real store
//    totals. Traced numbers are kept alongside for transparency.
//
// 2. Exact matching. Revenue used to be joined to ads by ad NAME alone, with no
//    platform/campaign/ad set check, so a creative named the same in three ad
//    sets got credited with all three's revenue (and a TikTok ad could pick up
//    Facebook revenue). Here a sale must match platform + campaign first, then
//    ad (id or name) within that campaign, narrowed by ad set when utm_term
//    carries it. If it still matches several ads, it is SPLIT by spend share,
//    never copied, so totals can't inflate.
//
// 3. Refunds excluded, and sales counted as credit (SUM(credit_fraction)), so
//    multi-touch models don't count one purchase as a full sale on every ad it
//    touched.

export type Level = 'campaign' | 'adset' | 'ad'

export interface SpendRow {
  platform: string
  campaign_id: string | null
  campaign_name: string | null
  adset_id: string | null
  adset_name: string | null
  ad_id: string | null
  ad_name: string | null
  spend: number
  impressions: number
  clicks: number
  avg_frequency: number | null
}

export interface RevenueRow {
  source: string // normalized utm_source (lowercase, trailing _ads stripped)
  utm_campaign: string | null
  utm_term: string | null
  utm_content: string | null
  revenue: number
  sales: number // sum of credit fractions, not a distinct count
}

export interface EntityPerf {
  key: string
  level: Level
  platform: string
  campaignId: string | null
  campaignName: string | null
  adsetId: string | null
  adsetName: string | null
  adId: string | null
  adName: string | null
  spend: number
  impressions: number
  clicks: number
  avgFrequency: number | null
  tracedRevenue: number
  tracedSales: number
  // Null only when the client has no ad-traced revenue at all in the window
  // (factor undefined) — callers fall back to traced in that case.
  blendedRevenue: number | null
  blendedSales: number | null
}

export interface WindowPerformance {
  clientId: string
  from: string
  to: string
  storeRevenue: number
  storeOrders: number
  paidRevenue: number
  paidSales: number
  revenueFactor: number | null
  salesFactor: number | null
  ads: Map<string, EntityPerf>
  adsets: Map<string, EntityPerf>
  campaigns: Map<string, EntityPerf>
}

export const normPlatform = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase().replace(/_ads$/, '')
const norm = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase()

export function campaignKey(platform: string, campaignId: string | null, campaignName: string | null): string {
  return `${normPlatform(platform)}::c::${campaignId || norm(campaignName)}`
}
export function adsetKey(platform: string, adsetId: string | null, adsetName: string | null, cKey: string): string {
  return adsetId ? `${normPlatform(platform)}::s::${adsetId}` : `${cKey}::s::${norm(adsetName) || '__none__'}`
}
export function adKey(platform: string, adId: string | null, adName: string | null, sKey: string): string {
  return adId ? `${normPlatform(platform)}::a::${adId}` : `${sKey}::a::${norm(adName)}`
}

function emptyEntity(key: string, level: Level, r: SpendRow): EntityPerf {
  return {
    key,
    level,
    platform: r.platform,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    adsetId: level === 'campaign' ? null : r.adset_id,
    adsetName: level === 'campaign' ? null : r.adset_name,
    adId: level === 'ad' ? r.ad_id : null,
    adName: level === 'ad' ? r.ad_name : null,
    spend: 0,
    impressions: 0,
    clicks: 0,
    avgFrequency: null,
    tracedRevenue: 0,
    tracedSales: 0,
    blendedRevenue: null,
    blendedSales: null,
  }
}

interface Built {
  ads: Map<string, EntityPerf>
  adsets: Map<string, EntityPerf>
  campaigns: Map<string, EntityPerf>
  paidRevenue: number
  paidSales: number
}

// Pure: spend rows + traced revenue rows -> per-entity traced numbers. Exported
// for tests. `paidSources` = normalized platforms this client has spend on
// (all-time), the same "ad-traced" definition the Campaign page uses for its
// blended denominator.
export function buildEntities(spendRows: SpendRow[], revenueRows: RevenueRow[], paidSources: Set<string>): Built {
  const ads = new Map<string, EntityPerf>()
  const adsets = new Map<string, EntityPerf>()
  const campaigns = new Map<string, EntityPerf>()
  // Per-ad lookup context for matching.
  const adCtx: Array<{ ad: EntityPerf; cKey: string; sKey: string; source: string }> = []
  const freqAcc = new Map<string, { sum: number; weight: number }>()

  for (const r of spendRows) {
    const cKey = campaignKey(r.platform, r.campaign_id, r.campaign_name)
    const sKey = adsetKey(r.platform, r.adset_id, r.adset_name, cKey)
    const aKey = adKey(r.platform, r.ad_id, r.ad_name, sKey)
    const targets: Array<[Map<string, EntityPerf>, string, Level]> = [
      [campaigns, cKey, 'campaign'],
      [adsets, sKey, 'adset'],
      [ads, aKey, 'ad'],
    ]
    for (const [map, key, level] of targets) {
      let e = map.get(key)
      if (!e) {
        e = emptyEntity(key, level, r)
        map.set(key, e)
        if (level === 'ad') adCtx.push({ ad: e, cKey, sKey, source: normPlatform(r.platform) })
      }
      e.spend += r.spend
      e.impressions += r.impressions
      e.clicks += r.clicks
      if (r.avg_frequency !== null && r.impressions > 0) {
        const acc = freqAcc.get(key) ?? { sum: 0, weight: 0 }
        acc.sum += r.avg_frequency * r.impressions
        acc.weight += r.impressions
        freqAcc.set(key, acc)
      }
    }
  }
  for (const map of [ads, adsets, campaigns]) {
    for (const [key, e] of map) {
      const acc = freqAcc.get(key)
      e.avgFrequency = acc && acc.weight > 0 ? acc.sum / acc.weight : null
    }
  }

  let paidRevenue = 0
  let paidSales = 0
  for (const rev of revenueRows) {
    if (paidSources.has(rev.source)) {
      paidRevenue += rev.revenue
      paidSales += rev.sales
    }
    const camp = norm(rev.utm_campaign)
    if (!camp) continue
    // 1. Platform + campaign (utm_campaign can hold the name OR Meta's raw id).
    const inCampaign = adCtx.filter(
      (c) =>
        c.source === rev.source &&
        (norm(c.ad.campaignName) === camp || (c.ad.campaignId !== null && c.ad.campaignId === rev.utm_campaign?.trim()))
    )
    if (inCampaign.length === 0) continue
    // Two distinct campaigns sharing one name: split by spend, never copy.
    const campKeys = [...new Set(inCampaign.map((c) => c.cKey))]
    const campSpend = campKeys.reduce((s, k) => s + campaigns.get(k)!.spend, 0)
    const creditCampaigns = (revenue: number, sales: number) => {
      for (const k of campKeys) {
        const ce = campaigns.get(k)!
        const share = campSpend > 0 ? ce.spend / campSpend : 1 / campKeys.length
        ce.tracedRevenue += revenue * share
        ce.tracedSales += sales * share
      }
    }

    // 2. Ad set narrowing via utm_term (id or name), only if it actually matches.
    const term = norm(rev.utm_term)
    let pool = inCampaign
    let adsetMatched = false
    if (term) {
      const bySet = inCampaign.filter((c) => norm(c.ad.adsetName) === term || norm(c.ad.adsetId) === term)
      if (bySet.length > 0) {
        pool = bySet
        adsetMatched = true
      }
    }

    // 3. Ad match via utm_content (id or name).
    const content = norm(rev.utm_content)
    const adMatches = content ? pool.filter((c) => norm(c.ad.adName) === content || norm(c.ad.adId) === content) : []

    if (adMatches.length > 0) {
      // Split by spend share (equal split if none of them spent). Ad, ad set
      // and campaign all get the same share so the hierarchy stays consistent.
      const totalSpend = adMatches.reduce((s, c) => s + c.ad.spend, 0)
      for (const c of adMatches) {
        const share = totalSpend > 0 ? c.ad.spend / totalSpend : 1 / adMatches.length
        for (const e of [c.ad, adsets.get(c.sKey)!, campaigns.get(c.cKey)!]) {
          e.tracedRevenue += rev.revenue * share
          e.tracedSales += rev.sales * share
        }
      }
    } else if (adsetMatched) {
      // Known ad set, unknown ad: credit the ad set (and its campaign), never
      // an arbitrary ad.
      const setKeys = [...new Set(pool.map((c) => c.sKey))]
      const setSpend = setKeys.reduce((s, k) => s + adsets.get(k)!.spend, 0)
      for (const k of setKeys) {
        const set = adsets.get(k)!
        const share = setSpend > 0 ? set.spend / setSpend : 1 / setKeys.length
        const cKey = pool.find((c) => c.sKey === k)!.cKey
        for (const e of [set, campaigns.get(cKey)!]) {
          e.tracedRevenue += rev.revenue * share
          e.tracedSales += rev.sales * share
        }
      }
    } else {
      // Campaign known, nothing finer: campaign-level credit only.
      creditCampaigns(rev.revenue, rev.sales)
    }
  }

  return { ads, adsets, campaigns, paidRevenue, paidSales }
}

export function applyBlend(built: Built, storeRevenue: number, storeOrders: number) {
  const revenueFactor = built.paidRevenue > 0 ? storeRevenue / built.paidRevenue : null
  const salesFactor = built.paidSales > 0 ? storeOrders / built.paidSales : null
  for (const map of [built.ads, built.adsets, built.campaigns]) {
    for (const e of map.values()) {
      e.blendedRevenue = revenueFactor === null ? null : e.tracedRevenue * revenueFactor
      e.blendedSales = salesFactor === null ? null : e.tracedSales * salesFactor
    }
  }
  return { revenueFactor, salesFactor }
}

// Blended where available, traced otherwise.
export function revenueOf(e: EntityPerf): number {
  return e.blendedRevenue ?? e.tracedRevenue
}
export function salesOf(e: EntityPerf): number {
  return e.blendedSales ?? e.tracedSales
}
export function roasOf(e: EntityPerf): number | null {
  return e.spend > 0 ? revenueOf(e) / e.spend : null
}
export function cpaOf(e: EntityPerf): number | null {
  const s = salesOf(e)
  return s > 0 ? e.spend / s : null
}

export async function getWindowPerformance(clientId: string, from: string, to: string): Promise<WindowPerformance> {
  const [spendRes, revRes, storeRes, srcRes] = await Promise.all([
    db.query<{
      platform: string
      campaign_id: string | null
      campaign_name: string | null
      adset_id: string | null
      adset_name: string | null
      ad_id: string | null
      ad_name: string | null
      spend: string
      impressions: string
      clicks: string
      avg_frequency: string | null
    }>(
      `SELECT platform, campaign_id, MAX(campaign_name) AS campaign_name, adset_id, MAX(adset_name) AS adset_name,
              ad_id, MAX(ad_name) AS ad_name, SUM(spend) AS spend, SUM(impressions) AS impressions, SUM(clicks) AS clicks,
              AVG(frequency) FILTER (WHERE frequency IS NOT NULL) AS avg_frequency
       FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3
       GROUP BY platform, campaign_id, adset_id, ad_id`,
      [clientId, from, to]
    ),
    db.query<{ source: string | null; utm_campaign: string | null; utm_term: string | null; utm_content: string | null; revenue: string; sales: string }>(
      `SELECT LOWER(REGEXP_REPLACE(TRIM(s.utm_source), '_ads$', '')) AS source, s.utm_campaign, s.utm_term, s.utm_content,
              SUM(a.attributed_revenue) AS revenue, SUM(a.credit_fraction) AS sales
       FROM attributions a
       JOIN sessions s ON s.id = a.session_id
       JOIN purchases p ON p.id = a.purchase_id
       WHERE a.client_id = $1 AND p.purchased_at::date BETWEEN $2 AND $3 AND NOT COALESCE(p.refunded, false)
       GROUP BY 1, 2, 3, 4`,
      [clientId, from, to]
    ),
    db.query<{ revenue: string; orders: string }>(
      `SELECT COALESCE(SUM(${revenueSql()}), 0) AS revenue, COUNT(*) AS orders FROM purchases
       WHERE client_id = $1 AND purchased_at::date BETWEEN $2 AND $3 AND NOT COALESCE(refunded, false)`,
      [clientId, from, to]
    ),
    db.query<{ source: string }>(
      `SELECT DISTINCT LOWER(REGEXP_REPLACE(platform, '_ads$', '')) AS source FROM ad_costs WHERE client_id = $1`,
      [clientId]
    ),
  ])

  const spendRows: SpendRow[] = spendRes.rows.map((r) => ({
    platform: r.platform,
    campaign_id: r.campaign_id,
    campaign_name: r.campaign_name,
    adset_id: r.adset_id,
    adset_name: r.adset_name,
    ad_id: r.ad_id,
    ad_name: r.ad_name,
    spend: parseFloat(r.spend),
    impressions: parseInt(r.impressions, 10),
    clicks: parseInt(r.clicks, 10),
    avg_frequency: r.avg_frequency === null ? null : parseFloat(r.avg_frequency),
  }))
  const revenueRows: RevenueRow[] = revRes.rows.map((r) => ({
    source: r.source ?? '',
    utm_campaign: r.utm_campaign,
    utm_term: r.utm_term,
    utm_content: r.utm_content,
    revenue: parseFloat(r.revenue),
    sales: parseFloat(r.sales),
  }))
  const paidSources = new Set(srcRes.rows.map((r) => r.source))
  const built = buildEntities(spendRows, revenueRows, paidSources)
  const storeRevenue = parseFloat(storeRes.rows[0].revenue)
  const storeOrders = parseInt(storeRes.rows[0].orders, 10)
  const { revenueFactor, salesFactor } = applyBlend(built, storeRevenue, storeOrders)

  return {
    clientId,
    from,
    to,
    storeRevenue,
    storeOrders,
    paidRevenue: built.paidRevenue,
    paidSales: built.paidSales,
    revenueFactor,
    salesFactor,
    ads: built.ads,
    adsets: built.adsets,
    campaigns: built.campaigns,
  }
}

// Dates (2026-12-14): every helper below is an ET shim over lib/metrics/etDate.
// The timeZone arguments are kept so existing callers (including Phase 2
// creative testing files) compile unchanged, but they are ignored: every
// Kado day is a New York day, and clients.timezone is no longer read.
// New code should import from lib/metrics directly.

/** The ET calendar day of an instant (was: the UTC day). */
export function isoDate(d: Date): string {
  return etDateOf(d)
}
/** `days` ET days ending `endOffsetDays` before ET today. */
export function windowEndingYesterday(days: number, endOffsetDays = 1): { from: string; to: string } {
  const to = metricsAddDays(etToday(), -endOffsetDays)
  return { from: metricsAddDays(to, -(days - 1)), to }
}
export function addDays(iso: string, days: number): string {
  return metricsAddDays(iso, days)
}

/** ET today. The time zone argument is ignored (ET shim). */
export function todayIn(_timeZone?: string | null): string {
  return etToday()
}

/** `days` ET days ending ET yesterday. The time zone argument is ignored. */
export function clientWindow(days: number, _timeZone?: string | null): { from: string; to: string } {
  const to = metricsAddDays(etToday(), -1)
  return { from: metricsAddDays(to, -(days - 1)), to }
}

/** Always America/New_York; kept for callers that still ask. */
export async function getClientTimezone(_clientId?: string): Promise<string> {
  return ET_TZ
}

// Clients with any spend in the window — the jobs iterate these.
export async function clientsWithSpend(from: string, to: string): Promise<string[]> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT DISTINCT client_id FROM ad_costs WHERE date BETWEEN $1 AND $2 AND spend > 0`,
    [from, to]
  )
  return rows.map((r) => r.client_id)
}

// Days with spend > 0 per entity (all-time), keyed with the same key functions
// as the performance maps — the "days live" side of the data gate. Counting
// days with real spend (not calendar span) is the existing gate convention.
export async function getDaysLiveMaps(clientId: string): Promise<{ ads: Map<string, number>; adsets: Map<string, number>; campaigns: Map<string, number> }> {
  const { rows } = await db.query<{
    platform: string
    campaign_id: string | null
    campaign_name: string | null
    adset_id: string | null
    adset_name: string | null
    ad_id: string | null
    ad_name: string | null
    date: string
  }>(
    `SELECT DISTINCT platform, campaign_id, MAX(campaign_name) OVER (PARTITION BY platform, campaign_id) AS campaign_name,
            adset_id, MAX(adset_name) OVER (PARTITION BY platform, adset_id) AS adset_name,
            ad_id, MAX(ad_name) OVER (PARTITION BY platform, ad_id) AS ad_name, date::text AS date
     FROM ad_costs WHERE client_id = $1 AND spend > 0`,
    [clientId]
  )
  const sets = { ads: new Map<string, Set<string>>(), adsets: new Map<string, Set<string>>(), campaigns: new Map<string, Set<string>>() }
  const add = (m: Map<string, Set<string>>, k: string, d: string) => {
    const s = m.get(k) ?? new Set<string>()
    s.add(d)
    m.set(k, s)
  }
  for (const r of rows) {
    const cKey = campaignKey(r.platform, r.campaign_id, r.campaign_name)
    const sKey = adsetKey(r.platform, r.adset_id, r.adset_name, cKey)
    add(sets.campaigns, cKey, r.date)
    add(sets.adsets, sKey, r.date)
    add(sets.ads, adKey(r.platform, r.ad_id, r.ad_name, sKey), r.date)
  }
  const count = (m: Map<string, Set<string>>) => new Map([...m].map(([k, s]) => [k, s.size]))
  return { ads: count(sets.ads), adsets: count(sets.adsets), campaigns: count(sets.campaigns) }
}
