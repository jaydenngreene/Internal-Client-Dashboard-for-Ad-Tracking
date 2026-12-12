import { db } from '../db'
import { fetchFacebookActiveAds } from '../jobs/adCosts/facebook'
import { closeChangedBudgets, closeOffTodos } from './handled'

// What is actually running in Meta right now (2026-12-12). Recommendations are
// built from past spend, which still has rows for ads that were since paused,
// archived or deleted, so every recommendation is checked against this before
// it's shown: no "Turn off" button for an ad that is already off.

export interface LiveMeta {
  ads: Set<string>
  adsets: Set<string>
  campaigns: Set<string>
}

/** Null when Meta can't be reached or isn't connected: "unknown", never "everything is off". */
export async function getLiveMeta(clientId: string): Promise<LiveMeta | null> {
  try {
    const { rows } = await db.query<{ config: Record<string, string> }>(
      `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
      [clientId]
    )
    const live: LiveMeta = { ads: new Set(), adsets: new Set(), campaigns: new Set() }
    let checked = false
    for (const r of rows) {
      if (!r.config?.access_token || !r.config?.ad_account_id) continue
      for (const a of await fetchFacebookActiveAds(r.config.access_token, r.config.ad_account_id)) {
        live.ads.add(a.adId)
        live.adsets.add(a.adsetId)
        if (a.campaignId) live.campaigns.add(a.campaignId)
      }
      checked = true
    }
    return checked ? live : null
  } catch (err) {
    console.warn(`[liveAds] Meta check failed for client=${clientId}:`, err instanceof Error ? err.message : err)
    return null
  }
}

/** True only when Meta was checked and says this one is not running. Other platforms are never judged. */
export function isOff(live: LiveMeta | null, level: keyof LiveMeta, platform: string, id: string | null | undefined): boolean {
  return live !== null && platform === 'facebook_ads' && !!id && !live[level].has(id)
}

/** Close open recommendations about ads, ad sets or campaigns that are off in Meta. Returns how many closed. */
export async function closeOffRecommendations(clientId: string, live: LiveMeta | null): Promise<number> {
  if (!live) return 0
  const ads = [...live.ads]
  const pause = await db.query(
    `UPDATE pause_candidates SET status = 'expired', resolved_at = NOW()
     WHERE client_id = $1 AND status = 'pending' AND platform = 'facebook_ads' AND NOT (ad_id = ANY($2::text[]))`,
    [clientId, ads]
  )
  const fatigue = await db.query(
    `UPDATE creative_fatigue_signals SET status = 'expired', resolved_at = NOW()
     WHERE client_id = $1 AND status = 'active' AND platform = 'facebook_ads' AND NOT (ad_id = ANY($2::text[]))`,
    [clientId, ads]
  )
  // from/to_campaign_id hold a campaign or an ad set id, depending on which owns the budget.
  const budget = await db.query(
    `UPDATE budget_reallocation_suggestions SET status = 'expired', resolved_at = NOW()
     WHERE client_id = $1 AND status = 'pending' AND platform = 'facebook_ads'
       AND ((from_campaign_id IS NOT NULL AND NOT (from_campaign_id = ANY($2::text[])))
         OR (to_campaign_id IS NOT NULL AND NOT (to_campaign_id = ANY($2::text[]))))`,
    [clientId, [...live.adsets, ...live.campaigns]]
  )
  return (pause.rowCount ?? 0) + (fatigue.rowCount ?? 0) + (budget.rowCount ?? 0)
}

/** Every client with something open. Runs before the hourly Slack posts. */
export async function closeOffRecommendationsForAll(): Promise<number> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT client_id FROM pause_candidates WHERE status = 'pending' AND platform = 'facebook_ads'
     UNION SELECT client_id FROM creative_fatigue_signals WHERE status = 'active' AND platform = 'facebook_ads'
     UNION SELECT client_id FROM budget_reallocation_suggestions WHERE status = 'pending' AND platform = 'facebook_ads'
     UNION SELECT client_id FROM brief_todos WHERE status = 'open'`
  )
  let closed = 0
  for (const r of rows) closed += await closeResolved(r.client_id, await getLiveMeta(r.client_id))
  return closed
}

/** Everything that's already dealt with: off ads, changed budgets, to-dos about off ads. */
export async function closeResolved(clientId: string, live: LiveMeta | null): Promise<number> {
  return (await closeOffRecommendations(clientId, live)) + (await closeChangedBudgets(clientId)) + (await closeOffTodos(clientId, live))
}

/**
 * Any ad spend in this range (ad platforms or manual costs)? Scheduled reports
 * are skipped without it (2026-12-12, Jayden): a client not running ads would
 * only get zeros and empty charts. Starts again by itself once there's spend.
 */
export async function hasSpend(clientId: string, from: string, to: string): Promise<boolean> {
  const { rows } = await db.query<{ spent: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 AND spend > 0)
         OR EXISTS (SELECT 1 FROM custom_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3 AND spend > 0) AS spent`,
    [clientId, from, to]
  )
  return rows[0]?.spent === true
}
