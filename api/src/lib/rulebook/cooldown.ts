import { db } from '../../db'
import { RULE_DEFAULTS, RuleSettings } from './defaults'
import { getRuleSettings } from './settings'
import type { BudgetChange } from './types'

// Budget cooldown (spec 2026-12-14): one budget change at a time, at most 20%,
// then 72 hours before the next. Kado changes AND Ads Manager changes count:
// the 15-minute snapshot job (lib/budgetSnapshots.ts) logs Ads Manager edits
// into budget_changes with via = 'ads_manager', so they land in the same list.
// Every budget button runs through guardBudgetChange() before Meta is touched,
// and a card in cooldown shows "Next change allowed Tue Dec 16, 2:05 PM ET"
// instead of its buttons.

type CooldownSettings = Pick<RuleSettings, 'cooldownHours' | 'maxChangePct'>

/** "Tue Dec 16, 2:05 PM ET" */
export function etLabel(d: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).formatToParts(d)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return `${get('weekday')} ${get('month')} ${get('day')}, ${get('hour')}:${get('minute')} ${get('dayPeriod')} ET`
}

/** Latest change time (ms), ignoring rows with a bad timestamp. */
function latestChange(changes: BudgetChange[]): number | null {
  let latest: number | null = null
  for (const c of changes) {
    const t = Date.parse(c.at)
    if (Number.isFinite(t) && (latest === null || t > latest)) latest = t
  }
  return latest
}

export interface CooldownStatus {
  inCooldown: boolean
  /** When the next change is allowed (null = now, nothing on record or already past). */
  nextAt: Date | null
  /** "Next change allowed Tue Dec 16, 2:05 PM ET", or null when a change is allowed now. */
  label: string | null
}

export function cooldownStatus(changes: BudgetChange[], now: Date, s: CooldownSettings = RULE_DEFAULTS): CooldownStatus {
  const latest = latestChange(changes)
  if (latest === null) return { inCooldown: false, nextAt: null, label: null }
  const next = latest + s.cooldownHours * 3600000
  if (next <= now.getTime()) return { inCooldown: false, nextAt: null, label: null }
  const nextAt = new Date(next)
  return { inCooldown: true, nextAt, label: `Next change allowed ${etLabel(nextAt)}` }
}

export type ChangeCheck = { ok: true } | { ok: false; reason: 'cooldown' | 'too_big'; message: string; nextAt?: Date }

/**
 * Can this budget go from `before` to `after` now? Refuses inside the cooldown,
 * and refuses a step bigger than maxChangePct (20%) unless `allowFull` (the
 * Learning Limited "Move the full budget" pick).
 */
export function checkBudgetChange(
  i: { before: number | null; after: number | null; changes: BudgetChange[]; now: Date; allowFull?: boolean },
  s: CooldownSettings = RULE_DEFAULTS
): ChangeCheck {
  const cd = cooldownStatus(i.changes, i.now, s)
  if (cd.inCooldown) {
    return { ok: false, reason: 'cooldown', nextAt: cd.nextAt!, message: `This budget changed in the last ${s.cooldownHours} hours (in Kado or Ads Manager). ${cd.label}. Nothing was changed.` }
  }
  if (!i.allowFull && i.before !== null && i.after !== null && i.before > 0) {
    const step = Math.abs(i.after / i.before - 1)
    if (step > s.maxChangePct + 0.005) {
      return {
        ok: false,
        reason: 'too_big',
        message: `That is a ${Math.round(step * 100)}% change. Budgets move at most ${Math.round(s.maxChangePct * 100)}% at a time. Nothing was changed.`,
      }
    }
  }
  return { ok: true }
}

/** Budget changes (Kado and Ads Manager) for these objects in the last 14 days, oldest first. */
export async function loadBudgetChanges(clientId: string, objectIds: string[]): Promise<Map<string, BudgetChange[]>> {
  const out = new Map<string, BudgetChange[]>()
  const ids = [...new Set(objectIds.filter(Boolean))]
  if (!ids.length) return out
  const { rows } = await db.query<{ object_id: string; created_at: Date | string; before_daily: string | null; after_daily: string | null }>(
    `SELECT object_id, created_at, before_daily, after_daily FROM budget_changes
     WHERE client_id = $1 AND object_id = ANY($2::text[]) AND created_at > NOW() - INTERVAL '14 days'
     ORDER BY created_at`,
    [clientId, ids]
  )
  for (const r of rows) {
    const list = out.get(r.object_id) ?? []
    list.push({
      at: new Date(r.created_at).toISOString(),
      before: r.before_daily === null ? null : Number(r.before_daily),
      after: r.after_daily === null ? null : Number(r.after_daily),
    })
    out.set(r.object_id, list)
  }
  return out
}

/** "Next change allowed ..." per object still in cooldown (others are left out). */
export async function cooldownLabels(clientId: string, objectIds: string[], now: Date = new Date()): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const ids = objectIds.filter(Boolean)
  if (!ids.length) return out
  const [changes, s] = await Promise.all([loadBudgetChanges(clientId, ids), getRuleSettings(clientId)])
  for (const id of ids) {
    const st = cooldownStatus(changes.get(id) ?? [], now, s)
    if (st.label) out.set(id, st.label)
  }
  return out
}

/** The check every budget button runs right before Meta is changed. */
export async function guardBudgetChange(
  clientId: string,
  objectId: string,
  before: number | null,
  after: number | null,
  opts: { allowFull?: boolean; now?: Date } = {}
): Promise<ChangeCheck> {
  const [changes, s] = await Promise.all([loadBudgetChanges(clientId, [objectId]), getRuleSettings(clientId)])
  return checkBudgetChange({ before, after, changes: changes.get(objectId) ?? [], now: opts.now ?? new Date(), allowFull: opts.allowFull }, s)
}
