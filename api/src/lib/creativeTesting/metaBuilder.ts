import { slackSend } from '../slackPost'
import { checkFunding, fundingBlocks, testTargetCpa, type FundingCheck } from './funding'
import { addDays as addEtDays, etToday } from '../metrics/etDate'
import { db } from '../../db'
import { savedPixelId } from '../metaPixel'
import { findInstagramId } from '../metaInstagram'
import { META_EVENT, testingProfile } from './businessType'
import { addTodo, openTodoBlock, setTodoStatus, StoredTodo } from '../briefTodos'
import { checkBuildSetup, gapLines } from './setupCheck'
import { SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { testCampaignName } from './naming'
import { buildFailureFix, claimAlert, failureKey, releaseAlert } from './alertLog'
import { ACTION_PREFIX, dayLabel, loadApprovalAdset, ApprovalAdset } from './slackApproval'

// Kado builds approved creative tests in Meta (2026-12-11). For each approved
// ad set: the TEST_COLD_<brand> campaign (made once, ABO, Sales), the ad set
// (Purchase on the client's pixel, Advantage+ audience, US 18+, Advantage+
// placements, lowest cost, 7-day click / 1-day view, starts launch day 12AM ET,
// no end date), then one ad per concept with the 4:5 image on feeds and the
// 9:16 image on stories and reels, one primary text / headline / description,
// Advantage+ creative enhancements off, and the standard link tags.
//
// After each ad is made Kado reads it back from Meta and checks the link tags
// and landing page are exactly right. Anything that fails is posted RED in the
// client's team channel with the fix, a Try again button (retryBuild) and, as
// the backup, everything needed to upload it by hand plus a to-do checkbox;
// ticking it marks the ad set manual_done. Missing setup is caught earlier:
// setupCheck.ts runs before anyone can approve.

const GRAPH_VERSION = process.env.FB_GRAPH_API_VERSION ?? 'v21.0'

/**
 * Link tags on every ad Kado builds. Meta fills in the ids. Kado matches
 * utm_content to the ad and utm_campaign to the campaign by id (exact, and it
 * survives renames), so every purchase is credited to the right test ad.
 */
export const STANDARD_URL_TAGS = 'utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_term={{adset.id}}&utm_content={{ad.id}}'
const REQUIRED_TAGS: Record<string, string> = { utm_source: 'facebook', utm_content: '{{ad.id}}', utm_campaign: '{{campaign.id}}' }

/** Problems with a client's link tags, empty when they're fine. */
export function checkUrlTags(tags: string): string[] {
  const p = new URLSearchParams(tags)
  const out: string[] = []
  for (const [k, v] of Object.entries(REQUIRED_TAGS)) {
    if (p.get(k) !== v) out.push(`${k} must be ${v} (is ${p.get(k) ?? 'missing'})`)
  }
  return out
}

/** Landing page without tracking or Shopify search leftovers; the link tags add the tracking. */
export function cleanLandingUrl(url: string): string {
  const u = new URL(url)
  for (const k of [...u.searchParams.keys()]) {
    if (/^utm_/i.test(k) || ['_pos', '_psq', '_psid', '_ss', '_sid', 'fbclid', 'gclid'].includes(k)) u.searchParams.delete(k)
  }
  u.hash = ''
  return u.toString()
}

/** Launch day at 12AM US Eastern, with the right offset for that date. */
export function etMidnight(date: string): string {
  // 05:30Z is before 2AM Eastern on any date, so it has that midnight's offset.
  const name = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' })
    .formatToParts(new Date(`${date}T05:30:00Z`))
    .find((p) => p.type === 'timeZoneName')?.value ?? 'GMT-5'
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name)
  const off = m ? `${m[1]}${m[2].padStart(2, '0')}:${m[3] ?? '00'}` : '-05:00'
  return `${date}T00:00:00${off}`
}

// ---------- Graph API ----------

export class MetaError extends Error {
  constructor(message: string, public code: number | null, public transient: boolean) {
    super(message)
  }
}

type Params = Record<string, unknown>

/** Meta's "wait and try again" codes; 80000 to 80014 are the per ad account call limits. */
export const isRateLimit = (code: number) => [4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014)
export const isRateLimitOrHiccup = (code: number) => [1, 2].includes(code) || isRateLimit(code)
/** Meta's call limits clear in about 5 minutes, so a build waits that out instead of failing. */
export const rateLimitWait = { ms: 5 * 60 * 1000, tries: 3 }

async function graph(method: 'GET' | 'POST', path: string, token: string, params: Params = {}): Promise<Record<string, any>> {
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue
    body.set(k, typeof v === 'string' ? v : JSON.stringify(v))
  }
  body.set('access_token', token)
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${path}`
  const res =
    method === 'GET'
      ? await fetch(`${url}?${body.toString()}`, { signal: AbortSignal.timeout(180_000) })
      : await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(180_000) })
  const json = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok || json.error) {
    const e = json.error ?? {}
    const msg = [e.error_user_title, e.error_user_msg || e.message].filter(Boolean).join(': ') || `HTTP ${res.status}`
    // Rate limits and Meta's own hiccups are worth one more try; the rest aren't.
    const transient = res.status >= 500 || isRateLimitOrHiccup(Number(e.code)) || e.is_transient === true
    throw new MetaError(msg, e.code ?? null, transient)
  }
  return json
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let waits = 0, hiccups = 0; ; ) {
    try {
      return await fn()
    } catch (e) {
      if (!(e instanceof MetaError) || !e.transient) throw e
      const limited = isRateLimit(Number(e.code))
      if (limited ? waits++ >= rateLimitWait.tries : hiccups++ >= 1) throw e
      await new Promise((r) => setTimeout(r, limited ? rateLimitWait.ms : 5000))
    }
  }
}

// ---------- what to send ----------

export interface BuildContext {
  token: string
  account: string // act_...
  pixelId: string
  pageId: string
  instagramId: string | null
  countries: string[]
  minAge: number
  urlTags: string
  /** Conversion the test optimizes for, from the client's business type. */
  metaEvent: 'PURCHASE' | 'LEAD' | 'SCHEDULE'
}

export function campaignParams(name: string, metaEvent: BuildContext['metaEvent'] = 'PURCHASE'): Params {
  return {
    name,
    objective: metaEvent === 'PURCHASE' ? 'OUTCOME_SALES' : 'OUTCOME_LEADS',
    buying_type: 'AUCTION',
    special_ad_categories: [],
    // ABO: each ad set has its own budget; no campaign budget.
    is_adset_budget_sharing_enabled: false,
    status: 'ACTIVE',
  }
}

export function adsetParams(ctx: BuildContext, a: { name: string; campaignId: string; dailyBudget: number; launchDate: string }): Params {
  return {
    name: a.name,
    campaign_id: a.campaignId,
    daily_budget: Math.round(a.dailyBudget * 100),
    billing_event: 'IMPRESSIONS',
    optimization_goal: 'OFFSITE_CONVERSIONS',
    bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
    promoted_object: { pixel_id: ctx.pixelId, custom_event_type: ctx.metaEvent },
    // Advantage+ audience, country and minimum age only. No placements listed = Advantage+ placements.
    targeting: { geo_locations: { countries: ctx.countries }, age_min: ctx.minAge, targeting_automation: { advantage_audience: 1 } },
    attribution_spec: [
      { event_type: 'CLICK_THROUGH', window_days: 7 },
      { event_type: 'VIEW_THROUGH', window_days: 1 },
    ],
    start_time: etMidnight(a.launchDate),
    status: 'ACTIVE',
  }
}

/**
 * Advantage+ creative enhancements, each turned off by name. Meta retired the
 * single standard_enhancements switch (v22+, enforced on v21 too as of
 * 2026-12-11); every name here was accepted by Meta in a validate-only check
 * that day. If Meta adds a new one it defaults per account, so check this list
 * when Meta announces new enhancements.
 */
export const CREATIVE_FEATURES_OFF = [
  'image_touchups', 'image_brightness_and_contrast', 'image_templates', 'image_uncrop', 'image_animation', 'image_background_gen',
  'adapt_to_placement', 'add_text_overlay', 'text_optimizations', 'text_translation', 'description_automation', 'enhance_cta',
  'inline_comment', 'reveal_details_over_time', 'show_summary', 'show_destination_blurbs', 'media_type_automation', 'multi_photo_to_video',
  'site_extensions', 'product_extensions', 'product_metadata_automation', 'standard_enhancements_catalog', 'profile_card',
  'local_store_extension', 'creative_stickers', 'video_auto_crop', 'hide_price',
] as const

export interface CreativeInput {
  name: string
  primaryText: string
  headline: string
  description: string
  link: string
  feedHash: string
  storyHash: string
}

export function creativeParams(ctx: BuildContext, c: CreativeInput): Params {
  return {
    name: c.name,
    object_story_spec: { page_id: ctx.pageId, ...(ctx.instagramId ? { instagram_user_id: ctx.instagramId } : {}) },
    asset_feed_spec: {
      images: [
        { hash: c.feedHash, adlabels: [{ name: 'kado_feed' }] },
        { hash: c.storyHash, adlabels: [{ name: 'kado_story' }] },
      ],
      bodies: [{ text: c.primaryText }],
      titles: [{ text: c.headline }],
      descriptions: [{ text: c.description }],
      link_urls: [{ website_url: c.link }],
      call_to_action_types: ['SHOP_NOW'],
      ad_formats: ['SINGLE_IMAGE'],
      optimization_type: 'PLACEMENT',
      asset_customization_rules: [
        {
          customization_spec: {
            publisher_platforms: ['facebook', 'instagram', 'messenger'],
            facebook_positions: ['story', 'facebook_reels'],
            instagram_positions: ['story', 'reels'],
            messenger_positions: ['story'],
          },
          image_label: { name: 'kado_story' },
          priority: 1,
        },
        {
          customization_spec: {
            publisher_platforms: ['facebook', 'instagram', 'audience_network', 'messenger'],
          },
          image_label: { name: 'kado_feed' },
          priority: 2,
        },
      ],
    },
    // One primary text / headline / description, exactly as approved: no Advantage+ creative changes.
    degrees_of_freedom_spec: { creative_features_spec: Object.fromEntries(CREATIVE_FEATURES_OFF.map((f) => [f, { enroll_status: 'OPT_OUT' }])) },
    url_tags: ctx.urlTags,
  }
}

/** An ad set for new versions of a retargeting or catalog ad: the original ad set's audience and goal, its own budget. */
export function copiedAdsetParams(original: Record<string, any>, a: { name: string; campaignId: string; dailyBudget: number; launchDate: string }): Params {
  return {
    name: a.name,
    campaign_id: a.campaignId,
    daily_budget: Math.round(a.dailyBudget * 100),
    bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
    billing_event: original.billing_event,
    optimization_goal: original.optimization_goal,
    promoted_object: original.promoted_object,
    targeting: original.targeting,
    attribution_spec: original.attribution_spec,
    start_time: etMidnight(a.launchDate),
    status: 'ACTIVE',
  }
}

/** A catalog ad's creative with new text. The products, cards and link stay exactly as the original has them. */
export function catalogCreativeParams(original: Record<string, any>, c: { name: string; primaryText: string; headline: string; description: string; urlTags: string }): Params {
  const spec = original.object_story_spec ?? {}
  const t = spec.template_data
  if (!t || !original.product_set_id) throw new MetaError('The original ad is no longer a catalog ad in Meta.', null, false)
  // A fixed first card carries its own headline; product cards keep theirs.
  const cards = t.child_attachments?.map((k: Record<string, unknown>) => (k.static_card ? { ...k, name: c.headline, ...(c.description ? { description: c.description } : {}) } : k))
  return {
    name: c.name,
    product_set_id: original.product_set_id,
    object_story_spec: {
      ...spec,
      template_data: { ...t, message: c.primaryText, ...(c.headline ? { name: c.headline } : {}), ...(c.description ? { description: c.description } : {}), ...(cards ? { child_attachments: cards } : {}) },
    },
    degrees_of_freedom_spec: { creative_features_spec: Object.fromEntries(CREATIVE_FEATURES_OFF.map((f) => [f, { enroll_status: 'OPT_OUT' }])) },
    url_tags: c.urlTags,
  }
}

// ---------- context ----------

export async function buildContext(clientId: string): Promise<BuildContext> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const cfg = rows[0]?.config
  if (!cfg?.access_token || !cfg?.ad_account_id) throw new MetaError('No Meta ad account connected in Kado for this client.', null, false)
  const account = cfg.ad_account_id.startsWith('act_') ? cfg.ad_account_id : `act_${cfg.ad_account_id}`
  const { rows: srows } = await db.query<Record<string, any>>(`SELECT * FROM creative_settings WHERE client_id = $1`, [clientId])
  const s = srows[0]
  if (!s) throw new MetaError('Creative testing is not set up for this client.', null, false)
  // The pixel from Integrations > Facebook Ads unless one is set here.
  const pixelId: string | null = s.pixel_id || ((await savedPixelId(clientId))?.pixelId ?? null)
  if (!pixelId) throw new MetaError('No Meta pixel: add it in Integrations > Facebook Ads (or Creative settings), then retry.', null, false)

  let pageId: string | null = s.page_id
  let instagramId: string | null = s.instagram_actor_id
  if (!pageId) {
    const pages = await graph('GET', `${account}/promote_pages`, cfg.access_token, { fields: 'id,name', limit: 5 })
    if ((pages.data ?? []).length !== 1) throw new MetaError(`Set the Facebook page in Creative settings (the ad account can use ${(pages.data ?? []).length} pages).`, null, false)
    pageId = String(pages.data[0].id)
  }
  if (!instagramId) instagramId = await findInstagramId(graph, account, cfg.access_token, pageId)
  await db.query(`UPDATE creative_settings SET page_id = $2, instagram_actor_id = $3 WHERE client_id = $1`, [clientId, pageId, instagramId])

  const urlTags = s.url_tags || STANDARD_URL_TAGS
  const tagProblems = checkUrlTags(urlTags)
  if (tagProblems.length) throw new MetaError(`Link tags in Creative settings are wrong: ${tagProblems.join('; ')}.`, null, false)
  const { rows: nrows } = await db.query<{ niche: string | null }>(`SELECT niche FROM clients WHERE id = $1`, [clientId])
  const profile = testingProfile(nrows[0]?.niche, s.conversion_event)
  return {
    token: cfg.access_token, account, pixelId, pageId, instagramId,
    countries: s.countries?.length ? s.countries : ['US'], minAge: Number(s.min_age ?? 18), urlTags,
    metaEvent: META_EVENT[profile.conversion],
  }
}

async function ensureTestCampaign(clientId: string, ctx: BuildContext, group: 'COLD' | 'RT' = 'COLD'): Promise<string> {
  const col = group === 'RT' ? 'test_rt_campaign_id' : 'test_cold_campaign_id'
  const { rows } = await db.query<{ campaign_id: string | null; brand_code: string | null; name: string }>(
    `SELECT s.${col} AS campaign_id, s.brand_code, c.name FROM creative_settings s JOIN clients c ON c.id = s.client_id WHERE s.client_id = $1`,
    [clientId]
  )
  const r = rows[0]
  if (r.campaign_id) {
    const id = r.campaign_id
    // "Meta is busy" is not "the campaign is gone": that would make a second one.
    const c = await withRetry(() => graph('GET', id, ctx.token, { fields: 'id,effective_status' })).catch((e) => {
      if (!(e instanceof MetaError) || e.transient) throw e
      return null
    })
    if (c && !['DELETED', 'ARCHIVED'].includes(c.effective_status)) return r.campaign_id
  }
  const created = await withRetry(() => graph('POST', `${ctx.account}/campaigns`, ctx.token, campaignParams(testCampaignName(group, r.brand_code || r.name), ctx.metaEvent)))
  await db.query(`UPDATE creative_settings SET ${col} = $2 WHERE client_id = $1`, [clientId, created.id])
  return String(created.id)
}

async function uploadImage(ctx: BuildContext, url: string): Promise<string> {
  const res = await fetch(url)
  if (!res.ok) throw new MetaError(`Couldn't download the image (${res.status}).`, null, false)
  const bytes = Buffer.from(await res.arrayBuffer()).toString('base64')
  const out = await withRetry(() => graph('POST', `${ctx.account}/adimages`, ctx.token, { bytes }))
  const first = Object.values(out.images ?? {})[0] as { hash?: string } | undefined
  if (!first?.hash) throw new MetaError('Meta did not return an image hash.', null, false)
  return first.hash
}

/** Read the ad back from Meta: link tags and landing page must be exactly what Kado sent. */
export async function verifyAd(ctx: BuildContext, adId: string, link: string | null): Promise<string[]> {
  const ad = await withRetry(() => graph('GET', adId, ctx.token, { fields: 'creative{url_tags,asset_feed_spec{link_urls},object_story_spec{link_data{link}}}' }))
  const problems: string[] = []
  if ((ad.creative?.url_tags ?? '') !== ctx.urlTags) problems.push(`link tags came back as "${ad.creative?.url_tags ?? ''}"`)
  if (link === null) return problems // catalog ad: the link is the original's, each card opens its product
  const links = (ad.creative?.asset_feed_spec?.link_urls ?? []).map((l: { website_url?: string }) => l.website_url)
  // An ad uploaded by hand can have one link instead of an asset feed.
  const single = ad.creative?.object_story_spec?.link_data?.link
  if (!links.length && single) links.push(single)
  if (!links.includes(link)) problems.push(`landing page came back as ${links.join(', ') || 'missing'}`)
  return problems
}

// ---------- build ----------

export interface BuildResult {
  adsetId: string
  status: 'live' | 'failed' | 'skipped'
  built: string[]
  failed: { conceptId: string | null; error: string }[]
  /** Set when Kado refused to make the ad set because it isn't funded (2026-12-16). */
  funding?: Extract<FundingCheck, { ok: false }>
}

/** A build cut off partway (a deploy) is picked up again after this long. */
const STUCK_MINUTES = 15

/** The last build in line for each client. */
const lines = new Map<string, Promise<unknown>>()

/**
 * One ad set at a time per client: Meta limits calls per ad account, so two
 * approvals pressed together build one after the other. Waiting ones keep their
 * status, so a deploy in between loses nothing.
 */
export async function buildAdset(adsetId: string, again?: BuildAgain): Promise<BuildResult> {
  const { rows } = await db.query<{ client_id: string }>(`SELECT client_id FROM creative_adsets WHERE id = $1 /* build line */`, [adsetId])
  const key = rows[0]?.client_id ?? adsetId
  const run = (lines.get(key) ?? Promise.resolve()).then(() => buildNow(adsetId, again))
  const settled = run.catch(() => undefined)
  lines.set(key, settled)
  void settled.then(() => { if (lines.get(key) === settled) lines.delete(key) })
  return run
}

type BuildAgain = { from: 'failed' | 'building'; announce: boolean }

/**
 * Build one approved ad set. Picks up where a failed run stopped (existing ad
 * set and ads are reused). `again` = Try again on a failed build, or a build
 * that was cut off: it first looks in Meta for anything already made, by Kado
 * or by hand, so nothing is ever made twice.
 */
async function buildNow(adsetId: string, again?: BuildAgain): Promise<BuildResult> {
  const { rows: before } = again ? await db.query<{ error: string | null }>(`SELECT error FROM creative_adsets WHERE id = $1`, [adsetId]) : { rows: [] }
  // Claim it, so two runs never build the same ad set.
  const claim = await db.query(
    `UPDATE creative_adsets SET status = 'building', error = NULL, building_at = NOW() WHERE id = $1 AND status = $2::text
       AND ($2::text <> 'building' OR building_at < NOW() - make_interval(mins => ${STUCK_MINUTES}))
       AND EXISTS (SELECT 1 FROM creative_settings cs WHERE cs.client_id = creative_adsets.client_id AND cs.enabled) RETURNING client_id`,
    [adsetId, again?.from ?? 'approved']
  )
  if (!claim.rowCount) return { adsetId, status: 'skipped', built: [], failed: [] }
  const clientId: string = claim.rows[0].client_id
  const a = (await loadApprovalAdset(adsetId))!
  const built: string[] = []
  const failed: BuildResult['failed'] = []

  let ctx: BuildContext | null = null
  let metaAdsetId: string | null = null
  let funding: BuildResult['funding']
  try {
    ctx = await withRetry(() => buildContext(clientId))
    if (a.version_kind !== 'catalog' && !ctx.instagramId) throw new MetaError('No Instagram account: set it in Creative testing settings.', null, false)
    const { rows } = await db.query<{ meta_adset_id: string | null; meta_campaign_id: string | null }>(
      `SELECT meta_adset_id, meta_campaign_id FROM creative_adsets WHERE id = $1`,
      [adsetId]
    )
    metaAdsetId = rows[0].meta_adset_id
    if (!metaAdsetId && again) {
      const c = ctx
      const found = await withRetry(() =>
        graph('GET', `${c.account}/adsets`, c.token, { fields: 'id,name,effective_status,campaign_id', filtering: [{ field: 'name', operator: 'EQUAL', value: a.name }] })
      )
      const match = (found.data ?? []).filter(inUse).find((x: MetaItem) => x.name === a.name)
      if (match) {
        metaAdsetId = String(match.id)
        await db.query(`UPDATE creative_adsets SET meta_adset_id = $2, meta_campaign_id = $3 WHERE id = $1`, [adsetId, metaAdsetId, match.campaign_id])
      }
    }
    if (again) await moveLateLaunch(a, !!metaAdsetId)
    if (!metaAdsetId) {
      // Never make an underfunded ad set (2026-12-16). Retries of one already in Meta skip this.
      const fund = await checkFunding({ clientId, ads: a.ads.length, targetCpa: await testTargetCpa(clientId, a.audience), adsetDaily: a.daily_budget })
      if (!fund.ok) {
        funding = fund
        throw new MetaError(fund.message, null, false)
      }
      const campaignId = await ensureTestCampaign(clientId, ctx, a.audience === 'COLD' ? 'COLD' : 'RT')
      if (a.daily_budget === null) throw new MetaError('The ad set has no daily budget.', null, false)
      const c = ctx
      const set = { name: a.name, campaignId, dailyBudget: a.daily_budget, launchDate: a.launch_date }
      const params = a.version_adset_id
        ? copiedAdsetParams(await withRetry(() => graph('GET', a.version_adset_id!, c.token, { fields: 'billing_event,optimization_goal,promoted_object,targeting,attribution_spec' })), set)
        : adsetParams(c, set)
      const made = await withRetry(() => graph('POST', `${c.account}/adsets`, c.token, params))
      metaAdsetId = String(made.id)
      await db.query(`UPDATE creative_adsets SET meta_adset_id = $2, meta_campaign_id = $3 WHERE id = $1`, [adsetId, metaAdsetId, campaignId])
    }
  } catch (e) {
    failed.push({ conceptId: null, error: (e as Error).message })
  }

  if (ctx && metaAdsetId) {
    const { rows: done } = await db.query<{ concept_id: string; meta_ad_id: string | null }>(
      `SELECT concept_id, meta_ad_id FROM creative_concepts WHERE adset_id = $1`,
      [adsetId]
    )
    const already = new Map(done.map((d) => [d.concept_id, d.meta_ad_id]))
    let inMeta: MetaItem[] = []
    let todo = a.ads
    if (again) {
      const c = ctx
      const set = metaAdsetId
      try {
        inMeta = ((await withRetry(() => graph('GET', `${set}/ads`, c.token, { fields: 'id,name,effective_status', limit: 100 }))).data ?? []).filter(inUse)
      } catch (e) {
        // Can't see what's there, so make nothing: a duplicate is worse than one more press.
        for (const ad of a.ads) failed.push({ conceptId: ad.concept_id, error: `Couldn't check which ads are already in Meta: ${(e as Error).message}` })
        todo = []
      }
    }
    const { token } = ctx
    for (const ad of todo) {
      const saved = already.get(ad.concept_id)
      if (saved && !again) { built.push(ad.concept_id); continue }
      const existing = inMeta.find((x) => x.id === saved) ?? inMeta.find((x) => x.name === ad.concept_id)
      try {
        if (existing) {
          const link = a.version_kind === 'catalog' ? null : cleanLandingUrl(ad.landing_url)
          await db.query(`UPDATE creative_concepts SET meta_ad_id = $2, landing_url = COALESCE($3, landing_url) WHERE adset_id = $1 AND concept_id = $4`, [adsetId, existing.id, link, ad.concept_id])
          const problems = await verifyAd(ctx, existing.id, link)
          if (problems.length) throw new MetaError(`Already in Meta, but its tracking is wrong: ${problems.join('; ')}.`, null, false)
          // Kado paused this one itself over its tracking; that's right now.
          if (pausedForTracking(before[0]?.error, ad.concept_id)) await withRetry(() => graph('POST', existing.id, token, { status: 'ACTIVE' }))
          built.push(ad.concept_id)
          continue
        }
        const catalog = a.version_kind === 'catalog'
        if (!catalog && (!ad.image_url || !ad.image_url_916)) throw new MetaError('Missing the 4:5 or 9:16 image.', null, false)
        const c = ctx
        const link = catalog ? ad.landing_url : cleanLandingUrl(ad.landing_url)
        const copy = { name: ad.concept_id, primaryText: ad.primary_text, headline: ad.ad_headline, description: ad.ad_description }
        let params: Params
        if (catalog) {
          const source = await withRetry(() => graph('GET', a.version_ad_id!, c.token, { fields: 'creative{product_set_id,object_story_spec}' }))
          params = catalogCreativeParams(source.creative ?? {}, { ...copy, urlTags: c.urlTags })
        } else {
          params = creativeParams(c, { ...copy, link, feedHash: await uploadImage(c, ad.image_url!), storyHash: await uploadImage(c, ad.image_url_916!) })
        }
        const creative = await withRetry(() => graph('POST', `${c.account}/adcreatives`, c.token, params))
        await db.query(`UPDATE creative_concepts SET meta_creative_id = $2 WHERE adset_id = $1 AND concept_id = $3`, [adsetId, creative.id, ad.concept_id])
        const made = await withRetry(() =>
          graph('POST', `${c.account}/ads`, c.token, { name: ad.concept_id, adset_id: metaAdsetId, creative: { creative_id: creative.id }, status: 'ACTIVE' })
        )
        await db.query(`UPDATE creative_concepts SET meta_ad_id = $2, landing_url = $3 WHERE adset_id = $1 AND concept_id = $4`, [adsetId, made.id, link, ad.concept_id])
        const problems = await verifyAd(c, String(made.id), catalog ? null : link)
        if (problems.length) {
          // A wrong tag means purchases would go uncredited: pause it and hand it to the media buyer.
          await withRetry(() => graph('POST', String(made.id), c.token, { status: 'PAUSED' })).catch(() => null)
          throw new MetaError(`Built, but paused because tracking is wrong: ${problems.join('; ')}.`, null, false)
        }
        built.push(ad.concept_id)
      } catch (e) {
        failed.push({ conceptId: ad.concept_id, error: (e as Error).message })
      }
    }
  }

  const status = failed.length ? 'failed' : 'live'
  await db.query(
    `UPDATE creative_adsets SET status = $2, error = $3, built_at = CASE WHEN $2 = 'live' THEN NOW() ELSE built_at END WHERE id = $1`,
    [adsetId, status, failed.length ? failed.map((f) => `${f.conceptId ?? 'ad set'}: ${f.error}`).join('\n').slice(0, 4000) : null]
  )
  const result: BuildResult = { adsetId, status, built, failed, ...(funding ? { funding } : {}) }
  if (status === 'live') await closeManualTodo(adsetId).catch((err) => console.error('[creative] closing the upload to-do failed', err))
  if (again && !again.announce) return result
  await postBuildResult(clientId, a, result, ctx?.urlTags ?? STANDARD_URL_TAGS).catch((err) => console.error('[creative] build post failed', err))
  return result
}

interface MetaItem {
  id: string
  name: string
  effective_status: string
  campaign_id?: string
}
const inUse = (x: MetaItem) => !['DELETED', 'ARCHIVED'].includes(x.effective_status)

/** Did the last try end with this ad's tracking wrong? Kado pauses those itself. */
export function pausedForTracking(lastError: string | null | undefined, conceptId: string): boolean {
  return (lastError ?? '').split('\n').some((l) => l.startsWith(`${conceptId}: `) && /tracking is wrong/i.test(l))
}

/** A retry after launch day: test days count from when the ads can really run. */
async function moveLateLaunch(a: ApprovalAdset, adsetInMeta: boolean): Promise<void> {
  const today = etToday()
  const tomorrow = addEtDays(today, 1)
  const launch = adsetInMeta ? today : tomorrow
  if (a.launch_date >= launch) return
  await db.query(`UPDATE creative_concepts SET launch_date = $2::date WHERE adset_id = $1 AND meta_ad_id IS NULL`, [a.id, launch])
  // Ads already running keep the ad set's day.
  const moved = await db.query(
    `UPDATE creative_adsets SET launch_date = $2::date WHERE id = $1
       AND NOT EXISTS (SELECT 1 FROM creative_concepts c WHERE c.adset_id = $1 AND c.meta_ad_id IS NOT NULL)`,
    [a.id, launch]
  )
  if (moved.rowCount) a.launch_date = launch
}

/** The ads are in Meta, so nobody should upload them by hand any more. */
async function closeManualTodo(adsetId: string): Promise<void> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT t.id FROM creative_adsets s JOIN brief_todos t ON t.id = s.manual_todo_id WHERE s.id = $1 AND t.status = 'open'`,
    [adsetId]
  )
  if (rows[0]) await setTodoStatus(rows[0].id, 'done', null)
}

/**
 * Try again on the red post: check the setup, build, and hand back the message
 * that replaces the post (built, or what's still wrong).
 */
export async function retryBuild(adsetId: string): Promise<{ ok: false; message: string } | { ok: true; body: Record<string, unknown> }> {
  const a = await loadApprovalAdset(adsetId)
  if (!a) return { ok: false, message: 'That ad set no longer exists.' }
  if (a.status === 'live') return { ok: false, message: 'These ads are already in Meta. Nothing left to do.' }
  if (a.status === 'manual_done') return { ok: false, message: 'Someone marked these ads as uploaded by hand, so Kado left them alone.' }
  if (a.status === 'building' || a.status === 'approved') return { ok: false, message: 'Kado is already building this one.' }
  if (a.status !== 'failed') return { ok: false, message: `This ad set can't be retried (${a.status.replace('_', ' ')}).` }
  if (!a.testing_on) return { ok: false, message: 'Creative testing is off for this client. Turn it on in Kado, then press Try again.' }
  const gaps = await checkBuildSetup(a)
  if (gaps.length) return { ok: false, message: `*Not yet. Fix this first, then press Try again:*\n${gapLines(gaps)}` }
  const r = await buildAdset(adsetId, { from: 'failed', announce: false })
  if (r.status === 'skipped') return { ok: false, message: 'Kado is already building this one.' }
  const now = (await loadApprovalAdset(adsetId)) ?? a
  if (r.status === 'live') return { ok: true, body: builtMessage(now, r) }
  const { rows } = await db.query<{ url_tags: string | null }>(`SELECT url_tags FROM creative_settings WHERE client_id = $1`, [a.client_id])
  return { ok: true, body: await failureMessage(a.client_id, now, r, rows[0]?.url_tags || STANDARD_URL_TAGS) }
}

/** Every approved ad set, oldest launch first (scheduler + right after an Approve), then any build that was cut off. */
export async function buildApproved(): Promise<BuildResult[]> {
  // Only clients with creative testing on: an approved ad set waits while it's off.
  const { rows } = await db.query<{ id: string }>(
    `SELECT a.id FROM creative_adsets a JOIN creative_settings s ON s.client_id = a.client_id AND s.enabled
     WHERE a.status = 'approved' ORDER BY a.launch_date, a.created_at LIMIT 20`
  )
  const out: BuildResult[] = []
  for (const r of rows) out.push(await buildAdset(r.id))
  const { rows: stuck } = await db.query<{ id: string }>(
    `SELECT id FROM creative_adsets WHERE status = 'building' AND kind = 'test' AND building_at < NOW() - make_interval(mins => ${STUCK_MINUTES}) LIMIT 20`
  )
  for (const r of stuck) out.push(await buildAdset(r.id, { from: 'building', announce: true }))
  return out
}

// ---------- Slack ----------

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)

/** Everything a media buyer needs to make one ad by hand. */
export function manualAdText(ad: ApprovalAdset['ads'][number], urlTags: string): string {
  return cut(
    `*Ad name (exactly):* \`${ad.concept_id}\`\n` +
      `*Primary text:*\n${esc(ad.primary_text)}\n` +
      `*Headline:* ${esc(ad.ad_headline)}\n*Description:* ${esc(ad.ad_description)}\n` +
      `*Website URL:* ${cleanLandingUrl(ad.landing_url)}\n*URL parameters:* \`${urlTags}\`\n` +
      `*CTA:* Shop Now · *Images:* ${ad.image_url ? `<${ad.image_url}|4:5 feed>` : 'missing'} · ${ad.image_url_916 ? `<${ad.image_url_916}|9:16 stories/reels>` : 'missing'}`,
    2900
  )
}

function builtMessage(a: ApprovalAdset, r: BuildResult): Record<string, unknown> {
  const text = `:rocket: *Built in Meta: ${esc(a.name)}* (${esc(a.client_name)})\n${r.built.length} ads · $${(a.daily_budget ?? 0).toFixed(2)}/day · starts ${dayLabel(a.launch_date)} 12AM ET · tracking checked on every ad`
  return { text: `Built in Meta: ${a.name}`, attachments: [{ color: SLACK_COLORS.creative, fallback: text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] }] }
}

async function postBuildResult(clientId: string, a: ApprovalAdset, r: BuildResult, urlTags: string): Promise<void> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) return
  const send = (body: Record<string, unknown>) =>
    slackSend(cfg.teamUrl!, body)

  if (r.status === 'live') {
    await send(builtMessage(a, r))
    return
  }

  // RED: the whole post sits in the red bar, with everything needed to upload by hand.
  // Once per batch per failure (creative_alerts): the same failure never posts twice.
  const alertKey = `build_failed:${a.id}:${failureKey(r.failed.map((f) => `${f.conceptId ?? 'adset'}|${f.error}`))}`
  if (!(await claimAlert(clientId, alertKey))) return
  try {
    await postBuildFailure(clientId, a, r, urlTags, send)
  } catch (e) {
    await releaseAlert(clientId, alertKey)
    throw e
  }
}

/** The same error on every ad reads once; otherwise each error names its ads. */
export function failureLines(r: BuildResult): string {
  const by = new Map<string, (string | null)[]>()
  for (const f of r.failed) by.set(f.error, [...(by.get(f.error) ?? []), f.conceptId])
  return [...by.entries()]
    .map(([error, ids]) => (ids.includes(null) || (by.size === 1 && !r.built.length) ? esc(error) : `${ids.map((x) => `\`${esc(x!)}\``).join(', ')}: ${esc(error)}`))
    .join('\n')
}

/** The red post: what went wrong, the fix, Try again, then the hand-upload backup. */
export function failureBlocks(a: ApprovalAdset, r: BuildResult, urlTags: string, campaign: string, todoBlock: unknown): unknown[] {
  const whole = r.failed.some((f) => f.conceptId === null)
  const failedAds = whole ? a.ads : a.ads.filter((ad) => r.failed.some((f) => f.conceptId === ad.concept_id))
  const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text: cut(text, 2900) } })
  const blocks: unknown[] = [
    section(`:rotating_light: *Didn't post to Meta: ${esc(a.name)}* (${esc(a.client_name)})\n*What went wrong:* ${cut(failureLines(r), 2000)}`),
    section(`*Fix:* ${esc(buildFailureFix(r.failed.map((f) => f.error)))}`),
    {
      type: 'actions',
      block_id: `${ACTION_PREFIX}_retry:${a.id}`,
      elements: [{ type: 'button', style: 'primary', action_id: `${ACTION_PREFIX}:retry:${a.id}`, value: a.id, text: { type: 'plain_text', text: 'Try again' } }],
    },
    { type: 'divider' },
    section(
      `*Only if Try again keeps failing, upload by hand:*\n` +
        (whole
          ? `Make the ad set: name \`${esc(a.name)}\`, in campaign \`${campaign}\` (ABO, Sales), $${(a.daily_budget ?? 0).toFixed(2)}/day, ${a.version_adset_name ? `same audience and settings as ad set \`${esc(a.version_adset_name)}\` (duplicate it)` : 'Purchase on the client pixel, Advantage+ audience US 18+, Advantage+ placements, 7-day click 1-day view'}, starts ${dayLabel(a.launch_date)} 12AM ET, no end date.`
          : `The ad set is in Meta${r.built.length ? ` with ${r.built.length} ad(s)` : ''}. Add the ad(s) below to it.`) +
        `\nAdvantage+ creative enhancements OFF. Use the exact ad names and URL parameters so Kado can track them.`
    ),
  ]
  for (const ad of failedAds) {
    blocks.push({ type: 'divider' })
    if (a.version_kind === 'catalog') blocks.push(section(`Duplicate \`${esc(a.version_of ?? '')}\` and change only the name and text:`))
    blocks.push(section(manualAdText(ad, urlTags)))
    if (ad.image_url && /^https:\/\//.test(ad.image_url)) blocks.push({ type: 'image', image_url: ad.image_url, alt_text: ad.concept_id })
  }
  blocks.push({ type: 'divider' }, todoBlock)
  return blocks
}

async function failureMessage(clientId: string, a: ApprovalAdset, r: BuildResult, urlTags: string): Promise<Record<string, unknown>> {
  if (r.funding) return fundingFailure(a, r.funding)
  const today = etToday()
  const n = r.failed.some((f) => f.conceptId === null) ? a.ads.length : r.failed.length
  const text = `Get ${a.name} into Meta (${n} ad${n === 1 ? '' : 's'}): do the fix in the red creative post and press Try again, or upload by hand and tick Done.`
  // One to-do per ad set, however many tries it takes.
  const { rows: open } = await db.query<StoredTodo>(
    `UPDATE brief_todos t SET text = $2 FROM creative_adsets s WHERE s.id = $1 AND t.id = s.manual_todo_id AND t.status = 'open'
     RETURNING t.id, t.who, t.text, to_char(t.first_brief_date, 'YYYY-MM-DD') AS first_brief_date, t.priority`,
    [a.id, text]
  )
  const todo = open[0] ?? (await addTodo(clientId, today, { who: 'Media buyer', text, priority: 'high' }))
  await db.query(`UPDATE creative_adsets SET manual_todo_id = $2 WHERE id = $1`, [a.id, todo.id])
  const { rows: br } = await db.query<{ brand_code: string | null }>(`SELECT brand_code FROM creative_settings WHERE client_id = $1`, [clientId])
  const campaign = testCampaignName(a.audience === 'COLD' ? 'COLD' : 'RT', br[0]?.brand_code || a.client_name)
  const fallback = `Didn't post to Meta: ${a.name}`
  return { text: fallback, attachments: [{ color: SLACK_COLORS.urgent, fallback, blocks: failureBlocks(a, r, urlTags, campaign, openTodoBlock(todo, today)) }] }
}

/** Not funded: the funding card plus Try again. No hand-upload backup, which would skip the check. */
export function fundingFailure(a: ApprovalAdset, f: Extract<FundingCheck, { ok: false }>): Record<string, unknown> {
  const fallback = `Not built, not funded: ${a.name}`
  const blocks = [
    ...fundingBlocks(a.name, f, { adsetId: a.id, decision: null }),
    {
      type: 'actions',
      block_id: `${ACTION_PREFIX}_retry:${a.id}`,
      elements: [{ type: 'button', action_id: `${ACTION_PREFIX}:retry:${a.id}`, value: a.id, text: { type: 'plain_text', text: 'Try again' } }],
    },
  ]
  return { text: fallback, attachments: [{ color: SLACK_COLORS.urgent, fallback, blocks }] }
}

/** The same message without its images: Slack refuses a whole post over one it can't load. */
export function withoutImages(body: Record<string, unknown>): Record<string, unknown> {
  const atts = (body.attachments ?? []) as { blocks?: { type: string }[] }[]
  return { ...body, attachments: atts.map((x) => ({ ...x, blocks: (x.blocks ?? []).filter((b) => b.type !== 'image') })) }
}

async function postBuildFailure(
  clientId: string, a: ApprovalAdset, r: BuildResult, urlTags: string, send: (body: Record<string, unknown>) => Promise<Response>
): Promise<void> {
  const body = await failureMessage(clientId, a, r, urlTags)
  const res = await send(body)
  if (res.ok) return
  const again = await send(withoutImages(body))
  if (!again.ok) throw new Error(`Slack post failed (${again.status})`)
}

/** The media buyer ticked Done on a manual-upload to-do. */
export async function markManualDone(todoId: string): Promise<void> {
  await db.query(`UPDATE creative_adsets SET status = 'manual_done' WHERE manual_todo_id = $1 AND status = 'failed'`, [todoId])
}

/** For scripts and validate-only checks. */
export const metaGraph = graph
