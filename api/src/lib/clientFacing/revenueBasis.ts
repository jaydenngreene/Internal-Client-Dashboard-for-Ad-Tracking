import { db } from '../../db'

// Net sales switch (2027-01-01, Agent 3's METRICS_REVENUE_BASIS flag). The
// first client summary each client gets after the switch carries one line
// explaining it. "Gets" = a draft that was approved (sending or sent): a
// skipped or expired draft doesn't count, so the line moves to the next one.

export const NET_SALES_NOTE = 'Sales now shown excluding tax and shipping.'
export const NET_SALES_NOTE_KEY = 'net_sales_basis'

/** Same read as Agent 3's lib/metrics; swap for its helper on rebase. */
export function isNetSalesBasis(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.METRICS_REVENUE_BASIS === 'net_sales'
}

/** True when this client's next summary should carry the net sales line. */
export async function needsNetSalesNote(clientId: string): Promise<boolean> {
  if (!isNetSalesBasis()) return false
  const { rows } = await db.query<{ done: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM client_message_drafts
       WHERE client_id = $1 AND status IN ('sending', 'sent')
         AND COALESCE(payload->'notes', '[]'::jsonb) ? $2
     ) AS done`,
    [clientId, NET_SALES_NOTE_KEY]
  )
  return !rows[0]?.done
}
