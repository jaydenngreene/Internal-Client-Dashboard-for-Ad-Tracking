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
// Top = the best-made creatives (Jayden, 2026-12-15), not the biggest earners.
// An ad qualifies with enough data for its rates to be trusted, and proof it
// sells: $150+ spent, 5,000+ impressions, 100+ link clicks, 3+ purchases (on
// the client's decision source). Qualifying ads are ranked by a creative score:
// each rate compared with the client's own average for that kind of ad (1.3 =
// 30% better), capped at 3x, weighted (WEIGHTS). ROAS, purchases and cost per
// purchase stay on every card but don't rank.
// Catalog ads (creatives that pull from a product set) are ranked on their own.

export const MIN_SPEND = 150
export const MIN_IMPRESSIONS = 5000
export const MIN_LINK_CLICKS = 100
export const MIN_PURCHASES = 3
/** No single rate counts for more than 3x the client's average. */
export const SCORE_CAP = 3
export type ScoreKey = 'ctr' | 'atcRate' | 'hookRate' | 'holdRate'
/** Share of the score per rate. A rate with no data hands its share to the others. */
export const WEIGHTS: Record<AdKind, Partial<Record<ScoreKey, number>>> = {
  video: { ctr: 0.3, atcRate: 0.3, hookRate: 0.2, holdRate: 0.2 },
  static: { ctr: 0.5, atcRate: 0.5 },
  catalog: { ctr: 0.5, atcRate: 0.5 },
}
/** Ads under this many impressions don't move the client's averages. */
export const AVG_MIN_IMPRESSIONS = 1000
/** Up to 5 per list; the tab shows 3 and puts #4 and #5 behind an arrow (2026-12-15). */
export const TOP_N = 5
/** Below this many, the list says why it's short. */
const SHOWN_ON_SCREEN = 3

export type AdKind = 'video' | 'static' | 'catalog'

/** Sums for one ad over a period, straight from ad_costs and decision_attributions. */
export interface AdSums {
  adId: string
  adName: string | null
  campaignName: string | null
  adsetName: string | null
  kind: AdKind
  /** Ad set targets a custom (retargeting) audience; null = Kado doesn't know. */
  warm: boolean | null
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

export interface ScorePart { key: ScoreKey; weight: number; vsAverage: number }
export interface RankedAd {
  adId: string
  adName: string | null
  campaignName: string | null
  thumbnailUrl: string | null
  firstDate: string | null
  lastDate: string | null
  warm: boolean | null
  /** Creative score: 1.00 = exactly the client's average, 1.25 = 25% better. */
  score: number | null
  scoreParts: ScorePart[]
  metrics: AdMetrics
}
export interface TopList { ads: RankedAd[]; ran: number; qualified: number; note: string | null }

const KIND_WORD: Record<AdKind, string> = { video: 'video', static: 'static', catalog: 'catalog' }
const RATE: Record<ScoreKey, (m: AdMetrics) => number | null> = {
  ctr: (m) => m.ctr,
  atcRate: (m) => m.atcRate,
  hookRate: (m) => m.video?.hookRate ?? null,
  holdRate: (m) => m.video?.holdRate ?? null,
}

/** The weighted creative score against the client's average; null when no rate can be compared. */
export function creativeScore(m: AdMetrics, avg: AdMetrics | null, kind: AdKind): { score: number | null; parts: ScorePart[] } {
  if (!avg) return { score: null, parts: [] }
  const usable = (Object.entries(WEIGHTS[kind]) as [ScoreKey, number][])
    .map(([key, w]) => ({ key, w, v: RATE[key](m), a: RATE[key](avg) }))
    .filter((x) => x.v !== null && x.a !== null && x.a > 0)
  const total = usable.reduce((t, x) => t + x.w, 0)
  if (!total) return { score: null, parts: [] }
  const parts = usable.map((x) => ({ key: x.key, weight: x.w / total, vsAverage: Math.min(SCORE_CAP, x.v! / x.a!) }))
  return { score: parts.reduce((t, p) => t + p.weight * p.vsAverage, 0), parts }
}

export const QUALIFY_RULE = `$${MIN_SPEND}+ spent, ${MIN_IMPRESSIONS.toLocaleString('en-US')}+ impressions, ${MIN_LINK_CLICKS}+ link clicks and ${MIN_PURCHASES}+ purchases`

export function qualifies(s: AdSums, m: AdMetrics): boolean {
  return s.spend >= MIN_SPEND && s.impressions >= MIN_IMPRESSIONS && s.linkClicks >= MIN_LINK_CLICKS && m.purchases >= MIN_PURCHASES
}

/** The top 3 of one kind by creative score, with a note when fewer than 3 qualify. */
export function rankTop(sums: AdSums[], kind: AdKind, source: DecisionSource, avg: AdMetrics | null = kindAverage(sums, kind, source)): TopList {
  const ofKind = sums.filter((s) => s.kind === kind && (s.spend > 0 || s.impressions > 0))
  const ranked = ofKind
    .map((s) => ({ s, m: computeMetrics(s, source) }))
    .filter(({ s, m }) => qualifies(s, m))
    .map((x) => ({ ...x, sc: creativeScore(x.m, avg, kind) }))
    .sort((a, b) => (b.sc.score ?? 0) - (a.sc.score ?? 0) || (b.m.roas ?? 0) - (a.m.roas ?? 0) || b.s.spend - a.s.spend)
  const ads = ranked.slice(0, TOP_N).map(({ s, m, sc }) => ({
    adId: s.adId, adName: s.adName, campaignName: s.campaignName, thumbnailUrl: s.thumbnailUrl, firstDate: s.firstDate, lastDate: s.lastDate,
    warm: s.warm, score: sc.score, scoreParts: sc.parts, metrics: m,
  }))
  const w = KIND_WORD[kind]
  let note: string | null = null
  if (!ofKind.length) note = `No ${w} ads ran in this period.`
  else if (!ranked.length) note = `${ofKind.length} ${w} ad${ofKind.length === 1 ? '' : 's'} ran, but none had ${QUALIFY_RULE}.`
  else if (ranked.length < SHOWN_ON_SCREEN)
    note = `Only ${ranked.length} of ${ofKind.length} ${w} ad${ofKind.length === 1 ? '' : 's'} had ${QUALIFY_RULE}, so only ${ranked.length === 1 ? 'one is' : `${ranked.length} are`} shown.`
  return { ads, ran: ofKind.length, qualified: ranked.length, note }
}

/** The client's average for one kind of ad (ads with enough impressions), to color each number against. */
export function kindAverage(sums: AdSums[], kind: AdKind, source: DecisionSource): AdMetrics | null {
  const ofKind = sums.filter((s) => s.kind === kind && s.impressions >= AVG_MIN_IMPRESSIONS)
  if (!ofKind.length) return null
  // Pool every ad, then divide by the number of ads: rates stay pooled (each ad
  // weighted by its volume), and counts (spend, purchases, impressions) become
  // the average per ad, not the client's total (fixed 2026-12-15).
  const per = 1 / ofKind.length
  const total = ofKind.reduce<AdSums>(
    (t, s) => {
      for (const k of NUMERIC) (t[k] as number) += ((s[k] as number | null) ?? 0) * per
      return t
    },
    { ...ofKind[0], ...Object.fromEntries(NUMERIC.map((k) => [k, 0])), lengthSec: null } as AdSums
  )
  const m = computeMetrics(total, source)
  if (m.video) {
    // Hold rate and the 95% point only from ads Meta reported them for, against those same ads.
    const held = ofKind.filter((s) => s.thruplays !== null)
    const views = held.reduce((t, s) => t + s.views3s, 0)
    m.video.holdRate = held.length && views > 0 ? held.reduce((t, s) => t + s.thruplays!, 0) / views : null
    m.video.thruplays = held.length ? held.reduce((t, s) => t + s.thruplays!, 0) / held.length : 0
    const at95 = ofKind.filter((s) => s.p95 !== null)
    const plays95 = at95.reduce((t, s) => t + s.plays, 0)
    const p95 = m.video.retention.find((r) => r.point === '95%')!
    p95.pct = at95.length && plays95 > 0 ? (at95.reduce((t, s) => t + s.p95!, 0) / plays95) * 100 : null
    // Average % watched: each video's own length, weighted by its plays.
    const withLen = ofKind.filter((s) => s.lengthSec && s.watchSecPlays > 0)
    if (withLen.length) {
      const w = withLen.reduce((t, s) => t + s.watchSecPlays, 0)
      m.video.avgPctWatched = withLen.reduce((t, s) => t + Math.min(1, s.watchSecTotal / s.watchSecPlays / s.lengthSec!) * s.watchSecPlays, 0) / w
    }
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
              (ARRAY_AGG(adset_id ORDER BY date DESC))[1] AS adset_id,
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
  // Catalog flag from any day Meta reported it (it's a property of the ad, not the day).
  const [catalog, warmSets] = await Promise.all([
    db.query<{ ad_id: string }>(`SELECT DISTINCT ad_id FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND creative_is_catalog`, [clientId]),
    db.query<{ entity_id: string; uses_custom_audience: boolean | null }>(
      `SELECT entity_id, uses_custom_audience FROM meta_delivery_status WHERE client_id = $1 AND level = 'adset'`,
      [clientId]
    ),
  ])
  const isCatalog = new Set(catalog.rows.map((r) => r.ad_id))
  const warmBySet = new Map(warmSets.rows.map((r) => [r.entity_id, r.uses_custom_audience]))
  const k = new Map(kado.rows.map((r) => [r.ad_id, r]))
  return costs.rows.map((r) => {
    const kd = k.get(r.ad_id!)
    // Catalog first; then Meta's creative type; with no type, a video only if
    // the views say so (catalog ads show a video now and then).
    const kind: AdKind = isCatalog.has(r.ad_id!)
      ? 'catalog'
      : r.creative_type === 'video' || (!r.creative_type && n(r.impressions) > 0 && n(r.views3s) / n(r.impressions) >= MIN_HOOK_FOR_UNTYPED_VIDEO)
        ? 'video'
        : 'static'
    return {
      adId: r.ad_id!, adName: r.ad_name, campaignName: r.campaign_name, adsetName: r.adset_name, kind,
      warm: isWarm(r.adset_id ? warmBySet.get(r.adset_id) : undefined, [r.campaign_name, r.adset_name, r.ad_name]),
      spend: n(r.spend), impressions: n(r.impressions), linkClicks: n(r.link_clicks), outboundClicks: n(r.outbound_clicks), addToCarts: n(r.add_to_carts),
      kadoPurchases: kd ? n(kd.purchases) : 0, kadoRevenue: kd ? n(kd.revenue) : 0, metaPurchases: Math.round(n(r.meta_purchases)), metaRevenue: n(r.meta_revenue),
      plays: n(r.plays), views3s: n(r.views3s), thruplays: orNull(r.thruplays), p25: n(r.p25), p50: n(r.p50), p75: n(r.p75), p95: orNull(r.p95), p100: n(r.p100),
      watchSecTotal: n(r.watch_sec_total), watchSecPlays: n(r.watch_sec_plays),
      lengthSec: r.length_sec === null ? null : n(r.length_sec), thumbnailUrl: r.thumbnail_url, firstDate: r.first_date, lastDate: r.last_date,
    }
  })
}

/** Retargeting words in GCG names (RT_ATC, Retargeting, Abandoned_Cart, ATC_ABC_Audience...). */
export const WARM_NAME = /(^|[^a-z])(rt|retarget\w*|remarket\w*|abandon\w*|atc)([^a-z]|$)/i

/** A retargeting ad: Meta says the ad set targets a custom audience, or the names say so. null = unknown. */
export function isWarm(metaFlag: boolean | null | undefined, names: (string | null)[]): boolean | null {
  if (metaFlag) return true
  if (names.some((n) => n && WARM_NAME.test(n))) return true
  return metaFlag === false ? false : null
}

async function firstDate(clientId: string): Promise<EtDate | null> {
  const { rows } = await db.query<{ d: string | null }>(`SELECT MIN(date)::text AS d FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads'`, [clientId])
  return rows[0]?.d ?? null
}

export interface PeriodView { from: EtDate; to: EtDate; video: TopList; static: TopList; catalog: TopList; average: Record<AdKind, AdMetrics | null> }
export interface CreativeOverview { source: DecisionSource; rule: string; last90: PeriodView | null; allTime: PeriodView | null }

async function period(clientId: string, from: EtDate, to: EtDate, source: DecisionSource): Promise<PeriodView> {
  const sums = await loadAdSums(clientId, from, to)
  const average = { video: kindAverage(sums, 'video', source), static: kindAverage(sums, 'static', source), catalog: kindAverage(sums, 'catalog', source) }
  return {
    from, to,
    video: rankTop(sums, 'video', source, average.video),
    static: rankTop(sums, 'static', source, average.static),
    catalog: rankTop(sums, 'catalog', source, average.catalog),
    average,
  }
}

export async function creativeOverview(clientId: string, now: Date = new Date()): Promise<CreativeOverview> {
  const source = await decisionSource(clientId)
  const to = etYesterday(now)
  const first = await firstDate(clientId)
  const rule = `Top = the best-made creatives. Ads with ${QUALIFY_RULE} in the period (purchases on ${source === 'meta' ? "Meta's" : "Kado's"} numbers) are ranked by a creative score: CTR, add-to-cart rate, hook rate and hold rate, each compared with this client's average.`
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
  warm: boolean | null
  source: DecisionSource
  firstDate: string | null
  lastDate: string | null
  copy: { primaryText: string | null; headline: string | null; description: string | null; landingUrl: string | null }
  media: { thumbnailUrl: string | null; assetUrl: string | null }
  last90: AdMetrics | null
  allTime: AdMetrics
  /** The client's average for this kind of ad, for the same period. */
  average: { last90: AdMetrics | null; allTime: AdMetrics | null }
  score: { last90: { score: number | null; parts: ScorePart[] } | null; allTime: { score: number | null; parts: ScorePart[] } }
  qualifies: { last90: boolean; allTime: boolean }
  qualifyRule: string
  forecast: { last90: Forecast | null; allTime: Forecast | null }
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
  const start90 = from90 < first ? first : from90
  const [sums90, allSums] = await Promise.all([loadAdSums(clientId, start90, to), loadAdSums(clientId, first, to)])
  const l90 = sums90.find((s) => s.adId === adId)
  const avg90 = kindAverage(sums90, all.kind, source)
  const avgAll = kindAverage(allSums, all.kind, source)
  const m90 = l90 ? computeMetrics(l90, source) : null
  const mAll = computeMetrics(all, source)
  const { rows: copyRows } = await db.query<Record<string, string | null>>(
    `SELECT creative_primary_text, creative_headline, creative_description, creative_landing_page_url, creative_thumbnail_url, creative_asset_url
       FROM ad_costs WHERE client_id = $1 AND ad_id = $2
        AND (creative_primary_text IS NOT NULL OR creative_headline IS NOT NULL OR creative_thumbnail_url IS NOT NULL)
      ORDER BY date DESC LIMIT 1`,
    [clientId, adId]
  )
  const c = copyRows[0] ?? {}
  return {
    adId, adName: all.adName, campaignName: all.campaignName, adsetName: all.adsetName, kind: all.kind, warm: all.warm, source,
    firstDate: all.firstDate, lastDate: all.lastDate,
    copy: { primaryText: c.creative_primary_text ?? null, headline: c.creative_headline ?? null, description: c.creative_description ?? null, landingUrl: c.creative_landing_page_url ?? null },
    media: { thumbnailUrl: c.creative_thumbnail_url ?? all.thumbnailUrl, assetUrl: c.creative_asset_url ?? null },
    last90: m90,
    allTime: mAll,
    average: { last90: avg90, allTime: avgAll },
    score: { last90: m90 ? creativeScore(m90, avg90, all.kind) : null, allTime: creativeScore(mAll, avgAll, all.kind) },
    qualifies: { last90: !!(l90 && m90 && qualifies(l90, m90)), allTime: qualifies(all, mAll) },
    qualifyRule: QUALIFY_RULE,
    forecast: {
      last90: m90 ? forecast(m90, forecastTargets(m90, avg90, bestRates(sums90, all.kind, source, adId))) : null,
      allTime: forecast(mAll, forecastTargets(mAll, avgAll, bestRates(allSums, all.kind, source, adId))),
    },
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

// ---------- what-if forecast (2026-12-15) ----------
// "If we got this ad's CTR or add-to-cart rate to X, it would bring in Y."
// Same spend and CPM (so the same impressions); the ad's own cart-to-purchase
// rate and average order stay as they are. Hook and hold rate aren't separate
// levers: a better hook or hold shows up as a higher CTR.

export interface ForecastRow {
  label: string
  ctr: number
  atcRate: number
  purchases: number
  revenue: number
  cpa: number | null
  roas: number | null
  extraPurchases: number
  extraRevenue: number
}
export interface Forecast {
  spend: number
  cartToPurchase: number
  aov: number
  now: ForecastRow
  rows: ForecastRow[]
}
export interface ForecastTarget { label: string; ctr?: number; atcRate?: number }

export function forecast(m: AdMetrics, targets: ForecastTarget[]): Forecast | null {
  if (!m.impressions || !m.linkClicks || !m.addToCarts || !m.purchases || m.ctr === null || m.atcRate === null) return null
  const cartToPurchase = Math.min(1, m.purchases / m.addToCarts)
  const aov = m.revenue / m.purchases
  const row = (label: string, ctr: number, atcRate: number): ForecastRow => {
    const purchases = m.impressions * ctr * atcRate * cartToPurchase
    const revenue = purchases * aov
    return {
      label, ctr, atcRate, purchases, revenue,
      cpa: purchases > 0 ? m.spend / purchases : null,
      roas: m.spend > 0 ? revenue / m.spend : null,
      extraPurchases: 0, extraRevenue: 0,
    }
  }
  const now = row('Today', m.ctr, m.atcRate)
  const rows = targets.map((t) => {
    const r = row(t.label, t.ctr ?? m.ctr!, t.atcRate ?? m.atcRate!)
    return { ...r, extraPurchases: r.purchases - now.purchases, extraRevenue: r.revenue - now.revenue }
  })
  return { spend: m.spend, cartToPurchase, aov, now, rows }
}

const pctText = (v: number, d: number) => `${(v * 100).toFixed(d)}%`

/** The scenarios worth showing: up to the client's average, up to the best qualifying ad, and +25%. */
export function forecastTargets(m: AdMetrics, avg: AdMetrics | null, best: { ctr: number | null; atcRate: number | null }): ForecastTarget[] {
  const out: ForecastTarget[] = []
  const levers = [
    { key: 'ctr' as const, name: 'CTR', d: 2 },
    { key: 'atcRate' as const, name: 'Add-to-cart rate', d: 1 },
  ]
  for (const l of levers) {
    const cur = m[l.key]
    if (cur === null) continue
    const seen = new Set<string>()
    const add = (v: number | null | undefined, why: string) => {
      if (v === null || v === undefined || v <= cur * 1.01) return
      const k = v.toFixed(5)
      if (seen.has(k)) return
      seen.add(k)
      out.push({ label: `${l.name} to ${pctText(v, l.d)} (${why})`, [l.key]: v })
    }
    add(avg?.[l.key], 'client average')
    add(best[l.key], 'best ad of this kind')
    add(cur * 1.25, '25% better')
  }
  if (m.ctr !== null && m.atcRate !== null) {
    out.push({ label: 'CTR and add-to-cart rate both 25% better', ctr: m.ctr * 1.25, atcRate: m.atcRate * 1.25 })
  }
  return out
}

/** Highest CTR and add-to-cart rate among qualifying ads of one kind (excluding one ad). */
export function bestRates(sums: AdSums[], kind: AdKind, source: DecisionSource, exceptAdId: string): { ctr: number | null; atcRate: number | null } {
  let ctr: number | null = null
  let atcRate: number | null = null
  for (const s of sums) {
    if (s.kind !== kind || s.adId === exceptAdId) continue
    const m = computeMetrics(s, source)
    if (!qualifies(s, m)) continue
    if (m.ctr !== null && (ctr === null || m.ctr > ctr)) ctr = m.ctr
    if (m.atcRate !== null && (atcRate === null || m.atcRate > atcRate)) atcRate = m.atcRate
  }
  return { ctr, atcRate }
}
