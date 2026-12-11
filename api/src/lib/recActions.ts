import { db } from '../db'
import { pauseAd } from './adPause'
import { executeBudgetStep, getDailyBudgetBase } from './adBudget'
import { pauseScope, recordConfirmation } from './recommendations/outcomes'

// Kado recommendations you can act on from Slack (2026-12-11). The daily
// brief lists each pending pause recommendation and creative fatigue flag
// with Turn off (asks "Are you sure?" first) and Dismiss. Turn off really
// pauses the ad in Meta, the same call as the dashboard's "Pause this ad".
// Only admins and media buyers can click them (slackApproval.isApprover).

export const REC_PREFIX = 'rec'
export type RecKind = 'p' | 'f' | 'b' // pause recommendation, creative fatigue, budget increase
export type RecVerb = 'off' | 'dismiss' | 'raise'
/** Budget raises offered in Slack. 20% at most: Meta's learning phase resets on bigger jumps. */
export const RAISE_STEPS = [10, 15, 20] as const
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface RecDecision { verb: RecVerb; kind: RecKind; id: string; pct?: number }

export function decodeRec(actionId: string): RecDecision | null {
  const [prefix, verb, kind, id, pct] = actionId.split(':')
  if (prefix !== REC_PREFIX || !UUID_RE.test(id ?? '')) return null
  if (verb === 'raise') {
    const n = Number(pct)
    return kind === 'b' && (RAISE_STEPS as readonly number[]).includes(n) ? { verb, kind, id, pct: n } : null
  }
  if ((verb !== 'off' && verb !== 'dismiss') || (kind !== 'p' && kind !== 'f' && kind !== 'b')) return null
  if (kind === 'b' && verb === 'off') return null
  return { verb, kind, id }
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
  if (!c) return { ok: false, message: 'Already handled (turned off, dismissed or expired).' }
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
  if (!rows[0]) return { ok: false, message: 'Already handled (turned off, dismissed or expired).' }
  return { ok: true, adName: rows[0].ad_name ?? rows[0].ad_id, clientId: rows[0].client_id, row: rows[0] }
}

/** Pause a fatigued ad and close the flag. If Meta refuses, the flag stays open. */
export async function turnOffFatigued(id: string): Promise<RecResult> {
  const { rows } = await db.query(
    `UPDATE creative_fatigue_signals SET status = 'dismissed', resolved_at = NOW() WHERE id = $1 AND status = 'active' RETURNING *`,
    [id]
  )
  const s = rows[0]
  if (!s) return { ok: false, message: 'Already handled.' }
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
  if (!rows[0]) return { ok: false, message: 'Already handled.' }
  return { ok: true, adName: rows[0].ad_name ?? rows[0].ad_id, clientId: rows[0].client_id }
}

const money = (n: number) => `$${n.toFixed(2)}`

/**
 * Raise the budget behind a pending budget-increase recommendation by 10, 15
 * or 20%. The dollar amount in the "Are you sure?" came from the budget when
 * Kado made the recommendation; if someone changed the budget since, Kado
 * stops instead of adding a different amount than the one you said yes to.
 */
export async function raiseBudget(id: string, pct: number): Promise<RecResult> {
  if (!(RAISE_STEPS as readonly number[]).includes(pct)) return { ok: false, message: 'Only 10, 15 or 20% raises.' }
  const { rows: before } = await db.query<{ step_percent: string | null }>(`SELECT step_percent FROM budget_reallocation_suggestions WHERE id = $1`, [id])
  const { rows } = await db.query(
    `UPDATE budget_reallocation_suggestions SET status = 'confirmed', step_percent = $2, resolved_at = NOW()
     WHERE id = $1 AND status = 'pending' AND kind = 'increase' RETURNING *`,
    [id, pct / 100]
  )
  const s = rows[0]
  if (!s) return { ok: false, message: 'Already handled (applied, dismissed or expired).' }
  const name = s.to_campaign_name ?? s.to_campaign_id
  const fail = async (message: string, back = false) => {
    // back: nothing was changed in Meta, so the recommendation stays open.
    await db.query(
      back
        ? `UPDATE budget_reallocation_suggestions SET status = 'pending', resolved_at = NULL, step_percent = $2 WHERE id = $1`
        : `UPDATE budget_reallocation_suggestions SET status = 'failed', error = $2, resolved_at = NOW() WHERE id = $1`,
      back ? [id, before[0]?.step_percent ?? null] : [id, message]
    )
    return { ok: false as const, message }
  }
  const config = await metaConfig(s.client_id, s.platform)
  if (!config) return fail(`No ${s.platform} integration configured for this client`)
  try {
    const promised = s.current_daily_budget === null ? null : Number(s.current_daily_budget)
    if (promised !== null) {
      const live = await getDailyBudgetBase(s.client_id, config, s.to_campaign_id)
      if (live.daily === null) return fail(`${name} no longer has a daily budget of its own.`)
      if (Math.abs(live.daily - promised) > Math.max(1, promised * 0.02)) {
        return fail(`The budget changed since Kado suggested this (it's ${money(live.daily)}/day now, not ${money(promised)}). Nothing was changed. Check it in Kado.`, true)
      }
    }
    await executeBudgetStep(s.platform, config, s.to_campaign_id, 'increase', pct / 100)
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
  try {
    await recordConfirmation({
      clientId: s.client_id, recType: 'budget', recId: s.id, action: 'increase', platform: s.platform, scopeLevel: s.level ?? 'campaign', scopeIds: [s.to_campaign_id],
    })
  } catch (err) {
    console.warn('[rec] recording budget outcome scope failed', err)
  }
  return { ok: true, adName: name, clientId: s.client_id }
}

export async function dismissBudget(id: string): Promise<RecResult> {
  const { rows } = await db.query(
    `UPDATE budget_reallocation_suggestions SET status = 'dismissed', resolved_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id]
  )
  if (!rows[0]) return { ok: false, message: 'Already handled.' }
  return { ok: true, adName: rows[0].to_campaign_name ?? rows[0].from_campaign_name ?? '', clientId: rows[0].client_id }
}

export function applyRec(d: RecDecision): Promise<RecResult> {
  if (d.kind === 'b') return d.verb === 'raise' ? raiseBudget(d.id, d.pct!) : dismissBudget(d.id)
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
  /** Budget raises: today's daily budget, for the dollar amounts on the buttons. */
  dailyBudget?: number | null
}

/** Budget increase: +10%, +15%, +20% (each asks "Are you sure you want to add $X to <name>?") and Dismiss. */
function budgetBlocks(r: RecItem): unknown[] {
  const b = r.dailyBudget ?? null
  return [
    { type: 'section', block_id: `rec:b:${r.id}`, text: { type: 'mrkdwn', text: cut(`*Raise budget?* \`${esc(r.adName)}\`${b !== null ? ` (${money(b)}/day now)` : ''}\n${esc(r.why)}`, 2900) } },
    {
      type: 'actions',
      block_id: `recact:b:${r.id}`,
      elements: [
        ...RAISE_STEPS.map((pct) => {
          const add = b !== null ? Math.round(b * pct) / 100 : null
          return {
            type: 'button',
            style: 'primary',
            action_id: `${REC_PREFIX}:raise:b:${r.id}:${pct}`,
            value: r.id,
            text: plain(add !== null ? `+${pct}% (+${money(add)})` : `+${pct}%`),
            confirm: {
              title: plain('Raise this budget?'),
              text: {
                type: 'mrkdwn',
                text: cut(
                  add !== null
                    ? `Are you sure you want to add ${money(add)} a day to *${esc(r.adName)}*? It goes from ${money(b!)} to ${money(b! + add)} a day.`
                    : `Are you sure you want to raise *${esc(r.adName)}* by ${pct}%?`,
                  300
                ),
              },
              confirm: plain('Yes, raise it'),
              deny: plain('No'),
            },
          }
        }),
        { type: 'button', action_id: `${REC_PREFIX}:dismiss:b:${r.id}`, value: r.id, text: plain('Dismiss') },
      ],
    },
  ]
}

/** One recommendation: what and why, then Turn off (with "Are you sure?") and Dismiss. */
export function recBlocks(r: RecItem): unknown[] {
  if (r.kind === 'b') return budgetBlocks(r)
  const label = r.kind === 'p' ? 'Pause?' : 'Tired creative'
  return [
    { type: 'section', block_id: `rec:${r.kind}:${r.id}`, text: { type: 'mrkdwn', text: cut(`*${label}* \`${esc(r.adName)}\`\n${esc(r.why)}`, 2900) } },
    {
      type: 'actions',
      block_id: `recact:${r.kind}:${r.id}`,
      elements: [
        {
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
        },
        { type: 'button', action_id: `${REC_PREFIX}:dismiss:${r.kind}:${r.id}`, value: r.id, text: plain('Dismiss') },
      ],
    },
  ]
}

/** Pending pause recommendations and fatigue flags for one client, most important first. */
export async function listRecItems(clientId: string, limit = 5): Promise<RecItem[]> {
  const { rows: p } = await db.query<{ id: string; ad_name: string | null; ad_id: string; reason: string }>(
    `SELECT id, ad_name, ad_id, reason FROM pause_candidates
     WHERE client_id = $1 AND status = 'pending' AND platform = 'facebook_ads' AND COALESCE(campaign_name, '') !~* '^TEST_'
     ORDER BY confidence = 'high' DESC NULLS LAST, spend DESC NULLS LAST LIMIT $2`,
    [clientId, limit]
  )
  const { rows: f } = await db.query<{ id: string; ad_name: string | null; ad_id: string; decline_pct: string; primary_metric: string | null }>(
    `SELECT id, ad_name, ad_id, decline_pct, primary_metric FROM creative_fatigue_signals
     WHERE client_id = $1 AND status = 'active' AND platform = 'facebook_ads' AND COALESCE(campaign_name, '') !~* '^TEST_'
     ORDER BY decline_pct DESC LIMIT $2`,
    [clientId, limit]
  )
  const { rows: b } = await db.query<{ id: string; name: string | null; to_campaign_id: string; reasoning: string; current_daily_budget: string | null }>(
    `SELECT id, to_campaign_name AS name, to_campaign_id, reasoning, current_daily_budget FROM budget_reallocation_suggestions
     WHERE client_id = $1 AND status = 'pending' AND kind = 'increase' AND platform = 'facebook_ads' AND to_campaign_id IS NOT NULL
       AND COALESCE(to_parent_name, to_campaign_name, '') !~* '^TEST_'
     ORDER BY confidence = 'high' DESC NULLS LAST, created_at DESC LIMIT $2`,
    [clientId, limit]
  )
  return [
    ...b.map((r) => ({
      kind: 'b' as const, id: r.id, adName: r.name ?? r.to_campaign_id, why: r.reasoning,
      dailyBudget: r.current_daily_budget === null ? null : Number(r.current_daily_budget),
    })),
    ...p.map((r) => ({ kind: 'p' as const, id: r.id, adName: r.ad_name ?? r.ad_id, why: r.reason })),
    ...f.map((r) => ({
      kind: 'f' as const, id: r.id, adName: r.ad_name ?? r.ad_id,
      why: `${(r.primary_metric ?? 'CTR').toUpperCase()} down ${Number(r.decline_pct).toFixed(0)}% vs before: the creative is wearing out.`,
    })),
  ]
}

/** The message after a click: that recommendation's buttons become one line saying what happened. */
export function resolvedRecMessage(
  message: { text?: string; blocks?: { block_id?: string }[]; attachments?: unknown[] },
  kind: RecKind,
  id: string,
  line: string
): Record<string, unknown> | null {
  const blocks = message.blocks ?? []
  if (!blocks.some((b) => b.block_id === `rec:${kind}:${id}`)) return null
  const next = blocks
    .filter((b) => b.block_id !== `recact:${kind}:${id}`)
    .map((b) => (b.block_id === `rec:${kind}:${id}` ? { type: 'section', block_id: b.block_id, text: { type: 'mrkdwn', text: line } } : b))
  return { replace_original: true, text: message.text ?? '', blocks: next, ...(message.attachments ? { attachments: message.attachments } : {}) }
}
