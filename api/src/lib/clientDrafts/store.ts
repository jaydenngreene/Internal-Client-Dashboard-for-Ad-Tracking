import { db } from '../../db'
import type { SlackImage } from '../slackCharts'

// Client message drafts (migration 150). Every client-facing Slack message is
// saved here first and only reaches the client after a team member presses
// Approve & send in the gcg- channel. See lib/clientDrafts/index.ts.

export const DRAFT_KINDS = ['weekly_summary', 'monthly_recap', 'goal_hit', 'record_day', 'record_week', 'winning_ad', 'ica_questions'] as const
export type DraftKind = (typeof DRAFT_KINDS)[number]

export type DraftStatus = 'pending' | 'sending' | 'sent' | 'skipped' | 'expired' | 'manual'

export interface DraftPayload {
  images?: SlackImage[]
  icaRunId?: string
  /** One-time lines this draft carries (e.g. 'net_sales_basis'), so the next draft knows once it's delivered. */
  notes?: string[]
}

export interface DraftEdit {
  by: string
  at: string
  text: string
}

export interface Draft {
  id: string
  client_id: string
  kind: DraftKind
  dedupe_key: string
  text: string
  original_text: string
  payload: DraftPayload
  status: DraftStatus
  team_channel: string | null
  team_ts: string | null
  edits: DraftEdit[]
  decided_by: string | null
  decided_at: Date | null
  sent_at: Date | null
  reminded_at: Date | null
  error: string | null
  created_at: Date
}

export const REMIND_AFTER_HOURS = 24
export const EXPIRE_AFTER_HOURS = 48

/**
 * Saves a draft, once: the same client + kind + key returns the draft that's
 * already there (created = false), so a retried job never makes two.
 */
export async function insertDraft(input: { clientId: string; kind: DraftKind; dedupeKey: string; text: string; payload?: DraftPayload }): Promise<{ draft: Draft; created: boolean }> {
  const { rows } = await db.query<Draft>(
    `INSERT INTO client_message_drafts (client_id, kind, dedupe_key, text, original_text, payload)
     VALUES ($1, $2, $3, $4, $4, $5::jsonb)
     ON CONFLICT (client_id, kind, dedupe_key) DO NOTHING
     RETURNING *`,
    [input.clientId, input.kind, input.dedupeKey, input.text, JSON.stringify(input.payload ?? {})]
  )
  if (rows[0]) return { draft: rows[0], created: true }
  const { rows: existing } = await db.query<Draft>(
    `SELECT * FROM client_message_drafts WHERE client_id = $1 AND kind = $2 AND dedupe_key = $3`,
    [input.clientId, input.kind, input.dedupeKey]
  )
  return { draft: existing[0], created: false }
}

export async function getDraft(id: string): Promise<Draft | null> {
  const { rows } = await db.query<Draft>(`SELECT * FROM client_message_drafts WHERE id = $1`, [id])
  return rows[0] ?? null
}

export async function setCard(id: string, status: 'pending' | 'manual', channel: string | null, ts: string | null, error: string | null = null): Promise<void> {
  await db.query(
    `UPDATE client_message_drafts SET status = $2, team_channel = $3, team_ts = $4, error = $5, updated_at = NOW() WHERE id = $1`,
    [id, status, channel, ts, error]
  )
}

/**
 * Approve: claims the draft for sending in one atomic step, so two clicks
 * (or two people) send it once. null = someone else already did, or it's
 * no longer pending.
 */
export async function claimForSend(id: string, slackUserId: string, kadoUserId: string | null): Promise<Draft | null> {
  const { rows } = await db.query<Draft>(
    `UPDATE client_message_drafts
     SET status = 'sending', decided_by = $2, decided_by_user_id = $3, decided_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND status = 'pending'
     RETURNING *`,
    [id, slackUserId, kadoUserId]
  )
  return rows[0] ?? null
}

export async function markSent(id: string): Promise<Draft | null> {
  const { rows } = await db.query<Draft>(
    `UPDATE client_message_drafts SET status = 'sent', sent_at = NOW(), error = NULL, updated_at = NOW()
     WHERE id = $1 AND status = 'sending' RETURNING *`,
    [id]
  )
  return rows[0] ?? null
}

/** Who decided a draft Kado sent on its own (the weekly update, 2026-12-21). */
export const AUTO_SENDER = 'kado-auto'

/**
 * Auto-send (weekly update, 2026-12-21): claims any draft that hasn't been
 * sent yet (new, a copy-and-share "manual" one, pending or expired) and puts
 * the latest text and charts on it. null = already sent or being sent, so a
 * rerun or a restart never posts it twice.
 */
export async function claimForAutoSend(id: string, text: string, payload: DraftPayload): Promise<Draft | null> {
  const { rows } = await db.query<Draft>(
    `UPDATE client_message_drafts
     SET status = 'sending', text = $2, payload = $3::jsonb, decided_by = $4, decided_by_user_id = NULL, decided_at = NOW(), error = NULL, updated_at = NOW()
     WHERE id = $1 AND status NOT IN ('sent', 'sending')
     RETURNING *`,
    [id, text, JSON.stringify(payload), AUTO_SENDER]
  )
  return rows[0] ?? null
}

/** The auto-send failed: kept as a copy-and-share draft with the error, so a later run can try again. */
export async function failAutoSend(id: string, error: string): Promise<void> {
  await db.query(
    `UPDATE client_message_drafts SET status = 'manual', error = $2, updated_at = NOW() WHERE id = $1 AND status = 'sending'`,
    [id, error.slice(0, 1000)]
  )
}

/** The weekly draft for this week's key that never reached the client (catch-up after a restart). */
export async function unsentDraft(clientId: string, kind: DraftKind, dedupeKey: string): Promise<Draft | null> {
  const { rows } = await db.query<Draft>(
    `SELECT * FROM client_message_drafts
     WHERE client_id = $1 AND kind = $2 AND dedupe_key = $3 AND status IN ('pending', 'manual', 'expired')`,
    [clientId, kind, dedupeKey]
  )
  return rows[0] ?? null
}

/** The send failed: back to pending so Approve can be pressed again. */
export async function releaseClaim(id: string, error: string): Promise<void> {
  await db.query(
    `UPDATE client_message_drafts SET status = 'pending', decided_by = NULL, decided_by_user_id = NULL, decided_at = NULL, error = $2, updated_at = NOW()
     WHERE id = $1 AND status = 'sending'`,
    [id, error.slice(0, 1000)]
  )
}

export async function skipDraft(id: string, slackUserId: string, kadoUserId: string | null): Promise<Draft | null> {
  const { rows } = await db.query<Draft>(
    `UPDATE client_message_drafts
     SET status = 'skipped', decided_by = $2, decided_by_user_id = $3, decided_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id, slackUserId, kadoUserId]
  )
  return rows[0] ?? null
}

/** Edit: only while pending. Every version is kept in `edits` (who, when ET-stamped by the reader, what). */
export async function recordEdit(id: string, text: string, slackUserId: string): Promise<Draft | null> {
  const { rows } = await db.query<Draft>(
    `UPDATE client_message_drafts
     SET text = $2, edits = edits || jsonb_build_array(jsonb_build_object('by', $3::text, 'at', NOW(), 'text', $2::text)), updated_at = NOW()
     WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id, text, slackUserId]
  )
  return rows[0] ?? null
}

/** What the 15-minute sweep should do with a pending draft right now. */
export function sweepAction(d: Pick<Draft, 'status' | 'created_at' | 'reminded_at'>, now: Date): 'remind' | 'expire' | null {
  if (d.status !== 'pending') return null
  const hours = (now.getTime() - new Date(d.created_at).getTime()) / 3_600_000
  if (hours >= EXPIRE_AFTER_HOURS) return 'expire'
  if (hours >= REMIND_AFTER_HOURS && !d.reminded_at) return 'remind'
  return null
}

export async function listPending(): Promise<Draft[]> {
  const { rows } = await db.query<Draft>(`SELECT * FROM client_message_drafts WHERE status = 'pending' ORDER BY created_at`)
  return rows
}

/** Once only: false if another sweep got there first. */
export async function markReminded(id: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE client_message_drafts SET reminded_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'pending' AND reminded_at IS NULL`,
    [id]
  )
  return (rowCount ?? 0) > 0
}

/** Expired, never sent. null if it was approved or skipped in the meantime. */
export async function markExpired(id: string): Promise<Draft | null> {
  const { rows } = await db.query<Draft>(
    `UPDATE client_message_drafts SET status = 'expired', updated_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id]
  )
  return rows[0] ?? null
}
