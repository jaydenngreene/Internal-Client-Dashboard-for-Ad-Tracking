import { db } from '../../db'
import { addDays, etToday } from '../../lib/metrics/etDate'
import { DailyRow, fetchDailyRows } from './daily'

// Klaviyo campaign performance (2026-12-14 rewrite). Each run re-pulls the
// last SYNC_DAYS ET days, one row per campaign message per ET day
// (basis = 'daily', jobs/klaviyoSync/daily.ts). Attributed orders keep
// arriving for days after a send, which is why the window is re-pulled.
//
// Before this, each run stored Klaviyo's trailing 30-day total per campaign on
// the sync date, so any report summing a date range counted the same sends
// many times. Those rows stay as basis = 'window30' until one campaign is
// reconciled against the daily rows, then they are deleted by hand
// (docs/TECHNICAL_SPEC.md).

interface KlaviyoConfig {
  api_key: string
  list_id: string
}

export const SYNC_DAYS = 30

export async function upsertDailyRows(clientId: string, rows: DailyRow[]): Promise<number> {
  for (const r of rows) {
    await db.query(
      `INSERT INTO email_campaign_stats
         (client_id, campaign_id, campaign_name, channel, date, recipients, opens, clicks, revenue, orders, message_id, basis)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'daily')
       ON CONFLICT (client_id, campaign_id, message_id, date, basis)
       DO UPDATE SET campaign_name = EXCLUDED.campaign_name, channel = EXCLUDED.channel, recipients = EXCLUDED.recipients,
                     opens = EXCLUDED.opens, clicks = EXCLUDED.clicks, revenue = EXCLUDED.revenue, orders = EXCLUDED.orders,
                     synced_at = NOW()`,
      [clientId, r.campaignId, r.campaignName, r.channel, r.date, r.recipients, r.opens, r.clicks, r.revenue, r.orders, r.messageId]
    )
  }
  return rows.length
}

/** Pull (and unless dryRun, store) one client's daily rows for from..to. */
export async function syncKlaviyoDaily(
  clientId: string,
  apiKey: string,
  from: string,
  to: string,
  opts: { dryRun?: boolean } = {}
): Promise<DailyRow[]> {
  const rows = await fetchDailyRows(apiKey, from, to)
  if (!opts.dryRun) await upsertDailyRows(clientId, rows)
  return rows
}

export async function runKlaviyoSync(): Promise<number> {
  const { rows: integrations } = await db.query<{ client_id: string; config: KlaviyoConfig }>(
    `SELECT client_id, config FROM client_integrations WHERE platform = 'klaviyo'`
  )
  const to = etToday()
  const from = addDays(to, -(SYNC_DAYS - 1))

  let synced = 0
  for (const integration of integrations) {
    if (!integration.config?.api_key) continue
    try {
      const rows = await syncKlaviyoDaily(integration.client_id, integration.config.api_key, from, to)
      console.log(`[klaviyo-sync] client=${integration.client_id}: ${rows.length} message-day row(s), ${from} to ${to}`)
      synced++
    } catch (err) {
      console.error(`[klaviyo-sync] client=${integration.client_id} failed:`, (err as Error).message)
    }
  }
  return synced
}
