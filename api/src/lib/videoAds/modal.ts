import { checkUrlTags, cleanLandingUrl, STANDARD_URL_TAGS } from '../creativeTesting/metaBuilder'
import { namePart } from '../creativeTesting/naming'
import { isPurchaserAudience, MetaAdset, MetaAudience, MetaCampaign } from './meta'

// The Slack form for video ads (2026-12-11; several videos and new campaigns
// 2026-12-16). One modal; picking how many videos, "where it goes", the
// campaign or the funnel stage rebuilds it with views.update (Slack keeps what
// was typed when block and action ids stay the same). Anything missing or
// wrong comes back as Slack field errors (response_action: errors), so there's
// no back and forth in chat.
// 2026-12-21 (Jayden): up to 12 ads, and images too (Videos, Images, or Both,
// where each ad can be either). Slack allows 100 blocks a page, so more than
// 6 ads split over two pages: ads 1 to 6, then Next (views.push) with ads 7
// to 12 and the settings. Page 1's ads wait in Kado's memory (flow.ts).

export const VIDEO_VIEW = 'kado_video_ad' // modal callback_id
export const VAD_OPEN = 'kado_vad_open' // button under "@Kado new ad"
export const VAD_PLACEMENT = 'kado_vad_placement'
export const VAD_CAMPAIGN = 'kado_vad_campaign'
export const VAD_COUNT = 'kado_vad_count'
export const VAD_STAGE = 'kado_vad_stage'
export const VAD_MEDIA = 'kado_vad_media'
export const isVideoAdAction = (id: string | undefined) => !!id && id.startsWith('kado_vad_')

export type Placement = 'existing_adset' | 'new_adset' | 'new_campaign'
export type FunnelStage = 'TOF' | 'MOF' | 'BOF'
export const STAGES: [FunnelStage, string][] = [
  ['TOF', 'Top of funnel (cold)'],
  ['MOF', 'Middle of funnel (warm retargeting)'],
  ['BOF', 'Bottom of funnel (hot retargeting)'],
]

/** Most ads in one form (2026-12-21: 12). Past PAGE_SIZE the form has two pages (Slack allows 100 blocks a page). */
export const MAX_VIDEOS = 12
export const PAGE_SIZE = 6

/** What the form takes: videos, images, or both (each ad is either). */
export type MediaChoice = 'video' | 'image' | 'both'
export type Media = 'video' | 'image'
export const MEDIA: [MediaChoice, string][] = [
  ['video', 'Videos'],
  ['image', 'Images'],
  ['both', 'Both (each ad can be a video or an image)'],
]
const isMedia = (m: unknown): m is MediaChoice => m === 'video' || m === 'image' || m === 'both'
export const mediaOf = (m: Pick<ModalMeta, 'media'>): MediaChoice => (isMedia(m.media) ? m.media : 'video')

/** Kept in the modal's private_metadata (max 3,000 characters). */
export interface ModalMeta {
  clientId: string
  channelId: string
  placement: Placement
  campaignId: string | null
  cbo: boolean
  count?: number
  stage?: FunnelStage
  media?: MediaChoice
  /** 2 = the second page (ads 7 to 12 and the settings). */
  page?: 2
  /** Where page 1's ads wait (flow.ts). */
  stash?: string
}

export interface ModalData {
  campaigns: MetaCampaign[]
  adsets: MetaAdset[] // of the picked campaign
  audiences: MetaAudience[]
  defaults: { adName: string; adsetName: string; landingUrl: string | null; urlTags: string; brand?: string; date?: string }
}

export const CTAS: [string, string][] = [
  ['SHOP_NOW', 'Shop now'],
  ['LEARN_MORE', 'Learn more'],
  ['SIGN_UP', 'Sign up'],
  ['BOOK_NOW', 'Book now'],
  ['GET_OFFER', 'Get offer'],
  ['ORDER_NOW', 'Order now'],
  ['BUY_NOW', 'Buy now'],
  ['APPLY_NOW', 'Apply now'],
  ['GET_QUOTE', 'Get quote'],
  ['CONTACT_US', 'Contact us'],
  ['SUBSCRIBE', 'Subscribe'],
  ['DOWNLOAD', 'Download'],
]

const GROUP_LABEL: Record<MetaAudience['group'], string> = {
  website: 'Website visitors',
  engagers: 'Engagers',
  video: 'Video viewers',
  customers: 'Customers',
  other: 'Other',
}

const VIDEO_TYPES = ['mp4', 'mov']
const IMAGE_TYPES = ['jpg', 'jpeg', 'png']
const typesFor = (m: MediaChoice) => (m === 'video' ? VIDEO_TYPES : m === 'image' ? IMAGE_TYPES : [...VIDEO_TYPES, ...IMAGE_TYPES])
export const mediaOfType = (ext: string): Media | null => (VIDEO_TYPES.includes(ext) ? 'video' : IMAGE_TYPES.includes(ext) ? 'image' : null)

const WORDS: Record<MediaChoice, { one: string; many: string; title: string; file: string; link: string; prefix: string }> = {
  video: { one: 'Video', many: 'videos', title: 'New video ads', file: 'Video file (MP4 or MOV)', link: 'Or a link to the video', prefix: 'VID_' },
  image: { one: 'Image', many: 'images', title: 'New image ads', file: 'Image file (JPG or PNG)', link: 'Or a link to the image', prefix: 'IMG_' },
  both: { one: 'Ad', many: 'ads', title: 'New ads', file: 'Video or image file (MP4, MOV, JPG or PNG)', link: 'Or a link to the video or image', prefix: 'AD_' },
}

/** Slack's limit on options in one option group. */
export const PICKER_MAX = 100

const txt = (t: string) => ({ type: 'plain_text', text: t.length > 75 ? `${t.slice(0, 74)}…` : t, emoji: true })
const opt = (value: string, label: string) => ({ text: txt(label), value })
const input = (block_id: string, label: string, element: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'input', block_id, label: { type: 'plain_text', text: label }, element, ...extra,
})
const note = (t: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text: t }] })
const textInput = (initial?: string | null, extra: Record<string, unknown> = {}) => ({
  type: 'plain_text_input', action_id: 'v', ...(initial ? { initial_value: initial } : {}), ...extra,
})

/** Today in ET as 2026_12_11. */
export function todayToken(now = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).replace(/-/g, '_')
}

export function defaultNames(brand: string, now = new Date()) {
  const b = namePart(brand) || 'Brand'
  return { adName: `VID_${b}_${todayToken(now)}`, adsetName: `VID_${b}_${todayToken(now)}_Adset`, brand: b, date: todayToken(now) }
}

/** New campaign names: OKO_TOF_VID_2026_12_17 and OKO_TOF_VID_2026_12_17_Adset. */
export function stageNames(defaults: ModalData['defaults'], stage: FunnelStage) {
  const b = defaults.brand ?? defaults.adName.replace(/^VID_/, '').replace(/_\d{4}_\d{2}_\d{2}$/, '')
  const d = defaults.date ?? (defaults.adName.match(/\d{4}_\d{2}_\d{2}$/)?.[0] ?? todayToken())
  return { campaignName: `${b}_${stage}_VID_${d}`, adsetName: `${b}_${stage}_VID_${d}_Adset` }
}

/** Video n's block ids: the first video keeps the plain ids (video_file), the rest are numbered (video_file_2). */
export const vid = (base: string, i: number) => (i === 0 ? base : `${base}_${i + 1}`)

/** The adset picker's block id carries the campaign, so changing campaign clears it. */
export const adsetBlockId = (campaignId: string) => `adset_${campaignId}`

function campaignLabel(c: MetaCampaign): string {
  const tags = [c.status === 'PAUSED' ? 'paused' : '', c.cbo ? 'CBO' : ''].filter(Boolean)
  return tags.length ? `${c.name} (${tags.join(', ')})` : c.name
}

export const countOf = (m: Pick<ModalMeta, 'count'>) => Math.min(MAX_VIDEOS, Math.max(1, Math.round(Number(m.count) || 1)))

export function loadingView(meta: Pick<ModalMeta, 'clientId' | 'channelId'>, text = 'Loading campaigns and audiences from Meta...') {
  return {
    type: 'modal', callback_id: VIDEO_VIEW, title: txt('New video ads'), close: txt('Close'),
    private_metadata: JSON.stringify({ ...meta, placement: 'existing_adset', campaignId: null, cbo: false, count: 1 }),
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `:hourglass_flowing_sand: ${text}` } }],
  }
}

export function messageView(text: string) {
  return { type: 'modal', title: txt('New video ads'), close: txt('Close'), blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] }
}

function videoBlocks(i: number, count: number, data: ModalData, media: MediaChoice): Record<string, unknown>[] {
  const w = WORDS[media]
  const base = data.defaults.adName.replace(/^VID_/, w.prefix)
  const adName = count === 1 ? base : `${base}_${i + 1}`
  return [
    ...(count > 1 ? [{ type: 'header', text: txt(`${w.one} ${i + 1} of ${count}`) }] : []),
    input(vid('video_file', i), w.file, { type: 'file_input', action_id: 'v', filetypes: typesFor(media), max_files: 1 }, { optional: true }),
    input(vid('video_url', i), w.link, textInput(null, { placeholder: txt('https://...') }), { optional: true }),
    input(vid('ad_name', i), 'Ad name', textInput(adName, { max_length: 200 })),
    input(vid('primary_text', i), 'Primary text', textInput(null, { multiline: true, max_length: 2000 })),
    input(vid('headline', i), 'Headline', textInput(null, { max_length: 255 })),
    input(vid('description', i), 'Description', textInput(null, { max_length: 255 }), { optional: true }),
    input(vid('landing_url', i), 'Landing page URL', textInput(data.defaults.landingUrl, { placeholder: txt('https://...') })),
    { type: 'divider' },
  ]
}

function audienceBlocks(data: ModalData, stage: FunnelStage | null): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = []
  const coldOpt = { ...opt('cold', 'Cold (broad)'), description: txt('Advantage+ audience. Retargeting audiences ticked too become suggestions.') }
  const rtOpt = { ...opt('retargeting', 'Retargeting'), description: txt('Only the audiences picked below (unless Cold is ticked too).') }
  const exOpt = opt('exclude_purchasers', 'Exclude purchasers')
  // TOF starts on Cold, MOF and BOF on Retargeting; the stage is in the block id
  // so changing it resets the ticks (2026-12-16).
  const initial = stage === 'MOF' ? [rtOpt, exOpt] : stage === 'BOF' ? [rtOpt] : [coldOpt]
  blocks.push(input(stage ? `audience_${stage}` : 'audience', 'Audience', { type: 'checkboxes', action_id: 'v', options: [coldOpt, rtOpt, exOpt], initial_options: initial }))
  if (!data.audiences.length) {
    blocks.push(note('No custom audiences in this ad account, so Retargeting and Exclude purchasers are not available.'))
    return blocks
  }
  // Slack lists at most 100 options per group. Anything past that is left
  // out of the pickers (and we say how many), but the "all" boxes still
  // use every audience (2026-12-11).
  const byGroup = (Object.keys(GROUP_LABEL) as MetaAudience['group'][]).map((g) => {
    const all = data.audiences.filter((a) => a.group === g)
    return { g, all, shown: all.slice(0, PICKER_MAX) }
  })
  const groups = byGroup.filter((x) => x.shown.length).map((x) => ({ label: txt(GROUP_LABEL[x.g]), options: x.shown.map((a) => opt(a.id, a.name)) }))
  const shownIds = new Set(byGroup.flatMap((x) => x.shown.map((a) => a.id)))
  const cut = byGroup.filter((x) => x.all.length > PICKER_MAX)
  const leftOut = cut.reduce((n, x) => n + x.all.length - PICKER_MAX, 0)
  const buyers = data.audiences.filter(isPurchaserAudience)

  blocks.push(
    input('rt_all', 'All retargeting audiences', {
      type: 'checkboxes', action_id: 'v',
      options: [{ ...opt('all', `Use all retargeting audiences (${data.audiences.length})`), description: txt('Every custom audience in the account, including any not listed below.') }],
    }, { optional: true })
  )
  blocks.push(input('rt_audiences', 'Retargeting audiences', { type: 'multi_static_select', action_id: 'v', placeholder: txt('Or pick any number by hand'), option_groups: groups }, { optional: true }))
  if (leftOut) {
    const detail = cut.map((x) => `${GROUP_LABEL[x.g]}: ${x.all.length - PICKER_MAX} of ${x.all.length}`).join('; ')
    blocks.push(note(`:warning: Slack lists up to ${PICKER_MAX} audiences per group, so ${leftOut} ${leftOut === 1 ? 'audience is' : 'audiences are'} left out of these lists (${detail}). "Use all" still uses every one.`))
  }
  if (buyers.length) {
    blocks.push(
      input('ex_all', 'All purchaser audiences', {
        type: 'checkboxes', action_id: 'v',
        options: [{ ...opt('all', `Exclude all purchaser audiences (${buyers.length})`), description: txt('Every audience named for purchasers, buyers or customers.') }],
      }, { optional: true })
    )
  }
  const shownBuyers = buyers.filter((a) => shownIds.has(a.id))
  blocks.push(
    input(
      'exclude_audiences',
      'Purchaser audiences to exclude',
      {
        type: 'multi_static_select', action_id: 'v', placeholder: txt('Or pick any number by hand'), option_groups: groups,
        ...(shownBuyers.length ? { initial_options: shownBuyers.map((a) => opt(a.id, a.name)) } : {}),
      },
      { optional: true }
    )
  )
  return blocks
}

const PLACEMENTS: [Placement, string][] = [
  ['existing_adset', 'Add to an existing ad set'],
  ['new_adset', 'New ad set in an existing campaign'],
  ['new_campaign', 'New campaign (and its ad set)'],
]

export function buildVideoModal(meta: ModalMeta, data: ModalData) {
  const count = countOf(meta)
  const stage: FunnelStage = meta.stage ?? 'TOF'
  const media = mediaOf(meta)
  const w = WORDS[media]
  const twoPages = count > PAGE_SIZE
  const page = twoPages && meta.page === 2 ? 2 : 1
  const countOpt = (n: number) => opt(String(n), n === 1 ? `1 ${w.one.toLowerCase()}` : `${n} ${w.many}`)
  const mediaOpt = (m: MediaChoice) => opt(m, MEDIA.find(([v]) => v === m)![1])
  const blocks: Record<string, unknown>[] = []
  if (page === 1) {
    blocks.push(
      input('media', 'What are you uploading?', {
        type: 'static_select', action_id: VAD_MEDIA, options: MEDIA.map(([v]) => mediaOpt(v)), initial_option: mediaOpt(media),
      }, { dispatch_action: true }),
      input('video_count', `How many ${w.many}?`, {
        type: 'static_select', action_id: VAD_COUNT,
        options: Array.from({ length: MAX_VIDEOS }, (_, i) => countOpt(i + 1)),
        initial_option: countOpt(count),
      }, { dispatch_action: true, hint: txt(`Up to ${MAX_VIDEOS} at once, each with its own copy and landing page. Over ${PAGE_SIZE} goes on two pages.`) }),
      note(`For each ${w.one.toLowerCase()}, upload it *or* paste a link. Kado uploads them to Meta and makes the ads, all in the same ad set.`),
      { type: 'divider' },
    )
  } else {
    blocks.push(note(`Page 2 of 2: ${w.many} ${PAGE_SIZE + 1} to ${count}, then where they go. ${w.one === 'Ad' ? 'Ads' : `${w.one}s`} 1 to ${PAGE_SIZE} are saved: use the back arrow to change them.`), { type: 'divider' })
  }
  const first = page === 2 ? PAGE_SIZE : 0
  const last = twoPages && page === 1 ? PAGE_SIZE : count
  for (let i = first; i < last; i++) blocks.push(...videoBlocks(i, count, data, media))

  // Page 1 of 2 stops here: Next pushes page 2 (flow.ts).
  if (twoPages && page === 1) {
    return {
      type: 'modal', callback_id: VIDEO_VIEW, title: txt(`${w.title} (1 of 2)`), submit: txt('Next'), close: txt('Cancel'),
      private_metadata: JSON.stringify({ ...meta, count, media, page: undefined, stash: undefined }), blocks,
    }
  }

  blocks.push(
    input('cta', `Button (all ${w.many})`, { type: 'static_select', action_id: 'v', options: CTAS.map(([v, l]) => opt(v, l)), initial_option: opt(CTAS[0][0], CTAS[0][1]) }),
    input('url_tags', `URL tags (all ${w.many})`, textInput(data.defaults.urlTags), { hint: txt("Kado's standard tags, so purchases are credited to each ad.") }),
    { type: 'divider' },
    input(
      'placement',
      'Where they go',
      {
        type: 'radio_buttons', action_id: VAD_PLACEMENT,
        options: PLACEMENTS.map(([v, l]) => opt(v, l)),
        initial_option: opt(meta.placement, PLACEMENTS.find(([v]) => v === meta.placement)?.[1] ?? PLACEMENTS[0][1]),
      },
      { dispatch_action: true }
    )
  )

  if (meta.placement === 'new_campaign') {
    const names = stageNames(data.defaults, stage)
    blocks.push(
      input('funnel', 'Funnel stage', {
        type: 'static_select', action_id: VAD_STAGE,
        options: STAGES.map(([v, l]) => opt(v, l)),
        initial_option: opt(stage, STAGES.find(([v]) => v === stage)![1]),
      }, { dispatch_action: true }),
      input(`campaign_name_${stage}`, 'New campaign name', textInput(names.campaignName, { max_length: 200 })),
      note(':information_source: Kado makes it like its test campaigns: Sales (or Leads) objective, the budget on the ad set.'),
      input(`adset_name_${stage}`, 'New ad set name', textInput(names.adsetName, { max_length: 200 })),
      input('daily_budget', 'Daily budget ($)', { type: 'number_input', action_id: 'v', is_decimal_allowed: true, min_value: '1', placeholder: txt('50') }),
      ...audienceBlocks(data, stage)
    )
  } else if (!data.campaigns.length) {
    blocks.push(note(':warning: This ad account has no active or paused campaigns. Pick "New campaign" instead.'))
  } else {
    const picked = data.campaigns.find((c) => c.id === meta.campaignId)
    blocks.push(
      input(
        'campaign',
        'Campaign',
        {
          type: 'static_select', action_id: VAD_CAMPAIGN, placeholder: txt('Pick a campaign'),
          options: data.campaigns.slice(0, 100).map((c) => opt(c.id, campaignLabel(c))),
          ...(picked ? { initial_option: opt(picked.id, campaignLabel(picked)) } : {}),
        },
        { dispatch_action: true }
      )
    )
    if (meta.placement === 'existing_adset') {
      if (!meta.campaignId) blocks.push(note('Pick a campaign to see its ad sets.'))
      else if (!data.adsets.length) blocks.push(note(':warning: That campaign has no active or paused ad sets. Pick "New ad set" instead.'))
      else blocks.push(input(adsetBlockId(meta.campaignId), 'Ad set', { type: 'static_select', action_id: 'v', placeholder: txt('Pick an ad set'), options: data.adsets.slice(0, 100).map((a) => opt(a.id, a.status === 'PAUSED' ? `${a.name} (paused)` : a.name)) }))
    } else {
      blocks.push(input('adset_name', 'New ad set name', textInput(data.defaults.adsetName, { max_length: 200 })))
      if (meta.cbo) blocks.push(note(':information_source: This campaign uses a campaign budget (CBO), so the budget is set at the campaign level.'))
      else blocks.push(input('daily_budget', 'Daily budget ($)', { type: 'number_input', action_id: 'v', is_decimal_allowed: true, min_value: '1', placeholder: txt('50') }))
      blocks.push(...audienceBlocks(data, null))
    }
  }

  blocks.push({ type: 'divider' })
  blocks.push(
    input('status', 'Status', {
      type: 'radio_buttons', action_id: 'v',
      options: [opt('PAUSED', 'Create paused (turn on in Ads Manager)'), opt('ACTIVE', 'Launch now')],
      initial_option: opt('PAUSED', 'Create paused (turn on in Ads Manager)'),
    })
  )

  return {
    type: 'modal', callback_id: VIDEO_VIEW, title: txt(page === 2 ? `${w.title} (2 of 2)` : w.title), submit: txt(count === 1 ? 'Make the ad' : `Make the ${count} ads`),
    close: txt(page === 2 ? 'Back' : 'Cancel'),
    private_metadata: JSON.stringify({ ...meta, count, media, ...(meta.placement === 'new_campaign' ? { stage } : {}) }), blocks,
  }
}

// ---------- reading the submitted form ----------

type StateValue = {
  value?: string | null
  selected_option?: { value?: string } | null
  selected_options?: { value?: string }[] | null
  /** kadoUpload: a file uploaded on the dashboard's Upload ads tab (id = its upload id), not a Slack file. */
  files?: { id?: string; name?: string; filetype?: string; size?: number; kadoUpload?: boolean }[] | null
}
export type ViewState = Record<string, Record<string, StateValue>>

export type VideoSource =
  | { kind: 'slack'; fileId: string; filename: string }
  | { kind: 'url'; url: string }
  /** A file uploaded on the dashboard (2026-12-21), kept on Kado's disk until the launch (uploads.ts). */
  | { kind: 'upload'; uploadId: string; filename: string }

/** One ad (a video or an image, 2026-12-21) and its own copy. */
export interface VideoItem {
  media: Media
  video: VideoSource
  adName: string
  primaryText: string
  headline: string
  description: string
  landingUrl: string
}

export interface VideoAdRequest {
  clientId: string
  channelId: string
  videos: VideoItem[]
  cta: string
  urlTags: string
  placement: Placement
  /** null for a new campaign: Kado makes it. */
  campaignId: string | null
  campaignName: string
  stage: FunnelStage | null
  adsetId: string | null
  adsetName: string
  adsetPaused: boolean
  cbo: boolean
  dailyBudget: number | null
  cold: boolean
  retargetIds: string[]
  excludeIds: string[]
  rtAll: boolean // "Use all retargeting audiences" ticked
  exAll: boolean // "Exclude all purchaser audiences" ticked
  audienceNames: Record<string, string>
  status: 'ACTIVE' | 'PAUSED'
}

export const parseMeta = (raw: string | undefined): ModalMeta | null => {
  try {
    const m = JSON.parse(raw ?? '')
    return m && typeof m.clientId === 'string' && typeof m.channelId === 'string' ? m : null
  } catch {
    return null
  }
}

/** The first value in a block whatever its action id. */
function field(state: ViewState, block: string): StateValue | undefined {
  const b = state[block]
  return b ? Object.values(b)[0] : undefined
}
/** The block whose id is `prefix` or starts with `prefix_` (stage-keyed blocks). */
function keyed(state: ViewState, prefix: string): string | null {
  if (state[prefix]) return prefix
  return Object.keys(state).find((k) => k.startsWith(`${prefix}_`)) ?? null
}
const str = (state: ViewState, block: string) => (field(state, block)?.value ?? '').trim()
const one = (state: ViewState, block: string) => field(state, block)?.selected_option?.value ?? null
const many = (state: ViewState, block: string) => (field(state, block)?.selected_options ?? []).map((o) => o.value ?? '').filter(Boolean)

const isPlacement = (p: string | null): p is Placement => p === 'existing_adset' || p === 'new_adset' || p === 'new_campaign'
const isStage = (s: string | null): s is FunnelStage => s === 'TOF' || s === 'MOF' || s === 'BOF'

/** What the form shows now: where they go, the campaign, how many videos, the funnel stage. */
export function currentChoice(state: ViewState, meta: ModalMeta): { placement: Placement; campaignId: string | null; count: number; stage: FunnelStage; media: MediaChoice } {
  const p = one(state, 'placement')
  const n = Number(one(state, 'video_count'))
  const s = one(state, 'funnel')
  const m = one(state, 'media')
  return {
    placement: isPlacement(p) ? p : meta.placement,
    campaignId: one(state, 'campaign') ?? meta.campaignId,
    count: countOf({ count: Number.isFinite(n) && n > 0 ? n : meta.count }),
    stage: isStage(s) ? s : meta.stage ?? 'TOF',
    media: isMedia(m) ? m : mediaOf(meta),
  }
}

function validLink(s: string): boolean {
  try {
    const u = new URL(s)
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.')
  } catch {
    return false
  }
}

export type Validation = { ok: true; req: VideoAdRequest } | { ok: false; errors: Record<string, string> }

const WRONG_TYPE: Record<MediaChoice, string> = {
  video: 'The video must be an MP4 or MOV file.',
  image: 'The image must be a JPG or PNG file.',
  both: 'Upload an MP4, MOV, JPG or PNG file.',
}

/** A link's type from its file extension (".../ad.mp4?x=1" is a video). */
export function linkMedia(url: string): Media | null {
  try {
    const ext = new URL(url).pathname.split('.').pop()?.toLowerCase() ?? ''
    return mediaOfType(ext)
  } catch {
    return null
  }
}

function readVideo(state: ViewState, i: number, errors: Record<string, string>, choice: MediaChoice = 'video'): VideoItem | null {
  const k = (b: string) => vid(b, i)
  const noun = choice === 'both' ? 'video or image' : choice
  const files = field(state, k('video_file'))?.files ?? []
  const videoUrl = str(state, k('video_url'))
  let video: VideoSource | null = null
  let media: Media | null = choice === 'both' ? null : choice
  if (files.length && videoUrl) errors[k('video_url')] = 'Upload a file or paste a link, not both.'
  else if (files.length) {
    const f = files[0]
    const type = (f.filetype ?? f.name?.split('.').pop() ?? '').toLowerCase()
    const kind = mediaOfType(type)
    if (!kind || !typesFor(choice).includes(type)) errors[k('video_file')] = WRONG_TYPE[choice]
    else if (!f.id) errors[k('video_file')] = `Upload the ${kind} again.`
    else {
      media = kind
      const filename = f.name ?? `${kind}.${type}`
      video = f.kadoUpload ? { kind: 'upload', uploadId: f.id, filename } : { kind: 'slack', fileId: f.id, filename }
    }
  } else if (videoUrl) {
    if (!/^https:\/\//i.test(videoUrl) || !validLink(videoUrl)) errors[k('video_url')] = 'Paste a full link that starts with https://'
    else if (choice === 'both' && !(media = linkMedia(videoUrl))) {
      errors[k('video_url')] = "Kado can't tell if this link is a video or an image. Use a link that ends in .mp4, .mov, .jpg or .png, or upload the file."
    } else video = { kind: 'url', url: videoUrl }
  } else errors[k('video_file')] = `Upload the ${noun}, or paste a link to it below.`

  const adName = str(state, k('ad_name'))
  if (!adName) errors[k('ad_name')] = 'Give the ad a name.'
  const primaryText = str(state, k('primary_text'))
  if (!primaryText) errors[k('primary_text')] = 'Add the primary text.'
  const headline = str(state, k('headline'))
  if (!headline) errors[k('headline')] = 'Add a headline.'
  let landingUrl = str(state, k('landing_url'))
  if (!validLink(landingUrl)) errors[k('landing_url')] = 'Add the full landing page URL, starting with https://'
  else landingUrl = cleanLandingUrl(landingUrl)
  if (!video || !media || !adName || !primaryText || !headline || errors[k('landing_url')]) return null
  return { media, video, adName, primaryText, headline, description: str(state, k('description')), landingUrl }
}

/**
 * Check the submitted form. `known` is what Kado loaded from Meta for this
 * form (campaign CBO, names); when it's missing, the metadata's CBO flag is used.
 */
/** Page 1 of 2 (ads 1 to 6): checked on Next, so mistakes show where they are. */
export function validateFirstPage(state: ViewState, meta: ModalMeta): { ok: true; items: VideoItem[]; count: number; media: MediaChoice } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  const { count, media } = currentChoice(state, meta)
  const items: VideoItem[] = []
  for (let i = 0; i < Math.min(count, PAGE_SIZE); i++) {
    const v = readVideo(state, i, errors, media)
    if (v) items.push(v)
  }
  const names = items.map((v) => v.adName.toLowerCase())
  names.forEach((n, i) => {
    if (names.indexOf(n) !== i) errors[vid('ad_name', i)] = 'Each ad needs its own name.'
  })
  if (Object.keys(errors).length || items.length !== Math.min(count, PAGE_SIZE)) return { ok: false, errors }
  return { ok: true, items, count, media }
}

export function validateSubmission(state: ViewState, meta: ModalMeta, known: Partial<ModalData> = {}, earlier: VideoItem[] = []): Validation {
  const errors: Record<string, string> = {}
  const { placement, campaignId: pickedCampaign, count, stage, media } = currentChoice(state, meta)

  // Page 2 of 2 reads ads 7 to 12; ads 1 to 6 come from page 1 (`earlier`).
  const first = meta.page === 2 ? earlier.length : 0
  const videos: VideoItem[] = [...earlier]
  for (let i = first; i < count; i++) {
    const v = readVideo(state, i, errors, media)
    if (v) videos.push(v)
  }
  const names = videos.map((v) => v.adName.toLowerCase())
  names.forEach((n, i) => {
    if (names.indexOf(n) !== i) errors[vid('ad_name', i)] = 'Each ad needs its own name.'
  })

  const cta = one(state, 'cta') ?? 'SHOP_NOW'
  if (!CTAS.some(([v]) => v === cta)) errors.cta = 'Pick a button.'
  const urlTags = str(state, 'url_tags') || STANDARD_URL_TAGS
  const tagProblems = checkUrlTags(urlTags)
  if (tagProblems.length) errors.url_tags = `Kado can't track this ad: ${tagProblems.join('; ')}. Use ${STANDARD_URL_TAGS}`.slice(0, 2000)

  const newCampaign = placement === 'new_campaign'
  const campaignId = newCampaign ? null : pickedCampaign
  const campaign = (known.campaigns ?? []).find((c) => c.id === campaignId)
  const cbo = newCampaign ? false : campaign ? campaign.cbo : campaignId === meta.campaignId ? meta.cbo : false
  let campaignName = campaign?.name ?? campaignId ?? ''
  if (newCampaign) {
    const block = keyed(state, 'campaign_name')
    campaignName = block ? str(state, block) : ''
    if (!campaignName) errors[block ?? `campaign_name_${stage}`] = 'Name the new campaign.'
  } else if (!campaignId) errors.campaign = 'Pick a campaign.'

  let adsetId: string | null = null
  let adsetName = ''
  let dailyBudget: number | null = null
  let cold = false
  let retargetIds: string[] = []
  let excludeIds: string[] = []
  let rtAll = false
  let exAll = false
  if (placement === 'existing_adset') {
    if (campaignId) {
      adsetId = one(state, adsetBlockId(campaignId))
      if (!adsetId) {
        if (state[adsetBlockId(campaignId)]) errors[adsetBlockId(campaignId)] = 'Pick the ad set.'
        else errors.campaign = 'Pick a campaign that has an ad set, or choose "New ad set".'
      }
      adsetName = (known.adsets ?? []).find((a) => a.id === adsetId)?.name ?? adsetId ?? ''
    }
  } else {
    const nameBlock = keyed(state, 'adset_name') ?? 'adset_name'
    adsetName = str(state, nameBlock)
    if (!adsetName) errors[nameBlock] = 'Name the new ad set.'
    if (!cbo) {
      const raw = str(state, 'daily_budget').replace(/[$,\s]/g, '')
      dailyBudget = Number(raw)
      if (!raw || !Number.isFinite(dailyBudget) || dailyBudget < 1) errors.daily_budget = 'Enter a daily budget of at least $1.'
      else dailyBudget = Math.round(dailyBudget * 100) / 100
    }
    const audBlock = keyed(state, 'audience') ?? 'audience'
    const aud = many(state, audBlock)
    cold = aud.includes('cold')
    const rt = aud.includes('retargeting')
    if (!cold && !rt) errors[audBlock] = 'Tick Cold, Retargeting, or both.'
    const lost = 'Kado lost the audience list. Close the form and run /kado-ad again.'
    rtAll = many(state, 'rt_all').includes('all')
    exAll = many(state, 'ex_all').includes('all')
    if (rtAll && !rt) errors.rt_all = 'Tick Retargeting above too, or untick this.'
    if (exAll && !aud.includes('exclude_purchasers')) errors.ex_all = 'Tick Exclude purchasers above too, or untick this.'
    if (aud.includes('exclude_purchasers')) {
      if (exAll) {
        if (!known.audiences) errors.ex_all = lost
        else excludeIds = known.audiences.filter(isPurchaserAudience).map((a) => a.id)
      } else excludeIds = many(state, 'exclude_audiences')
      if (!excludeIds.length && !errors.ex_all) {
        errors[state.exclude_audiences ? 'exclude_audiences' : audBlock] = state.exclude_audiences
          ? 'Tick "Exclude all purchaser audiences" or pick at least one to exclude.'
          : 'This ad account has no purchaser audience to exclude.'
      }
    } else exAll = false
    if (rt) {
      if (rtAll) {
        // Every audience, minus the ones being excluded.
        if (!known.audiences) errors.rt_all = lost
        else retargetIds = known.audiences.map((a) => a.id).filter((id) => !excludeIds.includes(id))
        if (known.audiences && !retargetIds.length) errors.rt_all = 'Every retargeting audience is also excluded. Untick one of them.'
      } else retargetIds = many(state, 'rt_audiences')
      if (!retargetIds.length && !errors.rt_all) {
        errors[state.rt_audiences ? 'rt_audiences' : audBlock] = state.rt_audiences
          ? 'Tick "Use all retargeting audiences" or pick at least one.'
          : 'This ad account has no custom audiences to retarget.'
      }
    } else rtAll = false
    const overlap = retargetIds.filter((id) => excludeIds.includes(id))
    if (overlap.length && !errors.exclude_audiences) errors.exclude_audiences = 'An audience can not be both targeted and excluded.'
  }

  const status = one(state, 'status') === 'ACTIVE' ? 'ACTIVE' : 'PAUSED'
  if (Object.keys(errors).length || videos.length !== count || (!campaignId && !newCampaign)) return { ok: false, errors }

  const audienceNames: Record<string, string> = {}
  for (const a of known.audiences ?? []) if (retargetIds.includes(a.id) || excludeIds.includes(a.id)) audienceNames[a.id] = a.name
  return {
    ok: true,
    req: {
      clientId: meta.clientId, channelId: meta.channelId, videos, cta, urlTags, placement, campaignId, campaignName,
      stage: newCampaign ? stage : null, adsetId, adsetName,
      adsetPaused: placement === 'existing_adset' && (known.adsets ?? []).find((a) => a.id === adsetId)?.status === 'PAUSED',
      cbo, dailyBudget, cold, retargetIds, excludeIds, rtAll, exAll, audienceNames, status,
    },
  }
}
