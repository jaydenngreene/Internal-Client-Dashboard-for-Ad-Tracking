import { db } from '../../db'
import { savedPixelId } from '../metaPixel'
import { findInstagramId } from '../metaInstagram'
import { META_EVENT, testingProfile } from '../creativeTesting/businessType'
import { CREATIVE_FEATURES_OFF, MetaError, metaGraph } from '../creativeTesting/metaBuilder'

/**
 * Advantage+ creative enhancements all off (2026-12-23, Jayden), the same list
 * creative testing uses: the ad runs exactly as uploaded, no AI edits to the
 * image, video, text or button.
 */
export function enhancementsOff(skip: readonly string[] = []): Record<string, unknown> {
  return { creative_features_spec: Object.fromEntries(CREATIVE_FEATURES_OFF.filter((f) => !skip.includes(f)).map((f) => [f, { enroll_status: 'OPT_OUT' }])) }
}

/** Pure: the enhancement names a Meta error says it won't take for this ad (e.g. an image-only one on a video). */
export function rejectedFeatures(message: string): string[] {
  return CREATIVE_FEATURES_OFF.filter((f) => new RegExp(`\\b${f}\\b`).test(message))
}

/**
 * Make a creative with every enhancement off. If Meta refuses some by name,
 * try once more without just those; anything else fails as before.
 */
export async function createCreativeEnhancementsOff(make: (skip: string[]) => Promise<Record<string, any>>): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    return await make([])
  } catch (e) {
    const skip = rejectedFeatures((e as Error).message ?? '')
    if (!skip.length) throw e
    return make(skip)
  }
}

// Meta side of video ads launched from Slack (2026-12-11). Same Meta
// connection as creative testing (metaBuilder.ts buildContext: the client's
// facebook_ads token and ad account, the pixel, the page), but creative
// testing doesn't have to be set up: creative_settings is optional here.

const GRAPH_VERSION = process.env.FB_GRAPH_API_VERSION ?? 'v21.0'

/** Polling for Meta to finish processing the video. Tests set pollMs to 0. */
export const videoTiming = { pollMs: 5000, maxPolls: 120 }

/** Slack files are downloaded into memory before upload, so keep a ceiling. */
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024

export interface VideoContext {
  token: string
  account: string // act_...
  pixelId: string | null
  pageId: string
  instagramId: string | null
  countries: string[]
  minAge: number
  metaEvent: 'PURCHASE' | 'LEAD' | 'SCHEDULE'
  brand: string
}

export async function videoContext(clientId: string): Promise<VideoContext> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const cfg = rows[0]?.config
  if (!cfg?.access_token || !cfg?.ad_account_id) throw new MetaError('No Meta ad account connected in Kado for this client.', null, false)
  const token = cfg.access_token
  const account = cfg.ad_account_id.startsWith('act_') ? cfg.ad_account_id : `act_${cfg.ad_account_id}`
  const { rows: srows } = await db.query<Record<string, any>>(`SELECT * FROM creative_settings WHERE client_id = $1`, [clientId])
  const s = srows[0] ?? {}

  const pixelId: string | null = s.pixel_id || ((await savedPixelId(clientId))?.pixelId ?? null)

  let pageId: string | null = s.page_id ?? null
  let instagramId: string | null = s.instagram_actor_id ?? null
  if (!pageId) {
    const pages = await metaGraph('GET', `${account}/promote_pages`, token, { fields: 'id,name', limit: 5 })
    if ((pages.data ?? []).length !== 1) throw new MetaError(`Set the Facebook page in Kado's Creative settings (the ad account can use ${(pages.data ?? []).length} pages).`, null, false)
    pageId = String(pages.data[0].id)
  }
  if (!instagramId) instagramId = await findInstagramId(metaGraph, account, token, pageId)
  const { rows: nrows } = await db.query<{ niche: string | null; name: string }>(`SELECT niche, name FROM clients WHERE id = $1`, [clientId])
  const profile = testingProfile(nrows[0]?.niche, s.conversion_event ?? null)
  return {
    token, account, pixelId, pageId, instagramId,
    countries: s.countries?.length ? s.countries : ['US'], minAge: Number(s.min_age ?? 18),
    metaEvent: META_EVENT[profile.conversion],
    brand: s.brand_code || nrows[0]?.name || 'Brand',
  }
}

// ---------- what's in the account (for the form) ----------

export interface MetaCampaign { id: string; name: string; status: string; cbo: boolean; dailyBudget: number | null }
export interface MetaAdset { id: string; name: string; status: string }
export interface MetaAudience { id: string; name: string; group: 'website' | 'engagers' | 'video' | 'customers' | 'other' }

/** Live campaigns (active first, then paused). CBO = the campaign holds the budget. */
export async function listCampaigns(ctx: VideoContext): Promise<MetaCampaign[]> {
  const r = await metaGraph('GET', `${ctx.account}/campaigns`, ctx.token, {
    fields: 'id,name,effective_status,daily_budget,lifetime_budget',
    effective_status: ['ACTIVE', 'PAUSED'],
    limit: 100,
  })
  const out: MetaCampaign[] = (r.data ?? []).map((c: Record<string, string>) => ({
    id: String(c.id), name: String(c.name ?? c.id), status: String(c.effective_status ?? ''),
    cbo: !!(Number(c.daily_budget) || Number(c.lifetime_budget)),
    dailyBudget: Number(c.daily_budget) ? Number(c.daily_budget) / 100 : null,
  }))
  return out.sort((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') || a.name.localeCompare(b.name))
}

export async function listAdsets(ctx: VideoContext, campaignId: string): Promise<MetaAdset[]> {
  const r = await metaGraph('GET', `${campaignId}/adsets`, ctx.token, { fields: 'id,name,effective_status', effective_status: ['ACTIVE', 'PAUSED'], limit: 100 })
  return (r.data ?? []).map((a: Record<string, string>) => ({ id: String(a.id), name: String(a.name ?? a.id), status: String(a.effective_status ?? '') }))
}

export function audienceGroup(a: { name?: string; subtype?: string }): MetaAudience['group'] {
  const name = a.name ?? ''
  if (/video|views?\b|viewer/i.test(name) || a.subtype === 'VIDEO') return 'video'
  if (a.subtype === 'WEBSITE') return /purchas|buyer|customer/i.test(name) ? 'customers' : 'website'
  if (a.subtype === 'CUSTOM' || /purchas|buyer|customer/i.test(name)) return 'customers'
  if (a.subtype === 'ENGAGEMENT' || /engag/i.test(name)) return 'engagers'
  if (/visit|website|atc|cart/i.test(name)) return 'website'
  return 'other'
}

/** Purchaser audiences, for "Exclude purchasers" (picked by name). */
export const isPurchaserAudience = (a: MetaAudience) => /purchas|buyer|customer/i.test(a.name)

/** Every custom audience in the account, following Meta's pages (up to 25 pages of 200). */
export async function listAudiences(ctx: VideoContext): Promise<MetaAudience[]> {
  const out: MetaAudience[] = []
  let after: string | undefined
  for (let page = 0; page < 25; page++) {
    const r = await metaGraph('GET', `${ctx.account}/customaudiences`, ctx.token, { fields: 'id,name,subtype', limit: 200, ...(after ? { after } : {}) })
    for (const a of (r.data ?? []) as Record<string, string>[]) out.push({ id: String(a.id), name: String(a.name ?? a.id), group: audienceGroup(a) })
    after = r.paging?.next ? r.paging?.cursors?.after : undefined
    if (!after) break
  }
  return out
}

// ---------- making the ad ----------

/** Meta's error body to a MetaError (same rules as metaBuilder's graph()). */
function metaFail(status: number, json: Record<string, any>): MetaError {
  const e = json.error ?? {}
  const msg = [e.error_user_title, e.error_user_msg || e.message].filter(Boolean).join(': ') || `HTTP ${status}`
  const transient = status >= 500 || [1, 2, 4, 17, 32, 613].includes(Number(e.code)) || e.is_transient === true
  return new MetaError(msg, e.code ?? null, transient)
}

/**
 * Upload a video file (multipart) or have Meta fetch it from a link. Returns the video id.
 * `blob` is a dashboard upload read from disk as it streams (fs.openAsBlob), so a 500MB file never sits in memory.
 */
export async function uploadVideo(ctx: VideoContext, v: { bytes?: Buffer; blob?: Blob; filename?: string; fileUrl?: string; name: string }): Promise<string> {
  if (v.fileUrl) {
    const r = await metaGraph('POST', `${ctx.account}/advideos`, ctx.token, { file_url: v.fileUrl, name: v.name })
    return String(r.id)
  }
  if (!v.bytes && !v.blob) throw new MetaError('No video to upload.', null, false)
  const form = new FormData()
  form.set('access_token', ctx.token)
  form.set('name', v.name)
  form.set('source', v.blob ?? new Blob([new Uint8Array(v.bytes!)]), v.filename ?? 'video.mp4')
  const res = await fetch(`https://graph-video.facebook.com/${GRAPH_VERSION}/${ctx.account}/advideos`, { method: 'POST', body: form })
  const json = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok || json.error || !json.id) throw metaFail(res.status, json)
  return String(json.id)
}

/** Wait until Meta has processed the video. */
export async function waitForVideo(ctx: VideoContext, videoId: string): Promise<void> {
  for (let i = 0; i < videoTiming.maxPolls; i++) {
    const v = await metaGraph('GET', videoId, ctx.token, { fields: 'status' })
    const st = v.status?.video_status
    if (st === 'ready') return
    if (st === 'error') throw new MetaError(`Meta couldn't process the video${v.status?.processing_phase?.errors?.[0]?.message ? `: ${v.status.processing_phase.errors[0].message}` : ''}.`, null, false)
    if (videoTiming.pollMs) await new Promise((r) => setTimeout(r, videoTiming.pollMs))
  }
  throw new MetaError('Meta is still processing the video after 10 minutes.', null, false)
}

/** Meta's preferred thumbnail (else the first one). */
export async function pickThumbnail(ctx: VideoContext, videoId: string): Promise<string> {
  const r = await metaGraph('GET', `${videoId}/thumbnails`, ctx.token, { fields: 'uri,is_preferred' })
  const list = (r.data ?? []) as { uri?: string; is_preferred?: boolean }[]
  const pick = list.find((t) => t.is_preferred && t.uri) ?? list.find((t) => t.uri)
  if (!pick?.uri) throw new MetaError('Meta has no thumbnail for the video yet.', null, false)
  return pick.uri
}

export interface VideoCreativeInput {
  name: string
  videoId: string
  thumbnailUrl: string
  primaryText: string
  headline: string
  description: string
  cta: string
  link: string
  urlTags: string
  /** Enhancements Meta refused for this ad (left out of the opt-out list). */
  skipFeatures?: string[]
}

export function videoCreativeParams(ctx: VideoContext, c: VideoCreativeInput): Record<string, unknown> {
  return {
    name: c.name,
    object_story_spec: {
      page_id: ctx.pageId,
      ...(ctx.instagramId ? { instagram_user_id: ctx.instagramId } : {}),
      video_data: {
        video_id: c.videoId,
        image_url: c.thumbnailUrl,
        message: c.primaryText,
        title: c.headline,
        ...(c.description ? { link_description: c.description } : {}),
        call_to_action: { type: c.cta, value: { link: c.link } },
      },
    },
    // Advantage+ creative enhancements off: the video runs exactly as uploaded.
    degrees_of_freedom_spec: enhancementsOff(c.skipFeatures),
    url_tags: c.urlTags,
  }
}

/** Meta's image ad limit (2026-12-21: image ads from /kado-ad). */
export const MAX_IMAGE_BYTES = 30 * 1024 * 1024

/** Upload an image's bytes to the ad account. Returns its hash. */
export async function uploadAdImage(ctx: VideoContext, bytes: Buffer): Promise<string> {
  const out = await metaGraph('POST', `${ctx.account}/adimages`, ctx.token, { bytes: bytes.toString('base64') })
  const first = Object.values(out.images ?? {})[0] as { hash?: string } | undefined
  if (!first?.hash) throw new MetaError('Meta did not return an image hash.', null, false)
  return first.hash
}

/** Download an image from a link (https only, size capped) to upload it. */
export async function fetchImage(url: string): Promise<Buffer> {
  if (!/^https:\/\//i.test(url)) throw new MetaError('The image link must start with https://', null, false)
  const res = await fetch(url, { redirect: 'follow' }).catch((e) => {
    throw new MetaError(`Kado couldn't download the image (${(e as Error).message}).`, null, true)
  })
  if (!res.ok) throw new MetaError(`Kado couldn't download the image (${res.status}).`, null, res.status >= 500)
  const type = res.headers.get('content-type') ?? ''
  if (type && !/^image\/(jpe?g|png)/i.test(type)) throw new MetaError(`That link is not a JPG or PNG image (it is ${type.split(';')[0]}).`, null, false)
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length > MAX_IMAGE_BYTES) throw new MetaError(`The image is over ${MAX_IMAGE_BYTES / 1024 / 1024}MB.`, null, false)
  return bytes
}

export interface ImageCreativeInput {
  name: string
  imageHash: string
  primaryText: string
  headline: string
  description: string
  cta: string
  link: string
  urlTags: string
  /** Enhancements Meta refused for this ad (left out of the opt-out list). */
  skipFeatures?: string[]
}

/** A single image ad, like the video one: the copy, the button and the landing page. */
export function imageCreativeParams(ctx: VideoContext, c: ImageCreativeInput): Record<string, unknown> {
  return {
    name: c.name,
    object_story_spec: {
      page_id: ctx.pageId,
      ...(ctx.instagramId ? { instagram_user_id: ctx.instagramId } : {}),
      link_data: {
        image_hash: c.imageHash,
        link: c.link,
        message: c.primaryText,
        name: c.headline,
        ...(c.description ? { description: c.description } : {}),
        call_to_action: { type: c.cta, value: { link: c.link } },
      },
    },
    // Advantage+ creative enhancements off: the image runs exactly as uploaded.
    degrees_of_freedom_spec: enhancementsOff(c.skipFeatures),
    url_tags: c.urlTags,
  }
}

export interface AdsetChoice {
  name: string
  campaignId: string
  cbo: boolean
  dailyBudget: number | null
  cold: boolean
  retargetIds: string[]
  excludeIds: string[]
  status: 'ACTIVE' | 'PAUSED'
}

/**
 * A new ad set, the same way creative testing makes them: conversions on the
 * client's pixel for its business type's event, lowest cost, 7-day click /
 * 1-day view, Advantage+ placements (none listed). Cold = Advantage+ audience
 * (retargeting audiences ticked too become suggestions); retargeting only =
 * just those audiences.
 */
export function videoAdsetParams(ctx: VideoContext, a: AdsetChoice): Record<string, unknown> {
  if (!ctx.pixelId) throw new MetaError('No Meta pixel: add it in Kado (Integrations > Facebook Ads) to make a new ad set.', null, false)
  const targeting: Record<string, unknown> = {
    geo_locations: { countries: ctx.countries },
    age_min: ctx.minAge,
    targeting_automation: { advantage_audience: a.cold ? 1 : 0 },
  }
  if (a.retargetIds.length) targeting.custom_audiences = a.retargetIds.map((id) => ({ id }))
  if (a.excludeIds.length) targeting.excluded_custom_audiences = a.excludeIds.map((id) => ({ id }))
  return {
    name: a.name,
    campaign_id: a.campaignId,
    // CBO: the campaign holds the budget and bid strategy.
    ...(a.cbo ? {} : { daily_budget: Math.round((a.dailyBudget ?? 0) * 100), bid_strategy: 'LOWEST_COST_WITHOUT_CAP' }),
    billing_event: 'IMPRESSIONS',
    optimization_goal: 'OFFSITE_CONVERSIONS',
    promoted_object: { pixel_id: ctx.pixelId, custom_event_type: ctx.metaEvent },
    targeting,
    attribution_spec: [
      { event_type: 'CLICK_THROUGH', window_days: 7 },
      { event_type: 'VIEW_THROUGH', window_days: 1 },
    ],
    status: a.status,
  }
}

export function adsManagerLink(account: string, adId: string | null): string {
  const act = account.replace(/^act_/, '')
  return adId
    ? `https://adsmanager.facebook.com/adsmanager/manage/ads?act=${act}&selected_ad_ids=${adId}`
    : `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${act}`
}

/** What to do about a Meta error, in plain words. */
export function fixHint(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  const code = e instanceof MetaError ? Number(e.code) : NaN
  if (code === 190 || /access token|session has expired/i.test(msg)) return "Reconnect Meta in Kado (Integrations), then run /kado-ad again."
  if ([10, 200, 294].includes(code) || /permission/i.test(msg)) return "Kado's Meta connection needs ads_management on this ad account and page. Check the partner access in Business Manager."
  if (/process the video|video/i.test(msg) && /process|format|codec|upload/i.test(msg)) return 'Re-export the video as an H.264 MP4 (or MOV) and try again.'
  if (/budget/i.test(msg)) return 'Change the daily budget and try again.'
  if (/pixel/i.test(msg)) return 'Add the Meta pixel in Kado (Integrations > Facebook Ads).'
  if (/page/i.test(msg)) return "Set the Facebook page in Kado's Creative settings."
  if (/download|slack/i.test(msg)) return 'Upload the video again, or paste a link to it instead.'
  if (e instanceof MetaError && e.transient) return 'Meta is having a moment. Wait a few minutes and run /kado-ad again.'
  return 'Fix what Meta named above, then run /kado-ad again.'
}
