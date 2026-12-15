import { db } from '../db'
import { getRuleSettings } from './rulebook'
import { cardText, verdictRuleLine, verdictSourceLine } from './rulebook/cards'
import { getTodaysVerdictsFor, getVerdicts, latestEvaluation, recordStaleVerdicts, requireTodaysVerdicts, type SavedVerdict } from './rulebook/store'
import type { RulebookTarget } from './rulebook'
import { addDays, etToday } from './metrics/etDate'
import { offerBlocks, offerFor } from './creativeTesting/variations'
import { SLACK_COLORS } from './slackPost'
import { cardId, esc, postTeamCard, section } from './sop/blocks'
import { buildPauseCard, decideCutFollowup } from './pauseOrRollback'

// Follow-ups Kado owes after someone acts (SOP 2026-12-14). Runs in ET_JOBS
// at 5:20 AM ET, after the 4:45 rulebook_evaluate, and only reads that
// morning's saved verdicts (nothing is judged twice):
//   - cut: 3 ET days after any budget cut (Kado or Ads Manager) the cut object
//     is looked at again. Still 20%+ over: the "Pause or roll back" card
//     (lib/pauseOrRollback.ts). Recovered or held: nothing is posted.
//   - hold: an ad set or campaign the rulebook holds (between break-even and
//     target, ecommerce) gets one card with "Make new versions" and a re-check
//     card holdRecheckDays (7) later.
// One SOP card per ad set (or campaign) per ET day: a hold card is skipped
// when that object already got a Kado card today (budget card, pause card,
// breakout, or a fatigue card on one of its ads).

export const JOB_NAME = 'rec_followups'

export type FollowupKind = 'cut' | 'hold' | 'breakout'

export interface FollowupRow {
  id: string
  client_id: string
  kind: FollowupKind
  platform: string
  level: 'ad' | 'adset' | 'campaign'
  object_id: string
  object_name: string | null
  before_daily: string | null
  after_daily: string | null
  due_on: string
  created_at: Date | string
  breakout_id?: string | null
}

/** Book (or move up) the follow-up 3 days after a cut. */
export async function scheduleCutFollowup(c: {
  clientId: string
  platform: string
  objectId: string
  objectName: string | null
  level: 'adset' | 'campaign'
  budgetChangeId: string | null
  beforeDaily: number
  afterDaily: number
  now?: Date
}): Promise<void> {
  const s = await getRuleSettings(c.clientId)
  const due = addDays(etToday(c.now ?? new Date()), s.cutFollowupDays)
  await db.query(
    `INSERT INTO rec_followups (client_id, kind, platform, level, object_id, object_name, budget_change_id, before_daily, after_daily, due_on)
     VALUES ($1, 'cut', $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (kind, platform, object_id) WHERE status = 'pending'
     DO UPDATE SET due_on = EXCLUDED.due_on, budget_change_id = EXCLUDED.budget_change_id,
                   before_daily = EXCLUDED.before_daily, after_daily = EXCLUDED.after_daily, object_name = COALESCE(EXCLUDED.object_name, rec_followups.object_name)`,
    [c.clientId, c.platform, c.level, c.objectId, c.objectName, c.budgetChangeId, c.beforeDaily, c.afterDaily, due]
  )
}

/** Book the hold re-check (once per open hold). True when it's new. */
export async function scheduleHoldRecheck(c: { clientId: string; level: 'ad' | 'adset' | 'campaign'; objectId: string; objectName: string; dueOn: string; verdict: SavedVerdict }): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO rec_followups (client_id, kind, platform, level, object_id, object_name, due_on, verdict, posted_at)
     VALUES ($1, 'hold', 'facebook_ads', $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (kind, platform, object_id) WHERE status = 'pending' DO NOTHING`,
    [c.clientId, c.level, c.objectId, c.objectName, c.dueOn, JSON.stringify(c.verdict)]
  )
  return (rowCount ?? 0) > 0
}

// ---------- hold cards ----------

export type HoldOutcome = { outcome: 'new' | 'still_holding'; verdict: SavedVerdict } | { outcome: 'no_longer_holding'; verdict: SavedVerdict | null }

/** Pure: the hold re-check from the object's verdicts this morning. */
export function decideHold(verdicts: SavedVerdict[]): HoldOutcome {
  const hold = verdicts.find((v) => v.action === 'hold')
  if (hold) return { outcome: 'still_holding', verdict: hold }
  return { outcome: 'no_longer_holding', verdict: verdicts.find((v) => v.level !== 'ad') ?? null }
}

const shortEt = (d: Date | string) => new Date(d).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' })

type CardTarget = (Pick<RulebookTarget, 'breakEvenKnown'> & Partial<Pick<RulebookTarget, 'source'>>) | null

/** The hold card (first time, and the re-check). */
export function holdBlocks(row: Pick<FollowupRow, 'id' | 'object_id' | 'object_name'>, o: HoldOutcome, offer: unknown[], recheckOn: string | null, target: CardTarget = null): { title: string; blocks: unknown[]; text: string } {
  const key = `hold:${row.id}`
  const name = row.object_name ?? row.object_id
  if (o.outcome === 'no_longer_holding') {
    const why = o.verdict ? `\n${esc(verdictRuleLine(o.verdict))}\n_${esc(verdictSourceLine(o.verdict))}_` : '\nNo rule flags it now.'
    const text = `*Hold re-check* \`${esc(name)}\`: no longer between break-even and target.${why}\nIts cards come back in the morning brief as usual.`
    return { title: `Hold re-check: ${name}`, text, blocks: [section(cardId(key), text)] }
  }
  const v = o.verdict
  const lead = o.outcome === 'new' ? '*Holding*' : '*Hold re-check: still holding*'
  const recheck = recheckOn ? ` Kado looks again on ${shortEt(`${recheckOn}T12:00:00Z`)}.` : ''
  const text = `${lead} \`${esc(name)}\`\n${esc(cardText(v, target))}\nIt's making money, so it isn't cut, paused or turned off. Make new versions of what works in it.${recheck}`
  return { title: `Hold: ${name}`, text, blocks: [section(cardId(key), text), ...offer] }
}

/** "Make new versions" for the top-spending live ad in a held ad set or campaign. */
async function holdOffer(clientId: string, level: 'ad' | 'adset' | 'campaign', objectId: string, name: string, cpa: number | null): Promise<unknown[]> {
  try {
    const col = level === 'adset' ? 'adset_id' : level === 'campaign' ? 'campaign_id' : 'ad_id'
    const { rows } = await db.query<{ ad_id: string; ad_name: string | null; spend: string }>(
      `SELECT ad_id, MAX(ad_name) AS ad_name, SUM(spend) AS spend FROM ad_costs
       WHERE client_id = $1 AND platform = 'facebook_ads' AND ${col} = $2 AND date >= ($3::date - 7) AND ad_id IS NOT NULL
       GROUP BY ad_id ORDER BY SUM(spend) DESC LIMIT 1`,
      [clientId, objectId, etToday()]
    )
    const top = rows[0]
    if (!top) return []
    return offerBlocks(await offerFor(clientId, top.ad_id, top.ad_name ?? top.ad_id ?? name, cpa, Number(top.spend)))
  } catch (err) {
    console.warn('[followups] hold offer failed', err)
    return []
  }
}

/** Another Kado card already went out today for this ad set or campaign (or one of its ads). */
export async function cardedToday(clientId: string, objectId: string, today: string): Promise<boolean> {
  const { rows } = await db.query<{ hit: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM budget_reallocation_suggestions WHERE client_id = $1 AND (from_campaign_id = $2 OR to_campaign_id = $2)
               AND updated_at >= ($3::date::timestamp AT TIME ZONE 'America/New_York'))
       OR EXISTS (SELECT 1 FROM breakout_copies WHERE client_id = $1 AND source_adset_id = $2 AND created_at >= ($3::date::timestamp AT TIME ZONE 'America/New_York'))
       OR EXISTS (SELECT 1 FROM rec_followups WHERE client_id = $1 AND object_id = $2 AND posted_at >= ($3::date::timestamp AT TIME ZONE 'America/New_York'))
       OR EXISTS (SELECT 1 FROM creative_fatigue_signals f WHERE f.client_id = $1 AND f.created_at >= ($3::date::timestamp AT TIME ZONE 'America/New_York')
               AND f.ad_id IN (SELECT ad_id FROM ad_costs WHERE client_id = $1 AND (adset_id = $2 OR campaign_id = $2) AND date >= ($3::date - 14)))
     ) AS hit`,
    [clientId, objectId, today]
  )
  return rows[0]?.hit === true
}

// ---------- the daily run ----------

async function dueRows(today: string): Promise<FollowupRow[]> {
  const { rows } = await db.query<FollowupRow>(
    `SELECT id, client_id, kind, platform, level, object_id, object_name, before_daily, after_daily, to_char(due_on, 'YYYY-MM-DD') AS due_on, created_at, breakout_id
     FROM rec_followups WHERE status = 'pending' AND kind IN ('cut', 'hold') AND due_on <= $1 ORDER BY client_id, due_on`,
    [today]
  )
  return rows
}

async function mark(id: string, status: string, outcome: string | null, verdict: unknown | null, opts: { posted?: boolean; error?: string | null } = {}) {
  await db.query(
    `UPDATE rec_followups SET status = $2, outcome = $3, verdict = COALESCE($4, verdict), error = $5,
       posted_at = CASE WHEN $6 THEN NOW() ELSE posted_at END,
       resolved_at = CASE WHEN $2 IN ('done', 'failed') THEN NOW() ELSE resolved_at END
     WHERE id = $1`,
    [id, status, outcome, verdict ? JSON.stringify(verdict) : null, opts.error ?? null, opts.posted === true]
  )
}

/** One client: due cut follow-ups and hold re-checks, then today's new holds. Returns cards posted. */
export async function followupsForClient(clientId: string, rows: FollowupRow[], now: Date = new Date()): Promise<number> {
  const today = etToday(now)
  const evaluation = await latestEvaluation(clientId)
  const target = evaluation?.target ?? null
  const cpa = target?.cpa ?? null
  const carded = new Set<string>()
  let posted = 0

  for (const row of rows) {
    try {
      const verdicts = await getTodaysVerdictsFor(clientId, row.object_id, today)
      if (row.kind === 'cut') {
        const d = decideCutFollowup(verdicts)
        if (d.outcome === 'wait') {
          await db.query(`UPDATE rec_followups SET due_on = $2 WHERE id = $1`, [row.id, addDays(today, 1)])
          continue
        }
        if (d.outcome !== 'over') {
          // Recovered, or held at or above break-even: no card.
          await mark(row.id, 'done', d.outcome, d.outcome === 'held' ? d.verdict : null)
          continue
        }
        const { card, rollbackTo } = await buildPauseCard(clientId, row, d.verdict, target, now)
        const ok = await postTeamCard(clientId, SLACK_COLORS.urgent, card.title, card.blocks, card.text)
        await mark(row.id, ok ? 'posted' : 'failed', 'over', { ...d.verdict, rollbackTo }, { posted: ok, error: ok ? null : 'Slack post failed' })
        if (ok) {
          carded.add(row.object_id)
          posted++
        }
      } else {
        if (carded.has(row.object_id)) {
          await db.query(`UPDATE rec_followups SET due_on = $2 WHERE id = $1`, [row.id, addDays(today, 1)])
          continue
        }
        const o = decideHold(verdicts)
        const offer = o.outcome === 'still_holding' ? await holdOffer(clientId, row.level, row.object_id, row.object_name ?? row.object_id, cpa) : []
        const card = holdBlocks(row, o, offer, null, target)
        const ok = await postTeamCard(clientId, SLACK_COLORS.followUp, card.title, card.blocks, card.text)
        await mark(row.id, 'done', o.outcome, o.verdict, { posted: ok })
        if (ok) {
          carded.add(row.object_id)
          posted++
        }
      }
    } catch (err) {
      await mark(row.id, 'failed', null, null, { error: err instanceof Error ? err.message : String(err) }).catch(() => undefined)
    }
  }

  // New holds (ad sets and campaigns; held ads get their fatigue card's keep instead).
  const holds = (await getVerdicts(clientId, { asOf: today, actions: ['hold'] })).filter((v) => v.level !== 'ad')
  const seen = new Set<string>()
  for (const v of holds) {
    if (seen.has(v.entityId) || carded.has(v.entityId)) continue
    seen.add(v.entityId)
    try {
      if (await cardedToday(clientId, v.entityId, today)) continue
      const name = v.entityName ?? v.entityId
      const recheckOn = v.recheckOn ?? addDays(today, (await getRuleSettings(clientId)).holdRecheckDays)
      const fresh = await scheduleHoldRecheck({ clientId, level: v.level, objectId: v.entityId, objectName: name, dueOn: recheckOn, verdict: v })
      if (!fresh) continue
      const offer = await holdOffer(clientId, v.level, v.entityId, name, cpa)
      const card = holdBlocks({ id: v.entityId, object_id: v.entityId, object_name: name }, { outcome: 'new', verdict: v }, offer, recheckOn, target)
      if (await postTeamCard(clientId, SLACK_COLORS.followUp, card.title, card.blocks, card.text)) posted++
    } catch (err) {
      console.error(`[followups] hold card for ${v.entityId} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return posted
}

export interface RunDeps {
  require?: typeof requireTodaysVerdicts
}

/** Every client with due follow-ups or an evaluation today. Skips (and records) clients without today's verdicts. */
export async function runFollowups(now: Date = new Date(), deps: RunDeps = {}): Promise<number> {
  const today = etToday(now)
  const rows = await dueRows(today)
  const byClient = new Map<string, FollowupRow[]>()
  for (const r of rows) byClient.set(r.client_id, [...(byClient.get(r.client_id) ?? []), r])
  const { rows: evaluated } = await db.query<{ client_id: string }>(
    `SELECT e.client_id FROM rule_evaluations e JOIN clients c ON c.id = e.client_id WHERE e.as_of = $1 AND e.status = 'ok' AND NOT COALESCE(c.is_demo, false)`,
    [today]
  )
  for (const e of evaluated) if (!byClient.has(e.client_id)) byClient.set(e.client_id, [])
  const require = deps.require ?? requireTodaysVerdicts
  let posted = 0
  for (const [clientId, list] of byClient) {
    const check = await require(clientId)
    if (!check.ok) {
      // Due rows stay pending and are picked up on the next run.
      if (list.length) await recordStaleVerdicts(JOB_NAME, clientId, check.reason)
      continue
    }
    try {
      posted += await followupsForClient(clientId, list, now)
    } catch (err) {
      console.error(`[followups] ${clientId} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return posted
}
