/**
 * Weekly creative plan (Phase 2, 2026-12-14).
 *
 * On Monday the creative-testing agent proposes about 1.5x the week's angle
 * slots as concepts, ranked, each with evidence and one line on why it could
 * win. Kado checks them, saves them as creative_plan_items and posts them to
 * the team channel. A creative strategist (a person) approves, edits, rejects
 * or swaps each one in Slack. Edits and rejection reasons are saved so the
 * next plan learns from them.
 *
 * Nothing here changes the Thursday batch until a client's
 * creative_settings.plan_required is turned on (the switchover).
 */
import { db } from '../../db'
import { slackSend, SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { Evidence, validateEvidence } from './store'
import { addDays, EtDate } from '../metrics/etDate'

/** How far back the next plan reads: the last 9 weeks of plans. */
export const MEMORY_DAYS = 63

export const WP_PREFIX = 'wp'
export const WP_EDIT_VIEW = 'wp_edit'
export const WP_REJECT_VIEW = 'wp_reject'
export const WP_ANGLE_VIEW = 'wp_angle'
const MAX_CONCEPTS = 10

export interface PlanConceptInput {
  rank: number
  /** Name of an angle in the bank (proposed angles are fine: approving the concept accepts the angle). */
  angle: string
  concept: string
  format?: string
  hook?: string
  on_image_headline?: string
  primary_text_idea?: string
  /** Product handles. */
  products?: string[]
  evidence: Evidence[]
  why_it_could_win: string
}

export interface InspirationLink {
  brand: string
  ad_library_url: string
  note?: string
}

export interface PlanInput {
  /** The launch Monday, YYYY-MM-DD. */
  week_of: string
  concepts: PlanConceptInput[]
  inspiration?: InspirationLink[]
  /** Every unused strategist angle left out of the plan, with the reason. */
  skipped_strategist_angles?: { id: string; why: string }[]
}

export interface PlanAngle {
  id: string
  name: string
  status: string
  source: string | null
  /** A strategist angle no concept or plan item has used yet. */
  unused_strategist: boolean
}

export interface PlanContext {
  slots: number
  angles: PlanAngle[]
  /** Today in ET, YYYY-MM-DD. */
  today: string
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const dash = (s: string) => /[—–]/.test(s)

/** Most concepts a plan may hold: 1.5x the slots, rounded up, at least 2, at most 10. */
export function maxConcepts(slots: number): number {
  return Math.min(MAX_CONCEPTS, Math.max(2, Math.ceil(slots * 1.5)))
}

export function checkPlan(p: PlanInput, ctx: PlanContext): string[] {
  const errors: string[] = []
  const week = str(p?.week_of)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || Number.isNaN(Date.parse(`${week}T12:00:00Z`))) errors.push('week_of required: the launch Monday, YYYY-MM-DD.')
  else {
    if (new Date(`${week}T12:00:00Z`).getUTCDay() !== 1) errors.push(`week_of ${week} is not a Monday.`)
    if (week < ctx.today) errors.push(`week_of ${week} is in the past.`)
  }
  const concepts = Array.isArray(p?.concepts) ? p.concepts : []
  const slots = Math.max(1, ctx.slots)
  const max = maxConcepts(slots)
  if (concepts.length < slots || concepts.length > max) errors.push(`${concepts.length} concepts; this week has ${slots} slot${slots === 1 ? '' : 's'}, so send ${slots} to ${max}.`)

  const byName = new Map(ctx.angles.map((a) => [a.name.trim().toLowerCase(), a]))
  const ranks = new Set<number>()
  const usedAngles = new Set<string>()
  concepts.forEach((c, i) => {
    const at = `Concept ${i + 1}`
    if (!Number.isInteger(c?.rank) || c.rank < 1 || c.rank > concepts.length || ranks.has(c.rank)) errors.push(`${at}: rank must be a unique number from 1 to ${concepts.length}.`)
    else ranks.add(c.rank)
    const angle = byName.get(str(c?.angle).toLowerCase())
    if (!angle) errors.push(`${at}: angle "${str(c?.angle)}" is not in the angle bank. Add it first (as proposed, with evidence).`)
    else if (angle.status === 'retired') errors.push(`${at}: angle "${angle.name}" is retired.`)
    else usedAngles.add(angle.id)
    if (!str(c?.concept)) errors.push(`${at}: concept required.`)
    if (!str(c?.why_it_could_win) || str(c?.why_it_could_win).length > 300) errors.push(`${at}: why_it_could_win required, one line (300 characters at most).`)
    if (!Array.isArray(c?.evidence) || !c.evidence.length) errors.push(`${at}: at least one piece of evidence required.`)
    else {
      const e = validateEvidence(c.evidence, at)
      if (e) errors.push(e)
    }
    if (c?.products !== undefined && (!Array.isArray(c.products) || c.products.some((x) => typeof x !== 'string'))) errors.push(`${at}: products must be a list of product handles.`)
    for (const f of ['concept', 'format', 'hook', 'on_image_headline', 'primary_text_idea', 'why_it_could_win'] as const) {
      if (dash(str(c?.[f]))) errors.push(`${at}: ${f} has a dash (em or en). Use a comma, colon or period.`)
    }
  })

  const skipped = new Map((p?.skipped_strategist_angles ?? []).map((s) => [s?.id, str(s?.why)]))
  for (const a of ctx.angles.filter((x) => x.unused_strategist && !usedAngles.has(x.id))) {
    if (!skipped.get(a.id)) errors.push(`Strategist angle "${a.name}" isn't in the plan. Use it, or add it to skipped_strategist_angles with the reason.`)
  }

  for (const [i, l] of (p?.inspiration ?? []).entries()) {
    if (!/^https:\/\/(www\.)?facebook\.com\/ads\/library\/\?id=\d+$/.test(str(l?.ad_library_url))) errors.push(`Inspiration ${i + 1}: ad_library_url must be https://www.facebook.com/ads/library/?id=<number>.`)
    if (!str(l?.brand)) errors.push(`Inspiration ${i + 1}: brand required.`)
  }
  if ((p?.inspiration ?? []).length > 5) errors.push('At most 5 inspiration links a plan.')
  return errors
}

// ---------- data ----------

export async function planContext(clientId: string, slots: number, today: string): Promise<PlanContext> {
  const { rows } = await db.query<{ id: string; name: string; status: string; source: string | null; used: boolean }>(
    `SELECT a.id, a.name, a.status, a.source,
            (EXISTS (SELECT 1 FROM creative_concepts c WHERE c.angle_id = a.id)
              OR EXISTS (SELECT 1 FROM creative_plan_items p WHERE p.angle_id = a.id)) AS used
     FROM creative_angles a WHERE a.client_id = $1`,
    [clientId]
  )
  return {
    slots,
    today,
    angles: rows.map((r) => ({ id: r.id, name: r.name, status: r.status, source: r.source, unused_strategist: r.source === 'strategist' && r.status === 'untested' && !r.used })),
  }
}

export async function planExists(clientId: string, week: string): Promise<boolean> {
  const { rows } = await db.query(`SELECT 1 FROM creative_plan_items WHERE client_id = $1 AND week_of = $2 LIMIT 1`, [clientId, week])
  return rows.length > 0
}

export async function savePlan(clientId: string, p: PlanInput, ctx: PlanContext): Promise<string[]> {
  const byName = new Map(ctx.angles.map((a) => [a.name.trim().toLowerCase(), a]))
  const ids: string[] = []
  for (const c of [...p.concepts].sort((a, b) => a.rank - b.rank)) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO creative_plan_items (client_id, week_of, rank, angle_id, concept, format, hook, on_image_headline, primary_text_idea, products, evidence, why_it_could_win)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12) RETURNING id`,
      [
        clientId, p.week_of, c.rank, byName.get(str(c.angle).toLowerCase())?.id ?? null, str(c.concept), str(c.format) || null, str(c.hook) || null,
        str(c.on_image_headline) || null, str(c.primary_text_idea) || null, JSON.stringify(c.products ?? []), JSON.stringify(c.evidence), str(c.why_it_could_win),
      ]
    )
    ids.push(rows[0].id)
  }
  return ids
}

export interface PlanItemRow {
  id: string
  client_id: string
  week_of: string
  rank: number
  angle_id: string | null
  angle: string | null
  angle_source: string | null
  angle_status: string | null
  concept: string
  format: string | null
  hook: string | null
  on_image_headline: string | null
  primary_text_idea: string | null
  products: string[]
  evidence: Evidence[]
  why_it_could_win: string
  status: 'proposed' | 'approved' | 'edited' | 'rejected' | 'swapped_out' | 'built'
  strategist_edit: { before: Record<string, unknown>; after: Record<string, unknown> } | null
  reject_reason: string | null
  decided_by: string | null
}

export async function loadPlan(clientId: string, week: string): Promise<PlanItemRow[]> {
  const { rows } = await db.query<PlanItemRow>(
    `SELECT p.id, p.client_id, p.week_of::text AS week_of, p.rank, p.angle_id, a.name AS angle, a.source AS angle_source, a.status AS angle_status,
            p.concept, p.format, p.hook, p.on_image_headline, p.primary_text_idea, p.products, p.evidence, p.why_it_could_win,
            p.status, p.strategist_edit, p.reject_reason, p.decided_by
     FROM creative_plan_items p LEFT JOIN creative_angles a ON a.id = p.angle_id
     WHERE p.client_id = $1 AND p.week_of = $2 ORDER BY p.rank`,
    [clientId, week]
  )
  return rows
}

async function loadItem(itemId: string): Promise<PlanItemRow | null> {
  const { rows } = await db.query<{ client_id: string; week_of: string }>(`SELECT client_id, week_of::text AS week_of FROM creative_plan_items WHERE id = $1`, [itemId])
  if (!rows[0]) return null
  return (await loadPlan(rows[0].client_id, rows[0].week_of)).find((r) => r.id === itemId) ?? null
}

// ---------- Slack post ----------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const SOURCE_LABEL: Record<string, string> = { own_winner: 'our winners', customer_voice: 'customer voice', competitor: 'competitor', trend: 'trend', strategist: 'strategist' }
const STATUS_LABEL: Record<PlanItemRow['status'], string> = {
  proposed: '', approved: ':white_check_mark: Approved', edited: ':pencil2: Edited and approved', rejected: ':x: Rejected', swapped_out: ':arrows_counterclockwise: Swapped out', built: ':hammer: Built',
}

function evidenceLine(e: Evidence): string {
  const text = esc(cut(e.text, 220))
  const link = e.url ? ` <${e.url}|link>` : ''
  return `• _${e.kind}_: ${text}${link}`
}

function itemText(r: PlanItemRow, slots: number): string {
  const extra = r.rank > slots ? ' · _extra, swap it in if you like it more_' : ''
  const head = `*${r.rank}. ${esc(r.concept)}*${extra}\n*Angle:* ${esc(r.angle ?? 'unknown')}${r.angle_source ? ` (${SOURCE_LABEL[r.angle_source] ?? r.angle_source})` : ''}${r.angle_status === 'proposed' ? ' · new angle, approving accepts it' : ''}`
  const lines = [
    head,
    r.on_image_headline && `*On-image headline:* ${esc(r.on_image_headline)}`,
    r.primary_text_idea && `*Primary text idea:* ${esc(cut(r.primary_text_idea, 400))}`,
    r.products?.length ? `*Products:* ${esc(r.products.join(', '))}` : null,
    `*Why it could win:* ${esc(r.why_it_could_win)}`,
    `*Evidence:*\n${(r.evidence ?? []).slice(0, 4).map(evidenceLine).join('\n')}`,
  ].filter(Boolean)
  return cut(lines.join('\n'), 2900)
}

export function planBlocks(clientName: string, week: string, items: PlanItemRow[], slots: number, inspiration: InspirationLink[] = [], fundingLine: string | null = null): unknown[] {
  const open = items.filter((r) => r.status === 'proposed')
  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: cut(`Weekly creative plan · ${clientName} · week of ${week}`, 150) } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `${slots} slot${slots === 1 ? '' : 's'} this week. Ranks 1 to ${slots} get built Thursday once approved; the rest are extras you can swap in. Nothing is built until a creative strategist approves it.` }] },
  ]
  if (fundingLine) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: cut(fundingLine, 2900) }] })
  const extras = items.filter((r) => r.rank > slots && r.status === 'proposed')
  for (const r of items) {
    blocks.push({ type: 'divider' })
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: itemText(r, slots) } })
    if (r.status !== 'proposed') {
      const who = r.decided_by ? ` by <@${r.decided_by}>` : ''
      const why = r.status === 'rejected' && r.reject_reason ? `: _${esc(cut(r.reject_reason, 300))}_` : ''
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `${STATUS_LABEL[r.status]}${who}${why}` }] })
      continue
    }
    const elements: unknown[] = [
      { type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, action_id: `${WP_PREFIX}:approve:${r.id}:${slots}` },
      { type: 'button', text: { type: 'plain_text', text: 'Edit' }, action_id: `${WP_PREFIX}:edit:${r.id}:${slots}` },
      { type: 'button', style: 'danger', text: { type: 'plain_text', text: 'Reject' }, action_id: `${WP_PREFIX}:reject:${r.id}:${slots}` },
    ]
    const swapTo = extras.filter((x) => x.id !== r.id)
    if (r.rank <= slots && swapTo.length) {
      elements.push({
        type: 'static_select',
        action_id: `${WP_PREFIX}:swap:${r.id}:${slots}`,
        placeholder: { type: 'plain_text', text: 'Swap for...' },
        options: swapTo.map((x) => ({ text: { type: 'plain_text', text: cut(`${x.rank}. ${x.concept}`, 75) }, value: x.id })),
      })
    }
    blocks.push({ type: 'actions', elements })
  }
  if (inspiration.length) {
    blocks.push({ type: 'divider' })
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: cut(`:movie_camera: *Video and UGC inspiration* (links only: nothing is generated or briefed)\n${inspiration.map((l) => `• *${esc(l.brand)}* · <${l.ad_library_url}|Watch in Ad Library>${l.note ? ` · _${esc(cut(l.note, 200))}_` : ''}`).join('\n')}`, 2900) },
    })
  }
  blocks.push({ type: 'divider' })
  const footer: unknown[] = [{ type: 'button', text: { type: 'plain_text', text: 'Add an angle' }, action_id: `${WP_PREFIX}:angle:${items[0]?.client_id ?? ''}:${week}:${slots}` }]
  if (open.some((r) => r.rank <= slots)) footer.unshift({ type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Approve all remaining' }, action_id: `${WP_PREFIX}:all:${items[0]?.client_id ?? ''}:${week}:${slots}` })
  blocks.push({ type: 'actions', elements: footer })
  return blocks
}

const tag = (text: string) => [{ color: SLACK_COLORS.creative, fallback: text, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text }] }] }]

export function planMessage(clientName: string, week: string, items: PlanItemRow[], slots: number, inspiration: InspirationLink[] = [], fundingLine: string | null = null) {
  return {
    unfurl_links: false,
    unfurl_media: false,
    text: `Weekly creative plan · ${clientName} · week of ${week}`,
    blocks: planBlocks(clientName, week, items, slots, inspiration, fundingLine),
    attachments: tag('Weekly creative plan · creative strategists and account leads decide'),
  }
}

export async function postPlan(clientId: string, week: string, slots: number, inspiration: InspirationLink[] = [], fundingLine: string | null = null): Promise<{ ok: true } | { ok: false; error: string }> {
  const [{ teamUrl }, { rows }] = await Promise.all([getSlackConfig(clientId), db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId])])
  if (!teamUrl) return { ok: false, error: 'No team Slack channel set for this client' }
  const items = await loadPlan(clientId, week)
  const res = await slackSend(teamUrl, planMessage(rows[0]?.name ?? 'Client', week, items, slots, inspiration, fundingLine))
  return res.ok ? { ok: true } : { ok: false, error: (await res.text().catch(() => '')) || `HTTP ${res.status}` }
}

// ---------- strategist actions ----------

export type WPAction =
  | { kind: 'approve' | 'edit' | 'reject'; itemId: string; slots: number }
  | { kind: 'swap'; itemId: string; withId: string; slots: number }
  | { kind: 'all' | 'angle'; clientId: string; week: string; slots: number }

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

export function decodeWP(actionId: string, selected?: string | null): WPAction | null {
  let m = new RegExp(`^${WP_PREFIX}:(approve|edit|reject):(${UUID}):(\\d{1,2})$`, 'i').exec(actionId)
  if (m) return { kind: m[1] as 'approve' | 'edit' | 'reject', itemId: m[2], slots: Number(m[3]) }
  m = new RegExp(`^${WP_PREFIX}:swap:(${UUID}):(\\d{1,2})$`, 'i').exec(actionId)
  if (m) return selected && new RegExp(`^${UUID}$`, 'i').test(selected) ? { kind: 'swap', itemId: m[1], withId: selected, slots: Number(m[2]) } : null
  m = new RegExp(`^${WP_PREFIX}:(all|angle):(${UUID}):(\\d{4}-\\d{2}-\\d{2}):(\\d{1,2})$`, 'i').exec(actionId)
  if (m) return { kind: m[1] as 'all' | 'angle', clientId: m[2], week: m[3], slots: Number(m[4]) }
  return null
}

/** Accepting a concept on a proposed angle accepts the angle too. */
async function acceptAngle(angleId: string | null, userId: string) {
  if (!angleId) return
  await db.query(`UPDATE creative_angles SET status = 'untested', accepted_by = $2, accepted_at = NOW() WHERE id = $1 AND status = 'proposed'`, [angleId, userId])
}

export type Outcome = { ok: true; clientId: string; week: string } | { ok: false; message: string }

export async function approveItem(itemId: string, userId: string): Promise<Outcome> {
  const r = await loadItem(itemId)
  if (!r) return { ok: false, message: 'That concept is gone. Nothing changed.' }
  if (r.status !== 'proposed') return { ok: false, message: `Already decided (${r.status}).` }
  await db.query(`UPDATE creative_plan_items SET status = 'approved', decided_by = $2, decided_at = NOW() WHERE id = $1 AND status = 'proposed'`, [itemId, userId])
  await acceptAngle(r.angle_id, userId)
  return { ok: true, clientId: r.client_id, week: r.week_of }
}

export async function approveAll(clientId: string, week: string, slots: number, userId: string): Promise<Outcome> {
  const items = (await loadPlan(clientId, week)).filter((r) => r.status === 'proposed' && r.rank <= Math.max(1, slots))
  for (const r of items) await approveItem(r.id, userId)
  return { ok: true, clientId, week }
}

export async function rejectItem(itemId: string, reason: string, userId: string): Promise<Outcome> {
  const r = await loadItem(itemId)
  if (!r) return { ok: false, message: 'That concept is gone. Nothing changed.' }
  if (r.status !== 'proposed') return { ok: false, message: `Already decided (${r.status}).` }
  await db.query(
    `UPDATE creative_plan_items SET status = 'rejected', reject_reason = $2, decided_by = $3, decided_at = NOW() WHERE id = $1 AND status = 'proposed'`,
    [itemId, reason.trim(), userId]
  )
  return { ok: true, clientId: r.client_id, week: r.week_of }
}

export interface ItemEdit {
  concept: string
  on_image_headline: string
  primary_text_idea: string
  products: string[]
}

export async function editItem(itemId: string, after: ItemEdit, userId: string): Promise<Outcome> {
  const r = await loadItem(itemId)
  if (!r) return { ok: false, message: 'That concept is gone. Nothing changed.' }
  if (r.status !== 'proposed') return { ok: false, message: `Already decided (${r.status}).` }
  const before = { concept: r.concept, on_image_headline: r.on_image_headline, primary_text_idea: r.primary_text_idea, products: r.products }
  await db.query(
    `UPDATE creative_plan_items SET status = 'edited', concept = $2, on_image_headline = $3, primary_text_idea = $4, products = $5::jsonb,
       strategist_edit = $6::jsonb, decided_by = $7, decided_at = NOW() WHERE id = $1 AND status = 'proposed'`,
    [itemId, after.concept, after.on_image_headline || null, after.primary_text_idea || null, JSON.stringify(after.products), JSON.stringify({ before, after }), userId]
  )
  await acceptAngle(r.angle_id, userId)
  return { ok: true, clientId: r.client_id, week: r.week_of }
}

/** Swap a slot concept for an extra: the extra takes its rank and is approved; the other is swapped out. */
export async function swapItem(itemId: string, withId: string, userId: string): Promise<Outcome> {
  const [a, b] = await Promise.all([loadItem(itemId), loadItem(withId)])
  if (!a || !b || a.client_id !== b.client_id || a.week_of !== b.week_of) return { ok: false, message: 'Those concepts are not in the same plan. Nothing changed.' }
  if (a.status !== 'proposed' || b.status !== 'proposed') return { ok: false, message: 'One of them is already decided. Nothing changed.' }
  const conn = await db.connect()
  try {
    await conn.query('BEGIN')
    // Park a's rank first so the unique (client, week, rank) key never clashes.
    await conn.query(`UPDATE creative_plan_items SET rank = -rank WHERE id = $1`, [a.id])
    await conn.query(`UPDATE creative_plan_items SET rank = $2, status = 'approved', decided_by = $3, decided_at = NOW() WHERE id = $1`, [b.id, a.rank, userId])
    await conn.query(`UPDATE creative_plan_items SET rank = $2, status = 'swapped_out', decided_by = $3, decided_at = NOW() WHERE id = $1`, [a.id, b.rank, userId])
    await conn.query('COMMIT')
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    conn.release()
  }
  await acceptAngle(b.angle_id, userId)
  return { ok: true, clientId: a.client_id, week: a.week_of }
}

export interface StrategistAngle {
  name: string
  angle_type: string
  core_message: string
  why: string
}

export async function addStrategistAngle(clientId: string, a: StrategistAngle, userId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const { rowCount } = await db.query(
    `INSERT INTO creative_angles (client_id, name, angle_type, core_message, status, source, evidence, proposed_by, accepted_by, accepted_at)
     VALUES ($1, $2, $3, $4, 'untested', 'strategist', $5::jsonb, $6, $6, NOW())
     ON CONFLICT (client_id, name) DO NOTHING`,
    [clientId, a.name.trim(), a.angle_type, a.core_message.trim(), JSON.stringify([{ kind: 'strategist', text: a.why.trim() }]), userId]
  )
  return rowCount ? { ok: true } : { ok: false, message: `There's already an angle called "${a.name.trim()}".` }
}

/** The message after a decision, rebuilt from what's saved. */
export async function refreshedPlan(clientId: string, week: string, slots: number) {
  const [{ rows }, items] = await Promise.all([db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId]), loadPlan(clientId, week)])
  return { replace_original: true, ...planMessage(rows[0]?.name ?? 'Client', week, items, slots) }
}


// ---------- modals ----------

export function editModal(r: PlanItemRow, responseUrl: string, slots: number) {
  const input = (id: string, label: string, value: string | null, multiline = false, optional = false) => ({
    type: 'input', block_id: id, optional, label: { type: 'plain_text', text: label },
    element: { type: 'plain_text_input', action_id: 'v', multiline, ...(value ? { initial_value: value } : {}) },
  })
  return {
    type: 'modal',
    callback_id: `${WP_EDIT_VIEW}:${r.id}`,
    private_metadata: JSON.stringify({ responseUrl, slots }),
    title: { type: 'plain_text', text: 'Edit concept' },
    submit: { type: 'plain_text', text: 'Save and approve' },
    blocks: [
      input('concept', 'Concept', r.concept, true),
      input('headline', 'On-image headline', r.on_image_headline, false, true),
      input('primary', 'Primary text idea', r.primary_text_idea, true, true),
      input('products', 'Products (handles, comma separated)', (r.products ?? []).join(', '), false, true),
    ],
  }
}

export function rejectModal(itemId: string, responseUrl: string, slots: number) {
  return {
    type: 'modal',
    callback_id: `${WP_REJECT_VIEW}:${itemId}`,
    private_metadata: JSON.stringify({ responseUrl, slots }),
    title: { type: 'plain_text', text: 'Reject concept' },
    submit: { type: 'plain_text', text: 'Reject' },
    blocks: [{ type: 'input', block_id: 'reason', label: { type: 'plain_text', text: 'Why? The agent reads this before the next plan.' }, element: { type: 'plain_text_input', action_id: 'v', multiline: true } }],
  }
}

export const ANGLE_TYPE_OPTIONS = ['pain', 'desire', 'objection', 'use_case', 'identity', 'comparison', 'social_proof', 'gifting', 'seasonal']

export function angleModal(clientId: string, week: string, responseUrl: string, slots: number) {
  const input = (id: string, label: string, multiline = false) => ({ type: 'input', block_id: id, label: { type: 'plain_text', text: label }, element: { type: 'plain_text_input', action_id: 'v', multiline } })
  return {
    type: 'modal',
    callback_id: `${WP_ANGLE_VIEW}:${clientId}:${week}`,
    private_metadata: JSON.stringify({ responseUrl, slots }),
    title: { type: 'plain_text', text: 'Add an angle' },
    submit: { type: 'plain_text', text: 'Add' },
    blocks: [
      input('name', 'Name'),
      {
        type: 'input', block_id: 'type', label: { type: 'plain_text', text: 'Type' },
        element: { type: 'static_select', action_id: 'v', options: ANGLE_TYPE_OPTIONS.map((t) => ({ text: { type: 'plain_text', text: t.replace('_', ' ') }, value: t })) },
      },
      input('core', 'Core message (one sentence)', true),
      input('why', 'Why you think it could work', true),
    ],
  }
}

type ViewValues = Record<string, Record<string, { value?: string | null; selected_option?: { value?: string } | null }>>
const val = (v: ViewValues, block: string) => (v?.[block]?.v?.value ?? v?.[block]?.v?.selected_option?.value ?? '').trim()

/** Reads a submitted form. Returns Slack field errors, or the data. */
export function readEdit(v: ViewValues): { errors: Record<string, string> } | { edit: ItemEdit } {
  const edit: ItemEdit = {
    concept: val(v, 'concept'),
    on_image_headline: val(v, 'headline'),
    primary_text_idea: val(v, 'primary'),
    products: val(v, 'products').split(',').map((s) => s.trim()).filter(Boolean),
  }
  const errors: Record<string, string> = {}
  if (!edit.concept) errors.concept = 'Concept required.'
  for (const [k, b] of [['concept', 'concept'], ['on_image_headline', 'headline'], ['primary_text_idea', 'primary']] as const) {
    if (dash(edit[k])) errors[b] = 'No em or en dashes. Use a comma, colon or period.'
  }
  return Object.keys(errors).length ? { errors } : { edit }
}

export function readReject(v: ViewValues): { errors: Record<string, string> } | { reason: string } {
  const reason = val(v, 'reason')
  return reason.length < 3 ? { errors: { reason: 'Say why, so the next plan learns from it.' } } : { reason }
}

export function readAngle(v: ViewValues): { errors: Record<string, string> } | { angle: StrategistAngle } {
  const angle = { name: val(v, 'name'), angle_type: val(v, 'type'), core_message: val(v, 'core'), why: val(v, 'why') }
  const errors: Record<string, string> = {}
  if (!angle.name) errors.name = 'Name required.'
  if (!ANGLE_TYPE_OPTIONS.includes(angle.angle_type)) errors.type = 'Pick a type.'
  if (!angle.core_message) errors.core = 'Core message required.'
  if (!angle.why) errors.why = 'Say why.'
  return Object.keys(errors).length ? { errors } : { angle }
}

// ---------- what the next plan reads ----------

/** Recent plans plus the strategist's confirmed notes, edits and rejections, newest first. */
export async function strategistMemory(clientId: string, today: EtDate) {
  const [items, notes] = await Promise.all([
    db.query(
      `SELECT p.id, p.week_of::text AS week_of, p.rank, a.name AS angle, p.concept, p.status, p.strategist_edit, p.reject_reason, p.decided_at
       FROM creative_plan_items p LEFT JOIN creative_angles a ON a.id = p.angle_id
       WHERE p.client_id = $1 AND p.week_of >= $2::date ORDER BY p.week_of DESC, p.rank`,
      [clientId, addDays(today, -MEMORY_DAYS)]
    ),
    db.query(
      `SELECT c.concept_id, c.result, c.why_note, c.why_confirmed_at FROM creative_concepts c
       WHERE c.client_id = $1 AND c.why_confirmed_at IS NOT NULL ORDER BY c.why_confirmed_at DESC LIMIT 30`,
      [clientId]
    ),
  ])
  const decided = items.rows.filter((r: { status: string }) => r.status === 'edited' || r.status === 'rejected')
  return {
    planItems: items.rows,
    strategistNotes: [
      ...notes.rows.map((n: Record<string, unknown>) => ({ kind: 'why_note', concept_id: n.concept_id, result: n.result, note: n.why_note, at: n.why_confirmed_at })),
      ...decided.map((r: Record<string, any>) => r.status === 'rejected'
        ? { kind: 'rejected', week_of: r.week_of, angle: r.angle, concept: r.concept, reason: r.reject_reason, at: r.decided_at }
        : { kind: 'edited', week_of: r.week_of, angle: r.angle, before: r.strategist_edit?.before, after: r.strategist_edit?.after, at: r.decided_at }),
    ].sort((a, b) => String(b.at).localeCompare(String(a.at))),
  }
}
