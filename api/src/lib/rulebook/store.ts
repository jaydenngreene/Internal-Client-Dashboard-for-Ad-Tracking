import { db } from '../../db'
import type { RuleSettings } from './defaults'
import type { StoredVerdict } from './evaluate'
import { etToday } from '../metrics/etDate'
import type { EtDate } from '../metrics/etDate'
import { sourceChanged, type DecisionSource, type SourceChoice } from './source'
import type { RulebookTarget } from './target'
import type { RuleAction, RuleFact } from './types'

// Saved verdicts (step 3, 2026-12-14). rulebook_evaluate writes one set per
// client per ET morning; every card job, /daily and the brief read them.
// Nothing judges on its own any more: no verdict for today, no card.

export const EVALUATE_JOB = 'rulebook_evaluate'

export interface EvaluationRecord {
  clientId: string
  asOf: EtDate
  source: DecisionSource
  trackingRatio: number | null
  target: RulebookTarget
  settings: RuleSettings
  dataLabel: string
  verdicts: StoredVerdict[]
}

/** Replace the client's verdicts for asOf in one transaction. */
export async function saveEvaluation(r: EvaluationRecord): Promise<void> {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    await client.query(`DELETE FROM rule_verdicts WHERE client_id = $1 AND as_of = $2`, [r.clientId, r.asOf])
    for (const v of r.verdicts) {
      await client.query(
        `INSERT INTO rule_verdicts (client_id, as_of, level, entity_id, entity_name, campaign_id, campaign_name, adset_id,
           rule_id, rule_name, action, decision_source, numbers, other_numbers, step, new_daily_budget, recheck_on, options, blocked, details)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
         ON CONFLICT (client_id, as_of, level, entity_id, rule_id) DO NOTHING`,
        [
          r.clientId,
          r.asOf,
          v.level,
          v.entityId,
          v.entityName,
          v.campaignId,
          v.campaignName,
          v.adsetId,
          v.ruleId,
          v.ruleName,
          v.action,
          v.source,
          JSON.stringify(v.numbers),
          JSON.stringify(v.otherNumbers),
          v.step ?? null,
          v.newDailyBudget ?? null,
          v.recheckOn ?? null,
          v.options ?? null,
          v.blocked ?? null,
          JSON.stringify({ newWinner: v.newWinner ?? false, early: v.early ?? false, pairWith: v.pairWith ?? null, dailyBudget: v.dailyBudget ?? null, adsetName: v.adsetName ?? null }),
        ]
      )
    }
    await client.query(
      `INSERT INTO rule_evaluations (client_id, as_of, status, decision_source, tracking_ratio, target, settings, verdict_count, data_label, finished_at)
       VALUES ($1, $2, 'ok', $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (client_id, as_of) DO UPDATE SET status = 'ok', decision_source = EXCLUDED.decision_source,
         tracking_ratio = EXCLUDED.tracking_ratio, target = EXCLUDED.target, settings = EXCLUDED.settings,
         verdict_count = EXCLUDED.verdict_count, data_label = EXCLUDED.data_label, error = NULL, finished_at = NOW()`,
      [r.clientId, r.asOf, r.source, r.trackingRatio, JSON.stringify(r.target), JSON.stringify(r.settings), r.verdicts.length, r.dataLabel]
    )
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

export async function markEvaluationFailed(clientId: string, asOf: EtDate, error: string): Promise<void> {
  await db.query(
    `INSERT INTO rule_evaluations (client_id, as_of, status, error, finished_at) VALUES ($1, $2, 'failed', $3, NOW())
     ON CONFLICT (client_id, as_of) DO UPDATE SET status = 'failed', error = EXCLUDED.error, finished_at = NOW()`,
    [clientId, asOf, error.slice(0, 1000)]
  )
}

export interface SavedVerdict {
  asOf: EtDate
  level: 'ad' | 'adset' | 'campaign'
  entityId: string
  entityName: string | null
  campaignId: string | null
  campaignName: string | null
  adsetId: string | null
  adsetName: string | null
  ruleId: string
  ruleName: string
  action: RuleAction
  source: DecisionSource
  numbers: RuleFact[]
  otherNumbers: RuleFact[]
  step: number | null
  newDailyBudget: number | null
  recheckOn: EtDate | null
  options: string[]
  blocked: RuleAction | null
  newWinner: boolean
  early: boolean
  pairWith: { entityId: string; entityName: string; step: number; newDailyBudget: number | null } | null
  dailyBudget: number | null
}

interface VerdictRow {
  as_of: string
  level: SavedVerdict['level']
  entity_id: string
  entity_name: string | null
  campaign_id: string | null
  campaign_name: string | null
  adset_id: string | null
  rule_id: string
  rule_name: string
  action: RuleAction
  decision_source: DecisionSource
  numbers: RuleFact[] | null
  other_numbers: RuleFact[] | null
  step: string | null
  new_daily_budget: string | null
  recheck_on: string | null
  options: string[] | null
  blocked: RuleAction | null
  details: { newWinner?: boolean; early?: boolean; pairWith?: SavedVerdict['pairWith']; dailyBudget?: number | null; adsetName?: string | null } | null
}

const numOrNull = (v: string | null) => (v === null ? null : Number(v))

export function fromRow(r: VerdictRow): SavedVerdict {
  return {
    asOf: r.as_of,
    level: r.level,
    entityId: r.entity_id,
    entityName: r.entity_name,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    adsetId: r.adset_id,
    adsetName: r.details?.adsetName ?? null,
    ruleId: r.rule_id,
    ruleName: r.rule_name,
    action: r.action,
    source: r.decision_source,
    numbers: r.numbers ?? [],
    otherNumbers: r.other_numbers ?? [],
    step: numOrNull(r.step),
    newDailyBudget: numOrNull(r.new_daily_budget),
    recheckOn: r.recheck_on,
    options: r.options ?? [],
    blocked: r.blocked,
    newWinner: r.details?.newWinner === true,
    early: r.details?.early === true,
    pairWith: r.details?.pairWith ?? null,
    dailyBudget: r.details?.dailyBudget ?? null,
  }
}

const VERDICT_COLS = `as_of::text AS as_of, level, entity_id, entity_name, campaign_id, campaign_name, adset_id, rule_id, rule_name, action,
  decision_source, numbers, other_numbers, step, new_daily_budget, recheck_on::text AS recheck_on, options, blocked, details`

/** The client's verdicts for one ET day (today by default), optionally only some actions. */
export async function getVerdicts(clientId: string, opts: { asOf?: EtDate; actions?: RuleAction[] } = {}): Promise<SavedVerdict[]> {
  const asOf = opts.asOf ?? etToday()
  const params: unknown[] = [clientId, asOf]
  let where = `client_id = $1 AND as_of = $2`
  if (opts.actions?.length) {
    params.push(opts.actions)
    where += ` AND action = ANY($3)`
  }
  const { rows } = await db.query<VerdictRow>(`SELECT ${VERDICT_COLS} FROM rule_verdicts WHERE ${where} ORDER BY level, entity_name`, params)
  return rows.map(fromRow)
}

/** Today's verdicts for one ad, ad set or campaign (the Turn off re-check). */
export async function getTodaysVerdictsFor(clientId: string, entityId: string, asOf: EtDate = etToday()): Promise<SavedVerdict[]> {
  const { rows } = await db.query<VerdictRow>(
    `SELECT ${VERDICT_COLS} FROM rule_verdicts WHERE client_id = $1 AND as_of = $2 AND entity_id = $3`,
    [clientId, asOf, entityId]
  )
  return rows.map(fromRow)
}

export interface EvaluationStatus {
  asOf: EtDate
  status: 'ok' | 'failed'
  source: DecisionSource | null
  finishedAt: string | null
  target: RulebookTarget | null
  dataLabel: string | null
}

/** Latest finished evaluation for the client (any day), or null. */
export async function latestEvaluation(clientId: string): Promise<EvaluationStatus | null> {
  const { rows } = await db.query<{ as_of: string; status: 'ok' | 'failed'; decision_source: DecisionSource | null; finished_at: Date | null; target: RulebookTarget | null; data_label: string | null }>(
    `SELECT as_of::text AS as_of, status, decision_source, finished_at, target, data_label FROM rule_evaluations
     WHERE client_id = $1 AND status = 'ok' ORDER BY as_of DESC LIMIT 1`,
    [clientId]
  )
  const r = rows[0]
  if (!r) return null
  return { asOf: r.as_of, status: r.status, source: r.decision_source, finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null, target: r.target, dataLabel: r.data_label }
}

export const VERDICT_WAIT_MS = 10 * 60 * 1000
const POLL_MS = 30 * 1000

export interface VerdictCheck {
  ok: boolean
  asOf: EtDate
  reason?: 'stale_verdicts' | 'evaluate_failed'
}

export interface RequireDeps {
  waitMs?: number
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => Date
}

/**
 * Card jobs call this first. Waits up to 10 minutes for today's evaluation;
 * when there is none, the caller skips the client and records stale_verdicts.
 * Gives up at once when today's rulebook_evaluate run already failed.
 */
export async function requireTodaysVerdicts(clientId: string, deps: RequireDeps = {}): Promise<VerdictCheck> {
  const now = deps.now ?? (() => new Date())
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const waitMs = deps.waitMs ?? VERDICT_WAIT_MS
  const pollMs = deps.pollMs ?? POLL_MS
  const asOf = etToday(now())
  const started = now().getTime()
  for (;;) {
    const { rows } = await db.query<{ status: string }>(`SELECT status FROM rule_evaluations WHERE client_id = $1 AND as_of = $2`, [clientId, asOf])
    if (rows[0]?.status === 'ok') return { ok: true, asOf }
    if (rows[0]?.status === 'failed') return { ok: false, asOf, reason: 'evaluate_failed' }
    if (now().getTime() - started + pollMs > waitMs) return { ok: false, asOf, reason: 'stale_verdicts' }
    await sleep(pollMs)
  }
}

/** One job_runs row saying a card job skipped a client for lack of today's verdicts. */
export async function recordStaleVerdicts(jobName: string, clientId: string, reason = 'stale_verdicts'): Promise<void> {
  await db
    .query(`INSERT INTO job_runs (job_name, status, error, started_at) VALUES ($1, 'failure', $2, NOW())`, [jobName, `${reason}: client=${clientId}`])
    .catch((err) => console.error(`[rulebook] failed to record ${reason} for ${jobName}:`, err.message))
}

/** When the newest verdicts were made, for /daily (null when none). */
export async function verdictsAsOf(clientId: string): Promise<{ asOf: EtDate; finishedAt: string | null } | null> {
  const e = await latestEvaluation(clientId)
  return e ? { asOf: e.asOf, finishedAt: e.finishedAt } : null
}

export interface SourceStateChange {
  changed: boolean
  previous: DecisionSource | null
  warn: boolean
}

/** Save today's decision source. changed = the source flipped (the tracking warning posts once per change). */
export async function updateDecisionSourceState(clientId: string, choice: SourceChoice, counts: { kadoPurchases: number; metaPurchases: number }): Promise<SourceStateChange> {
  const { rows } = await db.query<{ source: DecisionSource }>(`SELECT source FROM decision_source_state WHERE client_id = $1`, [clientId])
  const previous = rows[0]?.source ?? null
  const changed = sourceChanged(previous, choice.source)
  await db.query(
    `INSERT INTO decision_source_state (client_id, source, tracking_ok, ratio, kado_purchases, meta_purchases, reason, changed_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
     ON CONFLICT (client_id) DO UPDATE SET source = EXCLUDED.source, tracking_ok = EXCLUDED.tracking_ok, ratio = EXCLUDED.ratio,
       kado_purchases = EXCLUDED.kado_purchases, meta_purchases = EXCLUDED.meta_purchases, reason = EXCLUDED.reason,
       changed_at = CASE WHEN decision_source_state.source = EXCLUDED.source THEN decision_source_state.changed_at ELSE NOW() END,
       updated_at = NOW()`,
    [clientId, choice.source, choice.trackingOk, choice.ratio, counts.kadoPurchases, counts.metaPurchases, choice.reason]
  )
  return { changed, previous, warn: changed }
}

export async function markSourceWarned(clientId: string): Promise<void> {
  await db.query(`UPDATE decision_source_state SET warned_at = NOW() WHERE client_id = $1`, [clientId])
}

export async function getDecisionSourceState(clientId: string): Promise<{ source: DecisionSource; trackingOk: boolean; ratio: number | null; reason: string | null; changedAt: string } | null> {
  const { rows } = await db.query<{ source: DecisionSource; tracking_ok: boolean; ratio: string | null; reason: string | null; changed_at: Date }>(
    `SELECT source, tracking_ok, ratio, reason, changed_at FROM decision_source_state WHERE client_id = $1`,
    [clientId]
  )
  const r = rows[0]
  if (!r) return null
  return { source: r.source, trackingOk: r.tracking_ok, ratio: r.ratio === null ? null : Number(r.ratio), reason: r.reason, changedAt: new Date(r.changed_at).toISOString() }
}
