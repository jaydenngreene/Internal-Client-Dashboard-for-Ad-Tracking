import { slackSend } from '../slackPost'
import { checkFunding, fundingBlocks, testTargetCpa } from './funding'
import { addDays, etToday } from '../metrics/etDate'
import { db } from '../../db'
import { SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { weekCode } from './naming'
import { rejectAdset } from './store'
import { checkBuildSetup, gapLines, SetupGap } from './setupCheck'
import { Reason, slackScoreLine } from './scoring'
import { scoreAdsetsSafely } from './scoringStore'

// Creative testing approvals in Slack (2026-12-11). One post per ad set in the
// client's TEAM channel (never a client channel), with every ad's image and
// copy, three dropdowns (daily budget, launch day, landing page) and
// Approve / Reject. Approve saves the picks and queues the ad set for the Meta
// builder; Reject needs a reason, keeps the ad set in the log and makes the
// slot owe a redo (store.rejectAdset). Clicks arrive at /slack/interactions.

export const ACTION_PREFIX = 'cta'
/** Budget changes are capped at +/-20% (Step 6: never raise more than 20% at once). */
export const BUDGET_STEPS = [0.8, 0.9, 1, 1.1, 1.2] as const

export interface ApprovalAd {
  concept_id: string
  format: string
  hook_type: string
  on_image_headline: string
  on_image_extra?: string[]
  elements?: string[]
  primary_text: string
  ad_headline: string
  ad_description: string
  landing_url: string
  products: { title?: string; handle: string }[]
  compliance: string
  compliance_note: string | null
  image_url: string | null
  image_url_916: string | null
  relaunch_of?: string | null
  /** Iterations: the proven ad whose image this reuses with a new hook. */
  iterates_concept_id?: string | null
  /** Pre-launch score (scoring.ts): advice only, never blocks the approval. */
  score?: number | null
  score_confidence?: string | null
  score_reasons?: Reason[] | null
}
export interface ApprovalAdset {
  id: string
  client_id: string
  client_name: string
  name: string
  /** The week's iteration ad set (new hooks on proven ads), not an angle slot. */
  is_iteration?: boolean
  /** New versions of a winning ad, asked for in Slack (variations.ts): that ad's name and the request. */
  version_of?: string | null
  variation_request_id?: string | null
  version_kind?: 'image' | 'catalog' | 'competitor' | null
  /** Retargeting and catalog versions run to the original ad set's audience: that ad set and the ad. */
  version_adset_id?: string | null
  version_adset_name?: string | null
  version_ad_id?: string | null
  /** Creative testing is on for this client. Off: an approved ad set waits. */
  testing_on?: boolean
  angle: string | null
  audience: string
  launch_date: string
  daily_budget: number | null
  redo_round: number
  status: string
  ads: ApprovalAd[]
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
const money = (n: number) => `$${n.toFixed(2)}`
export const dayLabel = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })

/** Launch days the approver can pick: the planned day and later days in the same week (names carry the week). */
export function launchChoices(planned: string): string[] {
  const week = weekCode(planned)
  const out: string[] = []
  for (let i = 0; i < 7; i++) {
    const d = addDays(planned, i)
    if (weekCode(d) === week) out.push(d)
  }
  return out
}

/**
 * Launch days for one ad set. New versions are asked for any day and their
 * names carry the version number, so they can start any of the next 7 days;
 * the week's batches stay in their planned week.
 */
export function launchDays(a: Pick<ApprovalAdset, 'launch_date' | 'variation_request_id'>, tomorrow = addDays(etToday(), 1)): string[] {
  if (!a.variation_request_id) return launchChoices(a.launch_date)
  const first = a.launch_date < tomorrow ? tomorrow : a.launch_date
  return Array.from({ length: 7 }, (_, i) => addDays(first, i))
}

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const START_FILLER = /^(please|pls|start|starts|starting|launch|launches|run|begin|go|live|make|it|this|these|the|them|ads?|i|want|to|on|for|at|approved?|next|12|12am|am|midnight|et|st|nd|rd|th|202\d)$/

/**
 * A start day typed in the box with Approve ("Tuesday", "start Dec 15",
 * "12/15"). Only a note that is nothing but a day counts, and only a day this
 * ad set can launch on. Null = not understood, so nothing is approved.
 */
export function typedLaunchDay(note: string, days: string[], tomorrow: string): string | null {
  let t = ` ${note.toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, '$1')} `
  const found = new Set<string>()
  const take = (re: RegExp, match: (m: string[]) => string | undefined) => {
    t = t.replace(re, (...m) => {
      found.add(match(m.map(String)) ?? 'none')
      return ' '
    })
  }
  take(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m) => days.find((d) => d === m[0]))
  take(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g, (m) => days.find((d) => Number(d.slice(5, 7)) === Number(m[1]) && Number(d.slice(8)) === Number(m[2])))
  take(/\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/g, (m) =>
    days.find((d) => Number(d.slice(5, 7)) === MONTH_NAMES.indexOf(m[1].slice(0, 3)) + 1 && Number(d.slice(8)) === Number(m[2])))
  take(/\b(sun|mon|tue|wed|thu|fri|sat)(?:s|nes|rs|ur|r)?(?:day)?\b/g, (m) =>
    days.find((d) => DAY_NAMES[new Date(`${d}T12:00:00Z`).getUTCDay()].startsWith(m[1])))
  take(/\btomorrow\b/g, () => days.find((d) => d === tomorrow))
  const rest = t.split(/[^a-z0-9$]+/).filter((w) => w && !START_FILLER.test(w))
  const [day] = [...found]
  return found.size === 1 && day !== 'none' && !rest.length ? day : null
}

export function homeUrl(landing: string): string | null {
  try {
    return `${new URL(landing).origin}/`
  } catch {
    return null
  }
}

const opt = (text: string, value: string) => ({ text: { type: 'plain_text', text: cut(text, 75) }, value })

/** The approval post: header, every ad, the three dropdowns, a reason box and the buttons. */
export function approvalBlocks(a: ApprovalAdset, gaps: SetupGap[] = []): unknown[] {
  const blocks: unknown[] = []
  const budget = a.daily_budget ?? 0
  const redo = a.redo_round > 0 ? ` · *Redo ${a.redo_round}*` : ''
  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text:
        `:art: *Creative test for approval: ${esc(a.client_name)}*${redo}\n` +
        `*${esc(a.name)}*\n${a.version_of ? a.version_kind === 'competitor' ? `*${esc(a.version_of.replace(/^Competitor /, ''))} rebuild:* from the competitor creative post, extra test budget, its own ad set` : `*New versions of \`${esc(a.version_of)}\`:* ${a.version_kind === 'catalog' ? 'new text, same product cards' : 'new hooks, same look'}, extra test budget${a.version_adset_name ? ` · same audience as \`${esc(a.version_adset_name)}\`` : ''}` : a.is_iteration ? '*Iterations:* new hooks on proven ads, same images' : `Angle: *${esc(a.angle ?? 'n/a')}*`} · ${a.audience} · launches ${dayLabel(a.launch_date)} 12AM ET · ${money(budget)}/day · ${a.ads.length} ads`,
    },
  })
  a.ads.forEach((ad, i) => {
    blocks.push({ type: 'divider' })
    const products = ad.products.map((p) => p.title || p.handle).join(', ')
    const flags = [
      ad.compliance === 'needs_client_approval' ? ':warning: *Needs client approval before launch*' : null,
      ad.compliance === 'revised' && ad.compliance_note ? `_Compliance fix: ${esc(ad.compliance_note)}_` : null,
      ad.relaunch_of ? `_Relaunch of unread ad ${esc(ad.relaunch_of)}_` : null,
      ad.iterates_concept_id ? `_New hook on ${esc(ad.iterates_concept_id)}'s image_` : null,
    ].filter(Boolean)
    const scoreLine = slackScoreLine({ score: ad.score ?? null, confidence: ad.score_confidence ?? null, reasons: ad.score_reasons ?? null })
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: cut(
          `*Ad ${i + 1}: ${esc(ad.concept_id)}*\n` +
            (scoreLine ? `_${esc(scoreLine)}_\n` : '') +
            (a.version_kind === 'catalog' ? '' : `On image: *${esc(ad.on_image_headline)}*${ad.on_image_extra?.length ? ` + ${ad.on_image_extra.map((l) => `"${esc(l)}"`).join(', ')}` : ''}\n`) +
            (ad.elements?.length ? `Testing: ${ad.elements.join(', ').replace(/_/g, ' ')}\n` : '') +
            `Primary text: ${esc(ad.primary_text)}\n` +
            `Headline: *${esc(ad.ad_headline)}* · Description: ${esc(ad.ad_description)}\n` +
            `Products: ${esc(products)} · <${ad.landing_url}|Landing page>` +
            (flags.length ? `\n${flags.join('\n')}` : ''),
          2900
        ),
      },
    })
    if (a.version_kind === 'catalog') {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: 'Catalog ad: Meta shows each person their own products.' }] })
    } else if (ad.image_url && /^https:\/\//.test(ad.image_url)) {
      blocks.push({ type: 'image', image_url: ad.image_url, alt_text: cut(`${ad.concept_id} feed 4:5`, 1900) })
    } else {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: ':hourglass: Image not attached yet.' }] })
    }
    if (ad.image_url_916 && /^https:\/\//.test(ad.image_url_916)) {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `<${ad.image_url_916}|Story 9:16 version>` }] })
    }
  })

  blocks.push({ type: 'divider' })
  if (gaps.length) {
    blocks.push({
      type: 'section',
      block_id: `${ACTION_PREFIX}_setup:${a.id}`,
      text: { type: 'mrkdwn', text: cut(`:warning: *Fix before approving*\n${gapLines(gaps)}\n_Kado checks again when you press Approve._`, 2900) },
    })
  }
  const budgetOpts = BUDGET_STEPS.map((m) =>
    opt(m === 1 ? `${money(budget)}/day (as planned)` : `${money(Math.round(budget * m * 100) / 100)}/day (${m > 1 ? '+' : ''}${Math.round((m - 1) * 100)}%)`, `b:${m}`)
  )
  const dayOpts = launchDays(a).map((d, i) => opt(`${dayLabel(d)}${i === 0 ? ' (as planned)' : ''}`, `d:${d}`))
  const home = homeUrl(a.ads[0]?.landing_url ?? '')
  const landOpts = [opt("Each ad's product page (as written)", 'l:product'), ...(home ? [opt(`Home page (${home})`, 'l:home')] : [])]
  blocks.push({
    type: 'actions',
    block_id: `${ACTION_PREFIX}_picks:${a.id}`,
    elements: [
      { type: 'static_select', action_id: `${ACTION_PREFIX}:pick_budget:${a.id}`, options: budgetOpts, initial_option: budgetOpts[2], placeholder: { type: 'plain_text', text: 'Daily budget' } },
      { type: 'static_select', action_id: `${ACTION_PREFIX}:pick_day:${a.id}`, options: dayOpts, initial_option: dayOpts[0], placeholder: { type: 'plain_text', text: 'Launch day' } },
      { type: 'static_select', action_id: `${ACTION_PREFIX}:pick_land:${a.id}`, options: landOpts, initial_option: landOpts[0], placeholder: { type: 'plain_text', text: 'Landing page' } },
    ],
  })
  blocks.push({
    type: 'input',
    block_id: `${ACTION_PREFIX}_note:${a.id}`,
    optional: true,
    label: { type: 'plain_text', text: 'Rejecting: type the reason. Approving: leave empty, or type a start day (like Tuesday)' },
    element: { type: 'plain_text_input', action_id: `${ACTION_PREFIX}:note:${a.id}`, multiline: true },
  })
  blocks.push({
    type: 'actions',
    block_id: `${ACTION_PREFIX}_decide:${a.id}`,
    elements: [
      { type: 'button', style: 'primary', action_id: `${ACTION_PREFIX}:approve:${a.id}`, value: a.id, text: { type: 'plain_text', text: 'Approve' } },
      {
        type: 'button', style: 'danger', action_id: `${ACTION_PREFIX}:reject:${a.id}`, value: a.id, text: { type: 'plain_text', text: 'Reject (redo)' },
        confirm: {
          title: { type: 'plain_text', text: 'Reject this ad set?' },
          text: { type: 'plain_text', text: 'It stays in the log and the agent makes new ads for this slot from your reason.' },
          confirm: { type: 'plain_text', text: 'Reject' },
          deny: { type: 'plain_text', text: 'Cancel' },
        },
      },
    ],
  })
  return blocks
}

// ---------- reading a click ----------

type StateValues = Record<string, Record<string, { selected_option?: { value?: string } | null; value?: string | null }>>

export interface Decision {
  kind: 'approve' | 'reject'
  adsetId: string
  budgetMultiplier: number
  launchDate: string | null
  landing: 'product' | 'home'
  note: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Approve / Reject click plus the dropdown and reason values Slack sends with it. Null for anything else (dropdown changes included). */
export function decodeDecision(actionId: string, state: StateValues | undefined): Decision | null {
  const [prefix, kind, adsetId] = actionId.split(':')
  if (prefix !== ACTION_PREFIX || (kind !== 'approve' && kind !== 'reject') || !UUID_RE.test(adsetId ?? '')) return null
  let budgetMultiplier = 1
  let launchDate: string | null = null
  let landing: 'product' | 'home' = 'product'
  let note = ''
  for (const block of Object.values(state ?? {})) {
    for (const [aid, v] of Object.entries(block ?? {})) {
      const [, what, id] = aid.split(':')
      if (id !== adsetId) continue
      const val = v?.selected_option?.value ?? ''
      if (what === 'pick_budget' && val.startsWith('b:')) {
        const m = Number(val.slice(2))
        if ((BUDGET_STEPS as readonly number[]).includes(m)) budgetMultiplier = m
      }
      if (what === 'pick_day' && /^d:\d{4}-\d{2}-\d{2}$/.test(val)) launchDate = val.slice(2)
      if (what === 'pick_land' && val === 'l:home') landing = 'home'
      if (what === 'note') note = String(v?.value ?? '').trim()
    }
  }
  return { kind, adsetId, budgetMultiplier, launchDate, landing, note }
}

/**
 * Who can Approve / Reject (Jayden, 2026-12-11): Jayden, Slack workspace
 * admins and owners, and media buyers. Media buyers are the members of a
 * Slack user group (KADO_SLACK_MEDIA_BUYER_GROUP, default handle
 * "media-buyers"). Admin and group checks need the Kado Slack app's bot
 * token (KADO_SLACK_BOT_TOKEN, scopes users:read and usergroups:read).
 * KADO_CREATIVE_APPROVERS adds Slack member ids directly (Jayden's goes here).
 * With none of it set, nobody can decide: approvals fail closed.
 */
export function inApproverList(slackUserId: string, env = process.env.KADO_CREATIVE_APPROVERS): boolean {
  return (env ?? '').split(',').map((s) => s.trim()).filter(Boolean).includes(slackUserId)
}

const CACHE_MS = 10 * 60 * 1000
const groupCaches = new Map<string, { at: number; members: Set<string> }>()
const adminCache = new Map<string, { at: number; admin: boolean }>()

async function slackApi(method: string, token: string, params: Record<string, string>): Promise<Record<string, any>> {
  const res = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${token}` } })
  const json = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!json.ok) throw new Error(`Slack ${method} failed: ${json.error ?? res.status}`)
  return json
}

async function isSlackAdmin(slackUserId: string, token: string): Promise<boolean> {
  const now = Date.now()
  const cached = adminCache.get(slackUserId)
  if (cached && now - cached.at < CACHE_MS) return cached.admin
  const u = await slackApi('users.info', token, { user: slackUserId }).catch(() => null)
  const admin = !!(u?.user?.is_admin || u?.user?.is_owner || u?.user?.is_primary_owner)
  adminCache.set(slackUserId, { at: now, admin })
  return admin
}

async function inSlackGroup(slackUserId: string, token: string, handleRaw: string): Promise<boolean> {
  const handle = handleRaw.replace(/^@/, '')
  const now = Date.now()
  let cached = groupCaches.get(handle)
  if (!cached || now - cached.at > CACHE_MS) {
    const groups = await slackApi('usergroups.list', token, {}).catch(() => null)
    const g = (groups?.usergroups ?? []).find((x: { handle?: string }) => x.handle === handle)
    const members = g ? await slackApi('usergroups.users.list', token, { usergroup: g.id }).catch(() => null) : null
    cached = { at: now, members: new Set<string>(members?.users ?? []) }
    groupCaches.set(handle, cached)
  }
  return cached.members.has(slackUserId)
}

export async function isApprover(slackUserId: string): Promise<boolean> {
  if (!slackUserId) return false
  if (inApproverList(slackUserId)) return true
  const token = process.env.KADO_SLACK_BOT_TOKEN
  if (!token) return false
  if (await isSlackAdmin(slackUserId, token)) return true
  return inSlackGroup(slackUserId, token, process.env.KADO_SLACK_MEDIA_BUYER_GROUP ?? 'media-buyers')
}

// ---------- data ----------

export async function loadApprovalAdset(adsetId: string): Promise<ApprovalAdset | null> {
  const { rows } = await db.query(
    `SELECT s.id, s.client_id, cl.name AS client_name, s.name, s.is_iteration, a.name AS angle, s.audience, s.launch_date::text AS launch_date,
            s.daily_budget::float AS daily_budget, s.redo_round, s.status,
            s.variation_request_id, vr.ad_name AS version_of, vr.ad_id AS version_ad_id, vr.source->>'kind' AS version_kind,
            vr.source->>'adset_id' AS version_adset_id, vr.source->>'adset_name' AS version_adset_name, COALESCE(cs.enabled, FALSE) AS testing_on,
            COALESCE(json_agg(json_build_object(
              'concept_id', c.concept_id, 'format', c.format, 'hook_type', c.hook_type, 'on_image_headline', c.on_image_headline, 'on_image_extra', c.on_image_extra, 'elements', c.elements,
              'primary_text', c.primary_text, 'ad_headline', c.ad_headline, 'ad_description', c.ad_description,
              'landing_url', c.landing_url, 'products', c.products, 'compliance', c.compliance, 'compliance_note', c.compliance_note,
              'image_url', c.image_url, 'image_url_916', c.image_url_916, 'relaunch_of', c.relaunch_of,
              'iterates_concept_id', c.iterates_concept_id,
              'score', c.score, 'score_confidence', c.score_confidence, 'score_reasons', c.score_reasons
            ) ORDER BY c.concept_id) FILTER (WHERE c.id IS NOT NULL), '[]') AS ads
     FROM creative_adsets s
     JOIN clients cl ON cl.id = s.client_id
     LEFT JOIN creative_angles a ON a.id = s.angle_id
     LEFT JOIN creative_concepts c ON c.adset_id = s.id
     LEFT JOIN ad_variation_requests vr ON vr.id = s.variation_request_id
     LEFT JOIN creative_settings cs ON cs.client_id = s.client_id
     WHERE s.id = $1
     GROUP BY s.id, cl.name, a.name, vr.id, cs.enabled`,
    [adsetId]
  )
  const r = rows[0]
  return r ? ({ ...r, daily_budget: r.daily_budget === null ? null : Number(r.daily_budget), redo_round: Number(r.redo_round) } as ApprovalAdset) : null
}

/** Post one approval message per ad set to the client's team channel. */
export async function postApprovals(clientId: string, adsetIds: string[]): Promise<{ posted: number; skipped: string | null }> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) return { posted: 0, skipped: 'No team Slack webhook set for this client' }
  let posted = 0
  // Ads saved before scoring existed (or whose scoring failed) get a score now.
  await scoreAdsetsSafely(clientId, adsetIds, { onlyUnscored: true })
  for (const id of adsetIds) {
    const a = await loadApprovalAdset(id)
    if (!a || a.client_id !== clientId || a.status !== 'pending_approval') continue
    const gaps = await checkBuildSetup(a).catch((err) => {
      console.error('[creative] setup check failed', err)
      return []
    })
    const res = await slackSend(cfg.teamUrl, {
        unfurl_links: false,
        unfurl_media: false,
        text: `Creative test for approval: ${a.name}`,
        blocks: approvalBlocks(a, gaps),
        attachments: [{ color: SLACK_COLORS.creative, fallback: 'Creative test approval', blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'Creative test · approve or reject' }] }] }],
      })
    if (!res.ok) throw new Error(`Slack approval post failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`)
    if (a.variation_request_id) await db.query(`UPDATE ad_variation_requests SET posted_at = NOW(), source = source - 'claim' WHERE id = $1`, [a.variation_request_id])
    posted++
  }
  return { posted, skipped: null }
}

export type ApplyResult = { ok: true; summary: string } | { ok: false; message: string; blocks?: Record<string, unknown>[] }

/** Save an Approve or Reject. Approve only from pending_approval, in one statement. */
export async function applyDecision(d: Decision, slackUserId: string): Promise<ApplyResult> {
  const a = await loadApprovalAdset(d.adsetId)
  if (!a) return { ok: false, message: 'That ad set no longer exists.' }
  if (a.status !== 'pending_approval') return { ok: false, message: `This ad set was already decided (${a.status.replace('_', ' ')}).` }
  const by = slackUserId ? `slack:${slackUserId}` : null

  if (d.kind === 'reject') {
    if (!d.note) return { ok: false, message: 'Type a reason in the box first, so the agent knows what to change in the redo.' }
    try {
      await rejectAdset(a.client_id, a.id, d.note, by)
    } catch (e) {
      return { ok: false, message: (e as Error).message }
    }
    if (a.variation_request_id) {
      // Back to the creative agent with the reason: same count, same budget.
      await db.query(`UPDATE ad_variation_requests SET status = 'queued', reject_note = $2, posted_at = NULL, source = source - 'claim' WHERE id = $1`, [a.variation_request_id, d.note])
      const { startAgent } = await import('./variations')
      const when = await startAgent()
      return { ok: true, summary: `:x: *Rejected* by <@${slackUserId}>: ${esc(d.note)}\nThe agent makes ${a.ads.length} new one${a.ads.length === 1 ? '' : 's'} from your note and posts here ${when}.` }
    }
    return { ok: true, summary: `:x: *Rejected* by <@${slackUserId}>: ${esc(d.note)}\nThe agent will redo this slot with ${a.ads.length} new ads.` }
  }

  // New versions are asked for any day, so a late approval starts tomorrow: the
  // test days count from when the ads really run.
  const tomorrow = addDays(etToday(), 1)
  const days = launchDays(a, tomorrow)
  const typed = d.note ? typedLaunchDay(d.note, days, tomorrow) : null
  // Never approve past a note Kado can't follow.
  if (d.note && !typed) {
    return {
      ok: false,
      message: `Not approved yet. With Approve, the box only takes a start day, from ${dayLabel(days[0])} to ${dayLabel(days[days.length - 1])} (for example "${dayLabel(days[days.length - 1])}"). Fix or clear it and press Approve again. To change the ads, press Reject.`,
    }
  }
  // Anything Meta needs that's missing stops it here, before it's half built.
  const gaps = await checkBuildSetup(a)
  if (gaps.length) return { ok: false, message: `*Not approved yet. Fix this first, then press Approve again:*\n${gapLines(gaps)}` }
  const picked = typed ?? (d.launchDate && days.includes(d.launchDate) ? d.launchDate : a.launch_date)
  const launch = a.variation_request_id && picked < tomorrow ? tomorrow : picked
  const budget = a.daily_budget === null ? null : Math.round(a.daily_budget * d.budgetMultiplier * 100) / 100
  // Never approve an ad set the budget can't pay for (2026-12-16): the card offers moves and a raise.
  const fund = await checkFunding({ clientId: a.client_id, ads: a.ads.length, targetCpa: await testTargetCpa(a.client_id, a.audience), adsetDaily: budget })
  if (!fund.ok) {
    return { ok: false, message: fund.message, blocks: fundingBlocks(a.name, fund, { adsetId: a.id, decision: { m: d.budgetMultiplier, l: launch, h: d.landing } }) }
  }
  const res = await db.query(
    `UPDATE creative_adsets SET status = 'approved', daily_budget = $2, launch_date = $3::date, decided_by = $4, decided_at = NOW()
     WHERE id = $1 AND status = 'pending_approval'`,
    [a.id, budget, launch, by]
  )
  if (!res.rowCount) return { ok: false, message: 'This ad set was already decided.' }
  await db.query(`UPDATE creative_concepts SET launch_date = $2::date WHERE adset_id = $1`, [a.id, launch])
  await scoreAdsetsSafely(a.client_id, [a.id], { onlyUnscored: true })
  const home = homeUrl(a.ads[0]?.landing_url ?? '')
  if (d.landing === 'home' && home) await db.query(`UPDATE creative_concepts SET landing_url = $2 WHERE adset_id = $1`, [a.id, home])
  const changes = [
    budget !== null ? `${money(budget)}/day${d.budgetMultiplier !== 1 ? ` (${d.budgetMultiplier > 1 ? '+' : ''}${Math.round((d.budgetMultiplier - 1) * 100)}%)` : ''}` : null,
    `launches ${dayLabel(launch)} 12AM ET`,
    d.landing === 'home' && home ? 'landing: home page' : "landing: each ad's product page",
  ].filter(Boolean)
  return { ok: true, summary: `:white_check_mark: *Approved* by <@${slackUserId}> · ${changes.join(' · ')}\n${a.testing_on === false ? 'Creative testing is off for this client, so this waits. Kado builds it in Meta once testing is on.' : 'Kado builds it in Meta next.'}` }
}

/** The message after a decision: the ads stay, the dropdowns and buttons become one line saying what happened. */
export function decidedMessage(message: { text?: string; blocks?: { block_id?: string; type?: string }[]; attachments?: unknown[] }, summary: string): Record<string, unknown> {
  const blocks = (message.blocks ?? []).filter((b) => !String(b.block_id ?? '').startsWith(`${ACTION_PREFIX}_`))
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: summary } } as never)
  return { replace_original: true, text: message.text ?? '', blocks, ...(message.attachments ? { attachments: message.attachments } : {}) }
}
