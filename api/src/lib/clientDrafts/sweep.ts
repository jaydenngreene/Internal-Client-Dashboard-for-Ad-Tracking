import { db } from '../../db'
import { afterDropped, threadReply, updateCard } from './index'
import { decidedCard, etStamp, expiresAt } from './blocks'
import { EXPIRE_AFTER_HOURS, listPending, markExpired, markReminded, sweepAction } from './store'

// Every 15 minutes (ET cron, lib/scheduler.ts): one reminder on a client
// message draft nobody has decided after 24 hours, and expiry at 48 hours
// (never sent; the card says so).

export async function runDraftSweep(now: Date = new Date()): Promise<{ reminded: number; expired: number }> {
  let reminded = 0
  let expired = 0
  for (const d of await listPending()) {
    const action = sweepAction(d, now)
    try {
      if (action === 'remind') {
        if (!(await markReminded(d.id))) continue
        await threadReply(
          d,
          `:bell: <!here> This client message is still waiting for someone to press *Approve & send*, *Edit* or *Skip*. It expires ${etStamp(expiresAt(d))} and won't be sent after that.`
        )
        reminded++
      } else if (action === 'expire') {
        const gone = await markExpired(d.id)
        if (!gone) continue
        const { rows } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [d.client_id])
        await updateCard(gone, decidedCard(gone, rows[0]?.name ?? 'this client', 'expired'))
        await threadReply(gone, `:hourglass: Expired after ${EXPIRE_AFTER_HOURS} hours. Nothing was sent to the client.`)
        await afterDropped(gone, 'expired')
        expired++
      }
    } catch (err) {
      console.error('[client-drafts] sweep failed for', d.id, (err as Error).message)
    }
  }
  return { reminded, expired }
}
