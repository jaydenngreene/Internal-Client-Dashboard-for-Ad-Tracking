import { db } from '../../db'
import { attributionWindowParam } from '../../jobs/adCosts/facebook'
import { syncOneIntegration } from '../../jobs/adCosts/run'
import { addDays, etToday } from '../metrics/etDate'

// Meta 180-day re-pull with 7-day click + 1-day view (2026-12-14).
// Dry run: one account-level daily insights GET per client, compared with
// what ad_costs holds. --write: re-pulls ad-level rows in 30-day chunks
// through the normal sync (upsert), which stamps platform_attribution.

const GRAPH_VERSION = process.env.FB_GRAPH_API_VERSION ?? 'v21.0'

export interface MetaPreviewRow {
  clientId: string
  from: string
  to: string
  metaSpend: number
  storedSpend: number
  metaPurchases: number
  storedPurchases: number
  metaValue: number
  storedValue: number
  error?: string
}

type Action = { action_type: string; value: string; '7d_click'?: string; '1d_view'?: string }
const PURCHASE_TYPES = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase']
function pick(actions: Action[] | undefined): number {
  for (const t of PURCHASE_TYPES) {
    const a = actions?.find((x) => x.action_type === t)
    if (a) return (parseFloat(a['7d_click'] ?? '0') || 0) + (parseFloat(a['1d_view'] ?? '0') || 0)
  }
  return 0
}

async function integrations(clientId: string | null) {
  const { rows } = await db.query<{ client_id: string; config: Record<string, string> }>(
    `SELECT client_id, config FROM client_integrations WHERE platform = 'facebook_ads' AND ($1::uuid IS NULL OR client_id = $1)`,
    [clientId]
  )
  return rows.filter((r) => r.config?.access_token && r.config?.ad_account_id)
}

export async function previewMetaRepull(days: number, clientId: string | null): Promise<MetaPreviewRow[]> {
  const to = addDays(etToday(), -1)
  const from = addDays(to, -(days - 1))
  const out: MetaPreviewRow[] = []
  for (const i of await integrations(clientId)) {
    const row: MetaPreviewRow = { clientId: i.client_id, from, to, metaSpend: 0, storedSpend: 0, metaPurchases: 0, storedPurchases: 0, metaValue: 0, storedValue: 0 }
    try {
      const account = i.config.ad_account_id.startsWith('act_') ? i.config.ad_account_id : `act_${i.config.ad_account_id}`
      let url: string | null =
        `https://graph.facebook.com/${GRAPH_VERSION}/${account}/insights?level=account&time_increment=1` +
        `&time_range=${encodeURIComponent(JSON.stringify({ since: from, until: to }))}` +
        `&fields=${encodeURIComponent('spend,actions,action_values')}` +
        attributionWindowParam() +
        `&limit=500&access_token=${encodeURIComponent(i.config.access_token)}`
      while (url) {
        const res: Response = await fetch(url)
        const body = (await res.json()) as { data?: Array<{ spend?: string; actions?: Action[]; action_values?: Action[] }>; paging?: { next?: string }; error?: { message?: string } }
        if (!res.ok || body.error) throw new Error(body.error?.message ?? res.statusText)
        for (const d of body.data ?? []) {
          row.metaSpend += parseFloat(d.spend ?? '0') || 0
          row.metaPurchases += pick(d.actions)
          row.metaValue += pick(d.action_values)
        }
        url = body.paging?.next ?? null
      }
      const { rows } = await db.query<{ spend: string; purchases: string; value: string }>(
        `SELECT COALESCE(SUM(spend), 0) AS spend, COALESCE(SUM(platform_purchases), 0) AS purchases, COALESCE(SUM(platform_purchase_value), 0) AS value
         FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND date BETWEEN $2 AND $3`,
        [i.client_id, from, to]
      )
      row.storedSpend = parseFloat(rows[0].spend)
      row.storedPurchases = parseFloat(rows[0].purchases)
      row.storedValue = parseFloat(rows[0].value)
    } catch (err) {
      row.error = (err as Error).message.replace(/access_token=[^&\s"]+/gi, 'access_token=[REDACTED]')
    }
    out.push(row)
  }
  return out
}

/** --write only: re-pull ad-level rows in 30-day chunks through the normal sync. */
export async function runMetaRepull(days: number, clientId: string | null): Promise<number> {
  const to = addDays(etToday(), -1)
  const start = addDays(to, -(days - 1))
  let rows = 0
  for (const i of await integrations(clientId)) {
    for (let from = start; from <= to; from = addDays(from, 30)) {
      const until = addDays(from, 29) < to ? addDays(from, 29) : to
      rows += await syncOneIntegration({ client_id: i.client_id, platform: 'facebook_ads', config: i.config }, from, until)
      console.log(`  client=${i.client_id} ${from} to ${until}: done`)
    }
  }
  return rows
}
