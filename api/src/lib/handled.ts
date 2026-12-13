import { db } from '../db'
import { getDailyBudgetBase } from './adBudget'
import { recordBudgetChange } from './budgetChanges'
import { LiveMeta } from './liveAds'
import type { OffTarget } from './todoOff'

// Anything a person already dealt with stays gone (2026-12-12, Jayden): a
// recommendation that was dismissed or applied, or a budget that was changed,
// isn't suggested again for a week. 'expired' rows don't count: Kado closed
// those itself, nobody decided anything.
export const HANDLED_DAYS = 7

/** Ad ids someone turned off or dismissed (pause or tired-creative) in the last week. */
export async function handledAdIds(clientId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ ad_id: string }>(
    `SELECT ad_id FROM pause_candidates
      WHERE client_id = $1 AND status IN ('confirmed', 'dismissed') AND resolved_at > NOW() - make_interval(days => $2)
     UNION SELECT ad_id FROM creative_fatigue_signals
      WHERE client_id = $1 AND status = 'dismissed' AND resolved_at > NOW() - make_interval(days => $2)
     UNION SELECT x->>'id' FROM brief_todos, jsonb_array_elements(off_targets) x
      WHERE client_id = $1 AND status IN ('done', 'dismissed') AND x->>'level' = 'ad' AND resolved_at > NOW() - make_interval(days => $2)`,
    [clientId, HANDLED_DAYS]
  )
  return new Set(rows.map((r) => r.ad_id))
}

/** Campaign / ad set ids whose budget was changed, or whose budget advice was answered, in the last week. */
export async function handledBudgetIds(clientId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string | null }>(
    `SELECT object_id AS id FROM budget_changes WHERE client_id = $1 AND created_at > NOW() - make_interval(days => $2)
     UNION SELECT unnest(ARRAY[from_campaign_id, to_campaign_id]) FROM budget_reallocation_suggestions
      WHERE client_id = $1 AND status IN ('confirmed', 'dismissed') AND resolved_at > NOW() - make_interval(days => $2)`,
    [clientId, HANDLED_DAYS]
  )
  return new Set(rows.flatMap((r) => (r.id ? [r.id] : [])))
}

/** Same tolerance as the Slack budget buttons: more than $1 and 2% off means someone changed it. */
export const budgetMoved = (suggestedAt: number, now: number) => Math.abs(now - suggestedAt) > Math.max(1, suggestedAt * 0.02)

/**
 * Close budget advice when the budget was changed since (in Meta or Kado), and
 * record the change so it isn't suggested again this week. A failed lookup
 * leaves the recommendation open.
 */
export async function closeChangedBudgets(clientId: string): Promise<number> {
  const { rows } = await db.query<Record<string, any>>(
    `SELECT s.*, ci.config FROM budget_reallocation_suggestions s
     JOIN client_integrations ci ON ci.client_id = s.client_id AND ci.platform = s.platform
     WHERE s.client_id = $1 AND s.status = 'pending' AND s.platform = 'facebook_ads' AND s.kind IN ('increase', 'decrease', 'pair')`,
    [clientId]
  )
  let closed = 0
  for (const s of rows) {
    // A pair side that was already answered moved on purpose; only open sides count.
    const sides =
      s.kind === 'pair'
        ? [
            ...(s.from_decision === null ? [{ id: s.from_campaign_id, was: s.from_daily_budget }] : []),
            ...(s.to_decision === null ? [{ id: s.to_campaign_id, was: s.to_daily_budget }] : []),
          ]
        : [{ id: s.kind === 'increase' ? s.to_campaign_id : s.from_campaign_id, was: s.current_daily_budget }]
    for (const { id, was } of sides) {
      if (!id || was === null || was === undefined) continue
      try {
        const now = (await getDailyBudgetBase(clientId, s.config, id)).daily
        if (now === null || !budgetMoved(Number(was), now)) continue
        const { rowCount } = await db.query(
          `UPDATE budget_reallocation_suggestions SET status = 'expired', resolved_at = NOW() WHERE id = $1 AND status = 'pending'`,
          [s.id]
        )
        if (!rowCount) break
        closed++
        // Recorded only when Kado didn't make the change itself (it logs its own).
        const { rows: own } = await db.query(
          `SELECT 1 FROM budget_changes WHERE platform = $1 AND object_id = $2 AND created_at >= $3 LIMIT 1`,
          [s.platform, id, s.updated_at ?? s.created_at]
        )
        if (!own.length) {
          await recordBudgetChange({ clientId, platform: s.platform, objectId: id, beforeDaily: Number(was), afterDaily: now, by: { label: 'Someone (in Meta Ads Manager)', via: 'dashboard' } })
        }
        break
      } catch (err) {
        console.warn(`[handled] budget check failed for ${id}:`, err instanceof Error ? err.message : err)
      }
    }
  }
  return closed
}

/**
 * The one ad a to-do is about: it opens with that ad's name ("VSU_UGC is at
 * ..."). Null when it opens with a list of ads or something else.
 */
export function todoSubjectAd(full: string, names: string[]): string | null {
  // "Turn off VSU_UGC: $214 spent" is about VSU_UGC too.
  const text = full.replace(/^turn off /i, '')
  const hit = names.filter((n) => n && text.startsWith(n)).sort((a, b) => b.length - a.length)[0]
  if (!hit) return null
  const after = text.slice(hit.length)
  return /^\s+(?!and\b)[a-z]/i.test(after) || (text !== full && /^[:.]/.test(after)) ? hit : null
}

/** Media buyer to-dos about one ad that's now off in Meta are done: nothing left to turn off or watch. */
export async function closeOffTodos(clientId: string, live: LiveMeta | null): Promise<number> {
  if (!live) return 0
  const { rows: todos } = await db.query<{ id: string; text: string; off_targets?: OffTarget[] | null }>(
    `SELECT id, text, off_targets FROM brief_todos WHERE client_id = $1 AND status = 'open' AND who ILIKE 'media buyer'`,
    [clientId]
  )
  if (!todos.length) return 0
  const { rows: ads } = await db.query<{ ad_name: string; ad_id: string; platform: string }>(
    `SELECT DISTINCT ad_name, ad_id, platform FROM ad_costs WHERE client_id = $1 AND ad_name IS NOT NULL AND date > CURRENT_DATE - 45`,
    [clientId]
  )
  // The same name can run in several ad sets: off only when every copy is off.
  const on = new Set(ads.filter((a) => a.platform !== 'facebook_ads' || live.ads.has(a.ad_id)).map((a) => a.ad_name))
  const names = [...new Set(ads.map((a) => a.ad_name))]
  const isOn = (x: OffTarget) => (x.level === 'ad' ? live.ads : live.adsets).has(x.id)
  const ids = todos.filter((t) => {
    // With exact ids there's nothing to guess: done once every one is off.
    if (t.off_targets?.length) return !t.off_targets.some(isOn)
    const ad = todoSubjectAd(t.text, names); 
    return ad !== null && !on.has(ad)
  }).map((t) => t.id)
  if (!ids.length) return 0
  const { rowCount } = await db.query(
    `UPDATE brief_todos SET status = 'done', resolved_by = 'kado', resolved_at = NOW() WHERE id = ANY($1::uuid[]) AND status = 'open'`,
    [ids]
  )
  return rowCount ?? 0
}

/** What people did in the last week, for the overnight agent: never suggest these again. */
export async function recentlyHandled(clientId: string) {
  const { rows: todos } = await db.query<{ who: string; text: string; status: string; on: string }>(
    `SELECT who, text, status, to_char(resolved_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS on FROM brief_todos
     WHERE client_id = $1 AND status <> 'open' AND resolved_at > NOW() - make_interval(days => $2) ORDER BY resolved_at DESC LIMIT 40`,
    [clientId, HANDLED_DAYS]
  )
  return { todos, adIds: [...(await handledAdIds(clientId))], budgetIds: [...(await handledBudgetIds(clientId))] }
}
