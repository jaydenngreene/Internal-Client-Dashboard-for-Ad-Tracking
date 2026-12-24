import { randomUUID } from 'crypto'
import { db } from '../../db'
import { campaignParams, MetaError, metaGraph, STANDARD_URL_TAGS } from '../creativeTesting/metaBuilder'
import { slackCall } from '../slackChannels'
import { SLACK_COLORS } from '../slackPost'
import { clientForChannel, gate, kadoUserFor } from './gate'
import { uploadBlob, uploadBytes } from './uploads'
import { cleanVideo, stripEnabled, stripImageBytes } from './stripMetadata'
import {
  adsManagerLink, createCreativeEnhancementsOff, fetchImage, fixHint, imageCreativeParams, listAdsets, listAudiences, listCampaigns, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MetaAdset, pickThumbnail,
  uploadAdImage, uploadVideo, videoAdsetParams, videoContext, VideoContext, videoCreativeParams, videoTiming, waitForVideo,
} from './meta'
import {
  buildVideoModal, currentChoice, defaultNames, loadingView, messageView, ModalData, ModalMeta, PAGE_SIZE, parseMeta, VAD_OPEN,
  validateFirstPage, validateSubmission, vid, VideoAdRequest, VideoItem, ViewState,
} from './modal'

// Video ads from Slack (2026-12-11, Jayden). /kado-ad or "@Kado new ad" in a
// client's #gcg- channel opens a form; on submit Kado uploads the videos to
// Meta and makes a creative for each, then the campaign and ad set if asked
// (2026-12-16: up to 6 videos, each with its own copy and landing page, and a
// new TOF/MOF/BOF campaign), then one ad per video, and posts the result. Separate from creative testing, which stays
// static images only and is not touched here.

// ---------- what Kado knows about the account (cached briefly) ----------

const CACHE_MS = 5 * 60 * 1000
interface Account { at: number; ctx: VideoContext; data: Omit<ModalData, 'adsets'> }
const accounts = new Map<string, Account>()
const adsetCache = new Map<string, { at: number; adsets: MetaAdset[] }>()

export function clearVideoAdCache() {
  accounts.clear()
  adsetCache.clear()
}

async function lastLandingUrl(clientId: string): Promise<string | null> {
  const { rows } = await db.query<{ url: string | null }>(
    `SELECT COALESCE(
       (SELECT landing_url FROM slack_video_ads WHERE client_id = $1 AND landing_url IS NOT NULL ORDER BY created_at DESC LIMIT 1),
       (SELECT landing_url FROM creative_concepts WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1)
     ) AS url`,
    [clientId]
  ).catch(() => ({ rows: [] as { url: string | null }[] }))
  return rows[0]?.url ?? null
}

/** The account's campaigns, audiences and defaults (and its Meta context: never send ctx to a browser, it has the token). */
export async function account(clientId: string): Promise<Account> {
  const hit = accounts.get(clientId)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit
  const ctx = await videoContext(clientId)
  const [campaigns, audiences, landingUrl, tags] = await Promise.all([
    listCampaigns(ctx),
    listAudiences(ctx).catch(() => []),
    lastLandingUrl(clientId),
    db.query<{ url_tags: string | null }>(`SELECT url_tags FROM creative_settings WHERE client_id = $1`, [clientId]).then((r) => r.rows[0]?.url_tags ?? null).catch(() => null),
  ])
  const a: Account = { at: Date.now(), ctx, data: { campaigns, audiences, defaults: { ...defaultNames(ctx.brand), landingUrl, urlTags: tags || STANDARD_URL_TAGS } } }
  accounts.set(clientId, a)
  return a
}

export async function adsetsOf(ctx: VideoContext, campaignId: string | null): Promise<MetaAdset[]> {
  if (!campaignId) return []
  const hit = adsetCache.get(campaignId)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.adsets
  const adsets = await listAdsets(ctx, campaignId)
  adsetCache.set(campaignId, { at: Date.now(), adsets })
  return adsets
}

async function formFor(meta: ModalMeta) {
  const a = await account(meta.clientId)
  const campaign = a.data.campaigns.find((c) => c.id === meta.campaignId)
  const m: ModalMeta = { ...meta, cbo: campaign?.cbo ?? false }
  const adsets = m.placement === 'existing_adset' ? await adsetsOf(a.ctx, m.campaignId) : []
  return buildVideoModal(m, { ...a.data, adsets })
}

// ---------- page 1 of 2 (7 to 12 ads, 2026-12-21) ----------

// Page 1's ads (ads 1 to 6) wait here between Next and the final submit. In
// memory: a restart means pressing Next again, which the error says.
const STASH_MS = 2 * 60 * 60 * 1000
const stashes = new Map<string, { at: number; clientId: string; items: VideoItem[] }>()

function stashItems(clientId: string, items: VideoItem[]): string {
  const now = Date.now()
  for (const [k, v] of stashes) if (now - v.at > STASH_MS) stashes.delete(k)
  const key = randomUUID()
  stashes.set(key, { at: now, clientId, items })
  return key
}

/** Page 1's ads for a page 2 form, if Kado still has them. */
export function stashedItems(meta: ModalMeta): VideoItem[] | null {
  const hit = meta.stash ? stashes.get(meta.stash) : undefined
  if (!hit || hit.clientId !== meta.clientId || Date.now() - hit.at > STASH_MS) return null
  return hit.items
}

const errorText = (e: unknown) => `:x: ${e instanceof Error ? e.message : String(e)}\n*What to do:* ${fixHint(e)}`

// ---------- opening the form ----------

export interface OpenArgs { triggerId: string; channelId: string; channelName?: string; slackUserId: string }

/** Open the form: a loading modal right away (trigger ids last 3 seconds), then the real one. */
export async function openVideoAdForm(a: OpenArgs): Promise<void> {
  const opened = await slackCall('views.open', { trigger_id: a.triggerId, view: loadingView({ clientId: '', channelId: a.channelId }, 'Checking access...') })
  const viewId = String(opened.view?.id ?? '')
  const update = (view: unknown) => slackCall('views.update', { view_id: viewId, view }).catch((err) => console.error('[video-ad] views.update failed', err))
  const g = await gate(a.channelId, a.slackUserId, a.channelName)
  if (!g.ok) return void (await update(messageView(`:no_entry: ${g.message}`)))
  try {
    await update(await formFor({ clientId: g.clientId, channelId: a.channelId, placement: 'existing_adset', campaignId: null, cbo: false }))
  } catch (e) {
    console.error('[video-ad] form load failed', e)
    await update(messageView(errorText(e)))
  }
}

interface ViewPayload {
  id?: string
  hash?: string
  private_metadata?: string
  state?: { values?: ViewState }
}

/** "Where it goes" or the campaign changed: rebuild the form for that choice. */
export async function refreshVideoAdForm(view: ViewPayload): Promise<void> {
  const meta = parseMeta(view.private_metadata)
  if (!meta || !view.id) return
  const choice = currentChoice(view.state?.values ?? {}, meta)
  try {
    const next = await formFor({ ...meta, ...choice })
    await slackCall('views.update', { view_id: view.id, ...(view.hash ? { hash: view.hash } : {}), view: next })
  } catch (e) {
    // hash_conflict: a newer update already went through.
    if ((e as { slackError?: string }).slackError !== 'hash_conflict') console.error('[video-ad] refresh failed', e)
  }
}

// ---------- @Kado new ad ----------

export const MENTION_RE = /\b(new|video|launch|make|upload)\b.*\bads?\b/i

/** "@Kado new ad": mentions carry no trigger id, so reply (only to them) with a button that opens the form. */
export async function onAppMention(ev: { user?: string; channel?: string; text?: string; bot_id?: string; thread_ts?: string; ts?: string }): Promise<'button' | 'refused' | 'ignored'> {
  if (ev.bot_id || !ev.user || !ev.channel || !MENTION_RE.test(ev.text ?? '')) return 'ignored'
  const ch = await clientForChannel(ev.channel)
  const post = (body: Record<string, unknown>) => slackCall('chat.postEphemeral', { channel: ev.channel, user: ev.user, ...(ev.thread_ts ? { thread_ts: ev.thread_ts } : {}), ...body })
  if (!ch.ok) {
    await post({ text: ch.message })
    return 'refused'
  }
  const user = await kadoUserFor(ev.user, ch.clientId)
  if (!user.ok) {
    await post({ text: user.message })
    return 'refused'
  }
  const text = `Make a video ad for ${ch.clientName}`
  await post({
    text,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `:clapper: ${text}? Open the form, fill it in, and Kado uploads it to Meta.` } },
      { type: 'actions', elements: [{ type: 'button', action_id: VAD_OPEN, text: { type: 'plain_text', text: 'Open the form' }, style: 'primary', value: ch.clientId }] },
    ],
  })
  return 'button'
}

// ---------- submit ----------

/** What to answer Slack: field errors, page 2 (push), or done (launch started; close every page). */
export type SubmitResult = { errors: Record<string, string> } | { push: Record<string, unknown> } | { done: true }

/** Check the form. Over 6 ads, page 1's Next opens page 2; the last page starts the launch in the background. */
export function submitVideoAd(view: ViewPayload, slackUserId: string): SubmitResult {
  const meta = parseMeta(view.private_metadata)
  const state = view.state?.values ?? {}
  if (!meta || !meta.clientId) return { errors: { video_file: 'This form expired. Close it and run /kado-ad again.' } }
  const cached = accounts.get(meta.clientId)
  const choice = currentChoice(state, meta)

  if (meta.page !== 2 && choice.count > PAGE_SIZE) {
    const first = validateFirstPage(state, meta)
    if (!first.ok) return { errors: first.errors }
    const next: ModalMeta = { ...meta, count: first.count, media: first.media, page: 2, stash: stashItems(meta.clientId, first.items), campaignId: null }
    if (cached && Date.now() - cached.at < CACHE_MS) return { push: buildVideoModal({ ...next, cbo: false }, { ...cached.data, adsets: [] }) }
    // Meta's lists expired: open page 2 loading, then fill it in.
    const externalId = `vad_${next.stash}`
    setImmediate(() =>
      formFor(next)
        .then((v) => slackCall('views.update', { external_id: externalId, view: v }))
        .catch((err) => console.error('[video-ad] page 2 failed', err))
    )
    return { push: { ...loadingView({ clientId: meta.clientId, channelId: meta.channelId }), private_metadata: JSON.stringify(next), external_id: externalId } }
  }

  let earlier: VideoItem[] = []
  if (meta.page === 2) {
    const items = stashedItems(meta)
    if (!items) return { errors: { [vid('ad_name', PAGE_SIZE)]: 'Kado lost ads 1 to 6 (it restarted). Use the back arrow, then press Next again.' } }
    earlier = items
  }
  const adsets = choice.campaignId ? adsetCache.get(choice.campaignId)?.adsets : undefined
  const v = validateSubmission(state, meta, { campaigns: cached?.data.campaigns, audiences: cached?.data.audiences, adsets }, earlier)
  if (!v.ok) return { errors: v.errors }
  if (meta.stash) stashes.delete(meta.stash)
  setImmediate(() => launchVideoAd(v.req, slackUserId).catch((err) => console.error('[video-ad] launch failed', err)))
  return { done: true }
}

// ---------- launch ----------

async function downloadSlackFile(fileId: string, kind: 'video' | 'image' = 'video'): Promise<{ bytes: Buffer; filename: string }> {
  const info = await slackCall('files.info', { file: fileId }, true).catch((e) => {
    throw new MetaError(`Kado couldn't read the ${kind} from Slack (${(e as Error).message}). The Kado app needs the files:read scope.`, null, false)
  })
  const f = info.file as { url_private_download?: string; url_private?: string; size?: number; name?: string }
  const url = f.url_private_download ?? f.url_private
  if (!url || !/^https:\/\/([a-z0-9-]+\.)*slack(-files)?\.com\//i.test(url)) throw new MetaError(`Kado couldn't find the ${kind} file in Slack.`, null, false)
  const max = kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES
  if ((f.size ?? 0) > max) throw new MetaError(`The ${kind} is over ${max / 1024 / 1024}MB.${kind === 'video' ? ' Paste a link to it instead of uploading.' : ''}`, null, false)
  const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.KADO_SLACK_BOT_TOKEN ?? ''}` } })
  if (!res.ok || /text\/html/i.test(res.headers.get('content-type') ?? '')) throw new MetaError(`Kado couldn't download the ${kind} from Slack (${res.status}).`, null, false)
  return { bytes: Buffer.from(await res.arrayBuffer()), filename: f.name ?? (kind === 'image' ? 'image.jpg' : 'video.mp4') }
}

async function retry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof MetaError && e.transient) {
      if (videoTiming.pollMs) await new Promise((r) => setTimeout(r, videoTiming.pollMs))
      return fn()
    }
    throw e
  }
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function whereText(r: VideoAdRequest): string {
  if (r.placement === 'new_campaign') return `new campaign ${esc(r.campaignName)}${r.stage ? ` (${r.stage})` : ''} > new ad set ${esc(r.adsetName)}`
  return r.placement === 'new_adset'
    ? `${esc(r.campaignName)} > new ad set ${esc(r.adsetName)}`
    : `${esc(r.campaignName)} > ${esc(r.adsetName)} (existing ad set)`
}

export function budgetText(r: VideoAdRequest): string {
  if (r.placement === 'existing_adset') return "Uses the ad set's budget"
  if (r.cbo) return 'Set at the campaign level (CBO)'
  return `$${(r.dailyBudget ?? 0).toFixed(2)}/day`
}

export function audienceText(r: VideoAdRequest): string | null {
  if (r.placement === 'existing_adset') return null
  const names = (ids: string[]) => ids.map((id) => esc(r.audienceNames[id] ?? id)).join(', ')
  const rt = r.rtAll ? `all retargeting audiences (${r.retargetIds.length})` : names(r.retargetIds)
  const ex = r.exAll ? `all purchaser audiences (${r.excludeIds.length})` : names(r.excludeIds)
  const parts = [r.cold ? 'Cold (broad, Advantage+ audience)' : '', r.retargetIds.length ? `${r.cold ? 'suggested' : 'retargeting'}: ${rt}` : '']
  return [parts.filter(Boolean).join(', '), r.excludeIds.length ? `excluding ${ex}` : ''].filter(Boolean).join('; ')
}

export interface AdOutcome {
  item: VideoItem
  adId: string | null
  error: unknown | null
  /** What Kado made in Meta for this ad before it failed (video = the video id, or an image's hash). */
  made: { video: string | null; creative: string | null }
}

/** One message for the whole form: what was made, and what failed with what to fix. */
/** "video ad", "image ad", or "ad" when the form had both. */
export function adNoun(items: Pick<VideoItem, 'media'>[]): string {
  const kinds = new Set(items.map((i) => i.media ?? 'video'))
  return kinds.size === 1 ? `${[...kinds][0]} ad` : 'ad'
}

/** `by` names who made it: a Slack mention (<@U1>) from /kado-ad, a name from the dashboard. */
export function resultText(r: VideoAdRequest, by: string, outcomes: AdOutcome[], account: string, setupError: unknown | null, made: { campaign: string | null; adset: string | null }): { text: string; ok: boolean } {
  const good = outcomes.filter((o) => o.adId)
  const bad = outcomes.filter((o) => !o.adId)
  const n = outcomes.length
  const single = n === 1
  const noun = adNoun(r.videos)
  const Noun = noun[0].toUpperCase() + noun.slice(1)
  const head = good.length === n
    ? single ? `:white_check_mark: *${Noun} made in Meta: \`${esc(good[0].item.adName)}\`* (by ${by})` : `:white_check_mark: *${n} ${noun}s made in Meta* (by ${by})`
    : good.length
      ? `:warning: *${good.length} of ${n} ${noun}s made in Meta* (for ${by})`
      : single ? `:x: *Couldn't make the ${noun} \`${esc(outcomes[0].item.adName)}\`* (for ${by})` : `:x: *Couldn't make the ${n} ${noun}s* (for ${by})`
  const lines = [head]
  if (good.length) {
    lines.push(`*Where:* ${whereText(r)}`, `*Budget:* ${budgetText(r)}`)
    const aud = audienceText(r)
    if (aud) lines.push(`*Audience:* ${aud}`)
    lines.push(`*Status:* ${r.status === 'ACTIVE' ? 'Live now' : 'Paused. Turn it on in Ads Manager when ready.'}`)
    if (r.status === 'ACTIVE' && r.adsetPaused) lines.push(":warning: The ad set is paused, so these ads won't spend until the ad set is turned on.")
    if (single) lines.push(`<${adsManagerLink(account, good[0].adId)}|Open in Ads Manager>`)
    else for (const o of good) lines.push(`:white_check_mark: \`${esc(o.item.adName)}\` → ${esc(o.item.landingUrl)} (<${adsManagerLink(account, o.adId)}|open>)`)
  }
  if (setupError) {
    const msg = setupError instanceof Error ? setupError.message : String(setupError)
    lines.push(`*Meta said:* ${esc(msg)}`, `*What to do:* ${fixHint(setupError)}`)
  }
  for (const o of bad) {
    if (!o.error) continue
    const msg = o.error instanceof Error ? o.error.message : String(o.error)
    if (single && !setupError) lines.push(`*Meta said:* ${esc(msg)}`, `*What to do:* ${fixHint(o.error)}`)
    else if (!setupError || o.error !== setupError) lines.push(`:x: \`${esc(o.item.adName)}\`: ${esc(msg)} *What to do:* ${fixHint(o.error)}`)
  }
  const already = [
    ...(made.campaign && !good.length ? [`campaign ${made.campaign}`] : []),
    ...(made.adset && !good.length ? [`ad set ${made.adset}`] : []),
    ...bad.flatMap((o) => [o.made.video ? `${o.item.media === 'image' ? 'image' : 'video'} ${o.made.video}` : '', o.made.creative ? `creative ${o.made.creative}` : ''].filter(Boolean)),
  ]
  if (already.length) lines.push(`Already made in Meta (reuse or delete): ${already.join(', ')}`)
  return { text: lines.join('\n'), ok: good.length === n }
}

/** How far each ad has got (the dashboard shows it per ad). */
export type AdStep = 'waiting' | 'uploading' | 'processing' | 'creative' | 'ready' | 'ad' | 'live' | 'failed'

/** Who launched it, for slack_video_ads. Slack fills both Slack ids; the dashboard neither. */
export interface Launcher {
  kadoUserId: string
  slackUserId: string | null
  channelId: string | null
  source: 'slack' | 'dashboard'
}

export interface Batch { rowIds: (string | undefined)[]; batchId: string | null }

/** One row per ad in slack_video_ads, sharing a batch id. */
export async function recordBatch(r: VideoAdRequest, who: Launcher): Promise<Batch> {
  const { videos, ...shared } = r
  const rowIds: (string | undefined)[] = []
  let batchId: string | null = null
  for (const item of videos) {
    const { video, ...copy } = item
    const ins: { rows: { id: string; batch_id: string | null }[] } = await db.query<{ id: string; batch_id: string | null }>(
      `INSERT INTO slack_video_ads (client_id, slack_user_id, kado_user_id, slack_channel_id, ad_name, placement, landing_url, url_tags, requested_status, daily_budget, meta_campaign_id, meta_adset_id, request, batch_id, funnel_stage, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::uuid, gen_random_uuid()), $15, $16) RETURNING id, batch_id`,
      [r.clientId, who.slackUserId, who.kadoUserId, who.channelId, item.adName, r.placement, item.landingUrl, r.urlTags, r.status, r.placement !== 'existing_adset' && !r.cbo ? r.dailyBudget : null,
        r.campaignId, r.adsetId, JSON.stringify({ ...shared, ...copy, video: video.kind === 'url' ? video : { kind: video.kind, filename: video.filename } }), batchId, r.stage, who.source]
    )
    rowIds.push(ins.rows[0]?.id)
    batchId = batchId ?? ins.rows[0]?.batch_id ?? null
  }
  return { rowIds, batchId }
}

export interface BuildHooks {
  /** Names who made it in the result text. */
  by: string
  /** Report the result (Slack: the channel the form was in; dashboard: the client's #gcg- channel, if any). */
  finish: (text: string, color: string) => Promise<void>
  /** Each ad's step as it goes. */
  step?: (i: number, step: AdStep, detail?: { error?: unknown; adId?: string }) => void
}

export type LaunchResult = 'live' | 'partial' | 'failed'

/**
 * The launch itself, with no Slack in it: every file uploaded and its
 * creative made, then the campaign and ad set (once), then one ad per file.
 * Files come from Slack, a link, or a dashboard upload.
 */
export async function buildBatch(r: VideoAdRequest, batch: Batch, hooks: BuildHooks): Promise<{ result: LaunchResult; outcomes: AdOutcome[]; account: string; setupError: unknown | null }> {
  const { videos } = r
  const { rowIds } = batch
  const step = (i: number, s: AdStep, detail?: { error?: unknown; adId?: string }) => {
    try {
      hooks.step?.(i, s, detail)
    } catch {
      // progress is only for show
    }
  }
  const save = (i: number | 'all', col: string, val: string) =>
    db.query(`UPDATE slack_video_ads SET ${col} = $2 WHERE id = ANY($1::uuid[])`, [i === 'all' ? rowIds.filter(Boolean) : [rowIds[i]], val]).catch((err) => console.error('[video-ad] save failed', err))

  const outcomes: AdOutcome[] = videos.map((item) => ({ item, adId: null, error: null, made: { video: null, creative: null } }))
  const made = { campaign: null as string | null, adset: null as string | null }
  let account = ''
  let setupError: unknown | null = null
  try {
    const ctx = await videoContext(r.clientId)
    account = ctx.account
    // The client's "Remove metadata" setting (2026-12-21): Slack files and links are
    // cleaned here; dashboard uploads were cleaned when they were saved.
    const strip = await stripEnabled(r.clientId).catch(() => true)

    // 1. Every video's upload and creative first: nothing else is made unless at least one works.
    for (let i = 0; i < videos.length; i++) {
      const item = videos[i]
      const o = outcomes[i]
      try {
        step(i, 'uploading')
        const src = item.video
        if (item.media === 'image') {
          const raw = src.kind === 'url'
            ? await retry(() => fetchImage(src.url))
            : src.kind === 'upload'
              ? await uploadBytes(src.uploadId)
              : (await downloadSlackFile(src.fileId, 'image')).bytes
          const bytes = strip && src.kind !== 'upload' ? await stripImageBytes(raw) : raw
          const imageHash = await retry(() => uploadAdImage(ctx, bytes))
          o.made.video = imageHash
          step(i, 'creative')
          const creative = await createCreativeEnhancementsOff((skipFeatures) => retry(() =>
            metaGraph('POST', `${ctx.account}/adcreatives`, ctx.token, imageCreativeParams(ctx, {
              name: item.adName, imageHash, primaryText: item.primaryText, headline: item.headline, description: item.description, cta: r.cta, link: item.landingUrl, urlTags: r.urlTags, skipFeatures,
            }))
          ))
          o.made.creative = String(creative.id)
          await save(i, 'meta_creative_id', o.made.creative)
          step(i, 'ready')
          continue
        }
        let cleanup: (() => Promise<void>) | null = null
        let upload: { fileUrl?: string; bytes?: Buffer; blob?: Blob; filename?: string }
        if (src.kind === 'upload') upload = await uploadBlob(src.uploadId)
        else if (!strip) upload = src.kind === 'url' ? { fileUrl: src.url } : await downloadSlackFile(src.fileId)
        else {
          // Kado downloads the video itself (even a link) to clean it, then sends the clean copy.
          const clean = await cleanVideo(src.kind === 'url' ? { url: src.url } : await downloadSlackFile(src.fileId), MAX_VIDEO_BYTES)
          cleanup = clean.cleanup
          upload = { blob: clean.blob, filename: clean.filename }
        }
        const videoId = await retry(() => uploadVideo(ctx, { ...upload, name: item.adName })).finally(() => cleanup?.())
        o.made.video = videoId
        await save(i, 'meta_video_id', videoId)
        step(i, 'processing')
        await waitForVideo(ctx, videoId)
        const thumbnailUrl = await pickThumbnail(ctx, videoId)
        step(i, 'creative')
        const creative = await createCreativeEnhancementsOff((skipFeatures) => retry(() =>
          metaGraph('POST', `${ctx.account}/adcreatives`, ctx.token, videoCreativeParams(ctx, {
            name: item.adName, videoId, thumbnailUrl, primaryText: item.primaryText, headline: item.headline, description: item.description, cta: r.cta, link: item.landingUrl, urlTags: r.urlTags, skipFeatures,
          }))
        ))
        o.made.creative = String(creative.id)
        await save(i, 'meta_creative_id', o.made.creative)
        step(i, 'ready')
      } catch (e) {
        console.error('[video-ad] video failed', item.adName, e)
        o.error = e
        step(i, 'failed', { error: e })
      }
    }

    if (outcomes.some((o) => o.made.creative)) {
      // 2. The campaign and ad set, once.
      let campaignId = r.campaignId
      if (r.placement === 'new_campaign') {
        const c = await retry(() => metaGraph('POST', `${ctx.account}/campaigns`, ctx.token, campaignParams(r.campaignName, ctx.metaEvent)))
        campaignId = String(c.id)
        made.campaign = campaignId
        await save('all', 'meta_campaign_id', campaignId)
      }
      let adsetId = r.adsetId
      if (r.placement !== 'existing_adset') {
        const params = videoAdsetParams(ctx, { name: r.adsetName, campaignId: campaignId!, cbo: r.cbo, dailyBudget: r.dailyBudget, cold: r.cold, retargetIds: r.retargetIds, excludeIds: r.excludeIds, status: r.status })
        const adset = await retry(() => metaGraph('POST', `${ctx.account}/adsets`, ctx.token, params))
        adsetId = String(adset.id)
        made.adset = adsetId
        await save('all', 'meta_adset_id', adsetId)
      }
      // 3. One ad per video.
      for (let i = 0; i < outcomes.length; i++) {
        const o = outcomes[i]
        if (!o.made.creative) continue
        try {
          step(i, 'ad')
          const ad = await retry(() => metaGraph('POST', `${ctx.account}/ads`, ctx.token, { name: o.item.adName, adset_id: adsetId, creative: { creative_id: o.made.creative }, status: r.status }))
          o.adId = String(ad.id)
          await db.query(`UPDATE slack_video_ads SET meta_ad_id = $2, status = 'live', finished_at = NOW() WHERE id = $1`, [rowIds[i], o.adId])
          step(i, 'live', { adId: o.adId })
        } catch (e) {
          console.error('[video-ad] ad failed', o.item.adName, e)
          o.error = e
          step(i, 'failed', { error: e })
        }
      }
    }
  } catch (e) {
    // The account, campaign or ad set step failed: it applies to every video not yet an ad.
    console.error('[video-ad] build failed', e)
    setupError = e
    for (let i = 0; i < outcomes.length; i++) {
      const o = outcomes[i]
      if (o.adId) continue
      o.error = o.error ?? e
      step(i, 'failed', { error: o.error })
    }
  }

  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i]
    if (o.adId) continue
    const msg = o.error instanceof Error ? o.error.message : String(o.error ?? 'unknown')
    await db.query(`UPDATE slack_video_ads SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`, [rowIds[i], msg.slice(0, 4000)]).catch(() => null)
  }
  const res = resultText(r, hooks.by, outcomes, account, setupError, made)
  const live = outcomes.filter((o) => o.adId).length
  await hooks.finish(res.text, live === outcomes.length ? SLACK_COLORS.win : SLACK_COLORS.urgent)
  return { result: live === outcomes.length ? 'live' : live ? 'partial' : 'failed', outcomes, account, setupError }
}

/** /kado-ad: check access again, record, post "Uploading..." in the channel, build, and post the result there. */
export async function launchVideoAd(r: VideoAdRequest, slackUserId: string): Promise<LaunchResult | 'refused'> {
  // Check again: the form could have been open a while.
  const ch = await clientForChannel(r.channelId)
  const user = ch.ok && ch.clientId === r.clientId ? await kadoUserFor(slackUserId, r.clientId) : { ok: false as const, message: ch.ok ? 'This form belongs to another channel.' : ch.message }
  if (!user.ok) {
    await slackCall('chat.postEphemeral', { channel: r.channelId, user: slackUserId, text: `:no_entry: ${user.message}` }).catch(() => null)
    return 'refused'
  }

  const { videos } = r
  const batch = await recordBatch(r, { kadoUserId: user.kadoUserId, slackUserId, channelId: r.channelId, source: 'slack' })

  const anyVideo = videos.some((v) => v.media !== 'image')
  const plural = adNoun(videos).replace(/ ad$/, '').replace(/^ad$/, 'file')
  const what = videos.length === 1 ? `\`${esc(videos[0].adName)}\`` : `${videos.length} ${plural}s`
  const started = await slackCall('chat.postMessage', {
    channel: r.channelId,
    text: `:hourglass_flowing_sand: Uploading ${what} to Meta for <@${slackUserId}>.${anyVideo ? ` This can take a few minutes${videos.length > 1 ? ' per video' : ''}.` : ''}`,
    unfurl_links: false,
  }).catch(() => null)
  const finish = async (text: string, color: string) => {
    // Headline as the message, the details in the colored bar under it.
    const [top, ...details] = text.split('\n')
    const body = { channel: r.channelId, text: top, attachments: [{ color, fallback: text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: details.join('\n') || ' ' } }] }], unfurl_links: false }
    if (started?.ts) {
      const ok = await slackCall('chat.update', { ...body, ts: started.ts }).then(() => true).catch(() => false)
      if (ok) return
    }
    await slackCall('chat.postMessage', body).catch((err) => console.error('[video-ad] result post failed', err))
  }
  return (await buildBatch(r, batch, { by: `<@${slackUserId}>`, finish })).result
}
