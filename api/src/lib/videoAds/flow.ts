import { db } from '../../db'
import { campaignParams, MetaError, metaGraph, STANDARD_URL_TAGS } from '../creativeTesting/metaBuilder'
import { slackCall } from '../slackChannels'
import { SLACK_COLORS } from '../slackPost'
import { clientForChannel, gate, kadoUserFor } from './gate'
import {
  adsManagerLink, fixHint, listAdsets, listAudiences, listCampaigns, MAX_VIDEO_BYTES, MetaAdset, pickThumbnail,
  uploadVideo, videoAdsetParams, videoContext, VideoContext, videoCreativeParams, videoTiming, waitForVideo,
} from './meta'
import {
  buildVideoModal, currentChoice, defaultNames, loadingView, messageView, ModalData, ModalMeta, parseMeta, VAD_OPEN,
  validateSubmission, VideoAdRequest, VideoItem, ViewState,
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

async function account(clientId: string): Promise<Account> {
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

async function adsetsOf(ctx: VideoContext, campaignId: string | null): Promise<MetaAdset[]> {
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

/** Check the form. Returns Slack field errors, or null after starting the launch in the background. */
export function submitVideoAd(view: ViewPayload, slackUserId: string): Record<string, string> | null {
  const meta = parseMeta(view.private_metadata)
  if (!meta || !meta.clientId) return { video_file: 'This form expired. Close it and run /kado-ad again.' }
  const cached = accounts.get(meta.clientId)
  const choice = currentChoice(view.state?.values ?? {}, meta)
  const adsets = choice.campaignId ? adsetCache.get(choice.campaignId)?.adsets : undefined
  const v = validateSubmission(view.state?.values ?? {}, meta, { campaigns: cached?.data.campaigns, audiences: cached?.data.audiences, adsets })
  if (!v.ok) return v.errors
  setImmediate(() => launchVideoAd(v.req, slackUserId).catch((err) => console.error('[video-ad] launch failed', err)))
  return null
}

// ---------- launch ----------

async function downloadSlackFile(fileId: string): Promise<{ bytes: Buffer; filename: string }> {
  const info = await slackCall('files.info', { file: fileId }, true).catch((e) => {
    throw new MetaError(`Kado couldn't read the video from Slack (${(e as Error).message}). The Kado app needs the files:read scope.`, null, false)
  })
  const f = info.file as { url_private_download?: string; url_private?: string; size?: number; name?: string }
  const url = f.url_private_download ?? f.url_private
  if (!url || !/^https:\/\/([a-z0-9-]+\.)*slack(-files)?\.com\//i.test(url)) throw new MetaError("Kado couldn't find the video file in Slack.", null, false)
  if ((f.size ?? 0) > MAX_VIDEO_BYTES) throw new MetaError(`The video is over ${MAX_VIDEO_BYTES / 1024 / 1024}MB. Paste a link to it instead of uploading.`, null, false)
  const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.KADO_SLACK_BOT_TOKEN ?? ''}` } })
  if (!res.ok || /text\/html/i.test(res.headers.get('content-type') ?? '')) throw new MetaError(`Kado couldn't download the video from Slack (${res.status}).`, null, false)
  return { bytes: Buffer.from(await res.arrayBuffer()), filename: f.name ?? 'video.mp4' }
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
  /** What Kado made in Meta for this video before it failed. */
  made: { video: string | null; creative: string | null }
}

/** One message for the whole form: what was made, and what failed with what to fix. */
export function resultText(r: VideoAdRequest, userId: string, outcomes: AdOutcome[], account: string, setupError: unknown | null, made: { campaign: string | null; adset: string | null }): { text: string; ok: boolean } {
  const good = outcomes.filter((o) => o.adId)
  const bad = outcomes.filter((o) => !o.adId)
  const n = outcomes.length
  const single = n === 1
  const head = good.length === n
    ? single ? `:white_check_mark: *Video ad made in Meta: \`${esc(good[0].item.adName)}\`* (by <@${userId}>)` : `:white_check_mark: *${n} video ads made in Meta* (by <@${userId}>)`
    : good.length
      ? `:warning: *${good.length} of ${n} video ads made in Meta* (for <@${userId}>)`
      : single ? `:x: *Couldn't make the video ad \`${esc(outcomes[0].item.adName)}\`* (for <@${userId}>)` : `:x: *Couldn't make the ${n} video ads* (for <@${userId}>)`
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
    ...bad.flatMap((o) => [o.made.video ? `video ${o.made.video}` : '', o.made.creative ? `creative ${o.made.creative}` : ''].filter(Boolean)),
  ]
  if (already.length) lines.push(`Already made in Meta (reuse or delete): ${already.join(', ')}`)
  return { text: lines.join('\n'), ok: good.length === n }
}

/** Upload, build and post. Every video is a row in slack_video_ads (one batch). */
export async function launchVideoAd(r: VideoAdRequest, slackUserId: string): Promise<'live' | 'partial' | 'failed' | 'refused'> {
  // Check again: the form could have been open a while.
  const ch = await clientForChannel(r.channelId)
  const user = ch.ok && ch.clientId === r.clientId ? await kadoUserFor(slackUserId, r.clientId) : { ok: false as const, message: ch.ok ? 'This form belongs to another channel.' : ch.message }
  if (!user.ok) {
    await slackCall('chat.postEphemeral', { channel: r.channelId, user: slackUserId, text: `:no_entry: ${user.message}` }).catch(() => null)
    return 'refused'
  }

  const { videos, ...shared } = r
  const rowIds: (string | undefined)[] = []
  let batchId: string | null = null
  for (const item of videos) {
    const { video, ...copy } = item
    const ins: { rows: { id: string; batch_id: string | null }[] } = await db.query<{ id: string; batch_id: string | null }>(
      `INSERT INTO slack_video_ads (client_id, slack_user_id, kado_user_id, slack_channel_id, ad_name, placement, landing_url, url_tags, requested_status, daily_budget, meta_campaign_id, meta_adset_id, request, batch_id, funnel_stage)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::uuid, gen_random_uuid()), $15) RETURNING id, batch_id`,
      [r.clientId, slackUserId, user.kadoUserId, r.channelId, item.adName, r.placement, item.landingUrl, r.urlTags, r.status, r.placement !== 'existing_adset' && !r.cbo ? r.dailyBudget : null,
        r.campaignId, r.adsetId, JSON.stringify({ ...shared, ...copy, video: video.kind === 'url' ? video : { kind: 'slack', filename: video.filename } }), batchId, r.stage]
    )
    rowIds.push(ins.rows[0]?.id)
    batchId = batchId ?? ins.rows[0]?.batch_id ?? null
  }
  const save = (i: number | 'all', col: string, val: string) =>
    db.query(`UPDATE slack_video_ads SET ${col} = $2 WHERE id = ANY($1::uuid[])`, [i === 'all' ? rowIds.filter(Boolean) : [rowIds[i]], val]).catch((err) => console.error('[video-ad] save failed', err))

  const what = videos.length === 1 ? `\`${esc(videos[0].adName)}\`` : `${videos.length} videos`
  const started = await slackCall('chat.postMessage', {
    channel: r.channelId,
    text: `:hourglass_flowing_sand: Uploading ${what} to Meta for <@${slackUserId}>. This can take a few minutes${videos.length > 1 ? ' per video' : ''}.`,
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

  const outcomes: AdOutcome[] = videos.map((item) => ({ item, adId: null, error: null, made: { video: null, creative: null } }))
  const made = { campaign: null as string | null, adset: null as string | null }
  let account = ''
  let setupError: unknown | null = null
  try {
    const ctx = await videoContext(r.clientId)
    account = ctx.account

    // 1. Every video's upload and creative first: nothing else is made unless at least one works.
    for (let i = 0; i < videos.length; i++) {
      const item = videos[i]
      const o = outcomes[i]
      try {
        const upload = item.video.kind === 'url' ? { fileUrl: item.video.url } : await downloadSlackFile(item.video.fileId)
        const videoId = await retry(() => uploadVideo(ctx, { ...upload, name: item.adName }))
        o.made.video = videoId
        await save(i, 'meta_video_id', videoId)
        await waitForVideo(ctx, videoId)
        const thumbnailUrl = await pickThumbnail(ctx, videoId)
        const creative = await retry(() =>
          metaGraph('POST', `${ctx.account}/adcreatives`, ctx.token, videoCreativeParams(ctx, {
            name: item.adName, videoId, thumbnailUrl, primaryText: item.primaryText, headline: item.headline, description: item.description, cta: r.cta, link: item.landingUrl, urlTags: r.urlTags,
          }))
        )
        o.made.creative = String(creative.id)
        await save(i, 'meta_creative_id', o.made.creative)
      } catch (e) {
        console.error('[video-ad] video failed', item.adName, e)
        o.error = e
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
          const ad = await retry(() => metaGraph('POST', `${ctx.account}/ads`, ctx.token, { name: o.item.adName, adset_id: adsetId, creative: { creative_id: o.made.creative }, status: r.status }))
          o.adId = String(ad.id)
          await db.query(`UPDATE slack_video_ads SET meta_ad_id = $2, status = 'live', finished_at = NOW() WHERE id = $1`, [rowIds[i], o.adId])
        } catch (e) {
          console.error('[video-ad] ad failed', o.item.adName, e)
          o.error = e
        }
      }
    }
  } catch (e) {
    // The account, campaign or ad set step failed: it applies to every video not yet an ad.
    console.error('[video-ad] build failed', e)
    setupError = e
    for (const o of outcomes) if (!o.adId) o.error = o.error ?? e
  }

  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i]
    if (o.adId) continue
    const msg = o.error instanceof Error ? o.error.message : String(o.error ?? 'unknown')
    await db.query(`UPDATE slack_video_ads SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`, [rowIds[i], msg.slice(0, 4000)]).catch(() => null)
  }
  const res = resultText(r, slackUserId, outcomes, account, setupError, made)
  const live = outcomes.filter((o) => o.adId).length
  await finish(res.text, live === outcomes.length ? SLACK_COLORS.win : SLACK_COLORS.urgent)
  return live === outcomes.length ? 'live' : live ? 'partial' : 'failed'
}
