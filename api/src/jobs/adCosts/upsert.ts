import { db } from '../../db'
import { AdCostRow, AdBreakdownRow } from './types'
import { convertToBaseCurrency, getClientCurrency } from '../../lib/currency'
import { DeliveryStatusRow, isLearningLimited } from './facebook'

// Diagnostic alerts (2026-12-11, migration 089): latest Meta delivery state
// per campaign / ad set. learning_limited_since keeps the first day an ad set
// was seen Learning Limited, so "limited for 3+ days" survives the 6-hourly
// refresh; it clears as soon as the ad set isn't limited.
export async function upsertDeliveryStatus(clientId: string, rows: DeliveryStatusRow[]): Promise<void> {
  for (const r of rows) {
    await db.query(
      `INSERT INTO meta_delivery_status
         (client_id, level, entity_id, name, campaign_id, campaign_name, effective_status, learning_status,
          learning_limited_since, uses_custom_audience, reach_7d, frequency_7d, impressions_7d,
          last_sig_edit_at, created_time, daily_budget, budget_level, attribution_spec, checked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::boolean THEN CURRENT_DATE END, $10, $11, $12, $13,
               $14, $15, $16, $17, $18, NOW())
       ON CONFLICT (client_id, level, entity_id) DO UPDATE SET
         name                   = COALESCE(EXCLUDED.name, meta_delivery_status.name),
         campaign_id            = COALESCE(EXCLUDED.campaign_id, meta_delivery_status.campaign_id),
         campaign_name          = COALESCE(EXCLUDED.campaign_name, meta_delivery_status.campaign_name),
         effective_status       = EXCLUDED.effective_status,
         learning_status        = EXCLUDED.learning_status,
         learning_limited_since = CASE WHEN $9::boolean THEN COALESCE(meta_delivery_status.learning_limited_since, CURRENT_DATE) END,
         uses_custom_audience   = COALESCE(EXCLUDED.uses_custom_audience, meta_delivery_status.uses_custom_audience),
         reach_7d               = EXCLUDED.reach_7d,
         frequency_7d           = EXCLUDED.frequency_7d,
         impressions_7d         = EXCLUDED.impressions_7d,
         last_sig_edit_at       = COALESCE(EXCLUDED.last_sig_edit_at, meta_delivery_status.last_sig_edit_at),
         created_time           = COALESCE(EXCLUDED.created_time, meta_delivery_status.created_time),
         -- An Ads Manager budget edit shows up as a different daily_budget between syncs.
         budget_changed_at      = CASE
                                    WHEN EXCLUDED.daily_budget IS NOT NULL AND meta_delivery_status.daily_budget IS NOT NULL
                                         AND EXCLUDED.daily_budget <> meta_delivery_status.daily_budget THEN NOW()
                                    ELSE meta_delivery_status.budget_changed_at END,
         daily_budget           = EXCLUDED.daily_budget,
         budget_level           = COALESCE(EXCLUDED.budget_level, meta_delivery_status.budget_level),
         attribution_spec       = COALESCE(EXCLUDED.attribution_spec, meta_delivery_status.attribution_spec),
         checked_at             = NOW()`,
      [
        clientId,
        r.level,
        r.entityId,
        r.name,
        r.campaignId,
        r.campaignName,
        r.effectiveStatus,
        r.learningStatus,
        r.level === 'adset' && r.effectiveStatus === 'ACTIVE' && isLearningLimited(r.learningStatus),
        r.usesCustomAudience,
        r.reach7d,
        r.frequency7d,
        r.impressions7d,
        r.lastSigEditAt ?? null,
        r.createdTime ?? null,
        r.dailyBudget ?? null,
        r.budgetLevel ?? null,
        r.attributionSpec === undefined || r.attributionSpec === null ? null : JSON.stringify(r.attributionSpec),
      ]
    )
  }
}

// Meta account time zone and currency (2026-12-14, migration 125).
export async function upsertMetaAccountInfo(
  clientId: string,
  info: { accountId: string; name: string | null; timezoneName: string | null; timezoneOffsetHours: number | null; currency: string | null }
): Promise<void> {
  await db.query(
    `INSERT INTO meta_account_info (client_id, account_id, name, timezone_name, timezone_offset_hours, currency, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (client_id, account_id) DO UPDATE SET
       name = EXCLUDED.name, timezone_name = EXCLUDED.timezone_name, timezone_offset_hours = EXCLUDED.timezone_offset_hours,
       currency = EXCLUDED.currency, checked_at = NOW()`,
    [clientId, info.accountId, info.name, info.timezoneName, info.timezoneOffsetHours, info.currency]
  )
}

// Step 48 — an ad account has one fixed currency; declared by the user per
// integration (Settings), not detected dynamically per-request (would mean a
// different lookup per platform's own API shape for something that never
// changes). Missing entirely means "already in the client's base currency,"
// same as every other currency-optional field in this app.
async function getIntegrationCurrency(clientId: string, platform: string): Promise<string | null> {
  const { rows } = await db.query<{ currency: string | null }>(
    `SELECT config->>'currency' AS currency FROM client_integrations WHERE client_id = $1 AND platform = $2`,
    [clientId, platform]
  )
  return rows[0]?.currency ?? null
}

export async function upsertAdCosts(clientId: string, platform: string, rows: AdCostRow[]): Promise<void> {
  if (rows.length === 0) return

  const [baseCurrency, adAccountCurrency] = await Promise.all([
    getClientCurrency(clientId),
    getIntegrationCurrency(clientId, platform),
  ])

  for (const row of rows) {
    const spend = await convertToBaseCurrency(row.spend, adAccountCurrency, baseCurrency)
    // Meta reports purchase value in the ad account's currency, same as spend.
    const platformValue =
      row.platform_purchase_value == null
        ? null
        : await convertToBaseCurrency(row.platform_purchase_value, adAccountCurrency, baseCurrency)
    await db.query(
      `INSERT INTO ad_costs
         (client_id, platform, campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name, date, spend, impressions, clicks,
          creative_thumbnail_url, creative_asset_url, creative_type,
          creative_headline, creative_primary_text, creative_description, creative_landing_page_url,
          video_plays, video_p25_watched, video_p50_watched, video_p75_watched, video_p100_watched, frequency,
          platform_purchases, platform_purchase_value, link_clicks, add_to_carts, platform_leads, platform_schedules, video_3s_views, platform_attribution,
          video_thruplays, video_p95_watched, video_avg_watch_sec, outbound_clicks, creative_video_length_sec, creative_is_catalog)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33,
               $34, $35, $36, $37, $38, $39)
       ON CONFLICT (client_id, platform, ad_id, date)
       DO UPDATE SET
         campaign_id               = EXCLUDED.campaign_id,
         campaign_name             = EXCLUDED.campaign_name,
         adset_id                  = EXCLUDED.adset_id,
         adset_name                = EXCLUDED.adset_name,
         ad_name                   = EXCLUDED.ad_name,
         spend                     = EXCLUDED.spend,
         impressions               = EXCLUDED.impressions,
         clicks                    = EXCLUDED.clicks,
         creative_thumbnail_url    = COALESCE(EXCLUDED.creative_thumbnail_url, ad_costs.creative_thumbnail_url),
         creative_asset_url        = COALESCE(EXCLUDED.creative_asset_url, ad_costs.creative_asset_url),
         creative_type             = COALESCE(EXCLUDED.creative_type, ad_costs.creative_type),
         creative_headline         = EXCLUDED.creative_headline,
         creative_primary_text     = EXCLUDED.creative_primary_text,
         creative_description      = EXCLUDED.creative_description,
         creative_landing_page_url = EXCLUDED.creative_landing_page_url,
         video_plays               = EXCLUDED.video_plays,
         video_p25_watched         = EXCLUDED.video_p25_watched,
         video_p50_watched         = EXCLUDED.video_p50_watched,
         video_p75_watched         = EXCLUDED.video_p75_watched,
         video_p100_watched        = EXCLUDED.video_p100_watched,
         frequency                 = EXCLUDED.frequency,
         platform_purchases        = EXCLUDED.platform_purchases,
         platform_purchase_value   = EXCLUDED.platform_purchase_value,
         link_clicks               = EXCLUDED.link_clicks,
         add_to_carts              = EXCLUDED.add_to_carts,
         platform_leads            = EXCLUDED.platform_leads,
         platform_schedules        = EXCLUDED.platform_schedules,
         video_3s_views            = EXCLUDED.video_3s_views,
         platform_attribution      = EXCLUDED.platform_attribution,
         video_thruplays           = EXCLUDED.video_thruplays,
         video_p95_watched         = EXCLUDED.video_p95_watched,
         video_avg_watch_sec       = EXCLUDED.video_avg_watch_sec,
         outbound_clicks           = EXCLUDED.outbound_clicks,
         creative_video_length_sec = COALESCE(EXCLUDED.creative_video_length_sec, ad_costs.creative_video_length_sec),
         creative_is_catalog = COALESCE(EXCLUDED.creative_is_catalog, ad_costs.creative_is_catalog)`,
      [
        clientId,
        platform,
        row.campaign_id,
        row.campaign_name,
        row.adset_id,
        row.adset_name,
        row.ad_id,
        row.ad_name,
        row.date,
        spend,
        row.impressions,
        row.clicks,
        row.creative_thumbnail_url ?? null,
        row.creative_asset_url ?? null,
        row.creative_type ?? null,
        row.creative_headline ?? null,
        row.creative_primary_text ?? null,
        row.creative_description ?? null,
        row.creative_landing_page_url ?? null,
        row.video_plays ?? null,
        row.video_p25_watched ?? null,
        row.video_p50_watched ?? null,
        row.video_p75_watched ?? null,
        row.video_p100_watched ?? null,
        row.frequency ?? null,
        row.platform_purchases ?? null,
        platformValue,
        row.link_clicks ?? null,
        row.add_to_carts ?? null,
        row.platform_leads ?? null,
        row.platform_schedules ?? null,
        row.video_3s_views ?? null,
        row.platform_attribution ?? null,
        row.video_thruplays ?? null,
        row.video_p95_watched ?? null,
        row.video_avg_watch_sec ?? null,
        row.outbound_clicks ?? null,
        row.creative_video_length_sec ?? null,
        row.creative_is_catalog ?? null,
      ]
    )
  }
}

// Ad Breakdown tab (2026-08-04) — purchase counts, no currency conversion
// needed (unlike upsertAdCosts' spend), so this stays a plain write.
export async function upsertAdBreakdowns(clientId: string, platform: string, rows: AdBreakdownRow[]): Promise<void> {
  if (rows.length === 0) return

  for (const row of rows) {
    await db.query(
      `INSERT INTO ad_breakdowns
         (client_id, platform, campaign_id, campaign_name, ad_id, ad_name, date, breakdown_type, breakdown_value, purchases)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (client_id, platform, ad_id, date, breakdown_type, breakdown_value)
       DO UPDATE SET
         campaign_id   = EXCLUDED.campaign_id,
         campaign_name = EXCLUDED.campaign_name,
         ad_name       = EXCLUDED.ad_name,
         purchases     = EXCLUDED.purchases`,
      [
        clientId,
        platform,
        row.campaign_id,
        row.campaign_name,
        row.ad_id,
        row.ad_name,
        row.date,
        row.breakdown_type,
        row.breakdown_value,
        row.purchases,
      ]
    )
  }
}
