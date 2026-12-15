import { db } from '../db'
import { pauseAd } from './adPause'
import { executeBudgetStep, getDailyBudgetBase } from './adBudget'
import { Actor, recordBudgetChange, whoChangedBudget } from './budgetChanges'
import { pauseScope, recordConfirmation } from './recommendations/outcomes'
import { explainClosed } from './recClosed'
import { offerBlocks, offerFor, testCpa, VariationOffer } from './creativeTesting/variations'
import { adEvidence } from './recommendations/adEvidence'
import { fatigueReason } from './recommendations/budgetCard'
import { roasOf } from './recommendations/performance'
import { getVerdicts } from './rulebook/store'
import { getClientTarget } from './recommendations/targets'
import { guardBudgetChange } from './rulebook/cooldown'
import { annotateBudgetItems, budgetCardElements, budgetCardLines, cooldownContext, type BudgetAnnotation } from './budgetCards'

// Kado recommendations you can act on from Slack (2026-12-11). The daily
// brief lists each pending pause recommendation and creative fatigue flag
// with Turn off (asks "Are you sure?" first) and Dismiss. Turn off really
// pauses the ad in Meta, the same call as the dashboard's "Pause this ad".
// Only admins and media buyers can click them (slackApproval.isApprover).

export const REC_PREFIX = 'rec'
// p pause recommendation, f creative fatigue, b budget increase, d budget
// decrease, s paired shift (cut ad set A, raise ad set B: each side its own call)
export type RecKind = 'p' | 'f' | 'b' | 'd' | 's'
export type RecVerb = 'off' | 'dismiss' | 'raise' | 'cut' | 'keep'
export type Side = 'from' | 'to'
/** Budget steps offered in Slack. 20% at most: Meta's learning phase resets on bigger jumps. */
export const BUDGET_STEPS = [10, 15, 20] as const
export const RAISE_STEPS = BUDGET_STEPS
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isStep = (n: number) => (BUDGET_STEPS as readonly number[]).includes(n)

export interface RecDecision { verb: RecVerb; kind: RecKind; id: string; pct?: number; side?: Side }

export function decodeRec(actionId: string): RecDecision | null {
  const [prefix, verb, kind, id, extra] = actionId.split(':')
  if (prefix !== REC_PREFIX || !UUID_RE.test(id ?? '')) return null
  const pct = Number(extra)
  switch (verb) {
    case 'off':
      return kind === 'p' || kind === 'f' ? { verb, kind, id } : null
    case 'dismiss':
      return ['p', 'f', 'b', 'd'].includes(kind) ? { verb, kind: kind as RecKind, id } : null
    case 'raise':
      if (!isStep(pct)) return null
      return kind === 'b' ? { verb, kind, id, pct } : kind === 's' ? { verb, kind, id, pct, side: 'to' } : null
    case 'cut':
      if (!isStep(pct)) return null
      return kind === 'd' ? { verb, kind, id, pct } : kind === 's' ? { verb, kind, id, pct, side: 'from' } : null
    case 'keep':
      return kind === 's' && (extra === 'from' || extra === 'to') ? { verb, kind, id, side: extra } : null
    default:
      return null
  }
}

export type RecResult = { ok: true; adName: string; clientId: string } | { ok: false; message: string }

async function metaConfig(clientId: string, platform: string): Promise<Record<string, string> | null> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = $2`,
    [clientId, platform]
  )
  return rows[0]?.config ?? null
}

/** Pause the ad behind a pending pause recommendation. Claimed first, so a double click pauses once. */
export async function turnOffPauseCandidate(id: string): Promise<RecResult & { row?: Record<string, unknown> }> {
  const { rows } = await db.query(
    `UPDATE pause_candidates SET status = 'confirmed', resolved_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id]
  )
  const c = rows[0]
  if (!c) return { ok: false, message: await explainClosed('p', id) }
  const fail = async (message: string) => {
    const { rows: failed } = await db.query(
      `UPDATE pause_candidates SET status = 'failed', error = $2, resolved_at = NOW() WHERE id = $1 RETURNING *`,
      [id, message]
    )
    return { ok: false as const, message, row: failed[0] }
  }
  const config = await metaConfig(c.client_id, c.platform)
  if (!config) return fail(`No ${c.platform} integration configured for this client`)
  try {
    await pauseAd(c.platform, config, c.ad_id)
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
  // Outcome tracking is best-effort: never fail a pause that already happened.
  try {
    const scope = await pauseScope(c.client_id, c.platform, c.ad_id)
    await recordConfirmation({
      clientId: c.client_id, recType: 'pause', recId: c.id, action: 'pause', platform: c.platform, scopeLevel: scope.level, scopeIds: scope.ids,
    })
  } catch (err) {
    console.warn('[rec] recording pause outcome scope failed', err)
  }
  return { ok: true, adName: c.ad_name ?? c.ad_id, clientId: c.client_id, row: c }
}

export async function dismissPauseCandidate(id: string): Promise<RecResult & { row?: Record<string, unknown> }> {
  const { rows } = await db.query(
    `UPDATE pause_candidates SET status = 'dismissed', resolved_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id]
  )
  if (!rows[0]) return { ok: false, message: await explainClosed('p', id) }
  return { ok: true, adName: rows[0].ad_name ?? rows[0].ad_id, clientId: rows[0].client_id, row: rows[0] }
}

/** Pause a fatigued ad and close the flag. If Meta refuses, the flag stays open. */
export async function turnOffFatigued(id: string): Promise<RecResult> {
  const { rows } = await db.query(
    `UPDATE creative_fatigue_signals SET status = 'dismissed', resolved_at = NOW() WHERE id = $1 AND status = 'active' RETURNING *`,
    [id]
  )
  const s = rows[0]
  if (!s) return { ok: false, message: await explainClosed('f', id) }
  const config = await metaConfig(s.client_id, s.platform)
  try {
    if (!config) throw new Error(`No ${s.platform} integration configured for this client`)
    await pauseAd(s.platform, config, s.ad_id)
  } catch (err) {
    await db.query(`UPDATE creative_fatigue_signals SET status = 'active', resolved_at = NULL WHERE id = $1`, [id]).catch(() => null)
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
  return { ok: true, adName: s.ad_name ?? s.ad_id, clientId: s.client_id }
}

export async function dismissFatigued(id: string): Promise<RecResult> {
  const { rows } = await db.query(
    `UPDATE creative_fatigue_signals SET status = 'dismissed', resolved_at = NOW() WHERE id = $1 AND status = 'active' RETURNING *`,
    [id]
  )
  if (!rows[0]) return { ok: false, message: await explainClosed('f', id) }
  return { ok: true, adName: rows[0].ad_name ?? rows[0].ad_id, clientId: rows[0].client_id }
}

const money = (n: number) => `$${n.toFixed(2)}`
type Sugg = Record<string, any>

function sideOf(s: Sugg, side: Side): { objectId: string | null; name: string; promised: number | null } {
  const objectId: string | null = side === 'to' ? s.to_campaign_id : s.from_campaign_id
  const name: string = (side === 'to' ? s.to_campaign_name : s.from_campaign_name) ?? objectId ?? ''
  const raw = s.kind === 'pair' ? (side === 'to' ? s.to_daily_budget : s.from_daily_budget) : s.current_daily_budget
  return { objectId, name, promised: raw === null || raw === undefined ? null : Number(raw) }
}

/**
 * Raise (to side) or cut (from side) one budget by pct. The dollars in the
 * "Are you sure?" came from the budget when Kado made the recommendation; if
 * someone changed it since, Kado stops (stale: true) instead of changing it by
 * a different amount than the one you said yes to. Null = done.
 */
async function stepBudget(s: Sugg, side: Side, pct: number, by: Actor): Promise<{ message: string; stale: boolean } | null> {
  const { objectId, name, promised } = sideOf(s, side)
  if (!objectId) return { message: 'This recommendation has no campaign or ad set id.', stale: false }
  const config = await metaConfig(s.client_id, s.platform)
  if (!config) return { message: `No ${s.platform} integration configured for this client`, stale: false }
  try {
    const live = await getDailyBudgetBase(s.client_id, config, objectId)
    if (promised !== null) {
      if (live.daily === null) return { message: `${name} no longer has a daily budget of its own.`, stale: false }
      if (Math.abs(live.daily - promised) > Math.max(1, promised * 0.02)) {
        const who = await whoChangedBudget(s.platform, objectId, s.updated_at ?? s.created_at ?? null)
        return { message: `The budget changed since Kado suggested this. ${who}: it's ${money(live.daily)}/day now, not ${money(promised)}. Nothing was changed.`, stale: true }
      }
    }
    // 72h cooldown (Kado and Ads Manager changes) and the 20% cap (2026-12-14).
    const after = live.daily !== null ? live.daily * (1 + (side === 'to' ? pct : -pct) / 100) : null
    const guard = await guardBudgetChange(s.client_id, objectId, live.daily, after)
    if (!guard.ok) return { message: guard.message, stale: true }
    const r = await executeBudgetStep(s.platform, config, objectId, side === 'to' ? 'increase' : 'decrease', pct / 100)
    await recordBudgetChange({ clientId: s.client_id, platform: s.platform, objectId, objectName: name, level: s.level === 'adset' ? 'adset' : 'campaign', beforeDaily: r.beforeCents / 100, afterDaily: r.afterCents / 100, by })
    return null
  } catch (err) {
    return { message: err instanceof Error ? err.message : String(err), stale: false }
  }
}

async function recordBudget(s: Sugg, action: 'increase' | 'decrease' | 'shift', scopeIds: string[]) {
  try {
    await recordConfirmation({ clientId: s.client_id, recType: 'budget', recId: s.id, action, platform: s.platform, scopeLevel: s.level ?? 'campaign', scopeIds })
  } catch (err) {
    console.warn('[rec] recording budget outcome scope failed', err)
  }
}

/** Raise (increase recs) or cut (decrease recs) by 10, 15 or 20%. Claimed first, so a double click changes it once. */
export async function stepSingleBudget(id: string, kind: 'increase' | 'decrease', pct: number, by: Actor = { label: 'Someone', via: 'slack' }): Promise<RecResult> {
  if (!isStep(pct)) return { ok: false, message: 'Only 10, 15 or 20% steps.' }
  const { rows: before } = await db.query<{ step_percent: string | null }>(`SELECT step_percent FROM budget_reallocation_suggestions WHERE id = $1`, [id])
  const { rows } = await db.query(
    `UPDATE budget_reallocation_suggestions SET status = 'confirmed', step_percent = $2, resolved_at = NOW()
     WHERE id = $1 AND status = 'pending' AND kind = $3 RETURNING *`,
    [id, pct / 100, kind]
  )
  const s = rows[0]
  if (!s) return { ok: false, message: await explainClosed(kind === 'increase' ? 'b' : 'd', id) }
  const side: Side = kind === 'increase' ? 'to' : 'from'
  const err = await stepBudget(s, side, pct, by)
  if (err) {
    // stale: nothing was changed in Meta, so the recommendation stays open as it was.
    await db.query(
      err.stale
        ? `UPDATE budget_reallocation_suggestions SET status = 'pending', resolved_at = NULL, step_percent = $2 WHERE id = $1`
        : `UPDATE budget_reallocation_suggestions SET status = 'failed', error = $2, resolved_at = NOW() WHERE id = $1`,
      err.stale ? [id, before[0]?.step_percent ?? null] : [id, err.message]
    )
    return { ok: false, message: err.message }
  }
  const { objectId, name } = sideOf(s, side)
  await recordBudget(s, kind, [objectId!])
  return { ok: true, adName: name, clientId: s.client_id }
}

export const raiseBudget = (id: string, pct: number, by?: Actor) => stepSingleBudget(id, 'increase', pct, by)

/**
 * One side of a paired shift: cut ad set A (from) or raise ad set B (to) by
 * pct, or keep it as is (pct null). The other side stays open for its own
 * call; the recommendation closes once both sides are decided.
 */
export async function decidePairSide(id: string, side: Side, pct: number | null, by: Actor = { label: 'Someone', via: 'slack' }): Promise<RecResult & { closed?: boolean }> {
  if (pct !== null && !isStep(pct)) return { ok: false, message: 'Only 10, 15 or 20% steps.' }
  const col = side === 'from' ? 'from' : 'to' // literal, safe to interpolate
  const { rows } = await db.query(
    `UPDATE budget_reallocation_suggestions SET ${col}_decision = 'working'
     WHERE id = $1 AND status = 'pending' AND kind = 'pair' AND ${col}_decision IS NULL RETURNING *`,
    [id]
  )
  const s = rows[0]
  if (!s) {
    const { rows: now } = await db.query<{ status: string }>(`SELECT status FROM budget_reallocation_suggestions WHERE id = $1`, [id])
    return { ok: false, message: now[0]?.status === 'pending' ? 'This side was already decided. Nothing was changed this time.' : await explainClosed('s', id) }
  }
  const { name } = sideOf(s, side)
  if (pct !== null) {
    const err = await stepBudget(s, side, pct, by)
    if (err) {
      // Meta wasn't changed: this side goes back to open.
      await db.query(`UPDATE budget_reallocation_suggestions SET ${col}_decision = NULL, error = $2 WHERE id = $1`, [id, err.message])
      return { ok: false, message: err.message }
    }
  }
  const decision = pct === null ? 'kept' : `${side === 'to' ? '+' : '-'}${pct}%`
  await db.query(`UPDATE budget_reallocation_suggestions SET ${col}_decision = $2, ${col}_decided_by = $3, updated_at = NOW() WHERE id = $1`, [id, decision, by.label])
  const closed = await closePairIfDecided(id)
  return { ok: true, adName: name, clientId: s.client_id, closed }
}

async function closePairIfDecided(id: string): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE budget_reallocation_suggestions
       SET status = CASE WHEN from_decision = 'kept' AND to_decision = 'kept' THEN 'dismissed' ELSE 'confirmed' END, resolved_at = NOW()
     WHERE id = $1 AND status = 'pending' AND kind = 'pair'
       AND from_decision IS NOT NULL AND from_decision <> 'working' AND to_decision IS NOT NULL AND to_decision <> 'working'
     RETURNING *`,
    [id]
  )
  const s = rows[0]
  if (!s) return false
  const cutA = s.from_decision !== 'kept', raiseB = s.to_decision !== 'kept'
  if (cutA || raiseB) {
    await recordBudget(s, cutA && raiseB ? 'shift' : raiseB ? 'increase' : 'decrease', [...(cutA ? [s.from_campaign_id] : []), ...(raiseB ? [s.to_campaign_id] : [])])
  }
  return true
}

export async function dismissBudget(id: string): Promise<RecResult> {
  // A pair with one side already done: the open side is kept, the done side stands.
  const { rows: pair } = await db.query(
    `UPDATE budget_reallocation_suggestions SET from_decision = COALESCE(from_decision, 'kept'), to_decision = COALESCE(to_decision, 'kept')
     WHERE id = $1 AND status = 'pending' AND kind = 'pair' AND from_decision IS DISTINCT FROM 'working' AND to_decision IS DISTINCT FROM 'working' RETURNING *`,
    [id]
  )
  if (pair[0]) {
    await closePairIfDecided(id)
    return { ok: true, adName: `${pair[0].from_campaign_name} / ${pair[0].to_campaign_name}`, clientId: pair[0].client_id }
  }
  const { rows } = await db.query(
    `UPDATE budget_reallocation_suggestions SET status = 'dismissed', resolved_at = NOW() WHERE id = $1 AND status = 'pending' AND kind <> 'pair' RETURNING *`,
    [id]
  )
  if (!rows[0]) {
    const { rows: k } = await db.query<{ kind: string }>(`SELECT kind FROM budget_reallocation_suggestions WHERE id = $1`, [id])
    return { ok: false, message: await explainClosed(k[0]?.kind === 'increase' ? 'b' : k[0]?.kind === 'decrease' ? 'd' : 's', id) }
  }
  return { ok: true, adName: rows[0].to_campaign_name ?? rows[0].from_campaign_name ?? '', clientId: rows[0].client_id }
}

export function applyRec(d: RecDecision, by: Actor = { label: 'Someone', via: 'slack' }): Promise<RecResult> {
  if (d.kind === 's') return decidePairSide(d.id, d.side!, d.verb === 'keep' ? null : d.pct!, by)
  if (d.kind === 'b') return d.verb === 'raise' ? stepSingleBudget(d.id, 'increase', d.pct!, by) : dismissBudget(d.id)
  if (d.kind === 'd') return d.verb === 'cut' ? stepSingleBudget(d.id, 'decrease', d.pct!, by) : dismissBudget(d.id)
  if (d.kind === 'p') return d.verb === 'off' ? turnOffPauseCandidate(d.id) : dismissPauseCandidate(d.id)
  return d.verb === 'off' ? turnOffFatigued(d.id) : dismissFatigued(d.id)
}

// ---------- Slack blocks ----------

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
const plain = (t: string) => ({ type: 'plain_text', text: t })

export interface RecItem {
  kind: RecKind
  id: string
  adName: string
  why: string
  /** Tired creative that's still making money: no Turn off button. */
  keep?: boolean
  /** Tired ads: the Meta ad, and new versions of it if it was winning before it dropped. */
  adId?: string
  versions?: VariationOffer | null
  /** Budget recs: today's daily budget, for the dollar amounts on the buttons. */
  dailyBudget?: number | null
  /** Budget raises: the step Kado suggests. At 10% (the last 3 days slowed down) it's the only one offered. */
  step?: number | null
  /** Paired shift: ad set A (cut) and ad set B (raise); a side already decided in Kado is left out. */
  pair?: {
    campaign: string | null
    from: { name: string; daily: number | null; suggested: number | null; open: boolean }
    to: { name: string; daily: number | null; suggested: number | null; open: boolean }
    fromId?: string | null
    toId?: string | null
  }
  /** Budget recs: the campaign or ad set whose budget changes. */
  objectId?: string | null
  /** Budget recs: headroom, cooldown and fit (lib/budgetCards.ts). */
  budget?: BudgetAnnotation
}

/** -10/-15/-20% or +10/+15/+20% with the dollars; each asks "Are you sure you want to ...?" Yes / No. */
function stepButtons(kind: RecKind, id: string, side: Side, name: string, daily: number | null, suggested: number | null = null): unknown[] {
  const up = side === 'to'
  const sign = up ? '+' : '-'
  const steps = up && suggested !== null && suggested <= 0.1 ? BUDGET_STEPS.slice(0, 1) : BUDGET_STEPS
  return steps.map((pct) => {
    const amt = daily !== null ? Math.round(daily * pct) / 100 : null
    const ask =
      amt === null
        ? `Are you sure you want to ${up ? 'raise' : 'cut'} *${esc(name)}* by ${pct}%?`
        : up
          ? `Are you sure you want to add ${money(amt)} a day to *${esc(name)}*? It goes from ${money(daily!)} to ${money(daily! + amt)} a day.`
          : `Are you sure you want to take ${money(amt)} a day off *${esc(name)}*? It goes from ${money(daily!)} to ${money(daily! - amt)} a day.`
    return {
      type: 'button',
      ...(up ? { style: 'primary' } : {}),
      action_id: `${REC_PREFIX}:${up ? 'raise' : 'cut'}:${kind}:${id}:${pct}`,
      value: id,
      text: plain(amt !== null ? `${sign}${pct}% (${sign}${money(amt)})` : `${sign}${pct}%`),
      confirm: {
        title: plain(up ? 'Raise this budget?' : 'Cut this budget?'),
        text: { type: 'mrkdwn', text: cut(ask, 300) },
        confirm: plain(up ? 'Yes, raise it' : 'Yes, cut it'),
        deny: plain('No'),
      },
    }
  })
}

/** Budget increase / decrease: three steps (each with "Are you sure?") and Dismiss. */
function budgetBlocks(r: RecItem): unknown[] {
  const b = r.dailyBudget ?? null
  const up = r.kind === 'b'
  return [
    { type: 'section', block_id: `rec:${r.kind}:${r.id}`, text: { type: 'mrkdwn', text: cut(`*${up ? 'Raise' : 'Cut'} budget?* \`${esc(r.adName)}\`${b !== null ? ` (${money(b)}/day now)` : ''}\n${esc(r.why)}${esc(budgetCardLines(r))}`, 2900) } },
    {
      type: 'actions',
      block_id: `recact:${r.kind}:${r.id}`,
      elements: (() => {
        const dismiss = { type: 'button', action_id: `${REC_PREFIX}:dismiss:${r.kind}:${r.id}`, value: r.id, text: plain('Dismiss') }
        return budgetCardElements(r, [...stepButtons(r.kind, r.id, up ? 'to' : 'from', r.adName, b, r.step ?? null), dismiss], dismiss)
      })(),
    },
    ...cooldownContext(r.budget?.cooldown),
  ]
}

/** Paired shift: the why, then each ad set on its own row: three steps and "Keep as is". */
function pairBlocks(r: RecItem): unknown[] {
  const p = r.pair!
  const pctText = (n: number | null) => (n === null ? '' : ` Kado suggests ${Math.round(n * 100)}%.`)
  const side = (sd: Side) => {
    const x = sd === 'from' ? p.from : p.to
    if (!x.open) return []
    const label = sd === 'from' ? ':small_red_triangle_down: *Cut*' : ':small_red_triangle: *Raise*'
    const cooling = sd === 'from' ? r.budget?.cooldownFrom : r.budget?.cooldownTo
    if (cooling) return [{ type: 'section', block_id: `rec:s:${r.id}:${sd}`, text: { type: 'mrkdwn', text: cut(`${label} \`${esc(x.name)}\`: ${cooling}.`, 2900) } }]
    return [
      { type: 'section', block_id: `rec:s:${r.id}:${sd}`, text: { type: 'mrkdwn', text: cut(`${label} \`${esc(x.name)}\`${x.daily !== null ? ` (${money(x.daily)}/day now)` : ''}.${pctText(x.suggested)}`, 2900) } },
      {
        type: 'actions',
        block_id: `recact:s:${r.id}:${sd}`,
        elements: [...stepButtons('s', r.id, sd, x.name, x.daily, x.suggested), { type: 'button', action_id: `${REC_PREFIX}:keep:s:${r.id}:${sd}`, value: r.id, text: plain('Keep as is') }],
      },
    ]
  }
  return [
    { type: 'section', block_id: `rec:s:${r.id}`, text: { type: 'mrkdwn', text: cut(`*Shift budget between ad sets?*${p.campaign ? ` in \`${esc(p.campaign)}\`` : ''}\n${esc(r.why)}${esc(budgetCardLines(r))}`, 2900) } },
    ...side('from'),
    ...side('to'),
  ]
}

/** The stored reason starts with the name the card already shows in bold. */
export const withoutName = (why: string, name: string) => (why.startsWith(`${name}: `) ? why.slice(name.length + 2) : why)

/** What the card says under its title: no repeated name, and no repeated budget when the title shows it. */
export const cardWhy = (r: RecItem) => {
  const why = withoutName(r.why, r.adName)
  return r.dailyBudget != null ? why.replace(/ Current budget \$[\d.,]+\/day\./, '') : why
}

/** One recommendation: what and why, then Turn off (with "Are you sure?") and Dismiss. */
export function recBlocks(item: RecItem): unknown[] {
  const r = { ...item, why: cardWhy(item) }
  if (r.kind === 'b' || r.kind === 'd') return budgetBlocks(r)
  if (r.kind === 's') return pairBlocks(r)
  const label = r.kind === 'p' ? 'Turn off?' : 'Tired ad'
  return [
    { type: 'section', block_id: `rec:${r.kind}:${r.id}`, text: { type: 'mrkdwn', text: cut(`*${label}* \`${esc(r.adName)}\`\n${esc(r.why)}`, 2900) } },
    {
      type: 'actions',
      block_id: `recact:${r.kind}:${r.id}`,
      elements: [
        ...(r.keep ? [] : [{
          type: 'button',
          style: 'danger',
          action_id: `${REC_PREFIX}:off:${r.kind}:${r.id}`,
          value: r.id,
          text: plain('Turn off'),
          confirm: {
            title: plain('Turn this ad off?'),
            text: { type: 'mrkdwn', text: cut(`Are you sure you want to turn *${esc(r.adName)}* off? Kado pauses it in Meta right away.`, 300) },
            confirm: plain('Yes, turn it off'),
            deny: plain('No'),
            style: 'danger',
          },
        }]),
        { type: 'button', action_id: `${REC_PREFIX}:dismiss:${r.kind}:${r.id}`, value: r.id, text: plain('Dismiss') },
      ],
    },
    ...offerBlocks(r.versions),
  ]
}

const num = (v: string | null | undefined) => (v === null || v === undefined ? null : Number(v))

/** Pending pause recommendations and fatigue flags for one client, most important first. */
export async function listRecItems(clientId: string, limit = 5): Promise<RecItem[]> {
  const { rows: p } = await db.query<{ id: string; ad_name: string | null; ad_id: string; reason: string }>(
    `SELECT id, ad_name, ad_id, reason FROM pause_candidates
     WHERE client_id = $1 AND status = 'pending' AND platform = 'facebook_ads' AND COALESCE(campaign_name, '') !~* '^TEST_'
     ORDER BY confidence = 'high' DESC NULLS LAST, spend DESC NULLS LAST LIMIT $2`,
    [clientId, limit]
  )
  const { rows: f } = await db.query<{ id: string; ad_name: string | null; campaign_name: string | null; ad_id: string; decline_pct: string; primary_metric: string | null; week_roas: string | null; trends: Record<string, any> | null }>(
    `SELECT id, ad_name, campaign_name, ad_id, decline_pct, primary_metric, metrics_triggered->'roas'->>'recentLong' AS week_roas, metrics_triggered AS trends FROM creative_fatigue_signals
     WHERE client_id = $1 AND status = 'active' AND platform = 'facebook_ads' AND COALESCE(campaign_name, '') !~* '^TEST_'
     ORDER BY decline_pct DESC LIMIT $2`,
    [clientId, limit]
  )
  const { rows: b } = await db.query(
    `SELECT * FROM budget_reallocation_suggestions
     WHERE client_id = $1 AND status = 'pending' AND kind IN ('increase', 'decrease', 'rollback', 'pair') AND platform = 'facebook_ads'
       AND COALESCE(to_parent_name, from_parent_name, to_campaign_name, from_campaign_name, '') !~* '^TEST_'
     ORDER BY kind = 'pair' DESC, kind = 'increase' DESC, confidence = 'high' DESC NULLS LAST, created_at DESC LIMIT $2`,
    [clientId, limit]
  )
  // A held ad (today's verdict: ROAS between break-even and target) gets a "make new
  // versions" card with no Turn off. Every tired ad is offered new versions.
  const target = f.length ? await getClientTarget(clientId) : null
  const evidence = f.length ? await adEvidence(clientId) : null
  const held = f.length ? new Set((await getVerdicts(clientId, { actions: ['hold'] })).map((v) => v.entityId)) : new Set<string>()
  const wasWinning = f
  const cpa = wasWinning.length ? await testCpa(clientId, target) : null
  const versions = new Map<string, VariationOffer | null>()
  for (const r of wasWinning) versions.set(r.ad_id, await offerFor(clientId, r.ad_id, r.ad_name ?? r.ad_id, cpa, evidence?.get(r.ad_id)?.spend ?? 0))
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  const items: RecItem[] = [
    ...b.map((r): RecItem => {
      if (r.kind === 'pair') {
        const f = sideOf(r, 'from'), t = sideOf(r, 'to')
        return {
          kind: 's', id: r.id, adName: `${f.name} / ${t.name}`, why: r.reasoning,
          pair: {
            campaign: r.from_parent_name ?? r.to_parent_name ?? null,
            from: { name: f.name, daily: f.promised, suggested: n(r.from_step_percent), open: r.from_decision === null },
            to: { name: t.name, daily: t.promised, suggested: n(r.step_percent), open: r.to_decision === null },
            fromId: f.objectId,
            toId: t.objectId,
          },
        }
      }
      const sd = sideOf(r, r.kind === 'increase' ? 'to' : 'from')
      return { kind: r.kind === 'increase' ? 'b' : 'd', id: r.id, adName: sd.name, why: r.reasoning, dailyBudget: sd.promised, step: n(r.step_percent), objectId: sd.objectId } // rollback = a cut
    }),
    ...p.map((r) => ({ kind: 'p' as const, id: r.id, adName: r.ad_name ?? r.ad_id, why: r.reason })),
    ...f.map((r) => {
      // The flag leaves ROAS out under 3 traced sales; the keep bar still applies then.
      const found = evidence?.get(r.ad_id)?.evidence
      const ev = found ? { ...found, tired: [found.name] } : null
      const weekRoas = num(r.week_roas) ?? (ev ? roasOf(ev.recent) : null)
      const keep = held.has(r.ad_id)
      const name = r.ad_name ?? r.ad_id
      const rule = typeof r.trends?.rule === 'string' ? (r.trends.rule as string) : null
      return {
        kind: 'f' as const, id: r.id, adName: name, keep, adId: r.ad_id, versions: versions.get(r.ad_id) ?? null,
        why: rule ?? fatigueReason(name, r.primary_metric, r.trends?.[r.primary_metric ?? 'ctr'], Number(r.decline_pct), keep ? weekRoas : null, ev, target),
      }
    }),
  ]
  // Headroom, cooldown and fit on the budget cards (2026-12-14).
  return annotateBudgetItems(clientId, items)
}

/** The message after a click: that recommendation's buttons become one line saying what happened. */
export function resolvedRecMessage(
  message: { text?: string; blocks?: { block_id?: string }[]; attachments?: unknown[] },
  kind: RecKind,
  id: string,
  line: string,
  side?: Side
): Record<string, unknown> | null {
  const key = side ? `${kind}:${id}:${side}` : `${kind}:${id}`
  const blocks = message.blocks ?? []
  if (!blocks.some((b) => b.block_id === `rec:${key}`)) return null
  const next = blocks
    .filter((b) => b.block_id !== `recact:${key}`)
    .map((b) => (b.block_id === `rec:${key}` ? { type: 'section', block_id: b.block_id, text: { type: 'mrkdwn', text: line } } : b))
  return { replace_original: true, text: message.text ?? '', blocks: next, ...(message.attachments ? { attachments: message.attachments } : {}) }
}
