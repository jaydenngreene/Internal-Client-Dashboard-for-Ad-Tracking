import { db } from '../../db'
import { fetchFacebookAccountInfo, fetchFacebookAdCosts, fetchFacebookAdBreakdowns, fetchFacebookDeliveryStatus } from './facebook'
import { addDays, etToday } from '../../lib/metrics/etDate'
import { fetchGoogleAdCosts } from './google'
import { fetchBingAdCosts } from './bing'
import { fetchTikTokAdCosts } from './tiktok'
import { fetchSnapchatAdCosts } from './snapchat'
import { fetchPinterestAdCosts } from './pinterest'
import { fetchLinkedInAdCosts } from './linkedin'
import { fetchRedditAdCosts } from './reddit'
import { upsertAdCosts, upsertAdBreakdowns, upsertDeliveryStatus, upsertMetaAccountInfo } from './upsert'
import { withRetry } from '../../lib/retry'

export type AdPlatform =
  | 'facebook_ads'
  | 'google_ads'
  | 'bing_ads'
  | 'tiktok_ads'
  | 'snapchat_ads'
  | 'pinterest_ads'
  | 'linkedin_ads'
  | 'reddit_ads'

interface ClientIntegration {
  client_id: string
  platform: AdPlatform
  config: Record<string, string>
}


// One integration's fetch-and-upsert, factored out so both the routine trailing-
// window sync (the loop below) and a one-off wider backfill (Step 34, triggered
// right when a client's integration is first saved) share identical dispatch
// logic instead of drifting apart.
export async function syncOneIntegration(integration: ClientIntegration, sinceStr: string, untilStr: string): Promise<number> {
  let rows
  if (integration.platform === 'facebook_ads') {
    rows = await fetchFacebookAdCosts(integration.config.access_token, integration.config.ad_account_id, sinceStr, untilStr)
  } else if (integration.platform === 'google_ads') {
    rows = await fetchGoogleAdCosts(
      {
        customer_id: integration.config.customer_id,
        login_customer_id: integration.config.login_customer_id,
        refresh_token: integration.config.refresh_token,
      },
      sinceStr,
      untilStr
    )
  } else if (integration.platform === 'bing_ads') {
    rows = await fetchBingAdCosts(
      {
        customer_id: integration.config.customer_id,
        account_id: integration.config.account_id,
        refresh_token: integration.config.refresh_token,
      },
      sinceStr,
      untilStr
    )
  } else if (integration.platform === 'tiktok_ads') {
    rows = await fetchTikTokAdCosts(integration.config.access_token, integration.config.advertiser_id, sinceStr, untilStr)
  } else if (integration.platform === 'snapchat_ads') {
    rows = await fetchSnapchatAdCosts(integration.config.access_token, integration.config.ad_account_id, sinceStr, untilStr)
  } else if (integration.platform === 'pinterest_ads') {
    rows = await fetchPinterestAdCosts(integration.config.access_token, integration.config.ad_account_id, sinceStr, untilStr)
  } else if (integration.platform === 'linkedin_ads') {
    rows = await fetchLinkedInAdCosts(integration.config.access_token, integration.config.account_id, sinceStr, untilStr)
  } else {
    rows = await fetchRedditAdCosts(integration.config.access_token, integration.config.account_id, sinceStr, untilStr)
  }

  await upsertAdCosts(integration.client_id, integration.platform, rows)

  // Ad Breakdown tab (2026-08-04) — Facebook-only for now, same disclosure as
  // the creative/video fields fetchFacebookAdCosts already carries; no other
  // platform's fetcher or the ad_breakdowns table supports this yet.
  if (integration.platform === 'facebook_ads') {
    const breakdownRows = await fetchFacebookAdBreakdowns(
      integration.config.access_token,
      integration.config.ad_account_id,
      sinceStr,
      untilStr
    )
    await upsertAdBreakdowns(integration.client_id, integration.platform, breakdownRows)

    // Diagnostic alerts (2026-12-11): 7-day frequency, learning stage and
    // custom-audience targeting. Best effort: a failure here never fails the
    // spend sync above.
    // 2026-12-14: also paused ad sets that spent in the last 30 days (learning).
    try {
      const { rows: spent } = await db.query<{ adset_id: string }>(
        `SELECT DISTINCT adset_id FROM ad_costs
         WHERE client_id = $1 AND platform = 'facebook_ads' AND adset_id IS NOT NULL AND spend > 0 AND date >= $2`,
        [integration.client_id, addDays(etToday(), -30)]
      )
      const status = await fetchFacebookDeliveryStatus(
        integration.config.access_token,
        integration.config.ad_account_id,
        new Set(spent.map((r) => r.adset_id))
      )
      await upsertDeliveryStatus(integration.client_id, status)
      await upsertMetaAccountInfo(
        integration.client_id,
        await fetchFacebookAccountInfo(integration.config.access_token, integration.config.ad_account_id)
      )
    } catch (err) {
      console.error(`[adCosts] delivery status sync failed for client=${integration.client_id}:`, (err as Error).message)
    }
  }

  return rows.length
}

// Ad platforms finalize spend numbers a couple days late, so every run re-pulls
// a small trailing window instead of just "yesterday" to pick up corrections.
//
// ET days (2026-12-14). The 4:00 AM ET run ends on ET yesterday, so the
// morning rules read a finished day. The 10 AM / 4 PM / 10 PM runs pass
// throughToday so today's live spend stays fresh for pacing; the next
// morning's run re-pulls that day whole.
export function adCostSyncRange(daysBack = 3, throughToday = false, now: Date = new Date()): { since: string; until: string } {
  const until = throughToday ? etToday(now) : addDays(etToday(now), -1)
  return { since: addDays(until, -(daysBack - 1)), until }
}

export async function runAdCostSync(daysBack = 3, opts: { throughToday?: boolean } = {}): Promise<void> {
  const { since: sinceStr, until: untilStr } = adCostSyncRange(daysBack, opts.throughToday === true)

  const { rows: integrations } = await db.query<ClientIntegration>(
    `SELECT client_id, platform, config
     FROM client_integrations
     WHERE platform IN (
       'facebook_ads', 'google_ads', 'bing_ads', 'tiktok_ads', 'snapchat_ads', 'pinterest_ads',
       'linkedin_ads', 'reddit_ads'
     )`
  )

  console.log(`Syncing ad costs for ${integrations.length} integration(s), ${sinceStr} → ${untilStr}`)

  for (const integration of integrations) {
    try {
      // Retries only on a rate-limit-shaped failure (429/"too many requests") —
      // a bad token or a genuinely wrong parameter should fail immediately, not
      // burn 3 attempts' worth of backoff delay for no reason.
      const count = await withRetry(() => syncOneIntegration(integration, sinceStr, untilStr))
      console.log(`  ✓ ${integration.platform} client=${integration.client_id}: ${count} row(s)`)
    } catch (err) {
      console.error(`  ✗ ${integration.platform} client=${integration.client_id} failed:`, (err as Error).message)
    }
    // Small stagger between every integration in the same run — this app is
    // multi-tenant, so without this, N clients on the same platform would all hit
    // that platform's API back-to-back with zero spacing, a real rate-limit risk
    // at scale that a single client's own retry/backoff above doesn't address.
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

// One-time historical pull for a single client+platform, run right when that
// integration is first connected (see clients.ts) instead of only ever building
// up history one 3-day sync at a time — otherwise a new client's dashboard looks
// empty for weeks. 180 days, not a full year+, to keep the very first request to a
// freshly-connected ad account modest; the routine 6-hourly sync keeps it current
// from here. Fire-and-forget from the caller's perspective — logged, never thrown,
// so a slow/failing backfill can't block the integration-save request itself.
export async function backfillIntegration(clientId: string, platform: AdPlatform, config: Record<string, string>): Promise<void> {
  const { since, until } = adCostSyncRange(180)

  try {
    const count = await withRetry(() => syncOneIntegration({ client_id: clientId, platform, config }, since, until))
    console.log(`[backfill] ${platform} client=${clientId}: ${count} row(s) over 180 days`)
  } catch (err) {
    console.error(`[backfill] ${platform} client=${clientId} failed:`, (err as Error).message)
  }
}

if (require.main === module) {
  runAdCostSync()
    .then(() => db.end())
    .catch((err) => {
      console.error('Ad cost sync failed:', err)
      process.exit(1)
    })
}
