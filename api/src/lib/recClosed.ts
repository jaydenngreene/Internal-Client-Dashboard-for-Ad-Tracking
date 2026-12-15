import { db } from '../db'
import { getDailyBudgetBase } from './adBudget'
import { budgetMoved } from './handled'
import { getLiveMeta, isOff } from './liveAds'
import { verdictRuleLine } from './rulebook/cards'
import { getTodaysVerdictsFor } from './rulebook/store'
import type { RecKind } from './recActions'

// Why a Slack button no longer works (2026-12-12, Jayden). An older brief keeps
// its buttons after Kado closes the recommendation, and "Already handled"
// didn't say what happened or whether anything changed in Meta.

const TABLE: Record<RecKind, string> = {
  p: 'pause_candidates',
  f: 'creative_fatigue_signals',
  b: 'budget_reallocation_suggestions',
  d: 'budget_reallocation_suggestions',
  s: 'budget_reallocation_suggestions',
}

const when = (d: unknown) =>
  d
    ? ` on ${new Date(d as string).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ET`
    : ''

/** The 7-day ROAS the recommendation was made on. Budget rows only keep it in their text. */
export function recentRoasOf(row: { recent_roas?: string | number | null; reasoning?: string | null }): number | null {
  if (row.recent_roas !== null && row.recent_roas !== undefined) return Number(row.recent_roas)
  // Old cards: "(2.98x last 7)". Then "ROAS ...: 14 days 3.66x · 7 days 2.98x". Now "ROAS (14 / 7 / 3 days): 3.66x / 2.98x / 2.10x".
  const m = /\((\d+(?:\.\d+)?)x last 7\)|ROAS[^\n]*? · 7 days (\d+(?:\.\d+)?)x|ROAS \(14 \/ 7[^)\n]*\): [^\/\n]+ \/ (\d+(?:\.\d+)?)x/.exec(row.reasoning ?? '')
  return m ? Number(m[1] ?? m[2] ?? m[3]) : null
}

/** Plain words for a click on a recommendation that's already closed. Never throws. */
export async function explainClosed(kind: RecKind, id: string): Promise<string> {
  try {
    const { rows } = await db.query<Record<string, any>>(`SELECT * FROM ${TABLE[kind]} WHERE id = $1`, [id])
    const r = rows[0]
    if (!r) return "Kado can't find this recommendation anymore. Nothing was changed."
    if (r.status === 'confirmed') return `This was already done${when(r.resolved_at)}. Nothing was changed again.`
    if (r.status === 'dismissed') return `This was already ${kind === 'f' ? 'turned off or dismissed' : 'dismissed'}${when(r.resolved_at)}. Nothing was changed this time.`
    if (r.status === 'failed') return `Kado already tried this${when(r.resolved_at)} and it failed${r.error ? `: ${r.error}` : ''}. Make the change in Meta instead.`
    if (r.status !== 'expired') return 'Someone else just clicked this. Check again in a moment.'

    const closed = `Kado closed this suggestion${when(r.resolved_at)}`
    const isAd = kind === 'p' || kind === 'f'
    const ids: string[] = isAd ? [r.ad_id] : [r.from_campaign_id, r.to_campaign_id].filter(Boolean)
    const live = await getLiveMeta(r.client_id)
    const off = ids.some((x) => (isAd ? isOff(live, 'ads', r.platform, x) : isOff(live, 'adsets', r.platform, x) && isOff(live, 'campaigns', r.platform, x)))
    if (off) return `${closed}: it's already off in Meta. Nothing was changed.`

    if ((kind === 'b' || kind === 'd') && r.current_daily_budget !== null && ids[0]) {
      const { rows: cfg } = await db.query<{ config: Record<string, string> }>(
        `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = $2`,
        [r.client_id, r.platform]
      )
      const now = cfg[0] ? (await getDailyBudgetBase(r.client_id, cfg[0].config, ids[0]).catch(() => null))?.daily ?? null : null
      const was = Number(r.current_daily_budget)
      if (now !== null && budgetMoved(was, now)) {
        return `${closed}: the budget is $${now.toFixed(2)}/day now, not the $${was.toFixed(2)} it was based on. Nothing was changed this time.`
      }
    }

    // Today's verdict for it says why (one rulebook, 2026-12-14).
    const today = ids[0] ? await getTodaysVerdictsFor(r.client_id, ids[0]) : []
    const why = today.find((v) => ['hold', 'wait', 'cooldown', 'learning', 'watch'].includes(v.action))
    if (why) {
      const act = kind === 'p' ? 'turn it off' : kind === 'b' ? 'raise it' : 'cut it'
      return `${closed}: today's verdict is ${verdictRuleLine(why)} Nothing was changed. If you still want to ${act}, do it in Meta.`
    }
    return `${closed}: the latest numbers no longer call for it. Nothing was changed.`
  } catch (err) {
    console.warn('[rec] explaining a closed recommendation failed', err instanceof Error ? err.message : err)
    return 'This suggestion is already closed. Nothing was changed.'
  }
}
