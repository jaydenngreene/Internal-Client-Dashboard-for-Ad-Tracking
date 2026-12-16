import sharp from 'sharp'
import { checkFunding, fundingText } from './funding'
import { etDateOf, etToday } from '../metrics/etDate'
import { db } from '../../db'
import { slackSend, SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { getClientTarget } from '../recommendations/targets'
import { TEST_DAYS } from './decisions'
import { startAgent, testCpa, versionsDaily, VariationSource } from './variations'

// Competitor creative (2026-12-13, Jayden). On the first Monday of each month
// (monthly since 2026-12-13) the competitor agent
// searches the Meta Ad Library with each client's keywords and competitor
// brands, keeps image ads that have run a long time (the proof they win), and
// rebuilds each one for the client: same angle and layout, the client's own
// products, imagery and words. Video ads come as links only, for the team to
// film or generate.
//
// Kado posts them to the client's TEAM channel: the competitor's ad (image,
// Ad Library link, copy, why it wins), then each rebuild with its copy and a
// "Test this" button. A press becomes a request like new versions of a winner
// (ad_variation_requests, source.kind = 'competitor'): the creative agent makes
// the ad on the rebuild's look, it's posted for approval, and it runs in its
// own ad set in the TEST campaign, on top of the weekly plan, never in a slot.
//
// Days running (2026-12-14): the agent sends each ad's start_date (Apify's
// startDateFormatted) and Kado counts the days itself, ET today minus that
// date, so the agent and the reviewer can't disagree on the number. Only ads
// running 30+ days count as proven.

export const CMP_PREFIX = 'cmp'
const MAX_IDEAS = 5
const MAX_REBUILDS = 2
const MAX_VIDEOS = 5
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
/** Bigger downloads are refused outright; anything between this and MAX_IMAGE_BYTES is shrunk. */
const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024
const MAX_SIDE = 2048
export const MIN_DAYS_RUNNING = 30
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AD_LIBRARY_RE = /^https:\/\/(www\.)?facebook\.com\/ads\/library\/\?id=\d{5,25}$/
export const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
const plain = (t: string) => ({ type: 'plain_text', text: t })
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

export interface CompetitorAd {
  brand: string
  ad_library_url: string
  image_url: string
  /** Apify startDateFormatted, date part (YYYY-MM-DD). Kado counts days_running from it. */
  start_date?: string
  /** Filled in by Kado from start_date (ET). Only read from the agent when start_date is missing (older runs). */
  days_running: number
  /** "X ads use this creative" in the Ad Library; 1 when it says nothing. */
  copies: number
  primary_text: string
  headline: string
  /** One or two sentences: why this ad is a proven winner and what makes it work. */
  why: string
  /** How the ad is built, so the client's version copies the format, not only the angle (Step 4c, 2026-12-15). */
  format?: AdFormat
}

/**
 * The competitor ad's format, broken down by the creative strategist (Step 4c,
 * 2026-12-15, Jayden): the client's new ad is modeled on this, with the
 * client's own brand, product, ICA and rules swapped in.
 */
export interface AdFormat {
  /** e.g. listicle static, before/after, us vs them, testimonial quote card, meme, UGC talking head, founder story, product demo. */
  type: string
  /** The opening: the words or image that stop the scroll (for a video, the first 3 seconds). */
  hook: string
  /** Structure: where the text, product and proof sit; for a video, the scene order, length, cuts and on-screen text. */
  layout: string
  /** Look and feel: photo or graphic, colors, fonts, who is in it, setting. */
  visual_style: string
  /** The call to action and where it sits. */
  cta: string
  /** Why this format works for this ad. */
  why_it_works: string
}
export const FORMAT_FIELDS = ['type', 'hook', 'layout', 'visual_style', 'cta', 'why_it_works'] as const
const FORMAT_MAX = 500
export interface Rebuild {
  image_url: string
  /** What was kept from the competitor's ad (angle, hook, layout), one sentence. */
  angle: string
  primary_text: string
  ad_headline: string
  ad_description: string
  landing_url: string
  /** How this version follows the competitor's format: what it keeps, what it swaps for the client. One or two sentences. */
  format_match?: string
}
export interface CompetitorIdea { competitor: CompetitorAd; rebuilds: Rebuild[] }
export interface CompetitorVideo {
  brand: string
  ad_library_url: string
  start_date?: string
  days_running: number
  copies: number
  primary_text: string
  headline: string
  /** What the video seems to be, if the agent can tell from the copy and thumbnail. Optional. */
  note?: string
  /** The video's format, as far as the agent can tell from the Ad Library (optional; same fields as an image ad's). */
  format?: AdFormat
  // Section G (2026-12-14): everything useful Apify returns, so the strategist
  // can judge the format without opening every ad. Each is optional; the post
  // says "not available" when missing. Never what happens in the video.
  /** snapshot.linkDescription */
  description?: string
  /** snapshot.ctaText */
  cta?: string
  /** snapshot.linkUrl */
  landing_url?: string
  /** publisherPlatform */
  platforms?: string[]
  /** snapshot.videos[0].videoPreviewImageUrl (or the first card's). Kado keeps a copy. */
  thumbnail_url?: string
}
export interface CompetitorPost { week_of: string; ideas: CompetitorIdea[]; videos: CompetitorVideo[] }

// ---------- checks ----------

/** An image link Kado may download: https, a real host name, never the local network. */
export function safeImageUrl(u: string): boolean {
  let url: URL
  try {
    url = new URL(u)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false
  const h = url.hostname.toLowerCase()
  if (!h.includes('.') || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return false
  // Bare IP addresses are refused outright (no private-network lookups).
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith('[')) return false
  return true
}

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}

/**
 * Sets days_running from start_date (today in ET minus the start date). Without
 * a start_date the agent's own days_running is checked as before.
 */
function settleDays(c: Partial<CompetitorAd>, at: string, today: string, errors: string[]) {
  const start = str(c.start_date)
  if (start) {
    if (!ISO_DATE_RE.test(start) || Number.isNaN(Date.parse(`${start}T00:00:00Z`))) return void errors.push(`${at}: start_date must be Apify's startDateFormatted date, as YYYY-MM-DD.`)
    const days = daysBetween(start, today)
    if (days < 0) return void errors.push(`${at}: start_date ${start} is after today (${today} ET).`)
    c.start_date = start
    c.days_running = days
  } else if (!Number.isInteger(c.days_running) || (c.days_running as number) < 0 || (c.days_running as number) > 3000) {
    return void errors.push(`${at}: start_date required (Apify's startDateFormatted, YYYY-MM-DD).`)
  }
  if ((c.days_running as number) < MIN_DAYS_RUNNING)
    errors.push(`${at}: has run ${c.days_running} days. Only ads running ${MIN_DAYS_RUNNING}+ days count as proven.`)
}

function checkCompetitor(c: Partial<CompetitorAd> | undefined, at: string, errors: string[], needImage: boolean, today: string) {
  if (!c || typeof c !== 'object') return void errors.push(`${at}: missing.`)
  if (!str(c.brand)) errors.push(`${at}: brand required.`)
  if (!AD_LIBRARY_RE.test(str(c.ad_library_url))) errors.push(`${at}: ad_library_url must look like https://www.facebook.com/ads/library/?id=<ad id>.`)
  if (needImage && !safeImageUrl(str(c.image_url))) errors.push(`${at}: image_url must be an https link to the ad's image.`)
  settleDays(c, at, today, errors)
  if (!Number.isInteger(c.copies) || (c.copies as number) < 1 || (c.copies as number) > 1000) errors.push(`${at}: copies must be 1 or more.`)
}

/** Every problem with one rebuild (also used for a redone preview). */
export function checkRebuild(r: Partial<Rebuild> | undefined, rat: string, errors: string[]): void {
  if (!safeImageUrl(str(r?.image_url))) errors.push(`${rat}: image_url must be an https link to the finished image.`)
  for (const k of ['angle', 'primary_text', 'ad_headline', 'ad_description'] as const) if (!str(r?.[k])) errors.push(`${rat}: ${k} required.`)
  if (str(r?.ad_headline).length > 60) errors.push(`${rat}: ad_headline is over 60 characters.`)
  if (str(r?.primary_text).length > 2000) errors.push(`${rat}: primary_text is over 2,000 characters.`)
  if (str(r?.format_match).length > FORMAT_MAX) errors.push(`${rat}: format_match is over ${FORMAT_MAX} characters.`)
  try {
    if (new URL(str(r?.landing_url)).protocol !== 'https:') throw new Error()
  } catch {
    errors.push(`${rat}: landing_url must be the client's https product or collection page.`)
  }
}

/** Every problem with a format breakdown: all six parts, each a few sentences at most. */
export function checkFormat(f: Partial<AdFormat> | undefined, at: string, errors: string[]): void {
  if (!f || typeof f !== 'object') return void errors.push(`${at}: format required (${FORMAT_FIELDS.join(', ')}).`)
  for (const k of FORMAT_FIELDS) {
    if (!str(f[k])) errors.push(`${at}: format.${k} required.`)
    else if (str(f[k]).length > FORMAT_MAX) errors.push(`${at}: format.${k} is over ${FORMAT_MAX} characters.`)
  }
}

/**
 * Every problem with a post, or none. Nothing is downloaded or posted when
 * there's one. Fills in each ad's days_running from its start_date.
 */
export function checkPost(p: Partial<CompetitorPost> | undefined, today: string = etToday()): string[] {
  const errors: string[] = []
  if (!p || typeof p !== 'object') return ['Body required.']
  if (!ISO_DATE_RE.test(str(p.week_of))) errors.push("week_of required: the run's date in ET, as YYYY-MM-DD.")
  const ideas = Array.isArray(p.ideas) ? p.ideas : []
  const videos = Array.isArray(p.videos) ? p.videos : []
  if (!ideas.length && !videos.length) errors.push('Nothing to post: send at least one idea or video.')
  if (ideas.length > MAX_IDEAS) errors.push(`At most ${MAX_IDEAS} image ideas a post.`)
  if (videos.length > MAX_VIDEOS) errors.push(`At most ${MAX_VIDEOS} video ads a post.`)
  ideas.forEach((idea, i) => {
    const at = `Idea ${i + 1}`
    checkCompetitor(idea?.competitor, `${at} competitor`, errors, true, today)
    if (!str(idea?.competitor?.why)) errors.push(`${at} competitor: why required (what proves it wins).`)
    checkFormat(idea?.competitor?.format, `${at} competitor`, errors)
    const rebuilds = Array.isArray(idea?.rebuilds) ? idea.rebuilds : []
    if (rebuilds.length < 1 || rebuilds.length > MAX_REBUILDS) errors.push(`${at}: 1 to ${MAX_REBUILDS} rebuilds.`)
    rebuilds.forEach((r, j) => {
      checkRebuild(r, `${at} rebuild ${j + 1}`, errors)
      if (!str(r?.format_match)) errors.push(`${at} rebuild ${j + 1}: format_match required (how it follows the competitor's format).`)
    })
  })
  videos.forEach((v, i) => {
    checkCompetitor(v, `Video ${i + 1}`, errors, false, today)
    if (v?.format !== undefined) checkFormat(v.format, `Video ${i + 1}`, errors)
    if (v?.thumbnail_url !== undefined && !safeImageUrl(str(v.thumbnail_url))) errors.push(`Video ${i + 1}: thumbnail_url must be an https link to the thumbnail image.`)
    if (v?.landing_url !== undefined && str(v.landing_url)) {
      try {
        if (new URL(str(v.landing_url)).protocol !== 'https:' && new URL(str(v.landing_url)).protocol !== 'http:') throw new Error()
      } catch {
        errors.push(`Video ${i + 1}: landing_url must be a web link.`)
      }
    }
    if (v?.platforms !== undefined && (!Array.isArray(v.platforms) || v.platforms.some((x) => typeof x !== 'string'))) errors.push(`Video ${i + 1}: platforms must be a list of names.`)
  })
  return errors
}

// ---------- no repeats ----------

/** The Ad Library id in an ad_library_url (already checked by checkPost). */
export const adIdOf = (url: string) => /[?&]id=(\d+)/.exec(url)?.[1] ?? ''

type TeamNote = { verdict: 'open' | 'redo' | 'testing' | 'dismissed'; note: string | null; redo_notes: string[]; at: string | null }
type UsedAd = { ad_id: string; kind: string; brand: string; status: string; reason: string | null; posted_at: string; team?: TeamNote[] }

/** Every competitor ad already used for this client (posted, or made and dropped), newest first. */
export async function postedAds(clientId: string): Promise<UsedAd[]> {
  const { rows } = await db.query<UsedAd>(
    `SELECT p.ad_id, p.kind, p.brand, p.status, p.reason, p.posted_at,
            COALESCE((SELECT json_agg(json_build_object(
                               'verdict', r.status,
                               'note', CASE WHEN r.status = 'dismissed' THEN r.feedback END,
                               'redo_notes', (SELECT COALESCE(json_agg(h->>'note'), '[]'::json) FROM jsonb_array_elements(r.history) h),
                               'at', r.decided_at) ORDER BY r.created_at)
                        FROM competitor_rebuilds r
                       WHERE r.client_id = p.client_id AND (r.status <> 'open' OR jsonb_array_length(r.history) > 0)
                         AND substring(r.competitor->>'ad_library_url' from '[?&]id=([0-9]+)') = p.ad_id), '[]'::json) AS team
       FROM competitor_posted p WHERE p.client_id = $1 ORDER BY p.posted_at DESC`,
    [clientId]
  )
  return rows
}

/** Repeats inside the post, and ads already posted for this client. */
async function repeatErrors(clientId: string, p: CompetitorPost): Promise<string[]> {
  const items = [
    ...(p.ideas ?? []).map((x, i) => ({ at: `Idea ${i + 1}`, id: adIdOf(x.competitor.ad_library_url) })),
    ...(p.videos ?? []).map((v, i) => ({ at: `Video ${i + 1}`, id: adIdOf(v.ad_library_url) })),
  ]
  const errors: string[] = []
  const seen = new Set<string>()
  for (const it of items) {
    if (seen.has(it.id)) errors.push(`${it.at}: ad ${it.id} is in this post twice.`)
    seen.add(it.id)
  }
  const { rows } = await db.query<{ ad_id: string; status?: string; posted_at: string }>(
    `SELECT ad_id, status, posted_at FROM competitor_posted WHERE client_id = $1 AND ad_id = ANY($2)`,
    [clientId, [...seen]]
  )
  const before = new Map(rows.map((r) => [r.ad_id, r]))
  for (const it of items) {
    const was = before.get(it.id)
    if (!was) continue
    const when = etDateOf(new Date(was.posted_at))
    errors.push(
      was.status === 'dropped'
        ? `${it.at}: ad ${it.id} was already made for this client and dropped (${when}). Pick another.`
        : `${it.at}: ad ${it.id} was already posted for this client (${when}). Pick another.`
    )
  }
  return errors
}

export interface DroppedAd { ad_library_url: string; kind: 'image' | 'video'; brand: string; reason: string }

/** Records competitor ads the agent made (rebuilt or picked) but didn't post, so no run makes them again. */
export async function recordDropped(clientId: string, ads: Partial<DroppedAd>[] | undefined): Promise<{ ok: true; recorded: number } | { ok: false; errors: string[] }> {
  const list = Array.isArray(ads) ? ads : []
  const errors: string[] = []
  if (!list.length) errors.push('ads required: at least one.')
  if (list.length > 50) errors.push('At most 50 ads at a time.')
  list.forEach((a, i) => {
    if (!AD_LIBRARY_RE.test(str(a?.ad_library_url))) errors.push(`Ad ${i + 1}: ad_library_url must look like https://www.facebook.com/ads/library/?id=<ad id>.`)
    if (a?.kind !== 'image' && a?.kind !== 'video') errors.push(`Ad ${i + 1}: kind must be image or video.`)
    if (!str(a?.brand)) errors.push(`Ad ${i + 1}: brand required.`)
    if (!str(a?.reason)) errors.push(`Ad ${i + 1}: reason required (why it wasn't posted).`)
  })
  if (errors.length) return { ok: false, errors }
  let recorded = 0
  for (const a of list as DroppedAd[]) {
    const res = await db.query(
      `INSERT INTO competitor_posted (client_id, ad_id, kind, brand, status, reason) VALUES ($1, $2, $3, $4, 'dropped', $5)
       ON CONFLICT (client_id, ad_id) DO NOTHING`,
      [clientId, adIdOf(a.ad_library_url), a.kind, cut(str(a.brand), 200), cut(str(a.reason), 500)]
    )
    recorded += res.rowCount ?? 0
  }
  return { ok: true, recorded }
}

// ---------- saving images ----------

export function kadoBase(): string {
  const base = (process.env.API_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/+$/, '')
  if (!base) throw new Error("Kado doesn't know its own web address (API_URL), so it can't keep copies of the images.")
  return base
}

/**
 * Keeps an image under Slack's and Kado's 10 MB limit (2026-12-15: a 10.7 MB
 * generated PNG lost a whole rebuild). Small images pass untouched; a big one
 * becomes a JPEG no wider or taller than 2048 px, then a smaller one if needed.
 */
export async function fitImage(data: Buffer, type: string): Promise<{ data: Buffer; type: string }> {
  if (data.length <= MAX_IMAGE_BYTES) return { data, type }
  for (const [side, quality] of [[MAX_SIDE, 85], [1600, 75], [1200, 70]] as const) {
    const out = await sharp(data).rotate().resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality }).toBuffer()
    if (out.length <= MAX_IMAGE_BYTES) return { data: out, type: 'image/jpeg' }
  }
  throw new Error('still over 10 MB')
}

/** Copies an image into Kado: Facebook's and the generator's links expire, Slack needs one that lasts. */
export async function keepImage(url: string, base: string): Promise<string> {
  if (url.startsWith(`${base}/uploads/`)) return url
  // Follow up to 3 redirects by hand, checking each address like the first.
  let at = url
  let res: Response | null = null
  for (let hop = 0; hop < 4; hop++) {
    if (!safeImageUrl(at)) throw new Error(`${cut(at, 80)} is not a link Kado may download.`)
    res = await fetch(at, { redirect: 'manual', signal: AbortSignal.timeout(20_000) })
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (!next) break
    at = new URL(next, at).toString()
    res = null
  }
  if (!res) throw new Error(`${cut(url, 80)} redirects too many times.`)
  if (!res.ok) throw new Error(`Couldn't download ${cut(url, 80)} (${res.status}).`)
  const type = res.headers.get('content-type') ?? ''
  if (!type.startsWith('image/')) throw new Error(`${cut(url, 80)} is not an image (${type || 'no type'}).`)
  const raw = Buffer.from(await res.arrayBuffer())
  if (raw.length > MAX_DOWNLOAD_BYTES) throw new Error(`${cut(url, 80)} is over 40 MB.`)
  const img = await fitImage(raw, type).catch(() => {
    throw new Error(`${cut(url, 80)} is over 10 MB and Kado couldn't shrink it.`)
  })
  const { rows } = await db.query<{ id: string }>(`INSERT INTO uploaded_images (content_type, data) VALUES ($1, $2) RETURNING id`, [img.type, img.data])
  return `${base}/uploads/${rows[0].id}`
}

// ---------- the Slack post ----------

const daysLabel = (d: number) => (d >= 60 ? `${Math.round(d / 30)} months` : `${d} days`)
const proof = (c: Pick<CompetitorAd, 'days_running' | 'copies'>) =>
  `running ${daysLabel(c.days_running)}${c.copies > 1 ? ` · ${c.copies} copies` : ''}`

export interface SavedRebuild extends Rebuild { id: string }

/** One message per idea: the competitor's ad, then each rebuild and its button. */
export function ideaBlocks(clientId: string, n: number, c: CompetitorAd, rebuilds: SavedRebuild[], daily: number | null): unknown[] {
  const blocks: unknown[] = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*${n}. ${esc(c.brand)}* · ${proof(c)} · <${c.ad_library_url}|View in Ad Library>\n${esc(cut(c.why, 600))}` },
    },
    { type: 'image', image_url: c.image_url, alt_text: cut(`${c.brand} ad`, 200) },
  ]
  const copy = [c.headline && `*Headline:* ${esc(cut(c.headline, 150))}`, c.primary_text && `*Primary text:* ${esc(cut(c.primary_text, 500))}`].filter(Boolean)
  if (copy.length) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: copy.join('\n') }] })
  if (c.format) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: formatText(c.format) } })
  rebuilds.forEach((r, i) => {
    blocks.push({ type: 'divider' })
    blocks.push(...rebuildBlocks(clientId, c.brand, r, daily, `Our version${rebuilds.length > 1 ? ` ${i + 1}` : ''}`))
  })
  return blocks
}

/** The format breakdown as Slack text (Step 4c). */
export function formatText(f: AdFormat): string {
  return cut(
    [
      `:triangular_ruler: *Format:* ${esc(f.type)}`,
      `*Hook:* ${esc(f.hook)}`,
      `*Layout:* ${esc(f.layout)}`,
      `*Style:* ${esc(f.visual_style)}`,
      `*CTA:* ${esc(f.cta)}`,
      `*Why it works:* ${esc(f.why_it_works)}`,
    ].join('\n'),
    2900
  )
}

/** One rebuild: its angle, preview, copy and buttons (Test this, Redo preview, Dismiss). */
export function rebuildBlocks(clientId: string, brand: string, r: SavedRebuild, daily: number | null, label: string): unknown[] {
  const blocks: unknown[] = [
    { type: 'section', text: { type: 'mrkdwn', text: `:art: *${label}* · ${esc(cut(r.angle, 300))}` } },
    ...(r.format_match ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: `*Follows the format:* ${esc(cut(r.format_match, 600))}` }] }] : []),
    { type: 'image', image_url: r.image_url, alt_text: cut(`Our version of the ${brand} ad`, 200) },
    {
      type: 'section',
      block_id: `${CMP_PREFIX}:${r.id}`,
      text: {
        type: 'mrkdwn',
        text: cut(
          [`*Primary text:* ${esc(r.primary_text)}`, `*Headline:* ${esc(r.ad_headline)}`, `*Description:* ${esc(r.ad_description)}`, `*Link:* ${esc(r.landing_url)}`].join('\n'),
          2900
        ),
      },
    },
  ]
  const redo = { type: 'button', action_id: `${CMP_PREFIX}:redo:${clientId}:${r.id}`, value: '0', text: plain('Redo preview') }
  const dismiss = { type: 'button', style: 'danger', action_id: `${CMP_PREFIX}:dismiss:${clientId}:${r.id}`, value: '0', text: plain('Dismiss') }
  if (daily === null) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: 'No test button: this client has no target cost per purchase in Kado yet.' }] })
    blocks.push({ type: 'actions', block_id: `cmpact:${r.id}`, elements: [redo, dismiss] })
    return blocks
  }
  blocks.push({
    type: 'actions',
    block_id: `cmpact:${r.id}`,
    elements: [
      {
        type: 'button',
        style: 'primary',
        action_id: `${CMP_PREFIX}:test:${clientId}:${r.id}`,
        value: String(daily),
        text: plain(`Test this ($${daily}/day)`),
        confirm: {
          title: plain('Test this version?'),
          text: {
            type: 'mrkdwn',
            text: cut(`Did the client OK *$${daily} more a day* for ${TEST_DAYS} days ($${daily * TEST_DAYS})? It runs in its own ad set, on top of the planned weekly tests. The agent makes the ad and posts it here for approval first.`, 300),
          },
          confirm: plain('Yes, test it'),
          deny: plain('No'),
        },
      },
      redo,
      dismiss,
    ],
  })
  return blocks
}

const NA = '_not available_'
const PLATFORM_NAMES: Record<string, string> = { FACEBOOK: 'Facebook', INSTAGRAM: 'Instagram', AUDIENCE_NETWORK: 'Audience Network', MESSENGER: 'Messenger', THREADS: 'Threads' }

/** Inspiration links: the data only. Nothing is generated and nobody is briefed from here. */
export function videoBlocks(videos: CompetitorVideo[]): unknown[] {
  const blocks: unknown[] = [
    { type: 'section', text: { type: 'mrkdwn', text: ':movie_camera: *Video ads for inspiration* (links and data only: watch them and decide if the format is worth copying)' } },
  ]
  videos.forEach((v, i) => {
    const lines = [
      `*${i + 1}. ${esc(v.brand)}* · ${proof(v)} · <${v.ad_library_url}|Watch in Ad Library>`,
      `*Started:* ${v.start_date ? esc(v.start_date) : NA}`,
      `*Headline:* ${v.headline ? esc(cut(v.headline, 150)) : NA}`,
      `*Primary text:* ${v.primary_text ? esc(cut(v.primary_text, 700)) : NA}`,
      `*Description:* ${v.description ? esc(cut(v.description, 200)) : NA}`,
      `*CTA:* ${v.cta ? esc(cut(v.cta, 40)) : NA}`,
      `*Landing page:* ${v.landing_url ? esc(cut(v.landing_url, 200)) : NA}`,
      `*Platforms:* ${v.platforms?.length ? esc(v.platforms.map((p) => PLATFORM_NAMES[p] ?? p).join(', ')) : NA}`,
      v.note && `_${esc(cut(v.note, 300))}_`,
    ].filter(Boolean)
    const section: Record<string, unknown> = { type: 'section', text: { type: 'mrkdwn', text: cut(lines.join('\n'), 2900) } }
    if (v.thumbnail_url) section.accessory = { type: 'image', image_url: v.thumbnail_url, alt_text: cut(`${v.brand} video thumbnail`, 200) }
    blocks.push(section)
    if (v.format) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: formatText(v.format) }] })
  })
  return blocks
}

export const tag = (text: string) => [{ color: SLACK_COLORS.creative, fallback: text, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text }] }] }]

/** What Kado counted for each ad, echoed so the reviewer reads the same days as the post. */
export interface CheckedAd { at: string; ad_id: string; brand: string; start_date: string | null; days_running: number; copies: number }

export function checkedAds(p: CompetitorPost): CheckedAd[] {
  const row = (at: string, c: Pick<CompetitorAd, 'ad_library_url' | 'brand' | 'start_date' | 'days_running' | 'copies'>) => ({
    at,
    ad_id: adIdOf(c.ad_library_url),
    brand: c.brand,
    start_date: c.start_date ?? null,
    days_running: c.days_running,
    copies: c.copies,
  })
  return [...(p.ideas ?? []).map((x, i) => row(`Idea ${i + 1}`, x.competitor)), ...(p.videos ?? []).map((v, i) => row(`Video ${i + 1}`, v))]
}

export type PostResult = { ok: true; posted: number; rebuildIds: string[]; checked: CheckedAd[] } | { ok: false; status: number; errors: string[] }

/** Checks, keeps copies of the images, saves the rebuilds and posts. dryRun: checks only. */
export async function postCompetitorIdeas(clientId: string, p: CompetitorPost, dryRun: boolean): Promise<PostResult> {
  const errors = checkPost(p)
  if (errors.length) return { ok: false, status: 422, errors }
  const { rows: client } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId])
  if (!client[0]) return { ok: false, status: 404, errors: ['Client not found'] }
  const repeats = await repeatErrors(clientId, p)
  if (repeats.length) return { ok: false, status: 422, errors: repeats }
  const { teamUrl } = await getSlackConfig(clientId)
  if (!teamUrl) return { ok: false, status: 409, errors: ['No team Slack channel set for this client'] }
  const cpa = await testCpa(clientId, await getClientTarget(clientId))
  const daily = cpa ? versionsDaily(1, cpa) : null
  if (dryRun) return { ok: true, posted: 0, rebuildIds: [], checked: checkedAds(p) }

  const base = kadoBase()
  // Download everything first: a dead link stops the post before anything is saved.
  const kept: { competitor: CompetitorAd; rebuilds: Rebuild[] }[] = []
  try {
    for (const idea of p.ideas ?? []) {
      kept.push({
        competitor: { ...idea.competitor, image_url: await keepImage(idea.competitor.image_url, base) },
        rebuilds: await Promise.all(idea.rebuilds.map(async (r) => ({ ...r, image_url: await keepImage(r.image_url, base) }))),
      })
    }
  } catch (err) {
    return { ok: false, status: 422, errors: [(err as Error).message] }
  }
  // Thumbnails are nice to have: a dead one is dropped, never a reason to stop.
  const videos: CompetitorVideo[] = []
  for (const v of p.videos ?? []) {
    let thumb: string | undefined
    if (v.thumbnail_url) thumb = await keepImage(v.thumbnail_url, base).catch(() => undefined)
    videos.push({ ...v, thumbnail_url: thumb })
  }

  const head = await slackSend(teamUrl, {
    unfurl_links: false,
    unfurl_media: false,
    text: `Competitor creative · ${client[0].name} · ${p.week_of}`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text:
            `:mag: *Competitor creative · monthly · ${p.week_of}*\n` +
            `${kept.length} long-running competitor ad${kept.length === 1 ? '' : 's'} rebuilt for ${esc(client[0].name)}` +
            `${p.videos?.length ? `, plus ${p.videos.length} video ad${p.videos.length === 1 ? '' : 's'} for inspiration` : ''}. ` +
            `"Test this" runs a version in its own ad set, on top of the planned weekly tests.`,
        },
      },
    ],
    attachments: tag('Competitor creative · Kado'),
  })
  if (!head.ok) throw new Error(`Slack post failed (${head.status})`)

  let posted = 1
  const rebuildIds: string[] = []
  for (const [i, idea] of kept.entries()) {
    const saved: SavedRebuild[] = []
    for (const r of idea.rebuilds) {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO competitor_rebuilds (client_id, competitor, rebuild) VALUES ($1, $2, $3) RETURNING id`,
        [clientId, JSON.stringify(idea.competitor), JSON.stringify(r)]
      )
      saved.push({ ...r, id: rows[0].id })
      rebuildIds.push(rows[0].id)
    }
    const res = await slackSend(teamUrl, {
      unfurl_links: false,
      unfurl_media: false,
      text: `Competitor idea ${i + 1}: ${idea.competitor.brand}`,
      blocks: ideaBlocks(clientId, i + 1, idea.competitor, saved, daily),
      attachments: tag('Competitor idea · test it or skip it'),
    })
    if (!res.ok) throw new Error(`Slack post failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`)
    posted++
  }
  if (videos.length) {
    const res = await slackSend(teamUrl, { unfurl_links: false, unfurl_media: false, text: 'Competitor video ads', blocks: videoBlocks(videos), attachments: tag('Competitor videos · links and data only') })
    if (!res.ok) throw new Error(`Slack post failed (${res.status})`)
    posted++
  }
  const record = [
    ...kept.map((x) => [adIdOf(x.competitor.ad_library_url), 'image', x.competitor.brand]),
    ...(p.videos ?? []).map((v) => [adIdOf(v.ad_library_url), 'video', v.brand]),
  ]
  for (const [adId, kind, brand] of record) {
    await db.query(
      `INSERT INTO competitor_posted (client_id, ad_id, kind, brand) VALUES ($1, $2, $3, $4) ON CONFLICT (client_id, ad_id) DO NOTHING`,
      [clientId, adId, kind, brand]
    )
  }
  return { ok: true, posted, rebuildIds, checked: checkedAds(p) }
}

// ---------- pressing "Test this" ----------

export interface CompetitorClick { clientId: string; rebuildId: string; daily: number }
export type CompetitorVerb = 'test' | 'redo' | 'dismiss'

/** Test this carries the daily budget; Redo preview and Dismiss carry none. */
export function decodeCompetitorAction(actionId: string, value: string | undefined): (CompetitorClick & { verb: CompetitorVerb }) | null {
  const [prefix, verb, clientId, rebuildId] = actionId.split(':')
  if (prefix !== CMP_PREFIX || !['test', 'redo', 'dismiss'].includes(verb) || !UUID_RE.test(clientId ?? '') || !UUID_RE.test(rebuildId ?? '')) return null
  if (verb !== 'test') return { verb: verb as CompetitorVerb, clientId, rebuildId, daily: 0 }
  const daily = Number(value)
  if (!(daily > 0) || daily > 1000) return null
  return { verb: verb as CompetitorVerb, clientId, rebuildId, daily }
}

/** Test this only (kept for callers that only send to testing). */
export function decodeCompetitor(actionId: string, value: string | undefined): CompetitorClick | null {
  const a = decodeCompetitorAction(actionId, value)
  if (!a || a.verb !== 'test') return null
  return { clientId: a.clientId, rebuildId: a.rebuildId, daily: a.daily }
}

export const MAX_NOTE = 1500

/** Dismiss: the rebuild is never tested, and the reason teaches later runs. */
export async function dismissRebuild(clientId: string, rebuildId: string, slackUserId: string | null, reason: string): Promise<CompetitorResult> {
  const note = reason.trim().slice(0, MAX_NOTE)
  const { rows } = await db.query<{ id: string }>(
    `UPDATE competitor_rebuilds SET status = 'dismissed', feedback = $3, decided_by = $4, decided_at = NOW()
      WHERE id = $1 AND client_id = $2 AND status IN ('open', 'redo') RETURNING id`,
    [rebuildId, clientId, note || null, slackUserId]
  )
  if (!rows[0]) return { ok: false, message: 'This version was already sent to testing or dismissed.' }
  return {
    ok: true,
    requestId: '',
    summary: `:no_entry_sign: Dismissed${slackUserId ? ` by <@${slackUserId}>` : ''}${note ? `. Why: ${esc(cut(note, 500))}` : ''}`,
  }
}

export type CompetitorResult = { ok: true; summary: string; requestId: string } | { ok: false; message: string }

export async function requestCompetitorTest(c: CompetitorClick, slackUserId: string | null): Promise<CompetitorResult> {
  const { rows } = await db.query<{ competitor: CompetitorAd; rebuild: Rebuild; status?: string }>(
    `SELECT competitor, rebuild, status FROM competitor_rebuilds WHERE id = $1 AND client_id = $2`,
    [c.rebuildId, c.clientId]
  )
  const row = rows[0]
  if (!row) return { ok: false, message: "That version isn't in Kado anymore. Nothing was started." }
  if (row.status === 'dismissed') return { ok: false, message: 'This version was dismissed, so it was not sent to testing.' }
  if (row.status === 'redo') return { ok: false, message: 'A new preview of this version is being made. Test the new one when it is posted.' }
  const cpa = await testCpa(c.clientId, await getClientTarget(c.clientId))
  if (!cpa) return { ok: false, message: 'No target cost per purchase for this client yet.' }
  // Its ad set must be funded before images are made (2026-12-16).
  const fund = await checkFunding({ clientId: c.clientId, ads: 1, targetCpa: cpa, adsetDaily: c.daily })
  if (!fund.ok) return { ok: false, message: `Not sent to testing: ${fundingText(fund)}` }
  const adId = `cmp_${c.rebuildId}`
  const { rows: asked } = await db.query(`SELECT 1 FROM ad_variation_requests WHERE client_id = $1 AND ad_id = $2 AND status IN ('queued', 'made')`, [c.clientId, adId])
  if (asked.length) return { ok: false, message: 'This version was already sent to testing. Nothing was started twice.' }
  const source: VariationSource & { competitor: Record<string, unknown> } = {
    kind: 'competitor',
    audience: 'COLD',
    primary_text: row.rebuild.primary_text,
    ad_headline: row.rebuild.ad_headline,
    ad_description: row.rebuild.ad_description,
    landing_url: row.rebuild.landing_url,
    image_url: row.rebuild.image_url,
    image_url_916: null,
    competitor: {
      brand: row.competitor.brand,
      ad_library_url: row.competitor.ad_library_url,
      image_url: row.competitor.image_url,
      angle: row.rebuild.angle,
      // Step 4c: the agent builds the real ad on the competitor's format.
      format: row.competitor.format ?? null,
      format_match: row.rebuild.format_match ?? null,
    },
  }
  const name = `Competitor ${row.competitor.brand}`
  const { rows: made } = await db.query<{ id: string }>(
    `INSERT INTO ad_variation_requests (client_id, ad_id, ad_name, ad_count, daily_budget, target_cpa, source, requested_by)
     VALUES ($1, $2, $3, 1, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING id`,
    [c.clientId, adId, name, c.daily, cpa, JSON.stringify(source), slackUserId]
  )
  if (!made[0]) return { ok: false, message: 'This version was just sent to testing. Nothing was started twice.' }
  await db.query(
    `UPDATE competitor_rebuilds SET status = 'testing', decided_by = $3, decided_at = NOW() WHERE id = $1 AND client_id = $2`,
    [c.rebuildId, c.clientId, slackUserId]
  )
  const when = await startAgent()
  return {
    ok: true,
    requestId: made[0].id,
    summary: `:test_tube: Sent to testing${slackUserId ? ` by <@${slackUserId}>` : ''} · $${c.daily}/day for ${TEST_DAYS} days in its own ad set. The ad is posted here for approval ${when}.`,
  }
}

/** After a press: the button becomes what happened; the ad and copy stay. */
export function testedMessage(
  message: { text?: string; blocks?: { block_id?: string }[]; attachments?: unknown[] },
  rebuildId: string,
  line: string
): Record<string, unknown> | null {
  const blocks = message.blocks ?? []
  if (!blocks.some((b) => b.block_id === `cmpact:${rebuildId}`)) return null
  const next = blocks.map((b) => (b.block_id === `cmpact:${rebuildId}` ? { type: 'context', block_id: `cmpdone:${rebuildId}`, elements: [{ type: 'mrkdwn', text: line }] } : b))
  return { replace_original: true, text: message.text ?? '', blocks: next, ...(message.attachments ? { attachments: message.attachments } : {}) }
}
