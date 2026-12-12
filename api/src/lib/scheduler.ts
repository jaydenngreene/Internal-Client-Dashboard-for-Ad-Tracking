import cron from 'node-cron'
import { judgeAllClients } from './creativeTesting/results'
import { runCreativeAlerts } from './creativeTesting/alerts'
import { buildApproved } from './creativeTesting/metaBuilder'
import { runShopifyAnalyticsSync } from '../jobs/shopifyAnalytics/run'
import { runShopifyJourneySync } from '../jobs/shopifyJourney/run'
import { runHealthChecks } from './clientSetup'
import { runClientChecklists, runTeamChecklists } from './setupSlack/run'
import { db } from '../db'
import { runAdCostSync } from '../jobs/adCosts/run'
import { refreshCustomerLtv } from '../jobs/ltv/run'
import { runAudienceSyncs } from '../jobs/audienceSync/run'
import { detectAnomalies } from '../jobs/anomalyDetection/run'
import { transcribeAndScoreCalls } from '../jobs/callTranscription/run'
import { retryFailedWebhookDeliveries } from '../lib/outboundWebhooks'
import { runWarehouseExports } from '../lib/bigqueryExport'
import { runKlaviyoSync } from '../jobs/klaviyoSync/run'
import { detectCreativeFatigue } from '../jobs/creativeFatigue/run'
import { refreshCostPerPurchase } from '../jobs/costPerPurchase/run'
import { detectTrackingHealthIssues } from '../jobs/trackingHealth/run'
import { detectReallocationOpportunities } from '../lib/budgetReallocation'
import { closeOffRecommendationsForAll } from './liveAds'
import { detectPauseCandidates } from '../jobs/pauseCandidates/run'
import { evaluateRecommendationOutcomes } from '../lib/recommendations/outcomes'
import { runSlackUpdates } from '../jobs/slackUpdates/run'
import { resumeStuckIcaRuns, sendDueIcaQuestions } from './ica/pipeline'
import { sendWeeklyReports, sendMonthlyReports } from '../jobs/scheduledReports/run'

// Records one row per job run so a failure is queryable (GET /jobs/status)
// instead of vanishing into a console.error nobody's watching. Recording the run
// itself never blocks or fails the job — if this insert throws, it's logged and
// swallowed, same never-block philosophy as everything else in this app.
async function runAndRecord(jobName: string, fn: () => Promise<unknown>): Promise<void> {
  const startedAt = new Date()
  try {
    await fn()
    await db
      .query(`INSERT INTO job_runs (job_name, status, started_at) VALUES ($1, 'success', $2)`, [jobName, startedAt])
      .catch((err) => console.error(`[scheduler] failed to record success for ${jobName}:`, err.message))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[scheduler] ${jobName} failed:`, message)
    await db
      .query(`INSERT INTO job_runs (job_name, status, error, started_at) VALUES ($1, 'failure', $2, $3)`, [
        jobName,
        message,
        startedAt,
      ])
      .catch((recordErr) => console.error(`[scheduler] failed to record failure for ${jobName}:`, recordErr.message))
  }
}

// These three jobs (ad-cost sync, LTV refresh, audience sync) previously only ran
// when someone manually invoked their npm script — nothing in this repo triggered
// them on a schedule. Scheduling them here means they run for as long as this API
// process stays up; there's still no scheduling if the process itself isn't kept
// running continuously (see the module-level comment in index.ts where this is
// wired in).
export function startScheduledJobs(): void {
  // Shopify's own sessions / conversion rate (ShopifyQL), every 6 hours.
  cron.schedule('40 */6 * * *', () => {
    runAndRecord('shopify_analytics', runShopifyAnalyticsSync)
  })

  // Credit orders Kado's pixel missed using Shopify's own visit history
  // (needs read_orders on the store's Kado app). Hourly so new orders are
  // picked up once Shopify has their journey ready.
  // Creative tests approved in Slack are built right away; this catches any
  // that didn't (a deploy mid-build, a Meta outage). Every 15 minutes.
  cron.schedule('*/15 * * * *', () => {
    runAndRecord('creative_build', buildApproved)
  })

  // Creative test results: judge every live test ad on Meta's numbers, pause
  // killed/unread ones, end finished ad sets, update angle statuses and post
  // winners with a Graduate button. 5:15 AM ET: after the overnight ad cost
  // sync has pulled yesterday, and before the 6 AM brief, so the brief never
  // shows an ad this job just paused.
  // Connection health, every morning at 8:15 AM ET: posts breaks and fixes to
  // each client's internal team channel.
  cron.schedule('15 8 * * *', () => {
    runAndRecord('client_health', runHealthChecks)
  }, { timezone: 'America/New_York' })

  // Onboarding checklists in Slack (lib/setupSlack). Client side: 10 AM ET on
  // weekdays, today's remaining items in #client-<brand> (yesterday's message
  // becomes "Moved to today's checklist"), until all set. Team side: the full
  // setup checklist in #gcg-<brand> at 7:30 AM ET, once the 6 AM brief is in
  // (the brief takes a while to write, so 6:05 could land above it).
  cron.schedule('0 10 * * 1-5', () => {
    runAndRecord('setup_checklist_client', runClientChecklists)
  }, { timezone: 'America/New_York' })
  cron.schedule('30 7 * * 1-5', () => {
    runAndRecord('setup_checklist_team', runTeamChecklists)
  }, { timezone: 'America/New_York' })

  // ICA: send follow-up questions that are due (10 AM ET the day after the
  // form), and carry on runs a restart stopped.
  cron.schedule('*/10 * * * *', () => {
    sendDueIcaQuestions().catch((err) => console.error('[ica] question send failed', err))
    resumeStuckIcaRuns().catch((err) => console.error('[ica] resume failed', err))
  })

  cron.schedule('15 5 * * *', () => {
    runAndRecord('creative_results', judgeAllClients)
  }, { timezone: 'America/New_York' })

  // Creative testing alerts, 8:30 AM and 2:30 PM ET: a weekly batch that never
  // arrived by its deadline, ads Meta rejected, and SCALE ads due for a
  // refresh. Each alert posts once; clients with testing off get none.
  cron.schedule('30 8,14 * * *', () => {
    runAndRecord('creative_alerts', runCreativeAlerts)
  }, { timezone: 'America/New_York' })

  cron.schedule('20 * * * *', () => {
    runAndRecord('shopify_journey', runShopifyJourneySync)
  })

  // Ad platforms report spend with a short lag, so every-6-hours (not daily) keeps
  // ROAS/CPC close to live without hammering any platform's rate limits.
  cron.schedule('0 */6 * * *', () => {
    console.log('[scheduler] running ad cost sync')
    runAndRecord('ad_cost_sync', runAdCostSync)
  })

  // LTV windows and audience segments don't need to be as fresh — once a day is
  // what their own code comments already assumed ("nightly refresh").
  cron.schedule('0 2 * * *', () => {
    console.log('[scheduler] refreshing customer LTV')
    runAndRecord('ltv_refresh', refreshCustomerLtv)
  })

  cron.schedule('0 3 * * *', () => {
    console.log('[scheduler] running audience syncs')
    runAndRecord('audience_sync', runAudienceSyncs)
  })

  // Nightly, same slot family as LTV/audience sync — a full reload of each
  // configured client's trailing window is cheap enough at this app's scale to
  // not need more frequent runs.
  cron.schedule('0 4 * * *', () => {
    console.log('[scheduler] running BigQuery warehouse exports')
    runAndRecord('warehouse_export', runWarehouseExports)
  })

  // Same 6-hourly cadence as ad-cost sync — email/SMS campaign performance is the
  // email/SMS-channel equivalent of ad spend/revenue, worth keeping similarly fresh.
  cron.schedule('30 */6 * * *', () => {
    console.log('[scheduler] running Klaviyo campaign sync')
    runAndRecord('klaviyo_sync', runKlaviyoSync)
  })

  // Runs after the 6-hourly ad-cost sync has a chance to land yesterday's finalized
  // spend — checking anomalies against yesterday's own not-yet-synced numbers would
  // just compare zeros. 7am covers "something broke overnight" before the workday.
  cron.schedule('0 7 * * *', () => {
    console.log('[scheduler] running anomaly detection')
    runAndRecord('anomaly_detection', detectAnomalies)
  })

  // Runs before the 7am recommendation-generating jobs so their gate checks
  // (recommendationGate.ts) read a same-day-fresh per-client cost-per-purchase
  // figure, never a stale one from yesterday's run.
  cron.schedule('50 6 * * *', () => {
    console.log('[scheduler] refreshing cost-per-purchase (recommendation gate)')
    runAndRecord('cost_per_purchase_refresh', refreshCostPerPurchase)
  })

  // Pause candidates (2026-12-04 rebuild, split out of anomaly detection):
  // 14/7-day blended ROAS vs the client's target, after the cost-per-purchase
  // refresh above so the data gate reads today's figure.
  cron.schedule('2 7 * * *', () => {
    console.log('[scheduler] running pause candidate detection')
    runAndRecord('pause_candidates', detectPauseCandidates)
  })

  // Closes recommendations about ads that were paused, archived or deleted in
  // Meta. Every 15 minutes, off the hour so it lands before the hourly Slack posts.
  cron.schedule('10,25,40,55 * * * *', () => {
    runAndRecord('close_off_recommendations', closeOffRecommendationsForAll)
  })

  // Scores confirmed recommendations once their 7-day after-window has passed.
  cron.schedule('20 7 * * *', () => {
    console.log('[scheduler] evaluating recommendation outcomes')
    runAndRecord('recommendation_outcomes', evaluateRecommendationOutcomes)
  })

  // Hourly on the hour: sends to clients where it's 8am local (Monday weekly
  // update + daily team-only alerts + pace alerts). See jobs/slackUpdates.
  cron.schedule('0 * * * *', () => {
    runAndRecord('slack_updates', runSlackUpdates)
  })

  // Same 7am slot as anomaly detection — both are "daily creative/campaign health
  // check" jobs reading yesterday's finalized ad_costs.
  cron.schedule('5 7 * * *', () => {
    console.log('[scheduler] running creative fatigue detection')
    runAndRecord('creative_fatigue', detectCreativeFatigue)
  })

  // Same daily 7am family — a third "review this account's campaigns" check.
  cron.schedule('10 7 * * *', () => {
    console.log('[scheduler] running budget reallocation detection')
    runAndRecord('budget_reallocation', detectReallocationOpportunities)
  })

  // Same daily 7am family, but a different question from the other three: those
  // check performance assuming the data pipeline is trustworthy, this checks
  // whether the pipeline itself is intact (silent pixel, a traffic collapse, or
  // one specific ad platform's spend with no matching tracking).
  cron.schedule('15 7 * * *', () => {
    console.log('[scheduler] running tracking health checks')
    runAndRecord('tracking_health', detectTrackingHealthIssues)
  })

  // Every 15 minutes: recordings finish within seconds of a call ending, but
  // Twilio's transcription itself is async on their end, so this runs often
  // enough to both request new ones promptly and pick up completions quickly.
  cron.schedule('*/15 * * * *', () => {
    console.log('[scheduler] running call transcription')
    runAndRecord('call_transcription', transcribeAndScoreCalls)
  })

  // Matches the shortest backoff delay (1 minute) closely enough that a fast-
  // recovering endpoint gets retried promptly, without polling so often it's
  // pointless overhead for deliveries whose next_retry_at is hours out.
  cron.schedule('*/2 * * * *', () => {
    runAndRecord('webhook_retry', retryFailedWebhookDeliveries)
  })

  // Step 57 — opt-in periodic report emails. Monday 8am covers the just-ended
  // week; the 1st of the month at 8am covers the just-ended month. Both run
  // well after the 7am daily job family so the trailing window's ad-cost data
  // has already synced for the day.
  cron.schedule('0 8 * * 1', () => {
    console.log('[scheduler] sending weekly report emails')
    runAndRecord('weekly_report_email', sendWeeklyReports)
  })

  cron.schedule('0 8 1 * *', () => {
    console.log('[scheduler] sending monthly report emails')
    runAndRecord('monthly_report_email', sendMonthlyReports)
  })

  // Run once immediately on startup too, so data isn't stale from a cold start
  // (e.g. right after a deploy) until the next scheduled tick.
  console.log('[scheduler] running initial ad cost sync on startup')
  runAndRecord('ad_cost_sync', runAdCostSync)
}
