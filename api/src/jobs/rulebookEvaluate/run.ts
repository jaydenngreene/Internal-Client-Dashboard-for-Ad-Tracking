import { ownTestCampaignIds } from '../../lib/creativeTesting/ownTests'
import { db } from '../../db'
import { getRuleSettings } from '../../lib/rulebook/settings'
import { decisionTotalsWithoutTests, getRulebookTarget, getTargetDrift } from '../../lib/rulebook/target'
import { chooseSource, SOURCE_LABEL } from '../../lib/rulebook/source'
import { addDays, etToday } from '../../lib/metrics/etDate'
import { settledWindow, windowEndingYesterday } from '../../lib/metrics/windows'
import { getAdDecisionStats, getDailyAdRows } from '../../lib/metrics/adStats'
import { getLearningStatus } from '../../lib/metrics/learning'
import { getAccountRunRate } from '../../lib/metrics/spend'
import { getLiveMeta } from '../../lib/liveAds'
import { evaluateDay, type EvalMeta, type EvaluationInput } from '../../lib/rulebook/evaluate'
import { markEvaluationFailed, markSourceWarned, saveEvaluation, updateDecisionSourceState } from '../../lib/rulebook/store'
import type { BudgetChange } from '../../lib/rulebook/types'
import { getSlackConfig } from '../../lib/slackUpdates'
import { postColored, SLACK_COLORS } from '../../lib/slackPost'
import { getAdBreakEvens } from '../../lib/costs/breakEven'

// rulebook_evaluate (step 3, 2026-12-14): 4:45 AM ET, after the 4:00 AM ET
// ad cost sync. Judges every client once and saves the verdicts; every card,
// /daily and the brief read them. Won't judge on yesterday's numbers: until
// today's ad_cost_sync has finished (after 3:30 AM ET) it waits, trying again
// every 5 minutes until 5:30 AM ET, then fails loudly (job_runs failure, no
// verdicts today, card jobs skip with stale_verdicts).

export const DATA_LABEL = 'Kado tracked = last paid click within 7 days (lib/metrics, decision_attributions)'
const HISTORY_DAYS = 60
const RETRY_MS = 5 * 60 * 1000

/** ET wall clock minutes since midnight. */
export function etMinutes(d: Date): number {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d)
  const h = Number(p.find((x) => x.type === 'hour')?.value ?? 0)
  const m = Number(p.find((x) => x.type === 'minute')?.value ?? 0)
  return h * 60 + m
}

export const SYNC_AFTER_MIN = 3 * 60 + 30
export const GIVE_UP_MIN = 5 * 60 + 30

/** Today's ad cost sync finished after 3:30 AM ET. */
export async function adCostSyncDoneToday(now: Date = new Date()): Promise<boolean> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT COUNT(*) AS n FROM job_runs WHERE job_name = 'ad_cost_sync' AND status = 'success'
       AND finished_at >= (($1::date + TIME '03:30') AT TIME ZONE 'America/New_York')`,
    [etToday(now)]
  )
  return Number(rows[0]?.n ?? 0) > 0
}

export interface GuardDeps {
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  syncDone?: (now: Date) => Promise<boolean>
  run?: () => Promise<unknown>
}

/** The scheduled entry: wait for the sync, then evaluate everyone. Throws (job failure) past 5:30 AM ET. */
export async function runRulebookEvaluate(deps: GuardDeps = {}): Promise<unknown> {
  const now = deps.now ?? (() => new Date())
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const syncDone = deps.syncDone ?? adCostSyncDoneToday
  const run = deps.run ?? evaluateAllClients
  for (;;) {
    if (await syncDone(now())) return run()
    if (etMinutes(now()) + RETRY_MS / 60000 > GIVE_UP_MIN) {
      throw new Error(`ad_cost_sync has not finished today (after 3:30 AM ET) by 5:30 AM ET: no verdicts today, cards will skip with stale_verdicts`)
    }
    await sleep(RETRY_MS)
  }
}

async function evaluationClients(today: string): Promise<string[]> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT DISTINCT client_id FROM ad_costs WHERE platform = 'facebook_ads' AND date BETWEEN $1 AND $2 AND spend > 0`,
    [addDays(today, -14), addDays(today, -1)]
  )
  return rows.map((r) => r.client_id)
}

export async function evaluateAllClients(now: Date = new Date()): Promise<{ ok: number; failed: number }> {
  const today = etToday(now)
  let ok = 0
  let failed = 0
  for (const clientId of await evaluationClients(today)) {
    try {
      await evaluateClient(clientId, now)
      ok++
    } catch (err) {
      failed++
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[rulebook] evaluate failed for client=${clientId}:`, msg)
      await markEvaluationFailed(clientId, today, msg).catch(() => undefined)
    }
  }
  if (failed > 0 && ok === 0) throw new Error(`rulebook_evaluate failed for all ${failed} clients`)
  return { ok, failed }
}

async function budgetHistory(clientId: string, today: string): Promise<Map<string, BudgetChange[]>> {
  const { rows } = await db.query<{ object_id: string; before_daily: string | null; after_daily: string | null; created_at: Date }>(
    `SELECT object_id, before_daily, after_daily, created_at FROM budget_changes
     WHERE client_id = $1 AND created_at >= (($2::date - 14) AT TIME ZONE 'America/New_York') ORDER BY created_at DESC`,
    [clientId, today]
  )
  const out = new Map<string, BudgetChange[]>()
  for (const r of rows) {
    const list = out.get(r.object_id) ?? []
    list.push({ at: new Date(r.created_at).toISOString(), before: r.before_daily === null ? null : Number(r.before_daily), after: r.after_daily === null ? null : Number(r.after_daily) })
    out.set(r.object_id, list)
  }
  return out
}

/** Live ads and ad sets, learning per ad set, campaign budgets and each ad's 7-day frequency, all from lib/metrics. */
async function metaState(clientId: string, now: Date): Promise<EvalMeta> {
  const [live, learning, runRate, adsetFreq] = await Promise.all([
    getLiveMeta(clientId),
    getLearningStatus(clientId, now),
    getAccountRunRate(clientId),
    db.query<{ entity_id: string; frequency_7d: string | null }>(
      `SELECT entity_id, frequency_7d FROM meta_delivery_status WHERE client_id = $1 AND level = 'adset' AND frequency_7d IS NOT NULL`,
      [clientId]
    ),
  ])
  // The fatigue rule's frequency: Meta's real 7-day frequency per ad on the
  // fresh 7-day window (ad_fatigue_daily via getAdDecisionStats).
  const ads = await getAdDecisionStats(clientId, windowEndingYesterday(7, now), 'ad', { live, learning, platform: 'facebook_ads' })
  const campaignBudgets = new Map<string, number | null>()
  for (const o of runRate.byObject) if (o.level === 'campaign') campaignBudgets.set(o.id, o.dailyBudget)
  return {
    liveAds: live ? live.ads : null,
    liveAdsets: live ? live.adsets : null,
    learning,
    campaignBudgets,
    adsetFrequency: new Map(adsetFreq.rows.map((r) => [r.entity_id, Number(r.frequency_7d)])),
    adFrequency: new Map(ads.filter((a) => a.frequency7d !== null).map((a) => [a.id, a.frequency7d as number])),
  }
}

async function firstSpendDates(clientId: string): Promise<Map<string, string>> {
  const { rows } = await db.query<{ id: string; first: string }>(
    `SELECT ad_id AS id, MIN(date)::text AS first FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND spend > 0 AND ad_id IS NOT NULL GROUP BY ad_id
     UNION ALL
     SELECT adset_id, MIN(date)::text FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND spend > 0 AND adset_id IS NOT NULL GROUP BY adset_id
     UNION ALL
     SELECT campaign_id, MIN(date)::text FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND spend > 0 AND campaign_id IS NOT NULL GROUP BY campaign_id`,
    [clientId]
  )
  return new Map(rows.map((r) => [r.id, r.first]))
}

/** Everything evaluateDay needs for one client today (also used by the SOP
 * jobs, lib/sop/ruleInputs.ts, so they judge on the same numbers). */
export async function loadEvaluationInput(clientId: string, now: Date = new Date()) {
  const today = etToday(now)
  const settings = await getRuleSettings(clientId)
  const checkWindow = settledWindow(settings.trackingCheckDays, now)
  const [target, check, rows, meta, changes, first, niche, ownTests] = await Promise.all([
    getRulebookTarget(clientId, { settings, now }),
    decisionTotalsWithoutTests(clientId, checkWindow),
    getDailyAdRows(clientId, addDays(today, -HISTORY_DAYS), addDays(today, -1)),
    metaState(clientId, now),
    budgetHistory(clientId, today),
    firstSpendDates(clientId),
    db.query<{ niche: string | null }>(`SELECT niche FROM clients WHERE id = $1`, [clientId]),
    ownTestCampaignIds(clientId),
  ])
  const choice = chooseSource(check, settings)
  // Per-ad break-even (fix/costs): ads with 5+ attributed orders in 30 settled days. A failure keeps the
  // client's. In the input, so the SOP jobs that reuse loadEvaluationInput get it too.
  const adBreakEven = await getAdBreakEvens(clientId, target.breakEvenRoas, { now }).catch((err) => {
    console.error(`[rulebook] per-ad break-even failed for client=${clientId}:`, (err as Error).message)
    return null
  })
  const input: EvaluationInput = {
    today,
    now,
    settings,
    fullSettings: settings,
    rows,
    meta,
    budgetChanges: changes,
    firstSpend: first,
    ownTestCampaignIds: ownTests,
    target,
    source: choice.source,
    ecommerce: niche.rows[0]?.niche === 'ecommerce',
    adBreakEven,
  }
  return { input, check, choice }
}

export async function evaluateClient(clientId: string, now: Date = new Date()) {
  const { input, check, choice } = await loadEvaluationInput(clientId, now)
  const { today, fullSettings: settings, target } = input
  // Target drift: the real 30-day target fell 15%+ in 60 days (the brief warns).
  target.drift = await getTargetDrift(clientId, target, { settings, now }).catch(() => null)
  const { verdicts } = evaluateDay(input)
  await saveEvaluation({ clientId, asOf: today, source: choice.source, trackingRatio: choice.ratio, target, settings, dataLabel: DATA_LABEL, verdicts })
  const state = await updateDecisionSourceState(clientId, choice, check)
  if (state.warn) await postTrackingWarning(clientId, choice.source, choice.reason).catch((err) => console.error('[rulebook] tracking warning failed', err))
  return { verdicts: verdicts.length, source: choice.source }
}

/** The tracking warning in gcg-<client>: once per change of source, never every morning. */
export function trackingWarningText(source: 'kado' | 'meta', reason: string): { title: string; body: string } {
  if (source === 'meta') {
    return {
      title: '*Tracking check: Kado is missing sales*',
      body: `${reason}\nUntil Kado tracks at least half of Meta's purchases again, every decision uses ${SOURCE_LABEL.meta}. Check the pixel and the UTMs.`,
    }
  }
  return {
    title: '*Tracking check: back to normal*',
    body: `${reason}\nDecisions use ${SOURCE_LABEL.kado} again.`,
  }
}

async function postTrackingWarning(clientId: string, source: 'kado' | 'meta', reason: string): Promise<void> {
  const { teamUrl } = await getSlackConfig(clientId)
  if (!teamUrl) return
  const t = trackingWarningText(source, reason)
  await postColored(teamUrl, { color: source === 'meta' ? SLACK_COLORS.urgent : SLACK_COLORS.fyi, title: t.title, body: t.body })
  await markSourceWarned(clientId)
}
