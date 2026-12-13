import { db } from '../db'

// The client's Meta pixel id, for the ad sets Kado builds. It lives with the ad
// account (Integrations > Facebook Ads): an id only, nothing is ever sent to
// Meta because of it. Clients who do send events through Kado keep it on the
// Conversions API integration, which needs its own token (conversionSignals.ts).
export async function savedPixelId(clientId: string): Promise<{ pixelId: string; from: 'facebook_ads' | 'facebook_capi' } | null> {
  const { rows } = await db.query<{ platform: 'facebook_ads' | 'facebook_capi'; pixel_id: string }>(
    `SELECT platform, TRIM(config->>'pixel_id') AS pixel_id FROM client_integrations
     WHERE client_id = $1 AND platform IN ('facebook_ads', 'facebook_capi') AND NULLIF(TRIM(config->>'pixel_id'), '') IS NOT NULL
     ORDER BY (platform = 'facebook_ads') DESC LIMIT 1`,
    [clientId]
  )
  return rows[0]?.pixel_id ? { pixelId: rows[0].pixel_id, from: rows[0].platform } : null
}
