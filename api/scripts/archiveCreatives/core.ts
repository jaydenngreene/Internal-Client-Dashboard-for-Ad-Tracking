import { createReadStream, createWriteStream, existsSync, promises as fs } from 'node:fs'
import * as crypto from 'node:crypto'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parse as parseCsv } from 'csv-parse/sync'
import { MetaError, metaGraph } from '../../src/lib/creativeTesting/metaBuilder'

// Creative archive (2026-12-11): every creative a client ever ran on Meta, plus
// Kado creative-testing images that never made it to Meta, saved to Jayden's
// SSD (E:\Clients\<client>\creatives\). Run from his machine: monthly, and at
// offboarding when everything gets handed over. Rerunning is safe: files that
// already exist are skipped and index.csv is rewritten with fresh spend.
//
// The Meta connection is the same one creative testing and video ads use
// (client_integrations, platform 'facebook_ads': access_token + ad_account_id)
// and every Graph call goes through metaBuilder's metaGraph. The token is never
// printed: errors carry Meta's message only, never a URL.

export type Query = <T = Record<string, any>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>
export type Log = (line: string) => void

/** Retries for Meta's transient errors (rate limits). Tests set waitMs to 0. */
export const archiveTiming = { waitMs: 10_000, tries: 3 }

// ---------- client folders ----------

/** The client folders that exist in E:\Clients (see E:\Clients\CLAUDE.md). */
export const KNOWN_FOLDERS = ['oko', 'blackb4u', 'nothing-but-buckets', 'dw-appeal', 'iko-sportswear'] as const

/** Kado client names (normalized: lowercase, letters and digits only) to their folder. */
export const CLIENT_FOLDER_MAP: Record<string, string> = {
  oko: 'oko',
  okocreatine: 'oko',
  okogummies: 'oko',
  blackb4u: 'blackb4u',
  blackbeforeu: 'blackb4u',
  blackbeforeyou: 'blackb4u',
  nothingbutbuckets: 'nothing-but-buckets',
  nbb: 'nothing-but-buckets',
  dwappeal: 'dw-appeal',
  dwappeals: 'dw-appeal',
  ikosportswear: 'iko-sportswear',
  iko: 'iko-sportswear',
}

export function slugify(s: string): string {
  return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'client'
}

/** "Nothing But Buckets" -> nothing-but-buckets, "O.K.O." -> oko; unknown names fall back to a slug. */
export function clientFolder(name: string): string {
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (CLIENT_FOLDER_MAP[key]) return CLIENT_FOLDER_MAP[key]
  return slugify(name)
}

// ---------- names, dates ----------

/** A Windows-safe file name part: no reserved characters, no trailing dots/spaces, capped length. */
export function safeName(s: string, max = 80): string {
  let out = (s || 'untitled')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  if (out.length > max) out = out.slice(0, max).trim()
  out = out.replace(/[. ]+$/g, '')
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(out)) out = `_${out}`
  return out || 'untitled'
}

const etParts = (iso: string) => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return { y: get('year'), m: get('month'), d: get('day') }
}

/** YYYY-MM-DD in US Eastern time ('' if unknown). Meta sends e.g. 2026-10-03T21:15:00-0400. */
export function etDate(iso: string | undefined | null): string {
  const p = iso ? etParts(iso.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : null
  return p ? `${p.y}-${p.m}-${p.d}` : ''
}

export function etMonth(iso: string | undefined | null): string {
  return etDate(iso).slice(0, 7) || 'unknown-date'
}

const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp']
const VIDEO_EXTS = ['mp4', 'mov', 'm4v', 'webm']

/** Extension from the URL's path, else a sensible default for the kind. */
export function extFromUrl(url: string, kind: 'image' | 'video'): string {
  let ext = ''
  try {
    ext = path.extname(new URL(url).pathname).slice(1).toLowerCase()
  } catch {
    /* not a URL */
  }
  const allowed = kind === 'image' ? IMAGE_EXTS : VIDEO_EXTS
  if (allowed.includes(ext)) return ext === 'jpeg' ? 'jpg' : ext
  return kind === 'image' ? 'jpg' : 'mp4'
}

// ---------- reading a Meta ad ----------

export interface MediaRef {
  kind: 'image' | 'video'
  url?: string // image url as given by Meta
  hash?: string // image hash (looked up in adimages for the original)
  videoId?: string
  thumbUrl?: string // video thumbnail, saved when the video itself can't be
}

export interface AdCopy {
  primaryText: string
  headline: string
  description: string
  cta: string
  link: string
}

export interface MetaAd {
  id: string
  name?: string
  effective_status?: string
  status?: string
  created_time?: string
  campaign?: { name?: string }
  adset?: { name?: string }
  creative?: Record<string, any>
}

export const AD_FIELDS = [
  'id', 'name', 'status', 'effective_status', 'created_time', 'campaign{name}', 'adset{name}',
  'creative{id,name,title,body,image_url,image_hash,video_id,thumbnail_url,call_to_action_type,link_url,object_story_spec,asset_feed_spec}',
].join(',')

const first = (...vals: unknown[]): string => {
  for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim()
  return ''
}

/** Every piece of media in an ad's creative (single image, video, carousel cards, dynamic creative assets), deduped. */
export function extractMedia(creative: Record<string, any> | undefined): MediaRef[] {
  if (!creative) return []
  const out: MediaRef[] = []
  const seen = new Set<string>()
  const add = (m: MediaRef) => {
    const key = m.videoId ? `v:${m.videoId}` : m.hash ? `h:${m.hash}` : m.url ? `u:${m.url}` : ''
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(m)
  }
  const spec = creative.object_story_spec ?? {}
  const link = spec.link_data ?? {}
  const video = spec.video_data ?? {}
  const photo = spec.photo_data ?? {}
  const feed = creative.asset_feed_spec ?? {}

  const cards: Record<string, any>[] = link.child_attachments ?? []
  if (cards.length) {
    for (const c of cards) {
      if (c.video_id) add({ kind: 'video', videoId: String(c.video_id), thumbUrl: c.picture ?? c.image_url })
      else if (c.image_hash || c.picture || c.image_url) add({ kind: 'image', hash: c.image_hash, url: c.picture ?? c.image_url })
    }
  } else {
    if (video.video_id) add({ kind: 'video', videoId: String(video.video_id), thumbUrl: video.image_url })
    if (creative.video_id) add({ kind: 'video', videoId: String(creative.video_id), thumbUrl: creative.thumbnail_url })
    if (link.image_hash || link.picture) add({ kind: 'image', hash: link.image_hash, url: link.picture })
    if (photo.image_hash || photo.url) add({ kind: 'image', hash: photo.image_hash, url: photo.url })
    for (const v of feed.videos ?? []) if (v.video_id) add({ kind: 'video', videoId: String(v.video_id), thumbUrl: v.thumbnail_url })
    for (const i of feed.images ?? []) if (i.hash || i.url) add({ kind: 'image', hash: i.hash, url: i.url })
    // Top-level image only when nothing else was found (on video ads it's the thumbnail).
    if (!out.length && (creative.image_hash || creative.image_url)) add({ kind: 'image', hash: creative.image_hash, url: creative.image_url })
  }
  return out
}

export function extractCopy(creative: Record<string, any> | undefined): AdCopy {
  const c = creative ?? {}
  const spec = c.object_story_spec ?? {}
  const link = spec.link_data ?? {}
  const video = spec.video_data ?? {}
  const feed = c.asset_feed_spec ?? {}
  const firstText = (arr: { text?: string }[] | undefined) => first(...(arr ?? []).map((x) => x.text))
  const card0 = (link.child_attachments ?? [])[0] ?? {}
  const ctaObj = link.call_to_action ?? video.call_to_action ?? {}
  return {
    primaryText: first(link.message, video.message, c.body, firstText(feed.bodies)),
    headline: first(link.name, video.title, c.title, card0.name, firstText(feed.titles)),
    description: first(link.description, video.link_description, card0.description, firstText(feed.descriptions)),
    cta: first(ctaObj.type, c.call_to_action_type, (feed.call_to_action_types ?? [])[0]),
    link: first(ctaObj.value?.link, link.link, c.link_url, card0.link, (feed.link_urls ?? [])[0]?.website_url),
  }
}

// ---------- Meta Graph ----------

export interface MetaConnection {
  token: string
  account: string // act_...
}

/** Same lookup as videoAds/meta.ts videoContext and metaBuilder buildContext, minus the page/pixel (not needed to read ads). */
export async function metaConnection(query: Query, clientId: string): Promise<MetaConnection | null> {
  const { rows } = await query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const cfg = rows[0]?.config
  if (!cfg?.access_token || !cfg?.ad_account_id) return null
  const account = cfg.ad_account_id.startsWith('act_') ? cfg.ad_account_id : `act_${cfg.ad_account_id}`
  return { token: cfg.access_token, account }
}

async function graphGet(conn: MetaConnection, p: string, params: Record<string, unknown>): Promise<Record<string, any>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await metaGraph('GET', p, conn.token, params)
    } catch (e) {
      if (e instanceof MetaError && e.transient && attempt < archiveTiming.tries) {
        await new Promise((r) => setTimeout(r, archiveTiming.waitMs * attempt))
        continue
      }
      throw e
    }
  }
}

/** Statuses Meta hides from /ads unless asked for. Archived and deleted are their own passes. */
const LIVE_STATUSES = ['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED', 'DISAPPROVED', 'PENDING_REVIEW', 'PREAPPROVED', 'PENDING_BILLING_INFO', 'IN_PROCESS', 'WITH_ISSUES']
const MAX_PAGES = 200

/** Every ad in the account (all statuses), following Meta's paging. Ads created before `since` are dropped. */
export async function listAllAds(conn: MetaConnection, since: string | null, notes: string[]): Promise<MetaAd[]> {
  const byId = new Map<string, MetaAd>()
  const passes: [string, string[]][] = [['live/paused', LIVE_STATUSES], ['archived', ['ARCHIVED']], ['deleted', ['DELETED']]]
  for (const [label, statuses] of passes) {
    let after: string | undefined
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await graphGet(conn, `${conn.account}/ads`, { fields: AD_FIELDS, effective_status: statuses, limit: 100, ...(after ? { after } : {}) })
        for (const ad of (r.data ?? []) as MetaAd[]) if (ad?.id) byId.set(String(ad.id), { ...ad, id: String(ad.id) })
        after = r.paging?.next ? r.paging?.cursors?.after : undefined
        if (!after) break
      }
    } catch (e) {
      // Live ads are required; archived/deleted are best effort (some accounts refuse the filter).
      if (label === 'live/paused') throw e
      notes.push(`Could not list ${label} ads: ${errText(e)}`)
    }
  }
  const ads = [...byId.values()]
  return since ? ads.filter((a) => !a.created_time || etDate(a.created_time) >= since) : ads
}

/** Original image URLs for image hashes (adimages), 50 hashes per call. */
export async function imageUrlsForHashes(conn: MetaConnection, hashes: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = [...new Set(hashes.filter(Boolean))]
  for (let i = 0; i < unique.length; i += 50) {
    const batch = unique.slice(i, i + 50)
    const r = await graphGet(conn, `${conn.account}/adimages`, { hashes: batch, fields: 'hash,url,permalink_url' })
    for (const img of (r.data ?? []) as Record<string, string>[]) {
      const url = img.url || img.permalink_url
      if (img.hash && url) out.set(img.hash, url)
    }
  }
  return out
}

/** A video's downloadable source (null when the token can't see it) and its thumbnail. */
// Videos posted from the client's Facebook Page belong to the Page, so Meta only gives their
// download link to a Page token. Kado's token can get one for Pages it manages; cached per Page.
const pageTokens = new Map<string, string | null>()

async function pageToken(conn: MetaConnection, pageId: string): Promise<string | null> {
  if (!pageTokens.has(pageId)) {
    try {
      const r = await graphGet(conn, pageId, { fields: 'access_token' })
      pageTokens.set(pageId, r.access_token ?? null)
    } catch {
      pageTokens.set(pageId, null)
    }
  }
  return pageTokens.get(pageId) ?? null
}

export async function videoSource(conn: MetaConnection, videoId: string): Promise<{ source: string | null; picture: string | null; error?: string }> {
  try {
    const r = await graphGet(conn, videoId, { fields: 'source,picture,from' })
    if (r.source) return { source: r.source, picture: r.picture ?? null }
    const pageId = r.from?.id as string | undefined
    const pt = pageId ? await pageToken(conn, pageId) : null
    if (pt) {
      const p = await graphGet({ ...conn, token: pt }, videoId, { fields: 'source,picture' }).catch(() => null)
      if (p?.source) return { source: p.source, picture: p.picture ?? r.picture ?? null }
    }
    return { source: null, picture: r.picture ?? null }
  } catch (e) {
    return { source: null, picture: null, error: errText(e) }
  }
}

// ---------- files ----------

export function errText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  // Belt and braces: never let a token-looking query param reach the console or the CSV.
  return msg.replace(/access_token=[^&\s]+/gi, 'access_token=***').slice(0, 300)
}

/** Stream a URL to disk via a .part file, so an interrupted run never leaves a half file that looks done. */
export async function downloadTo(url: string, dest: string): Promise<void> {
  const res = await fetch(url)
  if (!res.ok || !res.body) throw new Error(`download failed (HTTP ${res.status})`)
  await fs.mkdir(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  try {
    await pipeline(Readable.fromWeb(res.body as any), createWriteStream(tmp))
    await fs.rename(tmp, dest)
  } catch (e) {
    await fs.rm(tmp, { force: true })
    throw e
  }
}

// ---------- index.csv ----------

export const CSV_COLUMNS = [
  'ad_id', 'ad_name', 'campaign', 'ad_set', 'status', 'created_date', 'primary_text', 'headline', 'description', 'cta', 'link', 'files', 'spend_to_date', 'notes',
] as const
export type CsvRow = Record<(typeof CSV_COLUMNS)[number], string>

const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

export async function readIndex(file: string): Promise<Map<string, CsvRow>> {
  const out = new Map<string, CsvRow>()
  if (!existsSync(file)) return out
  const records = parseCsv(await fs.readFile(file, 'utf8'), { columns: true, bom: true, skip_empty_lines: true, relax_column_count: true }) as Record<string, string>[]
  for (const r of records) {
    if (!r.ad_id) continue
    const row = {} as CsvRow
    for (const c of CSV_COLUMNS) row[c] = r[c] ?? ''
    out.set(r.ad_id, row)
  }
  return out
}

/** Rewrites the whole index (newest first). BOM so Excel reads emoji and accents. */
export async function writeIndex(file: string, rows: Map<string, CsvRow>): Promise<void> {
  const sorted = [...rows.values()].sort((a, b) => b.created_date.localeCompare(a.created_date) || a.ad_id.localeCompare(b.ad_id))
  const lines = [CSV_COLUMNS.join(','), ...sorted.map((r) => CSV_COLUMNS.map((c) => csvCell(r[c] ?? '')).join(','))]
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.part`
  await fs.writeFile(tmp, '\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8')
  await fs.rename(tmp, file)
}

// ---------- one client ----------

export interface ClientRow {
  id: string
  name: string
  /** GCG start date (YYYY-MM-DD). Only ads created on or after it are ours. */
  gcg_start_date?: string | null
}

/**
 * Archiving starts 2026-12-11 (Jayden): only ads made from then on are saved, never a
 * current client's older ads. New clients start at their GCG start date.
 */
export const ARCHIVE_FROM = '2026-12-11'

/** Ads we made going forward: the latest of ARCHIVE_FROM, the GCG start date and --since. */
export function effectiveSince(start: string | null | undefined, since: string | null, floor: string | null = ARCHIVE_FROM): string | null {
  const dates = [floor, start ? String(start).slice(0, 10) : null, since].filter((d): d is string => !!d)
  return dates.length ? dates.sort().at(-1)! : null
}

/** Content hashes of the files already in a folder, so a file saved by hand under another name isn't saved twice. */
async function folderHashes(dir: string): Promise<Set<string>> {
  const out = new Set<string>()
  if (!existsSync(dir)) return out
  for (const f of await fs.readdir(dir)) {
    const full = path.join(dir, f)
    const st = await fs.stat(full).catch(() => null)
    if (!st?.isFile() || f.endsWith('.part') || f.endsWith('.csv')) continue
    out.add(await fileHash(full))
  }
  return out
}

async function fileHash(file: string): Promise<string> {
  const h = crypto.createHash('sha256')
  await new Promise<void>((res, rej) => createReadStream(file).on('data', (d) => h.update(d)).on('end', () => res()).on('error', rej))
  return h.digest('hex')
}

/** Download, then drop it if the same file is already in the folder under another name. Returns false if it was a duplicate. */
async function saveUnique(url: string, dest: string, hashes: Set<string>): Promise<boolean> {
  await downloadTo(url, dest)
  const h = await fileHash(dest)
  if (hashes.has(h)) {
    await fs.unlink(dest)
    return false
  }
  hashes.add(h)
  return true
}

export interface Summary {
  client: string
  folder: string
  ads: number
  downloaded: number
  skipped: number // already on disk
  failed: number
  videosWithoutSource: number
  kadoDownloaded: number
  kadoSkipped: number
  kadoFailed: number
  notes: string[]
}

export interface ArchiveOptions {
  out: string
  since: string | null
  /** Earliest date ever archived (default ARCHIVE_FROM; tests pass null). */
  floor?: string | null
  query: Query
  log?: Log
}

async function spendByAd(query: Query, clientId: string): Promise<Map<string, number>> {
  try {
    const { rows } = await query<{ ad_id: string; spend: string | number }>(
      `SELECT ad_id, SUM(spend) AS spend FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND ad_id IS NOT NULL GROUP BY ad_id`,
      [clientId]
    )
    return new Map(rows.map((r) => [String(r.ad_id), Number(r.spend)]))
  } catch {
    return new Map()
  }
}

export async function archiveClient(client: ClientRow, opts: ArchiveOptions): Promise<Summary> {
  const log = opts.log ?? (() => {})
  const folder = clientFolder(client.name)
  const creativesDir = path.join(opts.out, folder, 'creatives')
  // Same place ads are filed by hand: creatives/ads/static and creatives/ads/video.
  const metaDir = path.join(creativesDir, 'ads')
  const staticDir = path.join(metaDir, 'static')
  const videoDir = path.join(metaDir, 'video')
  const since = effectiveSince(client.gcg_start_date, opts.since, opts.floor === undefined ? ARCHIVE_FROM : opts.floor)
  const seen = { static: await folderHashes(staticDir), video: await folderHashes(videoDir) }
  const s: Summary = { client: client.name, folder, ads: 0, downloaded: 0, skipped: 0, failed: 0, videosWithoutSource: 0, kadoDownloaded: 0, kadoSkipped: 0, kadoFailed: 0, notes: [] }
  const metaAdIds = new Set<string>()

  const conn = await metaConnection(opts.query, client.id)
  if (!conn) {
    s.notes.push('No Meta ad account connected in Kado; Meta archive skipped.')
  } else {
    let ads: MetaAd[] = []
    try {
      ads = await listAllAds(conn, since, s.notes)
    } catch (e) {
      s.notes.push(`Could not list Meta ads: ${errText(e)}`)
      s.failed++
    }
    s.ads = ads.length
    for (const a of ads) metaAdIds.add(a.id)

    const media = new Map(ads.map((a) => [a.id, extractMedia(a.creative)]))
    let hashUrls = new Map<string, string>()
    const hashes = [...media.values()].flat().map((m) => m.hash).filter((h): h is string => !!h)
    if (hashes.length) {
      try {
        hashUrls = await imageUrlsForHashes(conn, hashes)
      } catch (e) {
        s.notes.push(`Could not look up original images (using Meta's creative image URLs): ${errText(e)}`)
      }
    }
    const spend = await spendByAd(opts.query, client.id)
    const index = await readIndex(path.join(metaDir, INDEX_FILE))

    for (const ad of ads) {
      const base = `${safeName(ad.name ?? ad.id)}__${ad.id}`
      const items = media.get(ad.id) ?? []
      const files: string[] = []
      const adNotes: string[] = []
      const many = items.length > 1
      for (let i = 0; i < items.length; i++) {
        const m = items[i]
        const stem = many ? `${base}__${i + 1}` : base
        try {
          if (m.kind === 'image') {
            const url = (m.hash && hashUrls.get(m.hash)) || m.url
            if (!url) {
              adNotes.push(`image ${i + 1}: no URL from Meta`)
              s.failed++
              continue
            }
            const rel = `static/${stem}.${extFromUrl(url, 'image')}`
            if (existsSync(path.join(metaDir, rel))) { files.push(rel); s.skipped++ }
            else if (await saveUnique(url, path.join(metaDir, rel), seen.static)) { files.push(rel); s.downloaded++ }
            else { files.push('(already saved under another name)'); s.skipped++ }
          } else {
            const relVideo = `video/${stem}.mp4`
            if (existsSync(path.join(metaDir, relVideo))) {
              files.push(relVideo)
              s.skipped++
              continue
            }
            const v = await videoSource(conn, m.videoId!)
            if (v.source) {
              const rel = `video/${stem}.${extFromUrl(v.source, 'video')}`
              if (existsSync(path.join(metaDir, rel))) { files.push(rel); s.skipped++ }
              else if (await saveUnique(v.source, path.join(metaDir, rel), seen.video)) { files.push(rel); s.downloaded++ }
              else { files.push('(already saved under another name)'); s.skipped++ }
            } else {
              s.videosWithoutSource++
              adNotes.push(`video ${m.videoId}: source not available from Meta${v.error ? ` (${v.error})` : ''}; download it from Ads Manager`)
              const thumb = v.picture || m.thumbUrl
              if (thumb) {
                const rel = `video/${stem}__video-thumb.${extFromUrl(thumb, 'image')}`
                files.push(rel)
                if (existsSync(path.join(metaDir, rel))) s.skipped++
                else {
                  await downloadTo(thumb, path.join(metaDir, rel))
                  s.downloaded++
                }
              }
            }
          }
        } catch (e) {
          s.failed++
          adNotes.push(`${m.kind} ${i + 1}: ${errText(e)}`)
        }
      }
      if (!items.length) adNotes.push('no media found on the creative')

      const copy = extractCopy(ad.creative)
      const sp = spend.get(ad.id)
      index.set(ad.id, {
        ad_id: ad.id,
        ad_name: ad.name ?? '',
        campaign: ad.campaign?.name ?? '',
        ad_set: ad.adset?.name ?? '',
        status: ad.effective_status ?? ad.status ?? '',
        created_date: etDate(ad.created_time),
        primary_text: copy.primaryText,
        headline: copy.headline,
        description: copy.description,
        cta: copy.cta,
        link: copy.link,
        files: files.join(' | '),
        spend_to_date: sp === undefined ? '' : sp.toFixed(2),
        notes: adNotes.join('; '),
      })
      if (adNotes.length) log(`  ad ${ad.id}: ${adNotes.join('; ')}`)
    }
    if (ads.length || index.size) await writeIndex(path.join(metaDir, INDEX_FILE), index)
  }

  await archiveKadoTests(client, { ...opts, since }, path.join(creativesDir, 'ads', 'static'), metaAdIds, s)
  return s
}

/** Kado creative-testing images (4:5 and 9:16) for concepts that aren't among the Meta ads archived above. */
async function archiveKadoTests(client: ClientRow, opts: ArchiveOptions, dir: string, metaAdIds: Set<string>, s: Summary): Promise<void> {
  const { rows } = await opts.query<{ concept_id: string; image_url: string | null; image_url_916: string | null; meta_ad_id: string | null; launch_date: string | Date | null; created_at: string | Date | null }>(
    `SELECT concept_id, image_url, image_url_916, meta_ad_id, launch_date, created_at FROM creative_concepts
      WHERE client_id = $1 AND (image_url IS NOT NULL OR image_url_916 IS NOT NULL) ORDER BY created_at`,
    [client.id]
  )
  for (const c of rows) {
    if (c.meta_ad_id && metaAdIds.has(String(c.meta_ad_id))) continue
    const when = c.created_at ? new Date(c.created_at).toISOString() : null
    if (opts.since && when && etDate(when) < opts.since) continue
    for (const [url, size] of [[c.image_url, '4x5'], [c.image_url_916, '9x16']] as const) {
      if (!url || !/^https?:\/\//.test(url)) continue
      const dest = path.join(dir, `KadoTest_${safeName(c.concept_id)}__${size}.${extFromUrl(url, 'image')}`)
      if (existsSync(dest)) {
        s.kadoSkipped++
        continue
      }
      try {
        await downloadTo(url, dest)
        s.kadoDownloaded++
      } catch (e) {
        s.kadoFailed++
        s.notes.push(`Kado test ${c.concept_id} ${size}: ${errText(e)}`)
      }
    }
  }
}

// ---------- CLI ----------

export interface Args {
  target: string | null // client name or id
  all: boolean
  since: string | null
  out: string
  floor?: string | null
}

export const DEFAULT_OUT = 'E:\\Clients'
/** One list of every archived ad (copy, spend, file names), next to the static and video folders. */
export const INDEX_FILE = '_meta_ads_index.csv'

export function parseArgs(argv: string[]): Args {
  const a: Args = { target: null, all: false, since: null, out: DEFAULT_OUT }
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i]
    if (v === '--all') a.all = true
    else if (v === '--since') a.since = argv[++i] ?? ''
    else if (v.startsWith('--since=')) a.since = v.slice(8)
    else if (v === '--out') a.out = argv[++i] ?? ''
    else if (v.startsWith('--out=')) a.out = v.slice(6)
    else if (v.startsWith('--')) throw new Error(`Unknown option ${v}`)
    else rest.push(v)
  }
  if (rest.length) a.target = rest.join(' ')
  if (a.since !== null && !/^\d{4}-\d{2}-\d{2}$/.test(a.since)) throw new Error('--since must be YYYY-MM-DD')
  if (!a.out) throw new Error('--out needs a folder')
  if (!a.all && !a.target) throw new Error('Give a client name or id, or --all')
  if (a.all && a.target) throw new Error('Give a client or --all, not both')
  return a
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function findClients(query: Query, args: Args): Promise<ClientRow[]> {
  if (args.all) {
    // Only clients with something to archive: a Meta connection or Kado test images.
    const { rows } = await query<ClientRow>(
      `SELECT c.id, c.name, c.gcg_start_date::text AS gcg_start_date FROM clients c
        WHERE EXISTS (SELECT 1 FROM client_integrations i WHERE i.client_id = c.id AND i.platform = 'facebook_ads')
           OR EXISTS (SELECT 1 FROM creative_concepts cc WHERE cc.client_id = c.id AND cc.image_url IS NOT NULL)
        ORDER BY c.name`
    )
    return rows
  }
  const t = args.target!.trim()
  if (UUID_RE.test(t)) {
    const { rows } = await query<ClientRow>(`SELECT id, name, gcg_start_date::text AS gcg_start_date FROM clients WHERE id = $1`, [t])
    if (!rows.length) throw new Error(`No Kado client with id ${t}`)
    return rows
  }
  const exact = await query<ClientRow>(`SELECT id, name, gcg_start_date::text AS gcg_start_date FROM clients WHERE LOWER(name) = LOWER($1)`, [t])
  if (exact.rows.length === 1) return exact.rows
  const all = await query<ClientRow>(`SELECT id, name, gcg_start_date::text AS gcg_start_date FROM clients ORDER BY name`)
  const want = clientFolder(t)
  const matches = all.rows.filter((c) => clientFolder(c.name) === want || c.name.toLowerCase().includes(t.toLowerCase()))
  if (matches.length === 1) return matches
  if (!matches.length) throw new Error(`No Kado client matches "${t}". Clients: ${all.rows.map((c) => c.name).join(', ')}`)
  throw new Error(`"${t}" matches several clients (${matches.map((c) => c.name).join(', ')}); use the client id`)
}

export function formatSummary(s: Summary, out: string): string {
  const lines = [
    `${s.client} -> ${path.join(out, s.folder, 'creatives')}`,
    `  Meta: ${s.ads} ads, ${s.downloaded} files downloaded, ${s.skipped} already saved, ${s.failed} failed, ${s.videosWithoutSource} videos without a downloadable source`,
    `  Kado tests: ${s.kadoDownloaded} downloaded, ${s.kadoSkipped} already saved, ${s.kadoFailed} failed`,
  ]
  for (const n of s.notes) lines.push(`  note: ${n}`)
  return lines.join('\n')
}

/** Runs the archive. For --all, clients whose folder doesn't exist in `out` yet are skipped (no stray folders for old or test clients). */
export async function runArchive(args: Args, query: Query, log: Log = console.log): Promise<Summary[]> {
  const clients = await findClients(query, args)
  const results: Summary[] = []
  for (const c of clients) {
    const folder = clientFolder(c.name)
    if (args.all && !existsSync(path.join(args.out, folder))) {
      log(`${c.name}: skipped, no folder ${path.join(args.out, folder)} (run it for this client by name to create one)`)
      continue
    }
    if (!c.gcg_start_date && !args.since) {
      log(`${c.name}: skipped, no GCG start date in Kado (Settings > General > Client profile), so Kado can't tell which ads are ours. Set it, or pass --since YYYY-MM-DD.`)
      continue
    }
    log(`Archiving ${c.name} (ads created since ${effectiveSince(c.gcg_start_date, args.since, args.floor === undefined ? ARCHIVE_FROM : args.floor)})...`)
    const s = await archiveClient(c, { out: args.out, since: args.since, floor: args.floor, query, log })
    results.push(s)
    log(formatSummary(s, args.out))
  }
  return results
}
