import { db } from '../../db'
import { checkFunding, fundingText } from './funding'
import { getLiveMeta, isOff, LiveMeta } from '../liveAds'
import { adEvidence } from '../recommendations/adEvidence'
import { statLines } from '../recommendations/budgetCard'
import { addDays, etToday } from '../metrics/etDate'
import { getVerdicts } from '../rulebook/store'
import { verdictRuleLine, verdictSourceLine } from '../rulebook/cards'
import { ClientTarget, getClientTarget } from '../recommendations/targets'
import { TEST_DAYS, WATCH_DAYS } from './decisions'
import { metaGraph } from './metaBuilder'
import { Audience, isTestAdName, variationAdName, variationAdsetName } from './naming'
import { BatchAdInput, BatchCheck, checkAdFields, CheckedAd, getPlan, getSettings, saveBatch } from './store'

// New versions of a winning ad, asked for in Slack (2026-12-12, Jayden).
// Under each winning ad in the morning brief, and under a tired ad that was
// winning before, Kado shows what 1, 2 or 3 new versions would cost a day and
// for how long, then the buttons. The team clears the extra spend with the
// client first; it's on top of the planned tests and never replaces one.
//
// A press saves a request with a copy of the ad as it runs now. The creative
// agent writes new hooks on the same look, makes the images, and posts them for
// approval like any test. They run in a TEST campaign in their own ad set.
// The original ad is never touched.
//
// Retargeting and catalog ads (2026-12-12, Jayden): their versions run to the
// original ad set's audience, never a cold one. A catalog ad shows each person
// their own products, so its versions are new text on the same product cards.
// A winner graduates into the original ad set.

export const VAR_PREFIX = 'var'
export const MAX_VERSIONS = 3
/** One round per ad in this many days: the last round has to finish first. */
export const VARY_COOLDOWN_DAYS = 21
const MAX_WINNERS = 3
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
const plain = (t: string) => ({ type: 'plain_text', text: t })
const versions = (n: number) => `${n} new version${n === 1 ? '' : 's'}`

/** Whole dollars a day for n versions: each needs about 2x target CPA over the test. */
export const versionsDaily = (n: number, targetCpa: number) => Math.ceil((n * 2 * targetCpa) / TEST_DAYS)

// ---------- the ad as it runs now ----------

export interface VariationSource {
  /**
   * catalog: new text only, Meta fills in the products. competitor: a rebuild of a
   * competitor's ad the team picked from the Monday post (competitorIdeas.ts); the
   * versions may keep its copy. Missing on requests from before 2026-12-12: image.
   */
  kind?: 'image' | 'catalog' | 'competitor'
  /** Missing: COLD. */
  audience?: Audience
  /** Set when the versions copy the original ad set's audience (retargeting and catalog ads). */
  adset_id?: string
  adset_name?: string
  /** The audiences that ad set reaches, by name. */
  reaches?: string[]
  primary_text: string
  ad_headline: string
  ad_description: string
  landing_url: string
  /** Copies of the ad's images: the square or 4:5 one, and the 9:16 one if it has its own. */
  image_url: string | null
  image_url_916: string | null
}
export interface RawSource extends Omit<VariationSource, 'image_url' | 'image_url_916'> {
  hashes: string[]
  url: string | null
}

/** A single-image ad's copy and image hashes, or why new versions can't be made from it. */
export function readCreative(creative: Record<string, any> | null | undefined): { ok: true; source: RawSource } | { ok: false; why: string } {
  const c = creative ?? {}
  const spec = c.object_story_spec ?? {}
  const feed = c.asset_feed_spec ?? {}
  const link = spec.link_data ?? {}
  if (c.video_id || spec.video_data || feed.videos?.length) return { ok: false, why: 'Video ad. Kado only makes new versions of image ads.' }
  if (spec.template_data) {
    const t = spec.template_data
    if (!c.product_set_id) return { ok: false, why: 'Meta did not return the product set for this catalog ad.' }
    if ((t.child_attachments ?? []).some((k: { video_id?: string }) => k.video_id)) return { ok: false, why: 'Catalog ad with a video card. Kado only makes new versions of image ads.' }
    return {
      ok: true,
      source: { kind: 'catalog', hashes: [], url: null, primary_text: String(t.message ?? ''), ad_headline: String(t.name ?? t.child_attachments?.[0]?.name ?? ''), ad_description: String(t.description ?? ''), landing_url: String(t.link ?? '') },
    }
  }
  if ((link.child_attachments ?? []).length) return { ok: false, why: 'Carousel ad. Kado only makes new versions of single image ads.' }
  const hashes = [
    ...new Set([...(feed.images ?? []).map((i: { hash?: string }) => i.hash), link.image_hash, spec.photo_data?.image_hash, c.image_hash].filter(Boolean).map(String)),
  ]
  const url = c.image_url ?? link.picture ?? null
  if (!hashes.length && !url) return { ok: false, why: 'Meta did not return an image for this ad.' }
  return {
    ok: true,
    source: {
      kind: 'image',
      hashes,
      url,
      primary_text: String(feed.bodies?.[0]?.text ?? link.message ?? spec.photo_data?.caption ?? c.body ?? ''),
      ad_headline: String(feed.titles?.[0]?.text ?? link.name ?? c.title ?? ''),
      ad_description: String(feed.descriptions?.[0]?.text ?? link.description ?? ''),
      landing_url: String(feed.link_urls?.[0]?.website_url ?? link.link ?? c.link_url ?? ''),
    },
  }
}

export interface MetaCfg { token: string; account: string }

export async function metaConfig(clientId: string): Promise<MetaCfg | null> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const c = rows[0]?.config
  if (!c?.access_token || !c.ad_account_id) return null
  return { token: c.access_token, account: c.ad_account_id.startsWith('act_') ? c.ad_account_id : `act_${c.ad_account_id}` }
}

export const CREATIVE_FIELDS = 'creative{object_type,image_url,image_hash,video_id,product_set_id,body,title,link_url,object_story_spec,asset_feed_spec}'

/**
 * Who an ad set reaches, as a test audience code. Retargeting = it lists
 * audiences of people who know the brand and no lookalikes (a list mixed with
 * lookalikes is a starting point for cold reach, not retargeting).
 */
export function audienceOf(adset: Record<string, any> | null | undefined): { audience: Audience; reaches: string[] } {
  const reaches = ((adset?.targeting?.custom_audiences ?? []) as { name?: string }[]).map((a) => String(a.name ?? ''))
  if (!reaches.length || reaches.some((n) => /lookalike|\blal\b/i.test(n))) return { audience: 'COLD', reaches: [] }
  const all = reaches.join(' | ')
  const audience: Audience = /\batc\b|cart|checkout/i.test(all) ? 'RT_ATC'
    : /view(ed)?[ _-]?(content|product)|\bvc\b/i.test(all) ? 'RT_VC'
    : /web|visit|site/i.test(all) ? 'RT_WEB'
    : /instagram|facebook|engage/i.test(all) ? 'RT_ENG'
    : /thru|video/i.test(all) ? 'RT_VV'
    : /purchas|customer|buyer/i.test(all) ? 'RT_CUST' : 'RT_ENG'
  return { audience, reaches }
}

async function fetchAd(cfg: MetaCfg, adId: string): Promise<{ name: string; account: string; read: ReturnType<typeof readCreative> }> {
  const ad = await metaGraph('GET', adId, cfg.token, { fields: `name,account_id,adset{id,name,targeting{custom_audiences}},${CREATIVE_FIELDS}` })
  const read = readCreative(ad.creative)
  if (read.ok) {
    const who = audienceOf(ad.adset)
    read.source.audience = who.audience
    if (who.audience !== 'COLD' || read.source.kind === 'catalog') {
      read.source.adset_id = String(ad.adset.id)
      read.source.adset_name = String(ad.adset.name)
      read.source.reaches = who.reaches
    }
  }
  return { name: String(ad.name ?? adId), account: `act_${ad.account_id}`, read }
}

/** Copies the ad's images into Kado, so the agent can open them (Meta's links expire). */
async function saveImages(cfg: MetaCfg, s: RawSource): Promise<Pick<VariationSource, 'image_url' | 'image_url_916'>> {
  if (s.kind === 'catalog') return { image_url: null, image_url_916: null }
  let found: { url: string; width: number; height: number }[] = []
  if (s.hashes.length) {
    const r = await metaGraph('GET', `${cfg.account}/adimages`, cfg.token, { hashes: s.hashes, fields: 'hash,url,width,height' })
    found = ((r.data ?? []) as Record<string, unknown>[]).filter((i) => i.url).map((i) => ({ url: String(i.url), width: Number(i.width), height: Number(i.height) }))
  }
  if (!found.length && s.url) found = [{ url: s.url, width: 1, height: 1 }]
  const tall = found.find((i) => i.width / i.height < 0.65)
  const feed = found.find((i) => i !== tall)
  // Railway sets its own public domain; API_URL wins when it's set.
  const base = (process.env.API_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '')).replace(/\/+$/, '')
  if (!base) throw new Error("Kado doesn't know its own web address (API_URL), so the agent couldn't open the images.")
  const keep = async (i: { url: string } | undefined) => {
    if (!i) return null
    const res = await fetch(i.url)
    if (!res.ok) throw new Error(`Couldn't download the ad's image from Meta (${res.status}).`)
    const type = res.headers.get('content-type') ?? ''
    const { rows } = await db.query<{ id: string }>(`INSERT INTO uploaded_images (content_type, data) VALUES ($1, $2) RETURNING id`, [
      type.startsWith('image/') ? type : 'image/png',
      Buffer.from(await res.arrayBuffer()),
    ])
    return `${base}/uploads/${rows[0].id}`
  }
  const out = { image_url: await keep(feed), image_url_916: await keep(tall) }
  if (!out.image_url && !out.image_url_916) throw new Error('Meta did not return an image for this ad.')
  return out
}

// ---------- what the brief shows ----------

export interface VariationOffer {
  clientId: string
  adId: string
  adName: string
  /** $ a day for 1, 2 and 3 versions. Empty: no buttons, only the note. */
  daily: number[]
  note: string | null
  /** How many Kado would make: 1 to 3. */
  suggested?: number
  /** What's special about these versions (catalog, retargeting), one line each. */
  about?: string[]
}

/** As many versions as cost no more a day than the ad itself spends; at least 1. */
export function suggestedCount(daily: number[], adDailySpend: number): number {
  let n = 1
  daily.forEach((d, i) => { if (d <= adDailySpend) n = Math.max(n, i + 1) })
  return n
}

async function recentRequest(clientId: string, adId: string) {
  const { rows } = await db.query<{ asked_on: string; ad_count: number; status: string }>(
    `SELECT to_char(requested_at AT TIME ZONE 'America/New_York', 'Mon FMDD') AS asked_on, ad_count, status FROM ad_variation_requests
     WHERE client_id = $1 AND ad_id = $2 AND status <> 'failed' AND requested_at >= NOW() - make_interval(days => $3::int)
     ORDER BY (status = 'dismissed'), requested_at DESC LIMIT 1`,
    [clientId, adId, VARY_COOLDOWN_DAYS]
  )
  return rows[0] ?? null
}

/** The cost per purchase tests are sized on: the same number the weekly tests use. */
export async function testCpa(clientId: string, target: ClientTarget | null): Promise<number | null> {
  const plan = await getPlan(clientId, await getSettings(clientId), 'COLD')
  return plan.inputs.targetCpa ?? target?.targetCpa ?? null
}

/** What to show under one ad, or null when there's nothing to offer. Never throws. */
export async function offerFor(clientId: string, adId: string, adName: string, cpa: number | null, weekSpend: number, evenIfDismissed = false): Promise<VariationOffer | null> {
  if (!cpa) return null
  const base = { clientId, adId, adName }
  const about: string[] = []
  try {
    const asked = await recentRequest(clientId, adId)
    if (asked?.status === 'dismissed' && !evenIfDismissed) return null
    if (asked && asked.status !== 'dismissed') return { ...base, daily: [], note: `${versions(asked.ad_count)} asked for on ${asked.asked_on}.` }
    const cfg = await metaConfig(clientId)
    if (!cfg) return null
    const c = (await fetchAd(cfg, adId)).read
    if (!c.ok) return { ...base, daily: [], note: c.why }
    if (c.source.kind === 'catalog') about.push('Catalog ad: new text on the same product cards')
    if (c.source.reaches?.length) about.push(`Same audience: ${cut(c.source.reaches.join(', '), 200)}`)
  } catch (err) {
    console.warn('[variations] reading the ad failed', adId, err instanceof Error ? err.message : err)
    return null
  }
  const daily = Array.from({ length: MAX_VERSIONS }, (_, i) => versionsDaily(i + 1, cpa))
  return { ...base, daily, note: null, suggested: suggestedCount(daily, weekSpend / 7), about }
}

export interface WinningAd {
  adId: string
  name: string
  lines: string[]
  offer: VariationOffer | null
}

/** Running Meta ads that are winning (14 and 7 days), biggest spend first. Test ads have their own winner post. */
export async function listWinningAds(clientId: string, skip: Set<string> = new Set(), live?: LiveMeta | null): Promise<WinningAd[]> {
  const target = await getClientTarget(clientId)
  if (target.targetRoas === null) return []
  const ads = await adEvidence(clientId)
  if (!ads) return []
  const meta = live === undefined ? await getLiveMeta(clientId) : live
  // Winners come from today's verdicts (one rulebook, 2026-12-14), not a second rule here.
  const winners = new Map((await getVerdicts(clientId, { actions: ['winner'] })).filter((v) => v.level === 'ad').map((v) => [v.entityId, v]))
  const won = [...ads.values()]
    .filter((a) => !skip.has(a.adId) && !/^TEST_/i.test(a.campaignName ?? '') && !isOff(meta, 'ads', 'facebook_ads', a.adId))
    .filter((a) => winners.has(a.adId))
    .sort((a, b) => b.spend - a.spend)
    .slice(0, MAX_WINNERS)
  if (!won.length) return []
  const cpa = await testCpa(clientId, target)
  const out: WinningAd[] = []
  for (const a of won) {
    const v = winners.get(a.adId)!
    out.push({ adId: a.adId, name: a.evidence.name, lines: [verdictRuleLine(v), verdictSourceLine(v)], offer: await offerFor(clientId, a.adId, a.evidence.name, cpa, a.spend) })
  }
  return out
}

/** The to-do: suggested number, what each costs, then Make 1 / 2 / 3 and Dismiss. Goes right under an ad. */
export function offerBlocks(o: VariationOffer | null | undefined): unknown[] {
  if (!o) return []
  const id = `${VAR_PREFIX}:${o.adId}`
  if (!o.daily.length) return o.note ? [{ type: 'context', block_id: id, elements: [{ type: 'mrkdwn', text: esc(o.note) }] }] : []
  return [
    {
      type: 'section',
      block_id: id,
      text: {
        type: 'mrkdwn',
        text: [
          `:art: *Make new versions?* Kado suggests *${o.suggested ?? 1}*: *$${o.daily[(o.suggested ?? 1) - 1]}/day* extra for ${TEST_DAYS} days ($${o.daily[(o.suggested ?? 1) - 1] * TEST_DAYS}), up to ${TEST_DAYS + WATCH_DAYS} if it's close.`,
          ...(o.about?.length ? [esc(o.about.join(' · '))] : []),
        ].join('\n'),
      },
    },
    {
      type: 'actions',
      block_id: `varact:${o.adId}`,
      elements: [...o.daily.map((d, i) => ({
        type: 'button',
        ...(i + 1 === o.suggested ? { style: 'primary' } : {}),
        action_id: `${VAR_PREFIX}:make:${o.clientId}:${o.adId}:${i + 1}`,
        value: String(d),
        text: plain(`Make ${i + 1} ($${d}/day)`),
        confirm: {
          title: plain(`Make ${versions(i + 1)}?`),
          text: {
            type: 'mrkdwn',
            text: cut(`Did the client OK *$${d} more a day* for ${TEST_DAYS} days ($${d * TEST_DAYS})? Kado makes ${versions(i + 1)} of *${esc(o.adName)}* and posts here for approval. Nothing runs before that.`, 300),
          },
          confirm: plain('Yes, make'),
          deny: plain('No'),
        },
      })), { type: 'button', action_id: `${VAR_PREFIX}:dismiss:${o.clientId}:${o.adId}:${o.suggested ?? 1}`, value: String(o.daily[0]), text: plain('Dismiss') }],
    },
  ]
}

// ---------- pressing a button ----------

export interface VariationClick { verb: 'make' | 'dismiss'; clientId: string; adId: string; count: number; daily: number }

export function decodeVariation(actionId: string, value: string | undefined): VariationClick | null {
  const [prefix, verb, clientId, adId, n] = actionId.split(':')
  const count = Number(n)
  const daily = Number(value)
  if (prefix !== VAR_PREFIX || (verb !== 'make' && verb !== 'dismiss') || !UUID_RE.test(clientId ?? '') || !/^\d{5,25}$/.test(adId ?? '')) return null
  if (!Number.isInteger(count) || count < 1 || count > MAX_VERSIONS || !(daily > 0) || daily > 1000) return null
  return { verb, clientId, adId, count, daily }
}

/** Starts the creative agent right away when its trigger is set up; otherwise the 10 PM run picks the request up. */
async function wakeAgent(): Promise<boolean> {
  const url = process.env.KADO_CREATIVE_AGENT_FIRE_URL
  const token = process.env.KADO_CREATIVE_AGENT_FIRE_TOKEN
  if (!url || !token || !/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[\w-]+\/fire$/.test(url)) return false
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'experimental-cc-routine-2026-04-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'variation requests' }),
    })
    if (!res.ok) console.error(`[variations] starting the agent failed (${res.status})`)
    return res.ok
  } catch (err) {
    console.error('[variations] starting the agent failed', err)
    return false
  }
}

/** When the versions will be posted, after waking the agent. */
export async function startAgent(): Promise<string> {
  return (await wakeAgent()) ? 'in about 30 minutes' : 'tonight after 10 PM ET'
}

export type VariationResult = { ok: true; summary: string; requestId: string } | { ok: false; message: string }

/** Dismiss: the to-do stays away from this ad for the cooldown. Asking in the channel still works. */
export async function dismissVariations(c: VariationClick, slackUserId: string | null): Promise<VariationResult> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO ad_variation_requests (client_id, ad_id, ad_name, ad_count, daily_budget, target_cpa, source, requested_by, status)
     VALUES ($1, $2, $2, $3, $4, 0, '{}', $5, 'dismissed') RETURNING id`,
    [c.clientId, c.adId, c.count, c.daily, slackUserId]
  )
  return { ok: true, requestId: rows[0].id, summary: `:heavy_minus_sign: New versions dismissed by <@${slackUserId}>. To bring it back, tag Kado here with the ad's name or image.` }
}

export async function requestVariations(c: Omit<VariationClick, 'verb'>, slackUserId: string | null): Promise<VariationResult> {
  const asked = await recentRequest(c.clientId, c.adId)
  if (asked && asked.status !== 'dismissed') return { ok: false, message: `New versions of this ad were already asked for on ${asked.asked_on}. Nothing was started this time.` }
  const cfg = await metaConfig(c.clientId)
  if (!cfg) return { ok: false, message: 'No Meta ad account is connected for this client.' }
  const { name, account, read: raw } = await fetchAd(cfg, c.adId)
  if (account !== cfg.account) return { ok: false, message: "That ad isn't in this client's ad account." }
  if (!raw.ok) return { ok: false, message: raw.why }
  const cpa = await testCpa(c.clientId, await getClientTarget(c.clientId))
  if (!cpa) return { ok: false, message: 'No target cost per purchase for this client yet.' }
  // The new versions' ad set must be funded before anything is made (2026-12-16).
  const fund = await checkFunding({ clientId: c.clientId, ads: c.count, targetCpa: cpa, adsetDaily: c.daily })
  if (!fund.ok) return { ok: false, message: `Not started: ${fundingText(fund)}` }
  const { hashes: _h, url: _u, ...keep } = raw.source
  const source: VariationSource = { ...keep, ...(await saveImages(cfg, raw.source)) }
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO ad_variation_requests (client_id, ad_id, ad_name, ad_count, daily_budget, target_cpa, source, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING id`,
    [c.clientId, c.adId, name, c.count, c.daily, cpa, JSON.stringify(source), slackUserId]
  )
  if (!rows[0]) return { ok: false, message: 'New versions of this ad were just asked for. Nothing was started twice.' }
  const when = await startAgent()
  return {
    ok: true,
    requestId: rows[0].id,
    summary:
      `:art: *${versions(c.count)}* of \`${esc(name)}\` asked for${slackUserId ? ` by <@${slackUserId}>` : ''} · $${c.daily}/day for ${TEST_DAYS} days. ` +
      `Posted here for approval ${when}.`,
  }
}

/** The message after a press: the cost line becomes what happened, the buttons go. */
export function requestedMessage(
  message: { text?: string; blocks?: { block_id?: string }[]; attachments?: unknown[] },
  adId: string,
  line: string
): Record<string, unknown> | null {
  const blocks = message.blocks ?? []
  if (!blocks.some((b) => b.block_id === `varact:${adId}`)) return null
  const next = blocks
    .filter((b) => b.block_id !== `varact:${adId}`)
    .map((b) => (b.block_id === `${VAR_PREFIX}:${adId}` ? { type: 'section', block_id: b.block_id, text: { type: 'mrkdwn', text: line } } : b))
  return { replace_original: true, text: message.text ?? '', blocks: next, ...(message.attachments ? { attachments: message.attachments } : {}) }
}

// ---------- the creative agent's side ----------

interface RequestRow {
  id: string
  client_id: string
  client_name: string
  ad_name: string
  ad_count: number
  daily_budget: string
  source: VariationSource & { claim?: { run: string; at: string } }
  status: string
  posted_at?: string | Date | null
  adset_id: string | null
  reject_note: string | null
}

const OPEN = `(r.status = 'queued' OR (r.status = 'made' AND r.posted_at IS NULL))`
const SELECT = `SELECT r.*, c.name AS client_name FROM ad_variation_requests r JOIN clients c ON c.id = r.client_id`

/**
 * A run takes a request before working on it, so two runs never work on the
 * same one. The claim lapses after 45 minutes (a run that died), and is
 * dropped when the versions post, fail or are rejected.
 */
const FREE = (run: string) => `(r.source->'claim' IS NULL OR r.source->'claim'->>'run' = ${run} OR (r.source->'claim'->>'at')::timestamptz < NOW() - INTERVAL '45 minutes')`
export async function claimVariationRequest(clientId: string, requestId: string, run: string): Promise<boolean> {
  if (!UUID_RE.test(requestId)) return false
  const { rows } = await db.query(
    `UPDATE ad_variation_requests r SET source = r.source || jsonb_build_object('claim', jsonb_build_object('run', $3::text, 'at', NOW()))
     WHERE r.id = $1 AND r.client_id = $2 AND ${OPEN} AND ${FREE('$3::text')} RETURNING r.id`,
    [requestId, clientId, run.slice(0, 100)]
  )
  return rows.length > 0
}
const claimedByOther = (claim: { run: string; at: string } | undefined, run?: string) =>
  !!claim && claim.run !== run && Date.now() - new Date(claim.at).getTime() < 45 * 60_000

/** Requests still to do: not written yet, or written but not posted for approval (a run that stopped halfway). */
export async function listVariationRequests() {
  const { rows } = await db.query<RequestRow>(`${SELECT} WHERE ${OPEN} ORDER BY r.requested_at`)
  const out = []
  for (const r of rows) {
    const { rows: ads } = r.adset_id
      ? await db.query(
          `SELECT concept_id, format, hook_type, presentation, scene, on_image_headline, on_image_extra, primary_text, ad_headline, ad_description, landing_url, products,
                  image_url IS NOT NULL AND image_url_916 IS NOT NULL AS has_images
           FROM creative_concepts WHERE adset_id = $1 ORDER BY concept_id`,
          [r.adset_id]
        )
      : { rows: [] }
    const made = r.status === 'made'
    const { claim, ...source } = r.source
    out.push({
      in_progress: claimedByOther(claim),
      request_id: r.id,
      client_id: r.client_id,
      client_name: r.client_name,
      ad_name: r.ad_name,
      ads_wanted: r.ad_count,
      source,
      reject_note: r.reject_note,
      next: made ? (r.source.kind === 'catalog' ? 'POST /creative/approvals' : 'check the saved headline and description against the live site (wrong: write them again), finish the images that are missing, then POST /creative/approvals') : 'write the versions',
      adset_id: made ? r.adset_id : null,
      ads: made ? ads : [],
      // The round the team turned down: don't repeat these hooks.
      rejected_ads: made ? [] : ads,
    })
  }
  return out
}

const norm = (s: string | null | undefined) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** A catalog version is text only: Kado fills in what describes an image, so the checks and the log still work. */
function catalogAd(a: BatchAdInput, src: VariationSource): BatchAdInput {
  const text = typeof a?.primary_text === 'string' ? a.primary_text : ''
  return {
    ...a,
    format: 'big_headline', presentation: 'hero_cutout', background_hex: '#FFFFFF', scene: null, on_image_extra: [], elements: [],
    // There's no image text: the opening words stand in for the hook.
    on_image_headline: text.trim().split(/\s+/).slice(0, 8).join(' '),
    ad_headline: a?.ad_headline || src.ad_headline,
    ad_description: a?.ad_description || src.ad_description,
    landing_url: src.landing_url,
    products: [{ handle: 'catalog', title: 'Each person sees their own products', url: src.landing_url }],
  } as BatchAdInput
}

export interface SavedVariations { ok: boolean; errors: string[]; warnings: string[]; saved: boolean; adsetId?: string; ads?: string[] }

/** Checks and saves one request's versions as their own pending ad set for the TEST campaign. */
export async function saveVariations(clientId: string, requestId: string, input: BatchAdInput[], dryRun: boolean, run?: string): Promise<SavedVariations> {
  const errors: string[] = []
  const warnings: string[] = []
  const fail = (e: string): SavedVariations => ({ ok: false, errors: [e], warnings, saved: false })
  if (!UUID_RE.test(requestId)) return fail('No such request for this client.')
  const { rows } = await db.query<RequestRow>(`${SELECT} WHERE r.id = $1 AND r.client_id = $2`, [requestId, clientId])
  const req = rows[0]
  if (!req) return fail('No such request for this client.')
  // Written but never posted: a better version may replace it.
  const unposted = req.status === 'made' && !req.posted_at
  if (claimedByOther(req.source.claim, run)) return fail('Another run is already working on this request. Leave it alone.')
  if (req.status !== 'queued' && !unposted) return fail(`This request is already ${req.status}.`)
  if (!Array.isArray(input) || input.length !== req.ad_count) return fail(`This request needs exactly ${req.ad_count} ad(s).`)
  const catalog = req.source.kind === 'catalog'
  const audience: Audience = req.source.audience ?? 'COLD'
  const ads = catalog ? input.map((a) => catalogAd(a, req.source)) : input

  const s = await getSettings(clientId)
  const launch = addDays(etToday(), 1)
  const { rows: old } = req.adset_id && !unposted
    ? await db.query<{ on_image_headline: string }>(`SELECT on_image_headline FROM creative_concepts WHERE adset_id = $1`, [req.adset_id])
    : { rows: [] }
  const rejected = new Set(old.map((o) => norm(o.on_image_headline)))
  // V<k>: the next free number this week, rejected rounds included.
  const prefix = variationAdName({ launchDate: launch, audience, source: 1, n: 1, format: 'review', hook: 'question' }).split('_V1_')[0]
  const { rows: taken } = await db.query<{ concept_id: string }>(
    `SELECT concept_id FROM creative_concepts WHERE client_id = $1 AND starts_with(concept_id, $2)`,
    [clientId, `${prefix}_V`]
  )
  const k = 1 + Math.max(0, ...taken.map((t) => Number(/^\d+/.exec(t.concept_id.slice(prefix.length + 2))?.[0] ?? 0)))

  const heads = new Set<string>()
  const checked: CheckedAd[] = []
  ads.forEach((ad, i) => {
    const at = `Version ${i + 1}`
    const f = checkAdFields(ad, at, s)
    // A catalog ad may run without a description, like its original.
    errors.push(...(catalog ? f.errors.filter((e) => !e.endsWith('ad_description required.')) : f.errors))
    warnings.push(...f.warnings)
    if (f.unusable) return
    const h = norm(ad.on_image_headline)
    if (heads.has(h)) errors.push(`${at}: same ${catalog ? 'opening line' : 'on-image headline'} as another version. Each one needs its own hook.`)
    if (rejected.has(h)) errors.push(`${at}: the team already turned down "${ad.on_image_headline}"${req.reject_note ? ` ("${req.reject_note}")` : ''}. Write a new hook.`)
    heads.add(h)
    // A competitor rebuild was written for the client already: its copy may run as is.
    if (req.source.kind !== 'competitor' && norm(ad.primary_text) === norm(req.source.primary_text)) errors.push(`${at}: primary text is the same as ${req.ad_name}'s. Write new primary text for the new hook.`)
    if (ad.presentation !== ads[0].presentation || norm(ad.scene) !== norm(ads[0].scene)) {
      errors.push(`${at}: all versions keep ${req.ad_name}'s look (same presentation and scene). Only the hook changes.`)
    }
    const conceptId = variationAdName({ launchDate: launch, audience, source: k, n: i + 1, format: ad.format, hook: ad.hook, catalog })
    if (!isTestAdName(conceptId)) errors.push(`${at}: built an invalid name ${conceptId}.`)
    checked.push({ ...ad, iterates_concept_id: null, relaunch_of: null, concept_id: conceptId, closest: null })
  })
  if (errors.length) return { ok: false, errors, warnings, saved: false }
  const names = checked.map((c) => c.concept_id)
  if (dryRun) return { ok: true, errors, warnings, saved: false, ads: names }

  const batch: BatchCheck = {
    ok: true,
    errors,
    warnings,
    plan: null as never, // not part of the weekly plan or its budget
    adsets: [
      {
        name: variationAdsetName({ launchDate: launch, audience, source: k, adName: req.ad_name }),
        slot: null, is_iteration: true, angle: '', angle_id: null, daily_budget: Number(req.daily_budget), ads: checked,
      },
    ],
  }
  if (unposted) await dropAdset(req.adset_id, 'Replaced before it was posted')
  const { adsetIds } = await saveBatch(clientId, { launch_date: launch, audience, adsets: [] }, batch)
  await db.query(
    `UPDATE creative_adsets SET variation_request_id = $2, redo_of = $3::uuid,
       redo_round = COALESCE((SELECT o.redo_round + 1 FROM creative_adsets o WHERE o.id = $3::uuid), 0) WHERE id = $1`,
    [adsetIds[0], req.id, req.adset_id]
  )
  await db.query(`UPDATE ad_variation_requests SET status = 'made', adset_id = $2, error = NULL WHERE id = $1`, [req.id, adsetIds[0]])
  return { ok: true, errors, warnings, saved: true, adsetId: adsetIds[0], ads: names }
}

/** Saved versions that will never be posted: closed, so they don't sit as "waiting for approval". */
async function dropAdset(adsetId: string | null, why: string): Promise<void> {
  if (!adsetId) return
  await db.query(`UPDATE creative_adsets SET status = 'rejected', reject_note = $2 WHERE id = $1 AND status = 'pending_approval' AND slack_ts IS NULL`, [adsetId, why])
}

/** The agent couldn't make them: close the request, so the buttons come back in the next brief. */
export async function failVariationRequest(clientId: string, requestId: string, reason: string, run?: string): Promise<{ adName: string } | null> {
  if (!UUID_RE.test(requestId)) return null
  const { rows } = await db.query<{ ad_name: string; adset_id: string | null }>(
    `UPDATE ad_variation_requests r SET status = 'failed', error = $3, source = r.source - 'claim' WHERE r.id = $1 AND r.client_id = $2 AND ${OPEN} AND ${FREE('$4::text')} RETURNING r.ad_name, r.adset_id`,
    [requestId, clientId, reason.slice(0, 1000), run ?? '']
  )
  if (rows[0]) await dropAdset(rows[0].adset_id, 'The agent could not finish it')
  return rows[0] ? { adName: rows[0].ad_name } : null
}
