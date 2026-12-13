import { db } from '../db'
import { pauseAd } from './adPause'
import { setTodoStatus, StoredTodo } from './briefTodos'
import { recordConfirmation } from './recommendations/outcomes'

// Turn off from a brief to-do (2026-12-12, Jayden). A to-do that says to turn
// something off carries the exact Meta ids (off_targets), so its button pauses
// those and nothing else. Names alone are never trusted: "Cart_Ad" and
// "Cart_Ad_3" can sit in the same ad set.

export interface OffTarget {
  level: 'ad' | 'adset'
  id: string
  name: string
}

/** One button, at most this many ads: they all have to fit in "Are you sure?". */
export const MAX_OFF_TARGETS = 3

/** The name as a whole word: "Cart_Ad" is not in "Turn off Cart_Ad_3". */
export function namesIt(text: string, name: string): boolean {
  const safe = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return !!safe && new RegExp(`(?<![A-Za-z0-9_-])${safe}(?![A-Za-z0-9_-])`, 'i').test(text)
}

/** Does this to-do ask to turn something off? */
export const asksTurnOff = (text: string) => /\bturn\b[^.:]*\boff\b|\bpause\b/i.test(text)

/**
 * The Meta ads / ad sets behind the ids an agent sent with a to-do. Refused
 * unless every id is this client's, isn't a creative test, and is named in the
 * text, so what you read is what the button does.
 */
export async function resolveOffTargets(clientId: string, ids: string[], text: string): Promise<{ targets: OffTarget[] } | { error: string }> {
  const { rows } = await db.query<{ level: 'ad' | 'adset'; id: string; name: string | null; campaign_name: string | null }>(
    `SELECT DISTINCT ON (level, id) level, id, name, campaign_name FROM (
       SELECT 'ad' AS level, ad_id AS id, ad_name AS name, campaign_name, date FROM ad_costs
        WHERE client_id = $1 AND platform = 'facebook_ads' AND ad_id = ANY($2::text[]) AND date > CURRENT_DATE - 45
       UNION ALL
       SELECT 'adset', adset_id, adset_name, campaign_name, date FROM ad_costs
        WHERE client_id = $1 AND platform = 'facebook_ads' AND adset_id = ANY($2::text[]) AND date > CURRENT_DATE - 45
     ) x ORDER BY level, id, date DESC`,
    [clientId, ids]
  )
  const targets: OffTarget[] = []
  for (const id of new Set(ids)) {
    const r = rows.find((x) => x.id === id)
    if (!r?.name) return { error: `turnOff: ${id} is not one of this client's Meta ads or ad sets` }
    if (/^TEST_/i.test(r.campaign_name ?? '')) return { error: `turnOff: ${r.name} is a creative test; Kado judges those itself` }
    if (!namesIt(text, r.name)) return { error: `turnOff: ${id} is ${r.name}, but the to-do doesn't name it` }
    targets.push({ level: r.level, id, name: r.name })
  }
  return { targets }
}

export type TodoOffResult = { ok: true; todo: StoredTodo } | { ok: false; message: string }

/** Pause everything the to-do names, then mark it done. Pausing twice is harmless, so a retry after a partial failure is safe. */
export async function turnOffTodo(todoId: string, slackUserId: string): Promise<TodoOffResult> {
  const { rows } = await db.query<{ client_id: string; status: string; resolved_by: string | null; off_targets: OffTarget[] | null; config: Record<string, string> | null }>(
    `SELECT t.client_id, t.status, t.resolved_by, t.off_targets, ci.config
     FROM brief_todos t LEFT JOIN client_integrations ci ON ci.client_id = t.client_id AND ci.platform = 'facebook_ads'
     WHERE t.id = $1`,
    [todoId]
  )
  const t = rows[0]
  if (!t?.off_targets?.length) return { ok: false, message: "This to-do has nothing Kado can turn off. Do it in Meta, then press Dismiss." }
  if (t.status !== 'open') {
    const who = t.resolved_by === 'kado' ? " because it's already off in Meta" : t.resolved_by ? ` by <@${t.resolved_by}>` : ''
    return { ok: false, message: `This to-do was already ${t.status === 'done' ? 'done' : 'dismissed'}${who}. Nothing was changed this time.` }
  }
  if (!t.config?.access_token) return { ok: false, message: 'No Meta ad account connected in Kado for this client.' }

  const off: string[] = []
  const failed: string[] = []
  for (const x of t.off_targets) {
    try {
      await pauseAd('facebook_ads', t.config, x.id)
      off.push(x.name)
    } catch (err) {
      failed.push(`${x.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (failed.length) {
    return { ok: false, message: `${off.length ? `${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} off now. ` : ''}Couldn't turn off ${failed.join('; ')}. The to-do stays open, so you can press Turn off again.` }
  }
  const todo = await setTodoStatus(todoId, 'done', slackUserId || null)
  // Outcome tracking is best-effort: never fail a pause that already happened.
  try {
    const { rows: sets } = await db.query<{ adset_id: string }>(
      `SELECT DISTINCT adset_id FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND adset_id IS NOT NULL
         AND (ad_id = ANY($2::text[]) OR adset_id = ANY($2::text[])) AND date > CURRENT_DATE - 45`,
      [t.client_id, t.off_targets.map((x) => x.id)]
    )
    await recordConfirmation({ clientId: t.client_id, recType: 'pause', recId: todoId, action: 'pause', platform: 'facebook_ads', scopeLevel: 'adset', scopeIds: sets.map((s) => s.adset_id) })
  } catch (err) {
    console.warn('[todo] recording pause outcome failed', err)
  }
  return { ok: true, todo: todo! }
}
