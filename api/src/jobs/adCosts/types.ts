export interface AdCostRow {
  date: string // YYYY-MM-DD
  campaign_id: string | null
  campaign_name: string | null
  adset_id: string | null
  adset_name: string | null
  ad_id: string
  ad_name: string | null
  spend: number
  impressions: number
  clicks: number
  // The actual ad creative (what the campaign/creative drill-down UI shows) — optional
  // because only Facebook's fetcher populates it so far; every other platform's fetcher
  // leaves these undefined and upsertAdCosts writes them through as NULL.
  creative_thumbnail_url?: string | null
  creative_asset_url?: string | null
  creative_type?: 'image' | 'video' | null
  creative_headline?: string | null
  creative_primary_text?: string | null
  creative_description?: string | null
  creative_landing_page_url?: string | null
  // Video engagement (Step 42) — same Facebook-only-for-now disclosure as the
  // creative asset/copy fields above. Null for image creatives and for every
  // platform whose fetcher doesn't populate these yet.
  video_plays?: number | null
  video_p25_watched?: number | null
  video_p50_watched?: number | null
  video_p75_watched?: number | null
  video_p100_watched?: number | null
  // Creative performance tab (2026-12-15): ThruPlays, 95%, Meta's average
  // seconds watched per play (that day), outbound clicks, video length.
  video_thruplays?: number | null
  video_p95_watched?: number | null
  video_avg_watch_sec?: number | null
  outbound_clicks?: number | null
  creative_video_length_sec?: number | null
  creative_is_catalog?: boolean | null
  // Impressions/reach, as Meta's Insights API reports it directly (Phase 1
  // creative-fatigue guardrails, 2026-07-27) — same Facebook-only-for-now
  // disclosure as the fields above.
  frequency?: number | null
  // The platform's own reported purchases / purchase value (Meta's
  // attribution). Facebook-only for now.
  platform_purchases?: number | null
  platform_leads?: number | null
  platform_schedules?: number | null
  platform_purchase_value?: number | null
  // Creative testing (2026-12-11): link clicks and add to carts, the static
  // metrics the weekly review judges on. Facebook-only for now.
  link_clicks?: number | null
  add_to_carts?: number | null
  // 3-second video plays (Meta "video_view"), for hook rate. Facebook-only.
  video_3s_views?: number | null
  // Which attribution window platform_purchases used ('7d_click,1d_view'
  // for Meta since 2026-12-14). Null = the platform's default.
  platform_attribution?: string | null
}

// Ad Breakdown tab (2026-08-04) — one row per ad per day per single breakdown
// dimension (age/gender/placement), not the crossed ad_costs shape above.
// Facebook-only for now, same disclosure as creative/video fields.
export interface AdBreakdownRow {
  date: string // YYYY-MM-DD
  campaign_id: string | null
  campaign_name: string | null
  ad_id: string
  ad_name: string | null
  breakdown_type: 'age' | 'gender' | 'placement'
  breakdown_value: string
  purchases: number
}
