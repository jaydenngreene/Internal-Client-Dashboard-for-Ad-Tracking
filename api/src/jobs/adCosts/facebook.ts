import { AdCostRow, AdBreakdownRow } from './types'

const GRAPH_VERSION = process.env.FB_GRAPH_API_VERSION ?? 'v21.0'

interface FacebookActionValue {
  action_type: string
  value: string
  // Present when action_attribution_windows is sent (2026-12-14).
  '7d_click'?: string
  '1d_view'?: string
}

// Meta attribution (2026-12-14): every insights pull asks for 7-day click +
// 1-day view explicitly, instead of trusting each ad set's own setting (some
// add a 1-day engaged-view window). Stored per row as platform_attribution.
export const META_ATTRIBUTION_WINDOWS = ['7d_click', '1d_view'] as const
export const META_ATTRIBUTION_LABEL = META_ATTRIBUTION_WINDOWS.join(',')
export const attributionWindowParam = (): string =>
  `&action_attribution_windows=${encodeURIComponent(JSON.stringify(META_ATTRIBUTION_WINDOWS))}`

/** An action's count/value on 7d click + 1d view; falls back to `value` on rows without the window keys. */
export function windowedActionValue(a: FacebookActionValue): number {
  if (a['7d_click'] !== undefined || a['1d_view'] !== undefined) {
    return (parseFloat(a['7d_click'] ?? '0') || 0) + (parseFloat(a['1d_view'] ?? '0') || 0)
  }
  return parseFloat(a.value) || 0
}
const windowedCount = (a: FacebookActionValue): number => Math.round(windowedActionValue(a))

interface FacebookInsightRow {
  campaign_id?: string
  campaign_name?: string
  adset_id?: string
  adset_name?: string
  ad_id: string
  ad_name?: string
  spend?: string
  impressions?: string
  clicks?: string
  inline_link_clicks?: string
  // Meta computes this directly (impressions/reach) per requested row — Phase 1
  // creative-fatigue guardrails (2026-07-27) watch it for audience over-exposure.
  frequency?: string
  date_start: string
  // Video engagement (Step 42) — only present on rows for video creatives; each is
  // an array (usually one entry) rather than a scalar, same shape as Facebook's
  // conversion action fields elsewhere in this app.
  video_play_actions?: FacebookActionValue[]
  video_p25_watched_actions?: FacebookActionValue[]
  video_p50_watched_actions?: FacebookActionValue[]
  video_p75_watched_actions?: FacebookActionValue[]
  video_p100_watched_actions?: FacebookActionValue[]
  // Creative performance tab (2026-12-15).
  video_thruplay_watched_actions?: FacebookActionValue[]
  video_p95_watched_actions?: FacebookActionValue[]
  video_avg_time_watched_actions?: FacebookActionValue[]
  outbound_clicks?: FacebookActionValue[]
  // Meta's own reported purchases (count) and purchase value, per its
  // window. Since 2026-12-14 Kado always asks for 7-day click + 1-day view
  // (action_attribution_windows), not each ad set's own setting.
  actions?: FacebookActionValue[]
  action_values?: FacebookActionValue[]
}

/** Meta's average seconds watched (one entry, a decimal). */
export function avgSeconds(actions?: FacebookActionValue[]): number | null {
  const v = actions?.[0]?.value
  const n = v === undefined ? NaN : parseFloat(v)
  return Number.isFinite(n) ? n : null
}

function sumActionValues(actions?: FacebookActionValue[]): number | null {
  if (!actions || actions.length === 0) return null
  return actions.reduce((sum, a) => sum + (parseInt(a.value, 10) || 0), 0)
}

interface FacebookInsightsResponse {
  data: FacebookInsightRow[]
  paging?: { cursors?: { after?: string }; next?: string }
  error?: { message: string; type: string; code: number }
}

interface FacebookCreative {
  thumbnailUrl: string | null
  assetUrl: string | null
  assetType: 'image' | 'video' | null
  headline: string | null
  primaryText: string | null
  description: string | null
  landingPageUrl: string | null
  videoLengthSec: number | null
  /** A catalog ad (the creative pulls from a product set); null = Meta didn't say. */
  isCatalog: boolean | null
}

interface FacebookAdCreativeResponse {
  creative?: {
    image_url?: string
    thumbnail_url?: string
    object_type?: string
    video_id?: string
    product_set_id?: string
    title?: string
    body?: string
    object_story_spec?: {
      link_data?: { link?: string; message?: string; name?: string; description?: string }
      // Video and photo-only ads (as opposed to standard link ads) carry their copy
      // and landing page under these siblings of link_data instead — a video ad's
      // object_story_spec never populates link_data at all, which is why creatives
      // like this were showing up with no landing page and copy silently falling
      // back to the older top-level title/body fields.
      video_data?: { title?: string; message?: string; link_description?: string; call_to_action?: { value?: { link?: string } } }
      photo_data?: { caption?: string; call_to_action?: { value?: { link?: string } } }
    }
    // Dynamic creative / Advantage+ creative ads (2026-12-16): the copy lives
    // here instead (several texts each; Kado keeps the first, the same one
    // creativeTesting/variations.ts uses), and object_story_spec has none.
    asset_feed_spec?: {
      bodies?: { text?: string }[]
      titles?: { text?: string }[]
      descriptions?: { text?: string }[]
      link_urls?: { website_url?: string }[]
    }
  }
  error?: { message: string }
}

interface FacebookVideoResponse {
  source?: string
  /** Seconds. */
  length?: number
  from?: { id?: string }
  error?: { message: string }
}

const pageTokenCache = new Map<string, string | null>()

async function getPageToken(accessToken: string, pageId: string): Promise<string | null> {
  const key = `${pageId}:${accessToken.slice(-12)}`
  if (pageTokenCache.has(key)) return pageTokenCache.get(key)!
  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${pageId}?fields=access_token&access_token=${encodeURIComponent(accessToken)}`
  )
  const body = (await res.json()) as { access_token?: string }
  const token = body.access_token ?? null
  pageTokenCache.set(key, token)
  return token
}

// A video's playable file lives behind its own node. Meta silently omits `source`
// for anything but a token of the Page that owns the video, so a system-user token
// gets swapped for that Page's token (needs the Page assigned to the system user
// plus pages_read_engagement/pages_show_list).
async function fetchVideoSource(accessToken: string, videoId: string): Promise<{ source: string | null; length: number | null }> {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${videoId}?fields=source,from,length&access_token=${encodeURIComponent(accessToken)}`
  const res = await fetch(url)
  const body = (await res.json()) as FacebookVideoResponse
  if (!res.ok || body.error) {
    console.error(`[facebook] video source fetch failed for ${videoId}:`, body.error?.message ?? res.statusText)
    return { source: null, length: null }
  }
  const length = typeof body.length === 'number' && body.length > 0 ? body.length : null
  if (body.source) return { source: body.source, length }
  if (!body.from?.id) return { source: null, length }

  const pageToken = await getPageToken(accessToken, body.from.id)
  if (!pageToken) {
    console.error(`[facebook] no page token for page ${body.from.id} (video ${videoId}) — assign the Page to the system user`)
    return { source: null, length }
  }
  const pageRes = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${videoId}?fields=source,length&access_token=${encodeURIComponent(pageToken)}`
  )
  const pageBody = (await pageRes.json()) as FacebookVideoResponse
  return { source: pageBody.source ?? null, length: length ?? (typeof pageBody.length === 'number' && pageBody.length > 0 ? pageBody.length : null) }
}

const EMPTY_CREATIVE: FacebookCreative = {
  thumbnailUrl: null,
  assetUrl: null,
  assetType: null,
  headline: null,
  primaryText: null,
  description: null,
  landingPageUrl: null,
  videoLengthSec: null,
  isCatalog: null,
}

// The ad-level insights endpoint (used below) has no creative/asset/copy fields at
// all — the actual image/video and the ad copy (headline/primary text/description/
// landing page) only come from a separate per-ad lookup. Not part of the insights
// response's pagination, so this runs once per unique ad_id after the spend rows are
// collected, not once per day-row (the creative itself doesn't change daily the way
// spend does). `title`/`body` are the older top-level creative fields; `name`/
// `message`/`description`/`link` under `object_story_spec.link_data` are how a
// standard link ad actually carries headline/primary-text/description/destination —
// preferred when present, falling back to the older fields otherwise.
// Shared by fetchCreativeInfo (Insights-side enrichment, run per unique ad_id
// after a sync) and fetchAdObjectFallback (Step "ad-object-fallback" — recovers
// a creative with zero Insights data at all) so both go through the same
// video/link/photo field-precedence logic instead of drifting apart.
const firstText = (list: { text?: string }[] | undefined) => list?.map((x) => x.text?.trim()).find((t) => !!t) ?? null

/** An ad's copy and landing page, from wherever Meta keeps it for that kind of ad. */
export function creativeCopy(creative: NonNullable<FacebookAdCreativeResponse['creative']>) {
  const linkData = creative.object_story_spec?.link_data
  const videoData = creative.object_story_spec?.video_data
  const photoData = creative.object_story_spec?.photo_data
  const feed = creative.asset_feed_spec
  return {
    headline: linkData?.name ?? videoData?.title ?? firstText(feed?.titles) ?? creative.title ?? null,
    primaryText: linkData?.message ?? videoData?.message ?? photoData?.caption ?? firstText(feed?.bodies) ?? creative.body ?? null,
    description: linkData?.description ?? videoData?.link_description ?? firstText(feed?.descriptions) ?? null,
    landingPageUrl:
      linkData?.link ?? videoData?.call_to_action?.value?.link ?? photoData?.call_to_action?.value?.link ?? feed?.link_urls?.find((l) => l.website_url)?.website_url ?? null,
    isCatalog: !!creative.product_set_id,
  }
}

async function parseCreative(accessToken: string, creative: FacebookAdCreativeResponse['creative']): Promise<FacebookCreative> {
  if (!creative) return EMPTY_CREATIVE
  const copy = creativeCopy(creative)

  if (creative.video_id) {
    const video = await fetchVideoSource(accessToken, creative.video_id)
    return { thumbnailUrl: creative.thumbnail_url ?? creative.image_url ?? null, assetUrl: video.source, assetType: 'video', videoLengthSec: video.length, ...copy }
  }
  if (creative.image_url) {
    return { thumbnailUrl: creative.thumbnail_url ?? creative.image_url, assetUrl: creative.image_url, assetType: 'image', videoLengthSec: null, ...copy }
  }
  return { thumbnailUrl: creative.thumbnail_url ?? null, assetUrl: null, assetType: null, videoLengthSec: null, ...copy }
}

export async function fetchCreativeInfo(accessToken: string, adId: string): Promise<FacebookCreative> {
  const url =
    `https://graph.facebook.com/${GRAPH_VERSION}/${adId}` +
    `?fields=${encodeURIComponent(
      'creative{image_url,thumbnail_url,object_type,video_id,product_set_id,title,body,' +
        'object_story_spec{link_data{link,message,name,description},' +
        'video_data{title,message,link_description,call_to_action},photo_data{caption,call_to_action}},' +
        'asset_feed_spec{bodies,titles,descriptions,link_urls}}'
    )}` +
    `&access_token=${encodeURIComponent(accessToken)}`
  const res = await fetch(url)
  const body = (await res.json()) as FacebookAdCreativeResponse
  if (!res.ok || body.error || !body.creative) {
    return EMPTY_CREATIVE
  }
  return parseCreative(accessToken, body.creative)
}

interface FacebookAdObjectResponse {
  name?: string
  campaign?: { id?: string; name?: string }
  adset?: { id?: string; name?: string }
  creative?: FacebookAdCreativeResponse['creative']
  error?: { message: string; type?: string; code?: number; error_subcode?: number }
}

export interface AdObjectFallback {
  ad_name: string | null
  campaign_id: string | null
  campaign_name: string | null
  adset_id: string | null
  adset_name: string | null
  creative: FacebookCreative
}

// docs/ISSUE_LOG.md "Proposed enhancements" (2026-07-26): the Insights API only
// returns a row for an ad+date with actual measurable delivery, so a brand-new
// ad (not yet synced) or a paused ad (Insights stopped reporting it) resolves to
// nothing there even though the ad object itself still exists. This hits the ad
// object endpoint directly instead — same fields fetchCreativeInfo already pulls
// for enrichment, plus name/campaign/adset since there's no Insights row here to
// supply those.
//
// Confirmed limit, tested live against a genuinely deleted ad_id
// (120249034033030253, error_subcode 33 "does not exist"): this does NOT recover
// a fully-deleted ad — that 400s here exactly like it does on Insights. Returns
// null for that case (and any other failure) so the caller falls back to its
// existing raw-ad_id display; only returns non-null for the "not yet synced" /
// "paused and dropped from Insights" case this is actually meant to fix.
export async function fetchAdObjectFallback(accessToken: string, adId: string): Promise<AdObjectFallback | null> {
  const url =
    `https://graph.facebook.com/${GRAPH_VERSION}/${adId}` +
    `?fields=${encodeURIComponent(
      'name,campaign{id,name},adset{id,name},' +
        'creative{image_url,thumbnail_url,object_type,video_id,product_set_id,title,body,' +
        'object_story_spec{link_data{link,message,name,description},' +
        'video_data{title,message,link_description,call_to_action},photo_data{caption,call_to_action}},' +
        'asset_feed_spec{bodies,titles,descriptions,link_urls}}'
    )}` +
    `&access_token=${encodeURIComponent(accessToken)}`
  const res = await fetch(url)
  const body = (await res.json()) as FacebookAdObjectResponse
  if (!res.ok || body.error) {
    return null
  }
  const creative = await parseCreative(accessToken, body.creative)
  return {
    ad_name: body.name ?? null,
    campaign_id: body.campaign?.id ?? null,
    campaign_name: body.campaign?.name ?? null,
    adset_id: body.adset?.id ?? null,
    adset_name: body.adset?.name ?? null,
    creative,
  }
}

// Pulls ad-level spend/impressions/clicks for [since, until] (inclusive), one row per ad per day.
export async function fetchFacebookAdCosts(
  accessToken: string,
  adAccountId: string,
  since: string,
  until: string
): Promise<AdCostRow[]> {
  const rows: AdCostRow[] = []
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`

  let url: string | null =
    `https://graph.facebook.com/${GRAPH_VERSION}/${account}/insights` +
    `?level=ad&time_increment=1` +
    `&time_range=${encodeURIComponent(JSON.stringify({ since, until }))}` +
    `&fields=${encodeURIComponent(
      'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,clicks,inline_link_clicks,frequency,' +
        'video_play_actions,video_p25_watched_actions,video_p50_watched_actions,video_p75_watched_actions,video_p100_watched_actions,' +
        'video_thruplay_watched_actions,video_p95_watched_actions,video_avg_time_watched_actions,outbound_clicks,' +
        'actions,action_values'
    )}` +
    attributionWindowParam() +
    `&limit=500` +
    `&access_token=${encodeURIComponent(accessToken)}`

  while (url) {
    const res = await fetch(url)
    const body = (await res.json()) as FacebookInsightsResponse

    if (!res.ok || body.error) {
      throw new Error(`Facebook insights request failed: ${body.error?.message ?? res.statusText}`)
    }

    for (const r of body.data) {
      rows.push({
        date: r.date_start,
        campaign_id: r.campaign_id ?? null,
        campaign_name: r.campaign_name ?? null,
        adset_id: r.adset_id ?? null,
        adset_name: r.adset_name ?? null,
        ad_id: r.ad_id,
        ad_name: r.ad_name ?? null,
        spend: parseFloat(r.spend ?? '0'),
        impressions: parseInt(r.impressions ?? '0', 10),
        clicks: parseInt(r.clicks ?? '0', 10),
        frequency: r.frequency ? parseFloat(r.frequency) : null,
        video_plays: sumActionValues(r.video_play_actions),
        video_p25_watched: sumActionValues(r.video_p25_watched_actions),
        video_p50_watched: sumActionValues(r.video_p50_watched_actions),
        video_p75_watched: sumActionValues(r.video_p75_watched_actions),
        video_p100_watched: sumActionValues(r.video_p100_watched_actions),
        video_thruplays: sumActionValues(r.video_thruplay_watched_actions),
        video_p95_watched: sumActionValues(r.video_p95_watched_actions),
        video_avg_watch_sec: avgSeconds(r.video_avg_time_watched_actions),
        outbound_clicks: sumActionValues(r.outbound_clicks),
        platform_purchases: purchaseCount(r.actions),
        platform_purchase_value: purchaseValue(r.action_values),
        link_clicks: r.inline_link_clicks ? parseInt(r.inline_link_clicks, 10) || 0 : null,
        add_to_carts: addToCartCount(r.actions),
        platform_leads: leadCount(r.actions),
        platform_schedules: scheduleCount(r.actions),
        video_3s_views: videoViewCount(r.actions),
        platform_attribution: META_ATTRIBUTION_LABEL,
      })
    }

    url = body.paging?.next ?? null
  }

  // One extra lookup per unique ad (not per day-row) to attach the real creative asset.
  // Sequential rather than parallel — deliberately conservative against Facebook's
  // per-app rate limits rather than optimized for large accounts; a client with
  // hundreds of ads syncing every 6 hours (see lib/scheduler.ts) would want this
  // batched via Facebook's batch API instead, a bigger lift not needed for this
  // feature's first version.
  const uniqueAdIds = Array.from(new Set(rows.map((r) => r.ad_id)))
  const creativeByAdId = new Map<string, FacebookCreative>()
  for (const adId of uniqueAdIds) {
    try {
      creativeByAdId.set(adId, await fetchCreativeInfo(accessToken, adId))
    } catch {
      creativeByAdId.set(adId, EMPTY_CREATIVE)
    }
  }
  for (const row of rows) {
    const creative = creativeByAdId.get(row.ad_id)
    row.creative_thumbnail_url = creative?.thumbnailUrl ?? null
    row.creative_asset_url = creative?.assetUrl ?? null
    row.creative_type = creative?.assetType ?? null
    row.creative_headline = creative?.headline ?? null
    row.creative_primary_text = creative?.primaryText ?? null
    row.creative_description = creative?.description ?? null
    row.creative_landing_page_url = creative?.landingPageUrl ?? null
    row.creative_video_length_sec = creative?.videoLengthSec ?? null
    row.creative_is_catalog = creative?.isCatalog ?? null
  }

  return rows
}

interface FacebookBreakdownRow {
  campaign_id?: string
  campaign_name?: string
  ad_id: string
  ad_name?: string
  date_start: string
  age?: string
  gender?: string
  platform_position?: string
  actions?: FacebookActionValue[]
}

interface FacebookBreakdownResponse {
  data: FacebookBreakdownRow[]
  paging?: { cursors?: { after?: string }; next?: string }
  error?: { message: string; type: string; code: number }
}

// Meta reports pixel purchases under 'omni_purchase' (web+app+offline combined
// — what Ads Manager's own "Results" column uses for a purchase-objective
// campaign) whenever it's present; older/pixel-only setups only ever populate
// the narrower 'offsite_conversion.fb_pixel_purchase' action instead. Falls
// back to that only when omni_purchase never shows up in the row at all —
// never summed together with it, which would double-count the same purchase
// under both action types.
function purchaseCount(actions?: FacebookActionValue[]): number {
  if (!actions || actions.length === 0) return 0
  const omni = actions.find((a) => a.action_type === 'omni_purchase')
  if (omni) return windowedCount(omni)
  const pixel = actions.find((a) => a.action_type === 'offsite_conversion.fb_pixel_purchase')
  return pixel ? windowedCount(pixel) : 0
}

// Same omni-first rule as purchaseCount, for add to carts (creative testing,
// 2026-12-11: the early-kill rule needs to know an ad had none).
export function addToCartCount(actions?: FacebookActionValue[]): number {
  if (!actions || actions.length === 0) return 0
  const omni = actions.find((a) => a.action_type === 'omni_add_to_cart')
  if (omni) return windowedCount(omni)
  const pixel = actions.find((a) => a.action_type === 'offsite_conversion.fb_pixel_add_to_cart')
  return pixel ? windowedCount(pixel) : 0
}

// Leads and booked calls (2026-12-11), for lead gen, local service and info
// clients judged on those instead of purchases. First match wins so one lead
// isn't counted twice under its pixel and its on-Facebook form name.
function firstAction(actions: FacebookActionValue[] | undefined, types: string[]): number {
  if (!actions || actions.length === 0) return 0
  for (const t of types) {
    const a = actions.find((x) => x.action_type === t)
    if (a) return windowedCount(a)
  }
  return 0
}
export const leadCount = (actions?: FacebookActionValue[]) =>
  firstAction(actions, ['lead', 'omni_lead', 'offsite_conversion.fb_pixel_lead', 'onsite_conversion.lead_grouped'])
// 3-second video plays (2026-12-11, hook rate). Meta reports them as the
// "video_view" action; null (not 0) when the row has none, so image ads and
// rows synced before this existed don't read as a 0% hook.
export function videoViewCount(actions?: FacebookActionValue[]): number | null {
  const a = actions?.find((x) => x.action_type === 'video_view')
  return a ? parseInt(a.value, 10) || 0 : null
}
export const scheduleCount = (actions?: FacebookActionValue[]) =>
  firstAction(actions, ['schedule_total', 'omni_schedule', 'schedule_website', 'offsite_conversion.fb_pixel_schedule'])

// Same omni-first rule as purchaseCount, for the purchase value.
function purchaseValue(values?: FacebookActionValue[]): number {
  if (!values || values.length === 0) return 0
  const omni = values.find((a) => a.action_type === 'omni_purchase')
  if (omni) return windowedActionValue(omni)
  const pixel = values.find((a) => a.action_type === 'offsite_conversion.fb_pixel_purchase')
  return pixel ? windowedActionValue(pixel) : 0
}

// The `breakdowns` query param sent to Meta — NOT the same as the value read
// back off each row. `platform_position` is rejected as a standalone
// breakdown (confirmed live, 2026-08-06: error #100 "Current combination of
// data breakdown columns (action_type, platform_position) is invalid") — it
// must always be requested alongside `publisher_platform`, even though only
// platform_position's own value ends up stored (its values already read as
// the platform, e.g. "instagram_reels", "facebook_reels" — publisher_platform
// itself is fetched but discarded). age/gender have no such restriction.
const BREAKDOWN_QUERY_PARAM: Record<AdBreakdownRow['breakdown_type'], string> = {
  age: 'age',
  gender: 'gender',
  placement: 'publisher_platform,platform_position',
}

// Ad Breakdown tab (2026-08-04): purchase counts per ad per day, split by one
// dimension at a time — never crossed into one age x gender x placement
// matrix, which would multiply row volume combinatorially for no benefit here
// (the dashboard tab shows each dimension separately via its own toggle, so a
// single-dimension breakdown is all it ever needs).
async function fetchFacebookBreakdown(
  accessToken: string,
  adAccountId: string,
  since: string,
  until: string,
  type: AdBreakdownRow['breakdown_type']
): Promise<AdBreakdownRow[]> {
  const rows: AdBreakdownRow[] = []
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`

  let url: string | null =
    `https://graph.facebook.com/${GRAPH_VERSION}/${account}/insights` +
    `?level=ad&time_increment=1` +
    `&time_range=${encodeURIComponent(JSON.stringify({ since, until }))}` +
    `&breakdowns=${BREAKDOWN_QUERY_PARAM[type]}` +
    `&fields=${encodeURIComponent('campaign_id,campaign_name,ad_id,ad_name,actions')}` +
    attributionWindowParam() +
    `&limit=500` +
    `&access_token=${encodeURIComponent(accessToken)}`

  while (url) {
    const res = await fetch(url)
    const body = (await res.json()) as FacebookBreakdownResponse

    if (!res.ok || body.error) {
      throw new Error(`Facebook ${type} breakdown request failed: ${body.error?.message ?? res.statusText}`)
    }

    for (const r of body.data) {
      const value = (type === 'age' ? r.age : type === 'gender' ? r.gender : r.platform_position) ?? 'unknown'
      rows.push({
        date: r.date_start,
        campaign_id: r.campaign_id ?? null,
        campaign_name: r.campaign_name ?? null,
        ad_id: r.ad_id,
        ad_name: r.ad_name ?? null,
        breakdown_type: type,
        breakdown_value: value,
        purchases: purchaseCount(r.actions),
      })
    }

    url = body.paging?.next ?? null
  }

  return rows
}

// Three separate single-dimension requests, sequential — same deliberately
// conservative-against-rate-limits reasoning as the per-ad creative lookups in
// fetchFacebookAdCosts above, not run in parallel. Each dimension is caught
// independently (2026-08-06 fix): the original version awaited all three into
// one array and returned it in a single statement, so one dimension throwing
// (platform_position's #100 error) discarded the other two dimensions' already-
// fetched rows too, along with the exception silently getting swallowed by
// runAdCostSync's per-integration try/catch — the sync job kept reporting
// "success" while ad_breakdowns stayed completely empty for every client.
export async function fetchFacebookAdBreakdowns(
  accessToken: string,
  adAccountId: string,
  since: string,
  until: string
): Promise<AdBreakdownRow[]> {
  const rows: AdBreakdownRow[] = []
  for (const type of ['age', 'gender', 'placement'] as const) {
    try {
      rows.push(...(await fetchFacebookBreakdown(accessToken, adAccountId, since, until, type)))
    } catch (err) {
      console.error(`[facebook] ${type} breakdown fetch failed:`, (err as Error).message)
    }
  }
  return rows
}

// ---------- Active ads (2026-12-10) ----------
// For the morning brief's "starved ad" check: ads that are live but getting
// almost no spend because another ad in the same ad set takes it. Meta's
// insights only return ads that delivered, so live ads come from /ads.

export interface ActiveFacebookAd {
  adId: string
  name: string
  adsetId: string
  adsetName: string | null
  campaignId?: string | null
  createdTime: string | null
}

export async function fetchFacebookActiveAds(accessToken: string, adAccountId: string): Promise<ActiveFacebookAd[]> {
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`
  const out: ActiveFacebookAd[] = []
  let url: string | null =
    `https://graph.facebook.com/${GRAPH_VERSION}/${account}/ads` +
    `?fields=${encodeURIComponent('id,name,adset_id,campaign_id,adset{name},created_time')}` +
    `&effective_status=${encodeURIComponent(JSON.stringify(['ACTIVE']))}` +
    `&limit=500&access_token=${encodeURIComponent(accessToken)}`
  for (let page = 0; url && page < 10; page++) {
    const res: Response = await fetch(url)
    const body = (await res.json()) as {
      data?: { id: string; name?: string; adset_id?: string; campaign_id?: string; adset?: { name?: string }; created_time?: string }[]
      paging?: { next?: string }
      error?: { message?: string }
    }
    if (!res.ok || body.error) throw new Error(`Facebook ads request failed: ${body.error?.message ?? res.statusText}`)
    for (const a of body.data ?? []) {
      if (!a.adset_id) continue
      out.push({ adId: a.id, name: a.name ?? a.id, adsetId: a.adset_id, adsetName: a.adset?.name ?? null, campaignId: a.campaign_id ?? null, createdTime: a.created_time ?? null })
    }
    url = body.paging?.next ?? null
  }
  return out
}

// Total ad spend on the account from a date through today (account time zone),
// straight from Meta, so it covers spend from before the account was connected
// to Kado. Used for the agency's total client ROAS (2026-12-10).
export async function fetchFacebookAccountSpend(
  accessToken: string,
  adAccountId: string,
  since: string,
  until: string
): Promise<number> {
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`
  const url =
    `https://graph.facebook.com/${GRAPH_VERSION}/${account}/insights` +
    `?fields=spend&level=account` +
    `&time_range=${encodeURIComponent(JSON.stringify({ since, until }))}` +
    `&access_token=${encodeURIComponent(accessToken)}`
  const res = await fetch(url)
  const body = (await res.json()) as { data?: { spend?: string }[]; error?: { message?: string } }
  if (!res.ok || body.error) throw new Error(`Facebook spend request failed: ${body.error?.message ?? res.statusText}`)
  return (body.data ?? []).reduce((n, r) => n + (Number(r.spend) || 0), 0)
}

// Where each active campaign's budget lives (2026-12-10): 'campaign' when the
// campaign has its own daily or lifetime budget (Advantage+ campaign budget,
// "CBO"), 'adset' when each ad set has its own ("ABO"). Meta has no ad-level
// budget, so this decides what a budget shift can actually mean.
export type CampaignBudget = { campaignId: string; campaign: string; budgetLevel: 'campaign' | 'adset'; dailyBudget: number | null }
export async function fetchFacebookCampaignBudgets(accessToken: string, adAccountId: string): Promise<CampaignBudget[]> {
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`
  const out: CampaignBudget[] = []
  let url: string | null =
    `https://graph.facebook.com/${GRAPH_VERSION}/${account}/campaigns` +
    `?fields=${encodeURIComponent('id,name,daily_budget,lifetime_budget')}` +
    `&effective_status=${encodeURIComponent(JSON.stringify(['ACTIVE']))}` +
    `&limit=200&access_token=${encodeURIComponent(accessToken)}`
  for (let page = 0; url && page < 5; page++) {
    const res: Response = await fetch(url)
    const body = (await res.json()) as {
      data?: { id: string; name?: string; daily_budget?: string; lifetime_budget?: string }[]
      paging?: { next?: string }
      error?: { message?: string }
    }
    if (!res.ok || body.error) throw new Error(`Facebook campaigns request failed: ${body.error?.message ?? res.statusText}`)
    for (const c of body.data ?? []) {
      const daily = Number(c.daily_budget) || 0
      const lifetime = Number(c.lifetime_budget) || 0
      out.push({
        campaignId: c.id,
        campaign: c.name ?? c.id,
        budgetLevel: daily > 0 || lifetime > 0 ? 'campaign' : 'adset',
        // Meta returns budgets in cents.
        dailyBudget: daily > 0 ? daily / 100 : null,
      })
    }
    url = body.paging?.next ?? null
  }
  return out
}

// Active ad sets with their budget and Meta's learning phase (2026-12-10).
// learning: 'learning' (still in the learning phase), 'done' (exited it),
// 'limited' (Meta's "Learning limited"), or null when Meta doesn't say.
// lastBigEdit is Meta's last significant edit, which restarts learning.
export type FacebookAdset = {
  adsetId: string
  adset: string
  campaignId: string | null
  dailyBudget: number | null
  created: string | null
  lastBigEdit: string | null
  learning: 'learning' | 'done' | 'limited' | null
}
const etDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d)
export async function fetchFacebookAdsets(accessToken: string, adAccountId: string): Promise<FacebookAdset[]> {
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`
  const out: FacebookAdset[] = []
  let url: string | null =
    `https://graph.facebook.com/${GRAPH_VERSION}/${account}/adsets` +
    `?fields=${encodeURIComponent('id,name,campaign_id,daily_budget,created_time,learning_stage_info')}` +
    `&effective_status=${encodeURIComponent(JSON.stringify(['ACTIVE']))}` +
    `&limit=200&access_token=${encodeURIComponent(accessToken)}`
  for (let page = 0; url && page < 5; page++) {
    const res: Response = await fetch(url)
    const body = (await res.json()) as {
      data?: {
        id: string
        name?: string
        campaign_id?: string
        daily_budget?: string
        created_time?: string
        learning_stage_info?: { status?: string; last_sig_edit_ts?: number }
      }[]
      paging?: { next?: string }
      error?: { message?: string }
    }
    if (!res.ok || body.error) throw new Error(`Facebook ad sets request failed: ${body.error?.message ?? res.statusText}`)
    for (const s of body.data ?? []) {
      const status = s.learning_stage_info?.status
      const edit = s.learning_stage_info?.last_sig_edit_ts
      const daily = Number(s.daily_budget) || 0
      out.push({
        adsetId: s.id,
        adset: s.name ?? s.id,
        campaignId: s.campaign_id ?? null,
        dailyBudget: daily > 0 ? daily / 100 : null,
        created: s.created_time ? etDate(new Date(s.created_time)) : null,
        lastBigEdit: edit ? etDate(new Date(edit * 1000)) : null,
        learning: status === 'LEARNING' ? 'learning' : status === 'SUCCESS' ? 'done' : status === 'FAIL' ? 'limited' : null,
      })
    }
    url = body.paging?.next ?? null
  }
  return out
}

// Delivery status for the diagnostic alerts (2026-12-11): 7-day reach and
// frequency per campaign and ad set (Meta's own, since frequency can't be
// added up from daily rows), plus each active ad set's learning stage and
// whether it targets custom audiences (a warm / retargeting ad set).
export interface DeliveryStatusRow {
  level: 'campaign' | 'adset'
  entityId: string
  name: string | null
  campaignId: string | null
  campaignName: string | null
  effectiveStatus: string | null
  learningStatus: string | null
  usesCustomAudience: boolean | null
  reach7d: number | null
  frequency7d: number | null
  impressions7d: number | null
  // Learning inputs (2026-12-14, migration 125, lib/metrics/learning.ts).
  lastSigEditAt?: string | null
  createdTime?: string | null
  /** Daily budget in account currency (Meta sends cents). Null: lifetime budget or the campaign holds it. */
  dailyBudget?: number | null
  budgetLevel?: 'campaign' | 'adset' | null
  attributionSpec?: unknown
}

// Lookalikes are listed under custom_audiences too, but they're cold
// prospecting. Meta names them "Lookalike (US, 1%) - ...". With Advantage+
// audience on, the listed audiences are only suggestions: Meta goes past them
// to anyone, so the ad set isn't held to warm people (2026-12-14, Jayden).
const LOOKALIKE_RE = /lookalike|(^|[^a-z0-9])(lal|lla)([^a-z0-9]|$)/i
export function targetsWarmAudience(targeting?: {
  custom_audiences?: { id?: string; name?: string }[]
  targeting_automation?: { advantage_audience?: number }
  targeting_relaxation_types?: { custom_audience?: number; lookalike?: number }
}): boolean {
  if (Number(targeting?.targeting_automation?.advantage_audience) === 1) return false
  // "Advantage custom audience" checked (2026-12-14): Meta can go past the
  // custom audiences, so the ad set isn't fully warm.
  if (Number(targeting?.targeting_relaxation_types?.custom_audience) === 1) return false
  return (targeting?.custom_audiences ?? []).some((a) => !LOOKALIKE_RE.test(a.name ?? ''))
}

async function graphPages<T>(firstUrl: string, what: string, maxPages = 10): Promise<T[]> {
  const out: T[] = []
  let url: string | null = firstUrl
  for (let page = 0; url && page < maxPages; page++) {
    const res: Response = await fetch(url)
    const body = (await res.json()) as { data?: T[]; paging?: { next?: string }; error?: { message?: string } }
    if (!res.ok || body.error) throw new Error(`Facebook ${what} request failed: ${body.error?.message ?? res.statusText}`)
    out.push(...(body.data ?? []))
    url = body.paging?.next ?? null
  }
  return out
}

// Ad set statuses read for learning (2026-12-14): active ones, plus paused
// ones that spent in the last 30 days (spentAdsetIds) so a just-paused ad set
// still has its learning history.
const ADSET_STATUSES = ['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'IN_PROCESS', 'WITH_ISSUES']

export async function fetchFacebookDeliveryStatus(
  accessToken: string,
  adAccountId: string,
  spentAdsetIds: Set<string> = new Set()
): Promise<DeliveryStatusRow[]> {
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`
  const base = `https://graph.facebook.com/${GRAPH_VERSION}/${account}`
  const token = `&access_token=${encodeURIComponent(accessToken)}`
  type Adset = {
    id: string
    name?: string
    campaign_id?: string
    campaign?: { name?: string }
    effective_status?: string
    learning_stage_info?: { status?: string; last_sig_edit_ts?: number | string }
    targeting?: Parameters<typeof targetsWarmAudience>[0]
    created_time?: string
    daily_budget?: string
    attribution_spec?: unknown
  }
  type Campaign = { id: string; name?: string; effective_status?: string; daily_budget?: string; lifetime_budget?: string }
  type Insight = {
    campaign_id?: string
    campaign_name?: string
    adset_id?: string
    adset_name?: string
    reach?: string
    frequency?: string
    impressions?: string
  }
  const adsets = (
    await graphPages<Adset>(
      `${base}/adsets?fields=${encodeURIComponent(
        'id,name,campaign_id,campaign{name},effective_status,learning_stage_info,targeting,created_time,daily_budget,attribution_spec'
      )}` + `&effective_status=${encodeURIComponent(JSON.stringify(ADSET_STATUSES))}&limit=200${token}`,
      'ad sets'
    )
  ).filter((s) => s.effective_status === 'ACTIVE' || spentAdsetIds.has(s.id))
  const insights = (level: 'adset' | 'campaign') =>
    graphPages<Insight>(
      `${base}/insights?level=${level}&date_preset=last_7d` +
        `&fields=${encodeURIComponent(`campaign_id,campaign_name,${level === 'adset' ? 'adset_id,adset_name,' : ''}reach,frequency,impressions`)}` +
        `&limit=500${token}`,
      `${level} insights`
    )
  const num = (v?: string) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
  const blank = (level: 'campaign' | 'adset', entityId: string): DeliveryStatusRow => ({
    level,
    entityId,
    name: null,
    campaignId: null,
    campaignName: null,
    effectiveStatus: null,
    learningStatus: null,
    usesCustomAudience: null,
    reach7d: null,
    frequency7d: null,
    impressions7d: null,
  })
  const rows = new Map<string, DeliveryStatusRow>()
  for (const s of adsets) {
    const daily = Number(s.daily_budget) || 0
    rows.set(`adset:${s.id}`, {
      ...blank('adset', s.id),
      name: s.name ?? null,
      campaignId: s.campaign_id ?? null,
      campaignName: s.campaign?.name ?? null,
      effectiveStatus: s.effective_status ?? null,
      learningStatus: s.learning_stage_info?.status ?? null,
      usesCustomAudience: targetsWarmAudience(s.targeting),
      lastSigEditAt: sigEditIso(s.learning_stage_info?.last_sig_edit_ts),
      createdTime: s.created_time ?? null,
      dailyBudget: daily > 0 ? daily / 100 : null,
      budgetLevel: daily > 0 ? 'adset' : null,
      attributionSpec: s.attribution_spec ?? null,
    })
  }
  for (const i of await insights('adset')) {
    if (!i.adset_id) continue
    const r = rows.get(`adset:${i.adset_id}`) ?? { ...blank('adset', i.adset_id), name: i.adset_name ?? null, campaignId: i.campaign_id ?? null }
    r.campaignName = r.campaignName ?? i.campaign_name ?? null
    r.reach7d = num(i.reach)
    r.frequency7d = num(i.frequency)
    r.impressions7d = num(i.impressions)
    rows.set(`adset:${i.adset_id}`, r)
  }
  for (const i of await insights('campaign')) {
    if (!i.campaign_id) continue
    rows.set(`campaign:${i.campaign_id}`, {
      ...blank('campaign', i.campaign_id),
      name: i.campaign_name ?? null,
      campaignId: i.campaign_id,
      campaignName: i.campaign_name ?? null,
      reach7d: num(i.reach),
      frequency7d: num(i.frequency),
      impressions7d: num(i.impressions),
    })
  }
  // Campaign budgets (CBO) and status, for the account run rate. Best effort.
  try {
    const campaigns = await graphPages<Campaign>(
      `${base}/campaigns?fields=${encodeURIComponent('id,name,effective_status,daily_budget,lifetime_budget')}` +
        `&effective_status=${encodeURIComponent(JSON.stringify(['ACTIVE']))}&limit=200${token}`,
      'campaigns'
    )
    for (const c of campaigns) {
      const daily = Number(c.daily_budget) || 0
      const lifetime = Number(c.lifetime_budget) || 0
      const r = rows.get(`campaign:${c.id}`) ?? { ...blank('campaign', c.id), name: c.name ?? null, campaignId: c.id, campaignName: c.name ?? null }
      r.effectiveStatus = c.effective_status ?? null
      r.budgetLevel = daily > 0 || lifetime > 0 ? 'campaign' : 'adset'
      r.dailyBudget = daily > 0 ? daily / 100 : null
      rows.set(`campaign:${c.id}`, r)
      if (r.budgetLevel === 'campaign') {
        for (const s of rows.values()) if (s.level === 'adset' && s.campaignId === c.id) s.budgetLevel = 'campaign'
      }
    }
  } catch (err) {
    console.warn('[adCosts] campaign budgets not read:', (err as Error).message)
  }
  return [...rows.values()]
}

// Meta sends last_sig_edit_ts as unix seconds.
function sigEditIso(v: number | string | undefined): string | null {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null
}

/** Meta's "Learning limited": learning_stage_info.status FAIL (or any LIMITED status). */
export function isLearningLimited(status: string | null | undefined): boolean {
  return !!status && (status === 'FAIL' || /LIMITED/i.test(status))
}

// The ad account's own time zone and currency (2026-12-14). Meta's daily rows
// are days in this time zone; a non-ET account's days don't line up with ET.
export interface MetaAccountInfo {
  accountId: string
  name: string | null
  timezoneName: string | null
  timezoneOffsetHours: number | null
  currency: string | null
}
export async function fetchFacebookAccountInfo(accessToken: string, adAccountId: string): Promise<MetaAccountInfo> {
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`
  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${account}?fields=${encodeURIComponent('name,timezone_name,timezone_offset_hours_utc,currency')}` +
      `&access_token=${encodeURIComponent(accessToken)}`
  )
  const body = (await res.json()) as {
    name?: string
    timezone_name?: string
    timezone_offset_hours_utc?: number
    currency?: string
    error?: { message?: string }
  }
  if (!res.ok || body.error) throw new Error(`Facebook account request failed: ${body.error?.message ?? res.statusText}`)
  return {
    accountId: account,
    name: body.name ?? null,
    timezoneName: body.timezone_name ?? null,
    timezoneOffsetHours: typeof body.timezone_offset_hours_utc === 'number' ? body.timezone_offset_hours_utc : null,
    currency: body.currency ?? null,
  }
}
