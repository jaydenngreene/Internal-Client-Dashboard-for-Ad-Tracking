import { db } from '../db'

// Pre-launch clients (2026-12-14, migration 120). clients.pre_launch is set by
// a person in Settings. Tracking alerts are muted only while the client also
// had no ad spend in the last PRELAUNCH_SPEND_DAYS days: the first real spend
// turns them back on by itself, so a forgotten switch can't hide a broken
// pixel after launch.
export const PRELAUNCH_SPEND_DAYS = 7

/**
 * SQL condition: true when tracking alerts are muted for the client row
 * aliased `alias`. Interpolate only the alias (a fixed identifier from code),
 * never user input.
 */
export function trackingMutedSql(alias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error(`bad alias: ${alias}`)
  return `(${alias}.pre_launch AND NOT EXISTS (
    SELECT 1 FROM ad_costs pl_ac
    WHERE pl_ac.client_id = ${alias}.id AND pl_ac.spend > 0
      AND pl_ac.date >= CURRENT_DATE - ${PRELAUNCH_SPEND_DAYS}))`
}

/** Pure form of the same rule, for code that already has the numbers. */
export function isTrackingMuted(preLaunch: boolean, spendLast7Days: number): boolean {
  return preLaunch && !(spendLast7Days > 0)
}

/** True when tracking alerts are muted for this client right now. */
export async function trackingMuted(clientId: string): Promise<boolean> {
  const { rows } = await db.query<{ muted: boolean }>(
    `SELECT ${trackingMutedSql('c')} AS muted FROM clients c WHERE c.id = $1`,
    [clientId]
  )
  return rows[0]?.muted === true
}
