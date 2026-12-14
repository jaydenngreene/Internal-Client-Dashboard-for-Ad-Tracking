import { db } from '../../db'
import { EtDate, etDateOf } from './etDate'

// Meta learning state per ad set (2026-12-14, migration 125). Read from
// meta_delivery_status, which every ad cost sync refreshes for each ad set
// that is active or had spend in the last 30 days.
//
// "Significant edit" = Meta's last_sig_edit_ts, or a budget change made in
// Kado (budget_changes) or in Ads Manager (Kado saw daily_budget change
// between syncs), whichever is latest. Rules treat an ad set edited in the
// last SIG_EDIT_DAYS days as back in learning.

export type LearningState = 'learning' | 'limited' | 'learned' | 'unknown'

export interface LearningInfo {
  state: LearningState
  /** Latest significant edit (Meta's or a budget change), null when none is known. */
  lastSignificantEdit: Date | null
  /** ET day the ad set was created. */
  createdDate: EtDate | null
  /** Ad set daily budget; null when the budget lives on the campaign (CBO) or is lifetime. */
  dailyBudget: number | null
  budgetLevel: 'campaign' | 'adset' | null
  /** Targets a custom (warm) audience. */
  warm: boolean
  /** Kado's copy is older than STALE_HOURS: don't act on it. */
  stale: boolean
  /** Edited within SIG_EDIT_DAYS days. */
  recentlyEdited: boolean
  effectiveStatus: string | null
}

export const SIG_EDIT_DAYS = 3
export const STALE_HOURS = 30

export function learningState(status: string | null | undefined): LearningState {
  if (!status) return 'unknown'
  const s = status.toUpperCase()
  if (s === 'FAIL' || s.includes('LIMITED')) return 'limited'
  if (s === 'LEARNING') return 'learning'
  if (s === 'SUCCESS') return 'learned'
  return 'unknown'
}

export interface LearningRow {
  entity_id: string
  learning_status: string | null
  last_sig_edit_at: Date | string | null
  budget_changed_at: Date | string | null
  kado_budget_change_at: Date | string | null
  created_time: Date | string | null
  daily_budget: string | number | null
  budget_level: string | null
  uses_custom_audience: boolean | null
  checked_at: Date | string | null
  effective_status: string | null
}

const toDate = (v: Date | string | null | undefined): Date | null => {
  if (!v) return null
  const d = v instanceof Date ? v : new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

/** Pure part of getLearningStatus. */
export function learningFromRow(r: LearningRow, now: Date = new Date()): LearningInfo {
  const edits = [toDate(r.last_sig_edit_at), toDate(r.budget_changed_at), toDate(r.kado_budget_change_at)].filter(
    (d): d is Date => d !== null
  )
  const lastSignificantEdit = edits.length ? new Date(Math.max(...edits.map((d) => d.getTime()))) : null
  const created = toDate(r.created_time)
  const checked = toDate(r.checked_at)
  const budget = r.daily_budget === null || r.daily_budget === undefined ? null : Number(r.daily_budget)
  return {
    state: learningState(r.learning_status),
    lastSignificantEdit,
    createdDate: created ? etDateOf(created) : null,
    dailyBudget: budget !== null && Number.isFinite(budget) && budget > 0 ? budget : null,
    budgetLevel: r.budget_level === 'campaign' || r.budget_level === 'adset' ? r.budget_level : null,
    warm: r.uses_custom_audience === true,
    stale: !checked || now.getTime() - checked.getTime() > STALE_HOURS * 3_600_000,
    recentlyEdited: !!lastSignificantEdit && now.getTime() - lastSignificantEdit.getTime() < SIG_EDIT_DAYS * 86_400_000,
    effectiveStatus: r.effective_status,
  }
}

export async function getLearningStatus(clientId: string, now: Date = new Date()): Promise<Map<string, LearningInfo>> {
  const { rows } = await db.query<LearningRow>(
    `SELECT m.entity_id, m.learning_status, m.last_sig_edit_at, m.budget_changed_at, m.created_time,
            m.daily_budget, m.budget_level, m.uses_custom_audience, m.checked_at, m.effective_status,
            (SELECT MAX(b.created_at) FROM budget_changes b
              WHERE b.client_id = m.client_id AND b.platform = 'facebook_ads' AND b.object_id IN (m.entity_id, m.campaign_id)
            ) AS kado_budget_change_at
     FROM meta_delivery_status m
     WHERE m.client_id = $1 AND m.level = 'adset'`,
    [clientId]
  )
  return new Map(rows.map((r) => [r.entity_id, learningFromRow(r, now)]))
}
