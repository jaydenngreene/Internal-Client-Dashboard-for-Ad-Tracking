import { db } from '../../db'
import { displayNameSql } from '../access'
import { STANDARD_URL_TAGS } from '../creativeTesting/metaBuilder'
import { postColored, slackUrls } from '../slackPost'
import { account, AdStep, adsetsOf, buildBatch, recordBatch } from './flow'
import { adsManagerLink, fixHint, isPurchaserAudience, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MetaAdset } from './meta'
import {
  adsetBlockId, CTAS, FunnelStage, MAX_VIDEOS, ModalMeta, Placement, STAGES, stageNames, validateSubmission, VideoAdRequest, ViewState,
} from './modal'
import { dropUploads, getUpload } from './uploads'

// The Upload ads tab on a client's dashboard page (2026-12-21, Jayden): what
// /kado-ad does in Slack, in the browser, without Slack's limits (drag in
// many files at once, cards side by side). The rules are the Slack form's:
// the dashboard's answers are turned into the form's state and checked by
// the same validateSubmission, so the two never disagree. The launch is the
// same buildBatch; the result is posted in the client's internal #gcg- team
// channel when it has one (never the client- channel), and the page follows
// each ad's progress.

// ---------- the form's data ----------

export interface AdFormData {
  campaigns: { id: string; name: string; status: string; cbo: boolean }[]
  audiences: { id: string; name: string; group: string; purchaser: boolean }[]
  defaults: { video: string; image: string; landingUrl: string | null; urlTags: string; adsetName: string; stages: Record<FunnelStage, { campaignName: string; adsetName: string }> }
  ctas: { value: string; label: string }[]
  stages: { value: FunnelStage; label: string }[]
  limits: { maxAds: number; videoBytes: number; imageBytes: number }
  standardUrlTags: string
  teamChannel: boolean
}

async function teamUrl(clientId: string): Promise<string | null> {
  const { rows } = await db.query<{ config: Record<string, unknown> | null }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'alerts'`,
    [clientId]
  )
  return slackUrls(rows[0]?.config).teamUrl
}

export async function formData(clientId: string): Promise<AdFormData> {
  const a = await account(clientId)
  const d = a.data.defaults
  return {
    campaigns: a.data.campaigns.map((c) => ({ id: c.id, name: c.name, status: c.status, cbo: c.cbo })),
    audiences: a.data.audiences.map((x) => ({ id: x.id, name: x.name, group: x.group, purchaser: isPurchaserAudience(x) })),
    defaults: {
      video: d.adName,
      image: d.adName.replace(/^VID_/, 'IMG_'),
      landingUrl: d.landingUrl,
      urlTags: d.urlTags,
      adsetName: d.adsetName,
      stages: { TOF: stageNames(d, 'TOF'), MOF: stageNames(d, 'MOF'), BOF: stageNames(d, 'BOF') },
    },
    ctas: CTAS.map(([value, label]) => ({ value, label })),
    stages: STAGES.map(([value, label]) => ({ value, label })),
    limits: { maxAds: MAX_VIDEOS, videoBytes: MAX_VIDEO_BYTES, imageBytes: MAX_IMAGE_BYTES },
    standardUrlTags: STANDARD_URL_TAGS,
    teamChannel: !!(await teamUrl(clientId).catch(() => null)),
  }
}

export async function adsetsFor(clientId: string, campaignId: string): Promise<MetaAdset[]> {
  const a = await account(clientId)
  if (!a.data.campaigns.some((c) => c.id === campaignId)) return []
  return adsetsOf(a.ctx, campaignId)
}

// ---------- the launch request ----------

export interface DashboardAd {
  uploadId?: string | null
  url?: string | null
  adName?: string
  primaryText?: string
  headline?: string
  description?: string
  landingUrl?: string
}

export interface DashboardLaunch {
  ads?: DashboardAd[]
  cta?: string
  urlTags?: string
  placement?: Placement
  campaignId?: string | null
  adsetId?: string | null
  stage?: FunnelStage
  campaignName?: string
  adsetName?: string
  dailyBudget?: number | string | null
  cold?: boolean
  retargeting?: boolean
  excludePurchasers?: boolean
  rtAll?: boolean
  exAll?: boolean
  retargetIds?: string[]
  excludeIds?: string[]
  status?: 'ACTIVE' | 'PAUSED'
}

export type AdField = 'file' | 'adName' | 'primaryText' | 'headline' | 'description' | 'landingUrl'
export type SettingField =
  | 'cta' | 'urlTags' | 'placement' | 'campaignId' | 'adsetId' | 'campaignName' | 'adsetName' | 'dailyBudget' | 'audience' | 'rtAll' | 'exAll' | 'retargetIds' | 'excludeIds' | 'form'
export interface LaunchErrors { ads: Record<number, Partial<Record<AdField, string>>>; settings: Partial<Record<SettingField, string>> }

const s = (v: unknown) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v))
const val = (v: unknown) => ({ value: s(v) })
const pick = (v: string | null | undefined) => ({ selected_option: v ? { value: v } : null })
const picks = (vs: string[]) => ({ selected_options: vs.map((value) => ({ value })) })

/**
 * The dashboard's answers as the Slack form's state, so validateSubmission
 * checks them. Uploads must be this client's and still on disk.
 */
export function toViewState(clientId: string, b: DashboardLaunch, adsets: MetaAdset[], hasAudiences: boolean, errors: LaunchErrors): ViewState {
  const ads = b.ads ?? []
  const state: ViewState = {
    media: { v: pick('both') },
    video_count: { v: pick(String(ads.length)) },
  }
  const k = (base: string, i: number) => (i === 0 ? base : `${base}_${i + 1}`)
  ads.forEach((ad, i) => {
    let files: NonNullable<ViewState[string][string]['files']> = []
    if (ad.uploadId) {
      const u = getUpload(s(ad.uploadId), clientId)
      if (!u) (errors.ads[i] ??= {}).file = 'Kado no longer has this file (it restarted, or the upload is over 6 hours old). Remove it and upload it again.'
      else files = [{ id: u.id, name: u.filename, filetype: u.ext, size: u.size, kadoUpload: true }]
    }
    state[k('video_file', i)] = { v: { files } }
    state[k('video_url', i)] = { v: val(ad.uploadId ? '' : ad.url) }
    state[k('ad_name', i)] = { v: val(ad.adName) }
    state[k('primary_text', i)] = { v: val(ad.primaryText) }
    state[k('headline', i)] = { v: val(ad.headline) }
    state[k('description', i)] = { v: val(ad.description) }
    state[k('landing_url', i)] = { v: val(ad.landingUrl) }
  })
  const placement = b.placement ?? 'existing_adset'
  const stage: FunnelStage = b.stage === 'MOF' || b.stage === 'BOF' ? b.stage : 'TOF'
  state.cta = { v: pick(b.cta ?? 'SHOP_NOW') }
  state.url_tags = { v: val(b.urlTags) }
  state.placement = { v: pick(placement) }
  state.status = { v: pick(b.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED') }
  if (placement === 'new_campaign') {
    state.funnel = { v: pick(stage) }
    state[`campaign_name_${stage}`] = { v: val(b.campaignName) }
    state[`adset_name_${stage}`] = { v: val(b.adsetName) }
  } else {
    state.campaign = { v: pick(b.campaignId ?? null) }
    if (placement === 'existing_adset') {
      if (b.campaignId && adsets.length) state[adsetBlockId(b.campaignId)] = { v: pick(b.adsetId ?? null) }
    } else state.adset_name = { v: val(b.adsetName) }
  }
  if (placement !== 'existing_adset') {
    state.daily_budget = { v: val(b.dailyBudget) }
    const aud = [b.cold ? 'cold' : '', b.retargeting ? 'retargeting' : '', b.excludePurchasers ? 'exclude_purchasers' : ''].filter(Boolean)
    state[placement === 'new_campaign' ? `audience_${stage}` : 'audience'] = { v: picks(aud) }
    if (hasAudiences) {
      state.rt_all = { v: picks(b.rtAll ? ['all'] : []) }
      state.ex_all = { v: picks(b.exAll ? ['all'] : []) }
      state.rt_audiences = { v: picks((b.retargetIds ?? []).map(s)) }
      state.exclude_audiences = { v: picks((b.excludeIds ?? []).map(s)) }
    }
  }
  return state
}

const AD_FIELDS: Record<string, AdField> = {
  video_file: 'file', video_url: 'file', ad_name: 'adName', primary_text: 'primaryText', headline: 'headline', description: 'description', landing_url: 'landingUrl',
}

/** Slack's wording, for the page ("below", "/kado-ad"). */
export const forPage = (t: string) =>
  t
    .replace(/, or paste a link to it below\./, ', or paste a link to it.')
    .replace(/Close the form and run \/kado-ad again\./, 'Reload the page and try again.')
    .replace(/run \/kado-ad again/gi, 'try again')
    .replace(/Run \/kado-ad/g, 'Try')

/** The form's block-id errors as the page's fields: per ad, and the shared settings. */
export function mapErrors(blockErrors: Record<string, string>, errors: LaunchErrors): LaunchErrors {
  for (const [block, raw] of Object.entries(blockErrors)) {
    const msg = forPage(raw)
    const m = /^(video_file|video_url|ad_name|primary_text|headline|description|landing_url)(?:_(\d+))?$/.exec(block)
    if (m) {
      const i = m[2] ? Number(m[2]) - 1 : 0
      const f = AD_FIELDS[m[1]]
      const ad = (errors.ads[i] ??= {})
      ad[f] ??= msg
      continue
    }
    const field: SettingField =
      block === 'cta' ? 'cta'
        : block === 'url_tags' ? 'urlTags'
          : block === 'campaign' ? 'campaignId'
            : block.startsWith('campaign_name') ? 'campaignName'
              : block.startsWith('adset_name') ? 'adsetName'
                : block.startsWith('adset_') ? 'adsetId'
                  : block === 'daily_budget' ? 'dailyBudget'
                    : block.startsWith('audience') ? 'audience'
                      : block === 'rt_all' ? 'rtAll'
                        : block === 'ex_all' ? 'exAll'
                          : block === 'rt_audiences' ? 'retargetIds'
                            : block === 'exclude_audiences' ? 'excludeIds'
                              : 'form'
    errors.settings[field] ??= msg
  }
  return errors
}

export type Checked = { ok: true; req: VideoAdRequest } | { ok: false; errors: LaunchErrors }

/** Check the dashboard's answers with the Slack form's rules. */
export async function checkLaunch(clientId: string, b: DashboardLaunch): Promise<Checked> {
  const errors: LaunchErrors = { ads: {}, settings: {} }
  const ads = Array.isArray(b.ads) ? b.ads : []
  if (!ads.length) return { ok: false, errors: { ads: {}, settings: { form: 'Add at least one video or image.' } } }
  if (ads.length > MAX_VIDEOS) return { ok: false, errors: { ads: {}, settings: { form: `Up to ${MAX_VIDEOS} ads at once. Remove ${ads.length - MAX_VIDEOS}.` } } }
  const a = await account(clientId)
  const placement: Placement = b.placement === 'new_adset' || b.placement === 'new_campaign' ? b.placement : 'existing_adset'
  const campaignId = placement === 'new_campaign' ? null : b.campaignId ? s(b.campaignId) : null
  if (campaignId && !a.data.campaigns.some((c) => c.id === campaignId)) errors.settings.campaignId = 'That campaign is not in this ad account (or it is no longer active or paused). Pick it again.'
  const adsets = placement === 'existing_adset' && campaignId && !errors.settings.campaignId ? await adsetsOf(a.ctx, campaignId) : []
  if (placement === 'existing_adset' && b.adsetId && adsets.length && !adsets.some((x) => x.id === b.adsetId)) errors.settings.adsetId = 'That ad set is not in this campaign. Pick it again.'
  const state = toViewState(clientId, { ...b, ads, placement, campaignId }, adsets, a.data.audiences.length > 0, errors)
  const campaign = a.data.campaigns.find((c) => c.id === campaignId)
  const meta: ModalMeta = { clientId, channelId: '', placement, campaignId, cbo: campaign?.cbo ?? false, count: ads.length, media: 'both' }
  const v = validateSubmission(state, meta, { campaigns: a.data.campaigns, audiences: a.data.audiences, adsets })
  if (!v.ok) mapErrors(v.errors, errors)
  if (Object.keys(errors.ads).length || Object.keys(errors.settings).length || !v.ok) {
    if (!v.ok && !Object.keys(errors.ads).length && !Object.keys(errors.settings).length) errors.settings.form = 'Something in the form is not right. Check every field.'
    return { ok: false, errors }
  }
  return { ok: true, req: v.req }
}

// ---------- progress ----------

interface Progress { at: number; steps: AdStep[]; errors: (string | null)[]; hints: (string | null)[]; done: boolean; posted: boolean | null }
const progress = new Map<string, Progress>()
const PROGRESS_MS = 24 * 60 * 60 * 1000

/** Tests only. */
export function clearProgress() {
  progress.clear()
}

/** Who launched it, as a name for the team channel. */
async function nameOf(userId: string): Promise<string> {
  const { rows } = await db.query<{ name: string }>(`SELECT ${displayNameSql('u')} AS name FROM users u WHERE u.id = $1`, [userId]).catch(() => ({ rows: [] as { name: string }[] }))
  return rows[0]?.name || 'someone'
}

/**
 * Record the batch now (so the page has its id), then build it in the
 * background. The result goes to the client's #gcg- team channel if it has one.
 */
export async function launchFromDashboard(r: VideoAdRequest, kadoUserId: string): Promise<{ batchId: string; done: Promise<unknown> }> {
  const now = Date.now()
  for (const [k, v] of progress) if (now - v.at > PROGRESS_MS) progress.delete(k)
  const batch = await recordBatch(r, { kadoUserId, slackUserId: null, channelId: null, source: 'dashboard' })
  if (!batch.batchId) throw new Error('Kado could not save the launch.')
  const p: Progress = { at: now, steps: r.videos.map(() => 'waiting'), errors: r.videos.map(() => null), hints: r.videos.map(() => null), done: false, posted: null }
  progress.set(batch.batchId, p)

  const done = (async () => {
    const [url, name] = await Promise.all([teamUrl(r.clientId).catch(() => null), nameOf(kadoUserId)])
    // Files of ads that went live are removed; a failed ad's file stays (until it expires) so it can be tried again.
    let live: string[] = []
    try {
      const out = await buildBatch(r, batch, {
        by: `${name}, from the Kado dashboard`,
        step: (i, st, detail) => {
          p.steps[i] = st
          if (detail?.error) {
            p.errors[i] = detail.error instanceof Error ? detail.error.message : String(detail.error)
            p.hints[i] = forPage(fixHint(detail.error))
          }
        },
        finish: async (text, color) => {
          if (!url) return
          const [title, ...body] = text.split('\n')
          p.posted = await postColored(url, { color, title, body: body.join('\n') || ' ' }).then(() => true).catch((err) => {
            console.error('[video-ad] dashboard result post failed', err)
            return false
          })
        },
      })
      live = out.outcomes.flatMap((o) => (o.adId && o.item.video.kind === 'upload' ? [o.item.video.uploadId] : []))
    } catch (e) {
      console.error('[video-ad] dashboard launch failed', e)
    } finally {
      p.done = true
      await dropUploads(live)
    }
  })()
  return { batchId: batch.batchId, done }
}

// ---------- status ----------

export interface BatchAd {
  id: string
  adName: string
  landingUrl: string | null
  step: AdStep
  status: 'building' | 'live' | 'failed'
  error: string | null
  hint: string | null
  metaAdId: string | null
  adsManagerUrl: string | null
}

export interface BatchStatus {
  batchId: string
  createdAt: string
  done: boolean
  placement: string
  requestedStatus: string
  campaignId: string | null
  adsetId: string | null
  campaignUrl: string | null
  postedToTeamChannel: boolean | null
  ads: BatchAd[]
}

type Row = {
  id: string; ad_name: string; landing_url: string | null; status: 'building' | 'live' | 'failed'; error: string | null; meta_ad_id: string | null; meta_video_id: string | null; meta_creative_id: string | null
  meta_campaign_id: string | null; meta_adset_id: string | null; placement: string; requested_status: string; created_at: Date
}

/** Where a row has got, from what Kado saved (after a restart, when the step in memory is gone). */
function stepOf(r: Row): AdStep {
  if (r.status === 'live') return 'live'
  if (r.status === 'failed') return 'failed'
  if (r.meta_creative_id) return 'ready'
  if (r.meta_video_id) return 'processing'
  return 'waiting'
}

export async function batchStatus(clientId: string, batchId: string): Promise<BatchStatus | null> {
  const { rows } = await db.query<Row>(
    `SELECT id, ad_name, landing_url, status, error, meta_ad_id, meta_video_id, meta_creative_id, meta_campaign_id, meta_adset_id, placement, requested_status, created_at
     FROM slack_video_ads WHERE client_id = $1 AND batch_id = $2 ORDER BY created_at, id`,
    [clientId, batchId]
  )
  if (!rows.length) return null
  const { rows: fb } = await db.query<{ account: string | null }>(
    `SELECT config->>'ad_account_id' AS account FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const act = fb[0]?.account ? (fb[0].account.startsWith('act_') ? fb[0].account : `act_${fb[0].account}`) : null
  const p = progress.get(batchId)
  const ads: BatchAd[] = rows.map((r, i) => {
    const mem = p?.steps[i]
    const step: AdStep = r.status !== 'building' ? (r.status === 'live' ? 'live' : 'failed') : mem ?? stepOf(r)
    const error = r.error ?? p?.errors[i] ?? null
    return {
      id: r.id, adName: r.ad_name, landingUrl: r.landing_url, step, status: r.status,
      error: error ? forPage(error) : null, hint: step === 'failed' ? p?.hints[i] ?? null : null,
      metaAdId: r.meta_ad_id, adsManagerUrl: act && r.meta_ad_id ? adsManagerLink(act, r.meta_ad_id) : null,
    }
  })
  const done = p ? p.done : rows.every((r) => r.status !== 'building')
  return {
    batchId, createdAt: new Date(rows[0].created_at).toISOString(), done,
    placement: rows[0].placement, requestedStatus: rows[0].requested_status,
    campaignId: rows[0].meta_campaign_id, adsetId: rows[0].meta_adset_id,
    campaignUrl: act ? adsManagerLink(act, null) : null,
    postedToTeamChannel: p?.posted ?? null,
    ads,
  }
}
