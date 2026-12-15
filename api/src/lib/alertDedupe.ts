import { db } from '../db'

// Alert dedupe (2026-12-14, migration 122). claimAlert returns true at most
// once per client and key in any `days`-day window, even when two runs race:
// the INSERT ... ON CONFLICT DO UPDATE ... WHERE is one atomic statement, and
// it returns a row only when this call took the claim.
export async function claimAlert(clientId: string, key: string, days: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO sent_alerts (client_id, alert_key, sent_at) VALUES ($1, $2, NOW())
     ON CONFLICT (client_id, alert_key) DO UPDATE SET sent_at = NOW()
     WHERE sent_alerts.sent_at <= NOW() - make_interval(days => $3)
     RETURNING 1`,
    [clientId, key, days]
  )
  return (rowCount ?? 0) > 0
}
