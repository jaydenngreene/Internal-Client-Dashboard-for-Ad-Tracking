import { db } from '../../db'
import { atLeast, EffectiveRole } from '../access'
import { kadoRoleFor } from '../videoAds/gate'
import { inApproverList } from './slackApproval'

// Who decides on the weekly plan (2026-12-16, Jayden): the Kado role on that
// client, matched from Slack by email. Creative strategists, account leads,
// admins and the owner can; media buyers can't unless they also hold the
// strategist role. KADO_CREATIVE_APPROVERS stays as the fallback list.

export const PLAN_DENIED = 'Only creative strategists, account leads and admins on this client in Kado can decide on the weekly plan.'

export function canDecidePlanRole(role: EffectiveRole | null): boolean {
  return role === 'creative_strategist' || atLeast(role, 'account_lead')
}

export type PlanGate = { ok: true } | { ok: false; message: string }

export async function canDecidePlan(slackUserId: string, clientId: string | null): Promise<PlanGate> {
  if (!slackUserId) return { ok: false, message: PLAN_DENIED }
  if (inApproverList(slackUserId)) return { ok: true }
  if (!clientId) return { ok: false, message: 'That plan is gone.' }
  const r = await kadoRoleFor(slackUserId, clientId)
  if (!r.ok) return r
  return canDecidePlanRole(r.role) ? { ok: true } : { ok: false, message: PLAN_DENIED }
}

/** The client a plan item belongs to (null if it's gone). */
export async function planItemClient(itemId: string): Promise<string | null> {
  const { rows } = await db.query<{ client_id: string }>(`SELECT client_id FROM creative_plan_items WHERE id = $1`, [itemId])
  return rows[0]?.client_id ?? null
}
