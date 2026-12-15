import { db } from '../../db'
import { revenueBasis } from '../metrics/storeRevenue'

// Net sales switch (METRICS_REVENUE_BASIS, lib/metrics/storeRevenue). Keyed
// off the EFFECTIVE basis: net sales only counts once the coverage guard has
// let it take effect, so the line never shows while reports are still on
// total price. The first client summary each client gets after the switch
// carries one line explaining it. "Gets" = a draft that was approved (sending or sent): a
// skipped or expired draft doesn't count, so the line moves to the next one.

export const NET_SALES_NOTE = 'Sales now shown excluding tax and shipping.'
export const NET_SALES_NOTE_KEY = 'net_sales_basis'

/** True when reports are on net sales right now (the effective basis). */
export function isNetSalesBasis(): boolean {
  return revenueBasis() === 'net_sales'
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
