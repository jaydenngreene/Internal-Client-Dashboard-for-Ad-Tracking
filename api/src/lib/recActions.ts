import { db } from '../db'
import { pauseAd } from './adPause'
import { pauseScope, recordConfirmation } from './recommendations/outcomes'

// Kado recommendations you can act on from Slack (2026-12-11). The daily
// brief lists each pending pause recommendation and creative fatigue flag
// with Turn off (asks "Are you sure?" first) and Dismiss. Turn off really
// pauses the ad in Meta, the same call as the dashboard's "Pause this ad".
// Only admins and media buyers can click them (slackApproval.isApprover).

export const REC_PREFIX = 'rec'
export type RecKind = 'p' | 'f' // pause recommendation, creative fatigue
export type RecVerb = 'off' | 'dismiss'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function decodeRec(actionId: string): { verb: RecVerb; kind: RecKind; id: string } | null {
  const [prefix, verb, kind, id] = actionId.split(':')
  if (prefix !== REC_PREFIX || (verb !== 'off' && verb !== 'dismiss') || (kind !== 'p' && kind !== 'f') || !UUID_RE.test(id ?? '')) return null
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

export function applyRec(d: { verb: RecVerb; kind: RecKind; id: string }): Promise<RecResult> {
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
}

/** One recommendation: what and why, then Turn off (with "Are you sure?") and Dismiss. */
export function recBlocks(r: RecItem): unknown[] {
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
  return [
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
