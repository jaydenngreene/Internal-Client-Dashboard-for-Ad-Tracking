import { db } from '../../db'
import { RULE_DEFAULTS, RULE_SETTINGS_SPEC, RULE_SETTING_KEYS, RuleSettingKey, RuleSettings } from './defaults'

// Per-client rule settings (migration 135). Only overridden keys are stored;
// everything else follows defaults.ts, so a changed default reaches every
// client that didn't set its own value.

export type Overrides = Partial<RuleSettings>

const isKey = (k: string): k is RuleSettingKey => (RULE_SETTING_KEYS as string[]).includes(k)

/** Why a value can't be stored for this key, or null when it's fine. */
export function invalidValue(key: RuleSettingKey, value: unknown): string | null {
  const spec = RULE_SETTINGS_SPEC[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${key} must be a number`
  if ('int' in spec && spec.int && !Number.isInteger(value)) return `${key} must be a whole number`
  if (value < spec.min || value > spec.max) return `${key} must be between ${spec.min} and ${spec.max}`
  return null
}

/** Stored overrides, cleaned: unknown keys and bad values are dropped (a bad row never breaks the rules). */
export function parseOverrides(raw: unknown): Overrides {
  const out: Overrides = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isKey(k) && invalidValue(k, v) === null) out[k] = v as number
  }
  return out
}

export function mergeSettings(overrides: Overrides): RuleSettings {
  const out = { ...RULE_DEFAULTS }
  for (const k of RULE_SETTING_KEYS) {
    const v = overrides[k]
    if (v !== undefined) out[k] = v
  }
  // Warm accounts always tolerate at least the cold frequency.
  if (out.fatigueFrequencyWarm < out.fatigueFrequencyCold) out.fatigueFrequencyWarm = out.fatigueFrequencyCold
  return out
}

export interface PatchResult {
  next: Overrides
  changes: Array<{ key: RuleSettingKey; from: number | null; to: number | null }>
}

/**
 * Apply a PATCH body `{ overrides: { key: number | null } }`. null clears the
 * override (back to the default). Returns errors for unknown keys or values
 * out of range; nothing is applied when there are any.
 */
export function applyPatch(current: Overrides, body: unknown): { errors: string[] } | PatchResult {
  const patch = body && typeof body === 'object' ? (body as { overrides?: unknown }).overrides : undefined
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { errors: ['overrides must be an object of { key: number | null }'] }
  const errors: string[] = []
  const next: Overrides = { ...current }
  const changes: PatchResult['changes'] = []
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (!isKey(k)) {
      errors.push(`Unknown setting: ${k}`)
      continue
    }
    if (v === null) {
      if (next[k] !== undefined) changes.push({ key: k, from: next[k] ?? null, to: null })
      delete next[k]
      continue
    }
    const bad = invalidValue(k, v)
    if (bad) {
      errors.push(bad)
      continue
    }
    const value = v as number
    if (value === RULE_DEFAULTS[k]) {
      // Same as the default: store nothing, so later default changes still apply.
      if (next[k] !== undefined) changes.push({ key: k, from: next[k] ?? null, to: null })
      delete next[k]
      continue
    }
    if (next[k] !== value) changes.push({ key: k, from: next[k] ?? null, to: value })
    next[k] = value
  }
  if (errors.length) return { errors }
  return { next, changes }
}

export async function getRuleOverrides(clientId: string): Promise<Overrides> {
  const { rows } = await db.query<{ overrides: unknown }>(`SELECT overrides FROM client_rule_settings WHERE client_id = $1`, [clientId])
  return parseOverrides(rows[0]?.overrides)
}

export async function getRuleSettings(clientId: string): Promise<RuleSettings> {
  return mergeSettings(await getRuleOverrides(clientId))
}

export interface RuleSettingChange {
  key: string
  from: number | null
  to: number | null
  changedBy: string | null
  at: string
}

export async function getRuleSettingLog(clientId: string, limit = 20): Promise<RuleSettingChange[]> {
  const { rows } = await db.query<{ key: string; old_value: unknown; new_value: unknown; changed_by_label: string | null; created_at: Date }>(
    `SELECT key, old_value, new_value, changed_by_label, created_at FROM client_rule_settings_log
     WHERE client_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [clientId, limit]
  )
  const n = (v: unknown) => (typeof v === 'number' ? v : v === null || v === undefined ? null : Number(v))
  return rows.map((r) => ({ key: r.key, from: n(r.old_value), to: n(r.new_value), changedBy: r.changed_by_label, at: new Date(r.created_at).toISOString() }))
}

/** Save a patch and log each changed key. */
export async function saveRuleOverrides(
  clientId: string,
  result: PatchResult,
  by: { userId: string | null; label: string | null }
): Promise<void> {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO client_rule_settings (client_id, overrides, updated_at, updated_by)
       VALUES ($1, $2::jsonb, NOW(), $3)
       ON CONFLICT (client_id) DO UPDATE SET overrides = EXCLUDED.overrides, updated_at = NOW(), updated_by = EXCLUDED.updated_by`,
      [clientId, JSON.stringify(result.next), by.userId]
    )
    for (const c of result.changes) {
      await client.query(
        `INSERT INTO client_rule_settings_log (client_id, key, old_value, new_value, changed_by, changed_by_label)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)`,
        [clientId, c.key, JSON.stringify(c.from), JSON.stringify(c.to), by.userId, by.label]
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}
