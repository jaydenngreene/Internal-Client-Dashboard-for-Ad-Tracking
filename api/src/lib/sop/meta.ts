import { db } from '../../db'
import { metaGraph } from '../creativeTesting/metaBuilder'

// Small Meta helpers for the SOP features. Every write here runs only from a
// person's click (Slack button with a confirm), never from a job.

export interface MetaConn {
  config: Record<string, string>
  token: string
  account: string
}

export async function metaFor(clientId: string): Promise<MetaConn | null> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const c = rows[0]?.config
  if (!c?.access_token || !c.ad_account_id) return null
  return { config: c, token: c.access_token, account: c.ad_account_id.startsWith('act_') ? c.ad_account_id : `act_${c.ad_account_id}` }
}

/** Pause or turn on a campaign, ad set or ad. */
export async function setStatus(m: MetaConn, objectId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void> {
  await metaGraph('POST', objectId, m.token, { status })
}

/** Set a daily budget in the account's minor units (cents). */
export async function setDailyBudgetCents(m: MetaConn, objectId: string, cents: number): Promise<void> {
  await metaGraph('POST', objectId, m.token, { daily_budget: String(Math.max(100, Math.round(cents))) })
}

/**
 * Deep copy an ad set (its ads too) into the same campaign, built PAUSED.
 * Returns the new ad set id.
 */
export async function deepCopyAdset(m: MetaConn, adsetId: string, campaignId: string | null): Promise<string> {
  const r = await metaGraph('POST', `${adsetId}/copies`, m.token, {
    deep_copy: true,
    status_option: 'PAUSED',
    ...(campaignId ? { campaign_id: campaignId } : {}),
    rename_options: { rename_suffix: '_Breakout' },
  })
  const id = (r.copied_adset_id ?? r.ad_object_ids?.[0]?.copied_id ?? r.id) as string | undefined
  if (!id) throw new Error('Meta did not return the new ad set id.')
  return String(id)
}
