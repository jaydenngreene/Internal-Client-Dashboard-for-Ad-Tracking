import sharp from 'sharp'
import { slackCall } from '../slackChannels'
import { adEvidence } from '../recommendations/adEvidence'
import { getClientTarget } from '../recommendations/targets'
import { clientForChannel } from '../videoAds/gate'
import { MENTION_RE } from '../videoAds/flow'
import { metaGraph } from './metaBuilder'
import { isApprover } from './slackApproval'
import { CREATIVE_FIELDS, MetaCfg, MAX_VERSIONS, metaConfig, offerBlocks, offerFor, readCreative, testCpa } from './variations'

// "@Kado make 2 variations" in a client's #gcg- channel, with the ad's image
// attached or its name in the message (2026-12-12, Jayden). Kado finds that ad
// in the client's Meta account (the name, or the image compared with every
// ad's image), reads its live copy and link, and answers in the thread with
// the same to-do the brief has: suggested number, cost a day, buttons. Nothing
// starts until a button is pressed, so a wrong match costs nothing.

export interface SlackFile { id?: string; mimetype?: string; url_private_download?: string; url_private?: string; size?: number }
export interface MentionEvent { user?: string; channel?: string; text?: string; bot_id?: string; thread_ts?: string; ts?: string; files?: SlackFile[] }

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const isImage = (f: SlackFile) => /^image\//.test(f.mimetype ?? '')
const MAX_BYTES = 20 * 1024 * 1024

// Loose on purpose: "variaitons" and "variatiosn" should work too.
const ASK_RE = /\bvar[iy][a-z]*\b|\b(new|more|other|\d|one|two|three) versions?\b/i
const WORDS: Record<string, number> = { one: 1, two: 2, three: 3 }

/** Is this mention asking for new versions, and how many? */
export function parseAsk(text: string, hasImage: boolean): { count: number | null } | null {
  const t = text.replace(/<@[^>]+>/g, ' ')
  if (!ASK_RE.test(t) && !(hasImage && !MENTION_RE.test(t))) return null
  const m = /(?:^|\s)(\d{1,2}|one|two|three)\s+(?:(?:more|new|other|different)\s+)?(?:var[iy]|version|of\b)/i.exec(t) ?? /\bmake\s+(\d{1,2}|one|two|three)\b/i.exec(t)
  return { count: m ? WORDS[m[1].toLowerCase()] ?? Number(m[1]) : null }
}

// ---------- which ad ----------

export interface AccountAd { id: string; name: string; on: boolean; created: string; hashes: string[]; url: string | null }

/** The ad whose name is in the message: the longest match, running ads first, then newest. */
export function findByName(text: string, ads: AccountAd[]): AccountAd | null {
  const t = ` ${norm(text)} `
  const hits = ads.filter((a) => norm(a.name).length >= 4 && t.includes(` ${norm(a.name)} `))
  return hits.sort((a, b) => norm(b.name).length - norm(a.name).length || Number(b.on) - Number(a.on) || b.created.localeCompare(a.created))[0] ?? null
}

const SIZE = 24
/** A small color copy of an image, to compare two of them. */
export async function fingerprint(img: Buffer): Promise<{ px: Buffer; ratio: number }> {
  const m = await sharp(img).metadata()
  const px = await sharp(img).removeAlpha().toColourspace('srgb').resize(SIZE, SIZE, { fit: 'fill' }).raw().toBuffer()
  return { px, ratio: (m.width ?? 1) / (m.height ?? 1) }
}
/** Average color difference, 0 (same) to 255. */
export function difference(a: { px: Buffer }, b: { px: Buffer }): number {
  let sum = 0
  for (let i = 0; i < a.px.length; i++) sum += Math.abs(a.px[i] - b.px[i])
  return sum / a.px.length
}
/** The same picture saved again stays under this; different ads on one template don't. */
export const SAME_IMAGE = 6

export async function listAccountAds(cfg: MetaCfg): Promise<AccountAd[]> {
  const out: AccountAd[] = []
  let after: string | undefined
  for (let page = 0; page < 5; page++) {
    const r = await metaGraph('GET', `${cfg.account}/ads`, cfg.token, {
      limit: 100, after, effective_status: ['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED'], fields: `name,effective_status,created_time,${CREATIVE_FIELDS}`,
    })
    for (const a of (r.data ?? []) as Record<string, any>[]) {
      const c = readCreative(a.creative)
      const image = c.ok && c.source.kind === 'image' ? c.source : null
      out.push({ id: String(a.id), name: String(a.name), on: a.effective_status === 'ACTIVE', created: String(a.created_time ?? ''), hashes: image?.hashes ?? [], url: image?.url ?? null })
    }
    after = r.paging?.next ? r.paging?.cursors?.after : undefined
    if (!after) break
  }
  return out
}

const download = async (url: string, headers: Record<string, string> = {}) => {
  const res = await fetch(url, { headers })
  if (!res.ok || /text\/html/i.test(res.headers.get('content-type') ?? '')) throw new Error(`download failed (${res.status})`)
  return Buffer.from(await res.arrayBuffer())
}

/** The ad that uses this picture, running ads first, then newest. */
export async function findByImage(cfg: MetaCfg, img: Buffer, ads: AccountAd[]): Promise<AccountAd | null> {
  const mine = await fingerprint(img)
  const hashes = [...new Set(ads.flatMap((a) => a.hashes))]
  const thumbs: { url: string; ads: AccountAd[] }[] = ads.filter((a) => !a.hashes.length && a.url).map((a) => ({ url: a.url!, ads: [a] }))
  for (let i = 0; i < hashes.length; i += 50) {
    const r = await metaGraph('GET', `${cfg.account}/adimages`, cfg.token, { hashes: hashes.slice(i, i + 50), fields: 'hash,url_128,url', limit: 50 })
    for (const h of (r.data ?? []) as { hash: string; url_128?: string; url?: string }[]) {
      const url = h.url_128 ?? h.url
      if (url) thumbs.push({ url, ads: ads.filter((a) => a.hashes.includes(h.hash)) })
    }
  }
  const hits: { d: number; ad: AccountAd }[] = []
  for (let i = 0; i < thumbs.length; i += 10) {
    await Promise.all(thumbs.slice(i, i + 10).map(async (t) => {
      const other = await download(t.url).then(fingerprint).catch(() => null)
      if (!other || Math.abs(other.ratio / mine.ratio - 1) > 0.08) return
      const d = difference(mine, other)
      if (d <= SAME_IMAGE) for (const ad of t.ads) hits.push({ d, ad })
    }))
  }
  // Within a hair of each other is the same picture used twice: take the running one.
  const best = Math.min(...hits.map((h) => h.d))
  return hits.filter((h) => h.d <= best + 1).sort((a, b) => Number(b.ad.on) - Number(a.ad.on) || b.ad.created.localeCompare(a.ad.created))[0]?.ad ?? null
}

// ---------- the answer ----------

async function slackImage(f: SlackFile): Promise<Buffer> {
  const file = f.url_private_download || f.url_private ? f : ((await slackCall('files.info', { file: f.id ?? '' }, true)).file as SlackFile)
  const url = file.url_private_download ?? file.url_private
  if (!url || !/^https:\/\/([a-z0-9-]+\.)*slack(-files)?\.com\//i.test(url)) throw new Error('not a Slack file')
  if ((file.size ?? 0) > MAX_BYTES) throw new Error('over 20 MB')
  return download(url, { Authorization: `Bearer ${process.env.KADO_SLACK_BOT_TOKEN ?? ''}` })
}

export async function onVariationAsk(ev: MentionEvent): Promise<'answered' | 'refused' | 'ignored'> {
  if (ev.bot_id || !ev.user || !ev.channel) return 'ignored'
  let text = ev.text ?? ''
  let image = (ev.files ?? []).find(isImage)
  const ask = parseAsk(text, !!image)
  if (!ask) return 'ignored'
  const say = (body: Record<string, unknown>) => slackCall('chat.postMessage', { channel: ev.channel, thread_ts: ev.thread_ts ?? ev.ts, unfurl_links: false, unfurl_media: false, ...body })
  const no = async (t: string) => { await say({ text: t }); return 'refused' as const }

  const ch = await clientForChannel(ev.channel)
  if (!ch.ok) {
    // Only they see it: this could be a channel the client is in.
    await slackCall('chat.postEphemeral', { channel: ev.channel, user: ev.user, text: "New versions can only be asked for in a client's internal #gcg- channel." })
    return 'refused'
  }
  if (!(await isApprover(ev.user))) return no('Only admins and media buyers can ask for new versions.')
  const cfg = await metaConfig(ch.clientId)
  if (!cfg) return no(`No Meta ad account is connected for ${esc(ch.clientName)}.`)
  // A reply under someone's post of the ad: look at that post too.
  if (!image && ev.thread_ts && ev.thread_ts !== ev.ts) {
    const r = await slackCall('conversations.replies', { channel: ev.channel, ts: ev.thread_ts, limit: '1' }, true).catch(() => null)
    const top = r?.messages?.[0] as { text?: string; files?: SlackFile[] } | undefined
    image = top?.files?.find(isImage)
    if (image) text += ` ${top?.text ?? ''}`
  }

  let ad: AccountAd | null
  try {
    const ads = await listAccountAds(cfg)
    ad = findByName(text, ads)
    if (!ad && image) ad = await findByImage(cfg, await slackImage(image), ads)
  } catch (err) {
    console.error('[variation-ask] finding the ad failed', err)
    return no("Kado couldn't look that ad up just now. Try again in a minute, or send the ad's exact name from Meta.")
  }
  if (!ad) {
    return no(image
      ? `That image doesn't match an ad in ${esc(ch.clientName)}'s Meta account. Send the original file (not a screenshot), or the ad's exact name from Meta.`
      : "Which ad? Attach its image, or send its exact name from Meta.")
  }

  const target = await getClientTarget(ch.clientId)
  const seen = (await adEvidence(ch.clientId))?.get(ad.id)
  const offer = await offerFor(ch.clientId, ad.id, ad.name, await testCpa(ch.clientId, target), seen?.spend ?? 0, true)
  if (!offer) return no(`Found \`${esc(ad.name)}\`, but Kado has no target cost per purchase for ${esc(ch.clientName)} yet, so it can't size a test.`)
  const creative = await metaGraph('GET', ad.id, cfg.token, { fields: CREATIVE_FIELDS }).then((a) => readCreative(a.creative)).catch(() => null)
  const copy = creative?.ok ? creative.source : null
  const asked = ask.count
  const blocks: unknown[] = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: [
          `*\`${esc(ad.name)}\`*${ad.on ? '' : ' (off in Meta)'}`,
          ...(copy ? [`Primary text: ${esc(cut(copy.primary_text.replace(/\s+/g, ' '), 300))}`, `Headline: ${esc(copy.ad_headline)}`, `Link: ${esc(copy.landing_url)}`] : []),
          ...(asked && asked > MAX_VERSIONS ? [`You asked for ${asked}. ${MAX_VERSIONS} at a time is the most.`] : asked && offer.daily.length ? [`You asked for ${asked}: press *Make ${asked}* to start.`] : []),
        ].join('\n'),
      },
    },
    ...offerBlocks(offer),
  ]
  await say({ text: `New versions of ${ad.name}`, blocks })
  return 'answered'
}
