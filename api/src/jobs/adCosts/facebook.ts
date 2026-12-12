import { AdCostRow, AdBreakdownRow } from './types'

const GRAPH_VERSION = process.env.FB_GRAPH_API_VERSION ?? 'v21.0'

interface FacebookActionValue {
  action_type: string
  value: string
}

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
  // Meta's own reported purchases (count) and purchase value, per its
  // attribution setting (default 7-day click / 1-day view).
  actions?: FacebookActionValue[]
  action_values?: FacebookActionValue[]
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
}

interface FacebookAdCreativeResponse {
  creative?: {
    image_url?: string
    thumbnail_url?: string
    object_type?: string
    video_id?: string
    title?: string
    body?: string
    object_story_spec?: {
      link_data?: { link?: string; message?: string; name?: string; description?: string }
      // Video and photo-only ads (as opposed to standard link ads) carry their copy
      // and landing page under these siblings of link_data instead — a video ad's
      // object_story_spec never populates link_data at all, which is why creatives
      // like this were showing up with no landing page and copy silently falling
      // back to the older top-level title/body fields.
      video_data?: { title?: string; message?: string; call_to_action?: { value?: { link?: string } } }
      photo_data?: { caption?: string; call_to_action?: { value?: { link?: string } } }
    }
  }
  error?: { message: string }
}

interface FacebookVideoResponse {
  source?: string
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
async function fetchVideoSource(accessToken: string, videoId: string): Promise<string | null> {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${videoId}?fields=source,from&access_token=${encodeURIComponent(accessToken)}`
  const res = await fetch(url)
  const body = (await res.json()) as FacebookVideoResponse
  if (!res.ok || body.error) {
    console.error(`[facebook] video source fetch failed for ${videoId}:`, body.error?.message ?? res.statusText)
    return null
  }
  if (body.source) return body.source
  if (!body.from?.id) return null

  const pageToken = await getPageToken(accessToken, body.from.id)
  if (!pageToken) {
    console.error(`[facebook] no page token for page ${body.from.id} (video ${videoId}) — assign the Page to the system user`)
    return null
  }
  const pageRes = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${videoId}?fields=source&access_token=${encodeURIComponent(pageToken)}`
  )
  const pageBody = (await pageRes.json()) as FacebookVideoResponse
  return pageBody.source ?? null
}

const EMPTY_CREATIVE: FacebookCreative = {
  thumbnailUrl: null,
  assetUrl: null,
  assetType: null,
  headline: null,
  primaryText: null,
  description: null,
  landingPageUrl: null,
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
async function parseCreative(accessToken: string, creative: FacebookAdCreativeResponse['creative']): Promise<FacebookCreative> {
  if (!creative) return EMPTY_CREATIVE
  const linkData = creative.object_story_spec?.link_data
  const videoData = creative.object_story_spec?.video_data
  const photoData = creative.object_story_spec?.photo_data
  const copy = {
    headline: linkData?.name ?? videoData?.title ?? creative.title ?? null,
    primaryText: linkData?.message ?? videoData?.message ?? photoData?.caption ?? creative.body ?? null,
    description: linkData?.description ?? null,
    landingPageUrl: linkData?.link ?? videoData?.call_to_action?.value?.link ?? photoData?.call_to_action?.value?.link ?? null,
  }

  if (creative.video_id) {
    const source = await fetchVideoSource(accessToken, creative.video_id)
    return { thumbnailUrl: creative.thumbnail_url ?? creative.image_url ?? null, assetUrl: source, assetType: 'video', ...copy }
  }
  if (creative.image_url) {
    return { thumbnailUrl: creative.thumbnail_url ?? creative.image_url, assetUrl: creative.image_url, assetType: 'image', ...copy }
  }
  return { thumbnailUrl: creative.thumbnail_url ?? null, assetUrl: null, assetType: null, ...copy }
}

export async function fetchCreativeInfo(accessToken: string, adId: string): Promise<FacebookCreative> {
  const url =
    `https://graph.facebook.com/${GRAPH_VERSION}/${adId}` +
    `?fields=${encodeURIComponent(
      'creative{image_url,thumbnail_url,object_type,video_id,title,body,' +
        'object_story_spec{link_data{link,message,name,description},' +
        'video_data{title,message,call_to_action},photo_data{caption,call_to_action}}}'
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
        'creative{image_url,thumbnail_url,object_type,video_id,title,body,' +
        'object_story_spec{link_data{link,message,name,description},' +
        'video_data{title,message,call_to_action},photo_data{caption,call_to_action}}}'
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
        'actions,action_values'
    )}` +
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
        platform_purchases: purchaseCount(r.actions),
        platform_purchase_value: purchaseValue(r.action_values),
        link_clicks: r.inline_link_clicks ? parseInt(r.inline_link_clicks, 10) || 0 : null,
        add_to_carts: addToCartCount(r.actions),
        platform_leads: leadCount(r.actions),
        platform_schedules: scheduleCount(r.actions),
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
  if (omni) return parseInt(omni.value, 10) || 0
  const pixel = actions.find((a) => a.action_type === 'offsite_conversion.fb_pixel_purchase')
  return pixel ? parseInt(pixel.value, 10) || 0 : 0
}

// Same omni-first rule as purchaseCount, for add to carts (creative testing,
// 2026-12-11: the early-kill rule needs to know an ad had none).
export function addToCartCount(actions?: FacebookActionValue[]): number {
  if (!actions || actions.length === 0) return 0
  const omni = actions.find((a) => a.action_type === 'omni_add_to_cart')
  if (omni) return parseInt(omni.value, 10) || 0
  const pixel = actions.find((a) => a.action_type === 'offsite_conversion.fb_pixel_add_to_cart')
  return pixel ? parseInt(pixel.value, 10) || 0 : 0
}

// Leads and booked calls (2026-12-11), for lead gen, local service and info
// clients judged on those instead of purchases. First match wins so one lead
// isn't counted twice under its pixel and its on-Facebook form name.
function firstAction(actions: FacebookActionValue[] | undefined, types: string[]): number {
  if (!actions || actions.length === 0) return 0
  for (const t of types) {
    const a = actions.find((x) => x.action_type === t)
    if (a) return parseInt(a.value, 10) || 0
  }
  return 0
}
export const leadCount = (actions?: FacebookActionValue[]) =>
  firstAction(actions, ['lead', 'omni_lead', 'offsite_conversion.fb_pixel_lead', 'onsite_conversion.lead_grouped'])
export const scheduleCount = (actions?: FacebookActionValue[]) =>
  firstAction(actions, ['schedule_total', 'omni_schedule', 'schedule_website', 'offsite_conversion.fb_pixel_schedule'])

// Same omni-first rule as purchaseCount, for the purchase value.
function purchaseValue(values?: FacebookActionValue[]): number {
  if (!values || values.length === 0) return 0
  const omni = values.find((a) => a.action_type === 'omni_purchase')
  if (omni) return parseFloat(omni.value) || 0
  const pixel = values.find((a) => a.action_type === 'offsite_conversion.fb_pixel_purchase')
  return pixel ? parseFloat(pixel.value) || 0 : 0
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
  createdTime: string | null
}

export async function fetchFacebookActiveAds(accessToken: string, adAccountId: string): Promise<ActiveFacebookAd[]> {
  const account = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`
  const out: ActiveFacebookAd[] = []
  let url: string | null =
    `https://graph.facebook.com/${GRAPH_VERSION}/${account}/ads` +
    `?fields=${encodeURIComponent('id,name,adset_id,adset{name},created_time')}` +
    `&effective_status=${encodeURIComponent(JSON.stringify(['ACTIVE']))}` +
    `&limit=500&access_token=${encodeURIComponent(accessToken)}`
  for (let page = 0; url && page < 10; page++) {
    const res: Response = await fetch(url)
    const body = (await res.json()) as {
      data?: { id: string; name?: string; adset_id?: string; adset?: { name?: string }; created_time?: string }[]
      paging?: { next?: string }
      error?: { message?: string }
    }
    if (!res.ok || body.error) throw new Error(`Facebook ads request failed: ${body.error?.message ?? res.statusText}`)
    for (const a of body.data ?? []) {
      if (!a.adset_id) continue
      out.push({ adId: a.id, name: a.name ?? a.id, adsetId: a.adset_id, adsetName: a.adset?.name ?? null, createdTime: a.created_time ?? null })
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
