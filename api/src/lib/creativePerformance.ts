import { db } from '../db'
import { addDays, EtDate, etDayRangeUtc, etYesterday } from './metrics/etDate'
import { revenueSql } from './metrics/storeRevenue'
import type { DecisionSource } from './rulebook/source'

// Creative tab (2026-12-15, Jayden): each client's top 3 video ads and top 3
// static ads, last 90 days and all time, with hook rate, hold rate, retention
// and watch time for videos; click and cart rates for statics. Every number is
// compared with the client's own average for that kind of ad. Click an ad for
// everything, its weekly trend and its copy.
//
// Top = best ROAS on the client's decision source (Kado, or Meta while Kado's
// tracking is off), among ads with MIN_PURCHASES+ purchases and MIN_SPEND+
// spent in the period, so one lucky sale can't top the list.

export const MIN_SPEND = 50
export const MIN_PURCHASES = 2
/** Ads under this many impressions don't move the client's averages. */
export const AVG_MIN_IMPRESSIONS = 1000
const TOP_N = 3

export type AdKind = 'video' | 'static'

/** Sums for one ad over a period, straight from ad_costs and decision_attributions. */
export interface AdSums {
  adId: string
  adName: string | null
  campaignName: string | null
  adsetName: string | null
  kind: AdKind
  spend: number
  impressions: number
  linkClicks: number
  outboundClicks: number
  addToCarts: number
  kadoPurchases: number
  kadoRevenue: number
  metaPurchases: number
  metaRevenue: number
  plays: number
  views3s: number
  /** null = Meta hasn't reported ThruPlays for this ad's rows (pulled before 2026-12-15). */
  thruplays: number | null
  p25: number
  p50: number
  p75: number
  p95: number | null
  p100: number
  /** Sum of (Meta's daily average seconds x that day's plays), for a weighted average. */
  watchSecTotal: number
  /** Plays on days Meta reported an average (the weight for watchSecTotal). */
  watchSecPlays: number
  lengthSec: number | null
  thumbnailUrl: string | null
  firstDate: string | null
  lastDate: string | null
}

export interface AdMetrics {
  spend: number
  impressions: number
  cpm: number | null
  linkClicks: number
  ctr: number | null
  cpc: number | null
  outboundClicks: number
  outboundCtr: number | null
  addToCarts: number
  atcRate: number | null
  purchases: number
  revenue: number
  roas: number | null
  cpa: number | null
  kadoPurchases: number
  kadoRoas: number | null
  metaPurchases: number
  metaRoas: number | null
  video: VideoMetrics | null
}

export interface VideoMetrics {
  plays: number
  views3s: number
  /** 3-second views / impressions: did the opening stop the scroll. */
  hookRate: number | null
  /** ThruPlays / 3-second views: did the people it hooked keep watching. */
  holdRate: number | null
  thruplays: number
  /** % of plays still watching at each point of the video (Start = 100). */
  retention: { point: 'Start' | '25%' | '50%' | '75%' | '95%' | '100%'; pct: number | null }[]
  /** Watched 75% / watched 25%: does the middle of the video keep people. */
  bodyRetention: number | null
  avgWatchSec: number | null
  lengthSec: number | null
  /** Average seconds watched / video length. */
  avgPctWatched: number | null
}

const div = (a: number, b: number) => (b > 0 ? a / b : null)

export function computeMetrics(s: AdSums, source: DecisionSource): AdMetrics {
  const purchases = source === 'meta' ? s.metaPurchases : s.kadoPurchases
  const revenue = source === 'meta' ? s.metaRevenue : s.kadoRevenue
  const avgWatchSec = div(s.watchSecTotal, s.watchSecPlays)
  return {
    spend: s.spend,
    impressions: s.impressions,
    cpm: div(s.spend * 1000, s.impressions),
    linkClicks: s.linkClicks,
    ctr: div(s.linkClicks, s.impressions),
    cpc: div(s.spend, s.linkClicks),
    outboundClicks: s.outboundClicks,
    outboundCtr: div(s.outboundClicks, s.impressions),
    addToCarts: s.addToCarts,
    atcRate: div(s.addToCarts, s.linkClicks),
    purchases,
    revenue,
    roas: div(revenue, s.spend),
    cpa: purchases > 0 ? s.spend / purchases : null,
    kadoPurchases: s.kadoPurchases,
    kadoRoas: div(s.kadoRevenue, s.spend),
    metaPurchases: s.metaPurchases,
    metaRoas: div(s.metaRevenue, s.spend),
    video:
      s.kind === 'video' && (s.plays > 0 || s.views3s > 0)
        ? {
            plays: s.plays,
            views3s: s.views3s,
            hookRate: div(s.views3s, s.impressions),
            holdRate: s.thruplays === null ? null : div(s.thruplays, s.views3s),
            thruplays: s.thruplays ?? 0,
            retention: [
              { point: 'Start', pct: s.plays > 0 ? 100 : null },
              { point: '25%', pct: pct(s.p25, s.plays) },
              { point: '50%', pct: pct(s.p50, s.plays) },
              { point: '75%', pct: pct(s.p75, s.plays) },
              { point: '95%', pct: s.p95 === null ? null : pct(s.p95, s.plays) },
              { point: '100%', pct: pct(s.p100, s.plays) },
            ],
            bodyRetention: div(s.p75, s.p25),
            avgWatchSec,
            lengthSec: s.lengthSec,
            avgPctWatched: avgWatchSec !== null && s.lengthSec ? Math.min(1, avgWatchSec / s.lengthSec) : null,
          }
        : null,
  }
}
const pct = (n: number, of: number) => (of > 0 ? (n / of) * 100 : null)

export interface RankedAd {
  adId: string
  adName: string | null
  campaignName: string | null
  thumbnailUrl: string | null
  firstDate: string | null
  lastDate: string | null
  metrics: AdMetrics
}
export interface TopList { ads: RankedAd[]; ran: number; qualified: number; note: string | null }

const KIND_WORD: Record<AdKind, string> = { video: 'video', static: 'static' }

/** The top 3 of one kind, best ROAS first, with a note when fewer than 3 qualify. */
export function rankTop(sums: AdSums[], kind: AdKind, source: DecisionSource): TopList {
  const ofKind = sums.filter((s) => s.kind === kind && (s.spend > 0 || s.impressions > 0))
  const ranked = ofKind
    .map((s) => ({ s, m: computeMetrics(s, source) }))
    .filter(({ s, m }) => s.spend >= MIN_SPEND && m.purchases >= MIN_PURCHASES)
    .sort((a, b) => (b.m.roas ?? 0) - (a.m.roas ?? 0) || b.m.purchases - a.m.purchases || b.s.spend - a.s.spend)
  const ads = ranked.slice(0, TOP_N).map(({ s, m }) => ({
    adId: s.adId, adName: s.adName, campaignName: s.campaignName, thumbnailUrl: s.thumbnailUrl, firstDate: s.firstDate, lastDate: s.lastDate, metrics: m,
  }))
  const w = KIND_WORD[kind]
  const rule = `${MIN_PURCHASES}+ purchases and $${MIN_SPEND}+ spent`
  let note: string | null = null
  if (!ofKind.length) note = `No ${w} ads ran in this period.`
  else if (!ranked.length) note = `${ofKind.length} ${w} ad${ofKind.length === 1 ? '' : 's'} ran, but none had ${rule}.`
  else if (ranked.length < TOP_N)
    note = `Only ${ranked.length} of ${ofKind.length} ${w} ad${ofKind.length === 1 ? '' : 's'} had ${rule}, so only ${ranked.length === 1 ? 'one is' : `${ranked.length} are`} shown.`
  return { ads, ran: ofKind.length, qualified: ranked.length, note }
}

/** The client's average for one kind of ad (ads with enough impressions), to color each number against. */
export function kindAverage(sums: AdSums[], kind: AdKind, source: DecisionSource): AdMetrics | null {
  const ofKind = sums.filter((s) => s.kind === kind && s.impressions >= AVG_MIN_IMPRESSIONS)
  if (!ofKind.length) return null
  const total = ofKind.reduce<AdSums>(
    (t, s) => {
      for (const k of NUMERIC) (t[k] as number) += (s[k] as number | null) ?? 0
      return t
    },
    { ...ofKind[0], ...Object.fromEntries(NUMERIC.map((k) => [k, 0])), lengthSec: null } as AdSums
  )
  // Only ads Meta reported ThruPlays / 95% for count toward those averages.
  const known = (k: 'thruplays' | 'p95') => ofKind.filter((s) => s[k] !== null)
  total.thruplays = known('thruplays').length ? known('thruplays').reduce((t, s) => t + s.thruplays!, 0) : null
  total.p95 = known('p95').length ? known('p95').reduce((t, s) => t + s.p95!, 0) : null
  // Average % watched: weight each video's own length by its plays.
  const withLen = ofKind.filter((s) => s.lengthSec && s.watchSecPlays > 0)
  const m = computeMetrics(total, source)
  if (m.video && withLen.length) {
    const w = withLen.reduce((t, s) => t + s.watchSecPlays, 0)
    m.video.avgPctWatched = withLen.reduce((t, s) => t + Math.min(1, s.watchSecTotal / s.watchSecPlays / s.lengthSec!) * s.watchSecPlays, 0) / w
  }
  return m
}
const NUMERIC = [
  'spend', 'impressions', 'linkClicks', 'outboundClicks', 'addToCarts', 'kadoPurchases', 'kadoRevenue', 'metaPurchases', 'metaRevenue',
  'plays', 'views3s', 'thruplays', 'p25', 'p50', 'p75', 'p95', 'p100', 'watchSecTotal', 'watchSecPlays',
] as const satisfies readonly (keyof AdSums)[]

// ---------- reading ----------

const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v) || 0)
const orNull = (v: unknown) => (v === null || v === undefined ? null : Number(v) || 0)
/** A video ad by Meta's type; with no type, only if 5%+ of impressions became 3-second views (catalog ads show a video now and then). */
export const MIN_HOOK_FOR_UNTYPED_VIDEO = 0.05

async function decisionSource(clientId: string): Promise<DecisionSource> {
  const { rows } = await db.query<{ source: DecisionSource }>(`SELECT source FROM decision_source_state WHERE client_id = $1`, [clientId])
  return rows[0]?.source ?? 'kado'
}

/** Per-ad sums for Meta ads from `from` to `to` (ET days). adId limits it to one ad. */
export async function loadAdSums(clientId: string, from: EtDate, to: EtDate, adId?: string): Promise<AdSums[]> {
  const { start, end } = etDayRangeUtc(from, to)
  const [costs, kado] = await Promise.all([
    db.query<Record<string, string | null>>(
      `SELECT ad_id, MAX(ad_name) AS ad_name,
              (ARRAY_AGG(campaign_name ORDER BY date DESC))[1] AS campaign_name,
              (ARRAY_AGG(adset_name ORDER BY date DESC))[1] AS adset_name,
              (ARRAY_AGG(creative_type ORDER BY date DESC) FILTER (WHERE creative_type IS NOT NULL))[1] AS creative_type,
              (ARRAY_AGG(creative_thumbnail_url ORDER BY date DESC) FILTER (WHERE creative_thumbnail_url IS NOT NULL))[1] AS thumbnail_url,
              MAX(creative_video_length_sec) AS length_sec,
              SUM(spend) AS spend, SUM(impressions) AS impressions,
              SUM(link_clicks) AS link_clicks, SUM(outbound_clicks) AS outbound_clicks, SUM(add_to_carts) AS add_to_carts,
              SUM(platform_purchases) AS meta_purchases, SUM(platform_purchase_value) AS meta_revenue,
              SUM(video_plays) AS plays, SUM(video_3s_views) AS views3s, SUM(video_thruplays) AS thruplays,
              SUM(video_p25_watched) AS p25, SUM(video_p50_watched) AS p50, SUM(video_p75_watched) AS p75,
              SUM(video_p95_watched) AS p95, SUM(video_p100_watched) AS p100,
              SUM(video_avg_watch_sec * video_plays) FILTER (WHERE video_avg_watch_sec IS NOT NULL) AS watch_sec_total,
              SUM(video_plays) FILTER (WHERE video_avg_watch_sec IS NOT NULL) AS watch_sec_plays,
              MIN(date) FILTER (WHERE spend > 0)::text AS first_date, MAX(date) FILTER (WHERE spend > 0)::text AS last_date
         FROM ad_costs
        WHERE client_id = $1 AND platform = 'facebook_ads' AND date BETWEEN $2 AND $3 AND ad_id IS NOT NULL
          AND ($4::text IS NULL OR ad_id = $4)
        GROUP BY ad_id`,
      [clientId, from, to, adId ?? null]
    ),
    db.query<{ ad_id: string; purchases: string; revenue: string }>(
      `SELECT d.ad_id, COUNT(*) AS purchases, COALESCE(SUM(${revenueSql('p')}), 0) AS revenue
         FROM decision_attributions d JOIN purchases p ON p.id = d.purchase_id
        WHERE d.client_id = $1 AND d.platform = 'facebook_ads' AND d.purchased_at >= $2 AND d.purchased_at < $3
          AND d.ad_id IS NOT NULL AND NOT p.refunded AND ($4::text IS NULL OR d.ad_id = $4)
        GROUP BY d.ad_id`,
      [clientId, start, end, adId ?? null]
    ),
  ])
  const k = new Map(kado.rows.map((r) => [r.ad_id, r]))
  return costs.rows.map((r) => {
    const kd = k.get(r.ad_id!)
    // Meta's creative type when known; else any video plays means a video.
    const kind: AdKind =
      r.creative_type === 'video' || (!r.creative_type && n(r.impressions) > 0 && n(r.views3s) / n(r.impressions) >= MIN_HOOK_FOR_UNTYPED_VIDEO) ? 'video' : 'static'
    return {
      adId: r.ad_id!, adName: r.ad_name, campaignName: r.campaign_name, adsetName: r.adset_name, kind,
      spend: n(r.spend), impressions: n(r.impressions), linkClicks: n(r.link_clicks), outboundClicks: n(r.outbound_clicks), addToCarts: n(r.add_to_carts),
      kadoPurchases: kd ? n(kd.purchases) : 0, kadoRevenue: kd ? n(kd.revenue) : 0, metaPurchases: Math.round(n(r.meta_purchases)), metaRevenue: n(r.meta_revenue),
      plays: n(r.plays), views3s: n(r.views3s), thruplays: orNull(r.thruplays), p25: n(r.p25), p50: n(r.p50), p75: n(r.p75), p95: orNull(r.p95), p100: n(r.p100),
      watchSecTotal: n(r.watch_sec_total), watchSecPlays: n(r.watch_sec_plays),
      lengthSec: r.length_sec === null ? null : n(r.length_sec), thumbnailUrl: r.thumbnail_url, firstDate: r.first_date, lastDate: r.last_date,
    }
  })
}

async function firstDate(clientId: string): Promise<EtDate | null> {
  const { rows } = await db.query<{ d: string | null }>(`SELECT MIN(date)::text AS d FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads'`, [clientId])
  return rows[0]?.d ?? null
}

export interface PeriodView { from: EtDate; to: EtDate; video: TopList; static: TopList; average: { video: AdMetrics | null; static: AdMetrics | null } }
export interface CreativeOverview { source: DecisionSource; rule: string; last90: PeriodView | null; allTime: PeriodView | null }

async function period(clientId: string, from: EtDate, to: EtDate, source: DecisionSource): Promise<PeriodView> {
  const sums = await loadAdSums(clientId, from, to)
  return {
    from, to,
    video: rankTop(sums, 'video', source),
    static: rankTop(sums, 'static', source),
    average: { video: kindAverage(sums, 'video', source), static: kindAverage(sums, 'static', source) },
  }
}

export async function creativeOverview(clientId: string, now: Date = new Date()): Promise<CreativeOverview> {
  const source = await decisionSource(clientId)
  const to = etYesterday(now)
  const first = await firstDate(clientId)
  const rule = `Top = best ROAS (${source === 'meta' ? 'Meta' : 'Kado'} numbers) among ads with ${MIN_PURCHASES}+ purchases and $${MIN_SPEND}+ spent in the period.`
  if (!first || first > to) return { source, rule, last90: null, allTime: null }
  const from90 = addDays(to, -89)
  const [last90, allTime] = await Promise.all([period(clientId, from90 < first ? first : from90, to, source), period(clientId, first, to, source)])
  return { source, rule, last90, allTime }
}

// ---------- one ad ----------

export interface WeekPoint {
  week: EtDate
  spend: number
  impressions: number
  ctr: number | null
  roas: number | null
  purchases: number
  hookRate: number | null
  holdRate: number | null
}

export interface CreativeDetail {
  adId: string
  adName: string | null
  campaignName: string | null
  adsetName: string | null
  kind: AdKind
  source: DecisionSource
  firstDate: string | null
  lastDate: string | null
  copy: { primaryText: string | null; headline: string | null; description: string | null; landingUrl: string | null }
  media: { thumbnailUrl: string | null; assetUrl: string | null }
  last90: AdMetrics | null
  allTime: AdMetrics
  average: AdMetrics | null
  weeks: WeekPoint[]
}

export async function creativeDetail(clientId: string, adId: string, now: Date = new Date()): Promise<CreativeDetail | null> {
  const source = await decisionSource(clientId)
  const to = etYesterday(now)
  const first = await firstDate(clientId)
  if (!first) return null
  const [all] = await loadAdSums(clientId, first, to, adId)
  if (!all) return null
  const from90 = addDays(to, -89)
  const [l90] = await loadAdSums(clientId, from90 < first ? first : from90, to, adId)
  const allSums = await loadAdSums(clientId, first, to)
  const { rows: copyRows } = await db.query<Record<string, string | null>>(
    `SELECT creative_primary_text, creative_headline, creative_description, creative_landing_page_url, creative_thumbnail_url, creative_asset_url
       FROM ad_costs WHERE client_id = $1 AND ad_id = $2
        AND (creative_primary_text IS NOT NULL OR creative_headline IS NOT NULL OR creative_thumbnail_url IS NOT NULL)
      ORDER BY date DESC LIMIT 1`,
    [clientId, adId]
  )
  const c = copyRows[0] ?? {}
  return {
    adId, adName: all.adName, campaignName: all.campaignName, adsetName: all.adsetName, kind: all.kind, source,
    firstDate: all.firstDate, lastDate: all.lastDate,
    copy: { primaryText: c.creative_primary_text ?? null, headline: c.creative_headline ?? null, description: c.creative_description ?? null, landingUrl: c.creative_landing_page_url ?? null },
    media: { thumbnailUrl: c.creative_thumbnail_url ?? all.thumbnailUrl, assetUrl: c.creative_asset_url ?? null },
    last90: l90 ? computeMetrics(l90, source) : null,
    allTime: computeMetrics(all, source),
    average: kindAverage(allSums, all.kind, source),
    weeks: await weeklyTrend(clientId, adId, first, to, source),
  }
}

/** Week by week (Monday start, ET) for one ad: spend, CTR, ROAS, hook and hold rate. */
export async function weeklyTrend(clientId: string, adId: string, from: EtDate, to: EtDate, source: DecisionSource): Promise<WeekPoint[]> {
  const { start, end } = etDayRangeUtc(from, to)
  const [costs, kado] = await Promise.all([
    db.query<Record<string, string | null>>(
      `SELECT date_trunc('week', date)::date::text AS week, SUM(spend) AS spend, SUM(impressions) AS impressions, SUM(link_clicks) AS link_clicks,
              SUM(platform_purchases) AS meta_purchases, SUM(platform_purchase_value) AS meta_revenue,
              SUM(video_3s_views) AS views3s, SUM(video_thruplays) AS thruplays
         FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND ad_id = $2 AND date BETWEEN $3 AND $4
        GROUP BY 1 HAVING SUM(spend) > 0 OR SUM(impressions) > 0 ORDER BY 1`,
      [clientId, adId, from, to]
    ),
    db.query<{ week: string; purchases: string; revenue: string }>(
      `SELECT date_trunc('week', (d.purchased_at AT TIME ZONE 'America/New_York'))::date::text AS week, COUNT(*) AS purchases,
              COALESCE(SUM(${revenueSql('p')}), 0) AS revenue
         FROM decision_attributions d JOIN purchases p ON p.id = d.purchase_id
        WHERE d.client_id = $1 AND d.ad_id = $2 AND d.purchased_at >= $3 AND d.purchased_at < $4 AND NOT p.refunded
        GROUP BY 1`,
      [clientId, adId, start, end]
    ),
  ])
  const k = new Map(kado.rows.map((r) => [r.week, r]))
  return costs.rows.map((r) => {
    const kd = k.get(r.week!)
    const purchases = source === 'meta' ? Math.round(n(r.meta_purchases)) : kd ? n(kd.purchases) : 0
    const revenue = source === 'meta' ? n(r.meta_revenue) : kd ? n(kd.revenue) : 0
    const views3s = n(r.views3s)
    return {
      week: r.week!, spend: n(r.spend), impressions: n(r.impressions), ctr: div(n(r.link_clicks), n(r.impressions)), roas: div(revenue, n(r.spend)), purchases,
      hookRate: views3s > 0 ? div(views3s, n(r.impressions)) : null,
      holdRate: r.thruplays !== null && views3s > 0 ? div(n(r.thruplays), views3s) : null,
    }
  })
}
