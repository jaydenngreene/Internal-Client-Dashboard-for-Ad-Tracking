import { db } from '../../db'
import { postColored, SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { todayIn } from '../recommendations/performance'
import { batchAlertMessage, BatchAlert, claimAlert, releaseAlert, reviewFeedbackText } from './alertLog'
import { buildContext, metaGraph } from './metaBuilder'
import { getPlan, getSettings } from './store'

// Creative testing alerts (2026-12-11, Jayden). Twice a day, for every client
// with creative testing ON (a paused client gets nothing):
//   - the weekly batch never arrived by its deadline (the day before launch),
//     a rejected ad set's redo never arrived, or ad sets are still waiting
//     for approval on launch day: RED
//   - Meta rejected (disapproved) a test ad: RED, and the ad is marked
//     rejected_by_meta so its ad set can still finish
//   - a graduated ad has run in SCALE for the refresh window (default 21
//     days): a reminder to plan a refresh
// A batch that fails to build in Meta posts its own RED alert right away
// (metaBuilder.ts). Every alert goes out once (alertLog.ts).

export const DEFAULT_SCALE_REFRESH_DAYS = 21
export const MIN_SCALE_REFRESH_DAYS = 14
export const MAX_SCALE_REFRESH_DAYS = 28

const DAY = 86400000
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY)

/** The next launch day on or after today (0 = Sunday). */
export function nextLaunchDate(today: string, weekday: number): string {
  const wd = new Date(`${today}T12:00:00Z`).getUTCDay()
  return addDays(today, (((weekday - wd) % 7) + 7) % 7)
}

export interface BatchExpectation {
  today: string
  launchWeekday: number
  /** Budget too low for weekly testing: a batch every two weeks. */
  biweekly: boolean
  /** Latest earlier launch date with a batch (not rejected). */
  lastLaunch: string | null
  /** Test ad sets for the next launch date (COLD), any status. */
  adsets: { status: string }[]
  /** Rejected ad sets for that launch date still waiting for their redo. */
  redosOwed: number
  hasPlan: boolean
  planNotes: string[]
}

export interface BatchProblem {
  launchDate: string
  kind: 'missing' | 'redo_missing' | 'unapproved'
  what: string
  fix: string
}

/**
 * Is the expected weekly batch late? The deadline is the day before launch:
 * a batch has to be submitted and approved in Slack before Kado can build it.
 */
export function checkExpectedBatch(e: BatchExpectation): BatchProblem | null {
  const launch = nextLaunchDate(e.today, e.launchWeekday)
  if (e.today < addDays(launch, -1)) return null
  if (e.biweekly && e.lastLaunch && daysBetween(e.lastLaunch, launch) < 14) return null
  const when = launch === e.today ? 'today' : 'tomorrow'
  const live = e.adsets.filter((a) => a.status !== 'rejected')
  if (!live.length && !e.redosOwed) {
    if (!e.hasPlan) {
      return {
        launchDate: launch, kind: 'missing',
        what: `No test batch for ${launch} (launch is ${when}), and Kado has no testing plan for this client yet.`,
        fix: e.planNotes.join(' ') || 'Set a test budget and target CPA in Creative testing settings.',
      }
    }
    return {
      launchDate: launch, kind: 'missing',
      what: `The weekly batch for ${launch} never arrived from the creative agent. Launch is ${when}.`,
      fix: 'Check that the overnight creative agent ran for this client, have it submit the batch, then approve it in Slack before launch.',
    }
  }
  if (e.redosOwed) {
    return {
      launchDate: launch, kind: 'redo_missing',
      what: `${e.redosOwed} rejected ad set${e.redosOwed === 1 ? '' : 's'} for ${launch} still ${e.redosOwed === 1 ? 'has' : 'have'} no redo. Launch is ${when}.`,
      fix: 'Have the creative agent redo each rejected ad set (listed under redosOwed), then approve the redo in Slack.',
    }
  }
  const waiting = live.filter((a) => a.status === 'pending_approval').length
  if (launch === e.today && waiting) {
    return {
      launchDate: launch, kind: 'unapproved',
      what: `${waiting} ad set${waiting === 1 ? ' launching today is' : 's launching today are'} still waiting for approval.`,
      fix: 'Approve or reject them in the Slack approval post so Kado can build them in Meta.',
    }
  }
  return null
}

export const clampRefreshDays = (n: number | null | undefined) =>
  Math.min(MAX_SCALE_REFRESH_DAYS, Math.max(MIN_SCALE_REFRESH_DAYS, Number.isFinite(Number(n)) && n ? Math.round(Number(n)) : DEFAULT_SCALE_REFRESH_DAYS))

/**
 * A graduated ad due for a refresh reminder: in SCALE at least refreshDays.
 * window counts refresh windows (1 for days refreshDays to 2x-1), so the
 * reminder goes out once per ad per window.
 */
export function scaleRefreshDue(graduatedOn: string, today: string, refreshDays: number): { days: number; window: number } | null {
  const n = clampRefreshDays(refreshDays)
  const days = daysBetween(graduatedOn, today)
  if (days < n) return null
  return { days, window: Math.floor(days / n) }
}

export function scaleRefreshText(adName: string, days: number): string {
  return `${adName} has been in SCALE ${days} days. Plan a refresh: new hooks on it, or graduate a new winner.`
}

// ---------- running it ----------

export interface AlertSummary {
  clientId: string
  posted: string[]
  errors: string[]
}

async function postBatchAlert(clientId: string, url: string, key: string, a: BatchAlert): Promise<boolean> {
  if (!(await claimAlert(clientId, key))) return false
  try {
    const m = batchAlertMessage(a)
    await postColored(url, { color: SLACK_COLORS.urgent, title: m.title, body: m.body })
    return true
  } catch (e) {
    await releaseAlert(clientId, key)
    throw e
  }
}

async function checkBatchArrival(clientId: string, clientName: string, today: string, url: string, out: AlertSummary): Promise<void> {
  const s = await getSettings(clientId)
  const launch = nextLaunchDate(today, s.launch_weekday)
  const plan = await getPlan(clientId, s, 'COLD')
  const { rows: sets } = await db.query<{ status: string; redo_owed: boolean }>(
    `SELECT s.status, (s.status = 'rejected' AND NOT EXISTS (SELECT 1 FROM creative_adsets r WHERE r.redo_of = s.id)) AS redo_owed
     FROM creative_adsets s WHERE s.client_id = $1 AND s.kind = 'test' AND s.audience = 'COLD' AND s.launch_date = $2::date AND s.variation_request_id IS NULL`,
    [clientId, launch]
  )
  const { rows: last } = await db.query<{ d: string | null }>(
    `SELECT MAX(launch_date)::text AS d FROM creative_adsets
     WHERE client_id = $1 AND kind = 'test' AND audience = 'COLD' AND status <> 'rejected' AND launch_date < $2::date AND variation_request_id IS NULL`,
    [clientId, launch]
  )
  const problem = checkExpectedBatch({
    today, launchWeekday: s.launch_weekday, biweekly: !!plan.plan && !plan.plan.weekly, lastLaunch: last[0]?.d ?? null,
    adsets: sets, redosOwed: sets.filter((r) => r.redo_owed).length, hasPlan: !!plan.plan, planNotes: plan.inputs.notes,
  })
  if (!problem) return
  const key = `batch_${problem.kind}:${problem.launchDate}`
  if (await postBatchAlert(clientId, url, key, { clientName, batch: `COLD test batch launching ${problem.launchDate}`, what: problem.what, fix: problem.fix })) {
    out.posted.push(key)
  }
}

/** Ads Meta disapproved in live test ad sets of the last 2 weeks. */
async function checkMetaRejections(clientId: string, clientName: string, today: string, url: string, out: AlertSummary): Promise<void> {
  const { rows: sets } = await db.query<{ id: string; name: string; meta_adset_id: string }>(
    `SELECT id, name, meta_adset_id FROM creative_adsets
     WHERE client_id = $1 AND kind = 'test' AND status = 'live' AND meta_adset_id IS NOT NULL AND launch_date >= $2::date - 14`,
    [clientId, today]
  )
  if (!sets.length) return
  const ctx = await buildContext(clientId)
  for (const set of sets) {
    const res = await metaGraph('GET', `${set.meta_adset_id}/ads`, ctx.token, { fields: 'id,name,effective_status,ad_review_feedback', limit: 50 })
    const rejected = ((res.data ?? []) as { id: string; name?: string; effective_status?: string; ad_review_feedback?: unknown }[]).filter(
      (ad) => ad.effective_status === 'DISAPPROVED'
    )
    const lines: string[] = []
    const keys: string[] = []
    for (const ad of rejected) {
      const why = reviewFeedbackText(ad.ad_review_feedback)
      // The ad set can still finish: a rejected ad is done, not left waiting for spend.
      const { rows: c } = await db.query<{ concept_id: string }>(
        `UPDATE creative_concepts SET result = 'rejected_by_meta', result_reason = $3, result_at = NOW(), result_by = 'meta'
         WHERE client_id = $1 AND meta_ad_id = $2 AND (result IS NULL OR result = 'watch') RETURNING concept_id`,
        [clientId, String(ad.id), `Meta rejected it: ${why}`]
      )
      const name = c[0]?.concept_id ?? ad.name ?? String(ad.id)
      const key = `meta_rejected:${ad.id}`
      if (!(await claimAlert(clientId, key))) continue
      keys.push(key)
      lines.push(`${name} (${why})`)
    }
    if (!lines.length) continue
    try {
      const m = batchAlertMessage({
        clientName,
        batch: set.name,
        what: `Meta rejected ${lines.length} ad${lines.length === 1 ? '' : 's'}: ${lines.join('; ')}.`,
        fix: "Edit each ad in Meta to fix what Meta flagged and request a review, or leave it off and write a new concept for that slot in next week's batch. The rest of the ad set keeps running.",
      })
      await postColored(url, { color: SLACK_COLORS.urgent, title: m.title, body: m.body })
      out.posted.push(...keys)
    } catch (e) {
      for (const k of keys) await releaseAlert(clientId, k)
      throw e
    }
  }
}

/** Graduated ads still spending in SCALE past the refresh window. */
async function remindScaleRefresh(clientId: string, today: string, url: string, out: AlertSummary): Promise<void> {
  const { rows: st } = await db.query<{ scale_refresh_days: number | null }>(`SELECT scale_refresh_days FROM creative_settings WHERE client_id = $1`, [clientId])
  const refreshDays = clampRefreshDays(st[0]?.scale_refresh_days)
  const { rows } = await db.query<{ concept_id: string; scale_ad_id: string; graduated_on: string; recent_spend: string }>(
    `SELECT c.concept_id, c.scale_ad_id, c.graduated_at::date::text AS graduated_on,
            COALESCE((SELECT SUM(ac.spend) FROM ad_costs ac
                      WHERE ac.client_id = c.client_id AND ac.platform = 'facebook_ads' AND ac.ad_id = c.scale_ad_id
                        AND ac.date >= CURRENT_DATE - 3), 0) AS recent_spend
     FROM creative_concepts c
     WHERE c.client_id = $1 AND c.graduated_at IS NOT NULL AND c.scale_ad_id IS NOT NULL`,
    [clientId]
  )
  for (const r of rows) {
    // Only ads still running in SCALE (spent in the last 3 days).
    if (!(Number(r.recent_spend) > 0)) continue
    const due = scaleRefreshDue(r.graduated_on, today, refreshDays)
    if (!due) continue
    const key = `scale_refresh:${r.scale_ad_id}:${due.window}`
    if (!(await claimAlert(clientId, key))) continue
    try {
      await postColored(url, {
        color: SLACK_COLORS.creative,
        title: ':recycle: *SCALE refresh*',
        body: scaleRefreshText(`\`${r.concept_id}\``, due.days),
      })
      out.posted.push(key)
    } catch (e) {
      await releaseAlert(clientId, key)
      throw e
    }
  }
}

/** One client's alerts. Each check runs on its own, so one failing never stops the others. */
export async function runClientAlerts(clientId: string): Promise<AlertSummary> {
  const out: AlertSummary = { clientId, posted: [], errors: [] }
  const { rows } = await db.query<{ name: string; timezone: string | null; enabled: boolean | null }>(
    `SELECT c.name, c.timezone, s.enabled FROM clients c JOIN creative_settings s ON s.client_id = c.id WHERE c.id = $1`,
    [clientId]
  )
  const c = rows[0]
  if (!c?.enabled) return out // creative testing off: no alerts
  const url = (await getSlackConfig(clientId)).teamUrl
  if (!url) return out
  const today = todayIn(c.timezone ?? 'America/New_York')
  const checks: [string, () => Promise<void>][] = [
    ['batch arrival', () => checkBatchArrival(clientId, c.name, today, url, out)],
    ['Meta rejections', () => checkMetaRejections(clientId, c.name, today, url, out)],
    ['SCALE refresh', () => remindScaleRefresh(clientId, today, url, out)],
  ]
  for (const [name, fn] of checks) {
    try {
      await fn()
    } catch (e) {
      out.errors.push(`${name}: ${(e as Error).message}`)
    }
  }
  return out
}

/** Scheduler: every client with creative testing on. */
export async function runCreativeAlerts(): Promise<AlertSummary[]> {
  const { rows } = await db.query<{ client_id: string }>(`SELECT client_id FROM creative_settings WHERE enabled`)
  const out: AlertSummary[] = []
  for (const r of rows) {
    const s = await runClientAlerts(r.client_id)
    if (s.errors.length) console.error('[creative] alerts', r.client_id, s.errors.join(' | '))
    out.push(s)
  }
  return out
}
