import { db } from '../../db'
import { sendAlert } from '../../lib/alerts'
import { getCostContext, evaluateGate } from '../../lib/recommendationGate'
import {
  getWindowPerformance,
  getDaysLiveMaps,
  windowEndingYesterday,
  clientWindow,
  getClientTimezone,
  clientsWithSpend,
  revenueOf,
  salesOf,
} from '../../lib/recommendations/performance'
import { getClientTarget } from '../../lib/recommendations/targets'
import { handledAdIds } from '../../lib/handled'
import { getLiveMeta, isOff } from '../../lib/liveAds'
import { pauseReason } from '../../lib/recommendations/budgetCard'
import { shouldPause, RULES, holdForRevenueFloor } from '../../lib/recommendations/rules'

// Pause candidates, rebuilt (2026-12-04). Replaces the old one-day check in
// anomalyDetection ("yesterday's ROAS < 50% of its own 7-day average, $10+
// spend"), which judged ads on a single day with no sales minimum, on
// click-traced revenue only, against the ad's own past instead of whether it
// makes money. Now an ad is flagged only when ALL of these hold:
//   - it passes the data-sufficiency gate (recommendationGate.ts)
//   - its BLENDED ROAS is below the client's target (targets.ts) on both the
//     last 14 days and the last 7 days
//   - it spent at least 2x the target CPA in those 14 days, and is still
//     actively spending
// Pending rows are refreshed with the latest numbers each run, and expire
// automatically once the ad no longer meets the rule.
export async function detectPauseCandidates(): Promise<number> {
  // Broad UTC window just to find active clients; each client's real windows
  // are computed in its own timezone below.
  const active = windowEndingYesterday(RULES.recentDays + 1, 0)
  const clientIds = await clientsWithSpend(active.from, active.to)

  let created = 0
  for (const clientId of clientIds) {
    const tz = await getClientTimezone(clientId)
    const long = clientWindow(RULES.longDays, tz)
    const recent = clientWindow(RULES.recentDays, tz)
    const last3 = clientWindow(RULES.paceDays, tz)
    const [longPerf, recentPerf, last3Perf, target, costCtx, daysLive] = await Promise.all([
      getWindowPerformance(clientId, long.from, long.to),
      getWindowPerformance(clientId, recent.from, recent.to),
      getWindowPerformance(clientId, last3.from, last3.to),
      getClientTarget(clientId),
      getCostContext(clientId),
      getDaysLiveMaps(clientId),
    ])
    if (target.targetRoas === null) continue
    const live = await getLiveMeta(clientId)
    const handled = await handledAdIds(clientId)

    const { rows: tiredRows } = await db.query<{ ad_id: string }>(
      `SELECT ad_id FROM creative_fatigue_signals WHERE client_id = $1 AND status = 'active'`,
      [clientId]
    )
    const tired = new Set(tiredRows.map((t) => t.ad_id))

    const stillFlagged = new Set<string>()
    for (const [key, ad] of longPerf.ads) {
      if (!ad.adId) continue // can't pause what we can't address
      if (isOff(live, 'ads', ad.platform, ad.adId)) continue // already paused, archived or deleted in Meta
      if (handled.has(ad.adId)) continue // someone already turned it off or dismissed this
      // Creative test ads are judged by the creative testing rules (lib/creativeTesting/results.ts), not here.
      if (/^TEST_/i.test(ad.campaignName ?? '')) continue
      const r = recentPerf.ads.get(key)
      if (!r) continue
      const gate = evaluateGate(costCtx, 'creative', daysLive.ads.get(key) ?? 0, ad.spend, Math.round(ad.tracedSales))
      if (!gate.passed) continue
      const verdict = shouldPause(ad, r, target, gate.spendThreshold)
      if (!verdict) continue
      // Revenue floor: don't pause an ad that's still making money while
      // revenue is pacing below the brand's baseline (rules.ts).
      if (holdForRevenueFloor(verdict.longRoas, target)) continue
      stillFlagged.add(`${ad.platform}::${ad.adId}`)

      const blendedRev = revenueOf(ad)
      const shortfall = Math.max(ad.spend * target.targetRoas - blendedRev, 0)
      const name = ad.adName ?? ad.adId
      const reason = pauseReason(
        { name, long: ad, recent: r, last3: last3Perf.ads.get(key) ?? null, ads: [], tired: tired.has(ad.adId) ? [name] : [], isAd: true },
        verdict,
        target
      )

      const { rows } = await db.query<{ inserted: boolean }>(
        `INSERT INTO pause_candidates
           (client_id, platform, ad_id, ad_name, campaign_id, campaign_name, adset_id, adset_name, reason,
            daily_spend, daily_revenue, baseline_roas, window_days, spend, blended_revenue, traced_revenue, blended_sales,
            roas, recent_roas, target_roas, target_source, confidence, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,NOW())
         ON CONFLICT (client_id, platform, ad_id) WHERE status = 'pending' DO UPDATE SET
           reason = EXCLUDED.reason, daily_spend = EXCLUDED.daily_spend, daily_revenue = EXCLUDED.daily_revenue,
           baseline_roas = EXCLUDED.baseline_roas, window_days = EXCLUDED.window_days, spend = EXCLUDED.spend,
           blended_revenue = EXCLUDED.blended_revenue, traced_revenue = EXCLUDED.traced_revenue,
           blended_sales = EXCLUDED.blended_sales, roas = EXCLUDED.roas, recent_roas = EXCLUDED.recent_roas,
           target_roas = EXCLUDED.target_roas, target_source = EXCLUDED.target_source,
           confidence = EXCLUDED.confidence, updated_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [
          clientId,
          ad.platform,
          ad.adId,
          ad.adName,
          ad.campaignId,
          ad.campaignName,
          ad.adsetId,
          ad.adsetName,
          reason,
          ad.spend / RULES.longDays,
          blendedRev / RULES.longDays,
          target.targetRoas,
          RULES.longDays,
          ad.spend,
          blendedRev,
          ad.tracedRevenue,
          salesOf(ad),
          verdict.longRoas,
          verdict.recentRoas,
          target.targetRoas,
          target.source,
          verdict.confidence,
        ]
      )
      if (rows[0]?.inserted) {
        created++
        await sendAlert(
          clientId,
          'Ad flagged for review',
          `"${ad.adName ?? ad.adId}" (${ad.campaignName ?? 'no campaign'}) is below target: ${verdict.longRoas.toFixed(2)}x blended ROAS over ${RULES.longDays} days, about $${shortfall.toFixed(0)} short of target. Review it in Recommendations.`
        )
      }
    }

    // Expire pending candidates that no longer meet the rule.
    const { rows: pending } = await db.query<{ id: string; platform: string; ad_id: string }>(
      `SELECT id, platform, ad_id FROM pause_candidates WHERE client_id = $1 AND status = 'pending'`,
      [clientId]
    )
    const stale = pending.filter((p) => !stillFlagged.has(`${p.platform}::${p.ad_id}`)).map((p) => p.id)
    if (stale.length > 0) {
      await db.query(
        `UPDATE pause_candidates SET status = 'expired', resolved_at = NOW() WHERE id = ANY($1::uuid[]) AND status = 'pending'`,
        [stale]
      )
    }
  }

  // Clients with no spend in the last 7 days: nothing of theirs is still
  // running, so any pending candidate is moot.
  await db.query(
    `UPDATE pause_candidates SET status = 'expired', resolved_at = NOW()
     WHERE status = 'pending' AND NOT (client_id = ANY($1::uuid[]))`,
    [clientIds]
  )
  return created
}
