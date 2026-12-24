import cron from 'node-cron'
import { runFatigueSync } from '../jobs/adCosts/fatigue'
import { judgeAllClients } from './creativeTesting/results'
import { judgeOwnAllClients } from './creativeTesting/ownTests'
import { checkScaleAllClients } from './creativeTesting/scaleCheck'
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
import { runJudgemeSync } from './reviews/judgeme'
import { rollDailyBudgets } from './dailyBudget'
import { detectCreativeFatigue } from '../jobs/creativeFatigue/run'
import { refreshCostPerPurchase } from '../jobs/costPerPurchase/run'
import { detectTrackingHealthIssues } from '../jobs/trackingHealth/run'
import { detectReallocationOpportunities } from '../lib/budgetReallocation'
import { closeOffRecommendationsForAll } from './liveAds'
import { detectPauseCandidates } from '../jobs/pauseCandidates/run'
import { evaluateRecommendationOutcomes } from '../lib/recommendations/outcomes'
import { runClientWeeklyCatchUp, runSlackUpdates } from '../jobs/slackUpdates/run'
import { runRulebookEvaluate } from '../jobs/rulebookEvaluate/run'
import { resumeStuckIcaRuns, sendDueIcaQuestions } from './ica/pipeline'
import { sendWeeklyReports, sendMonthlyReports } from '../jobs/scheduledReports/run'
import { runDecisionAttributionRecompute } from './decisionAttribution'
import { runShopifyCostSync } from './costs/sync'
import { ET_TZ } from './metrics/etDate'
import { runBudgetSnapshots } from './budgetSnapshots'
import { runFollowups } from './recFollowups'
import { runBreakouts } from './breakout'
import { runFunnelAlerts } from './funnel'
import { runMetaRulesAudit } from './metaRulesAudit'
import { runDraftSweep } from './clientDrafts/sweep'
import { runSpikeFlags } from '../jobs/spikeFlags/run'
import { runMetaRejections } from './creativeTesting/rejectionMonitor'

// Records one row per job run so a failure is queryable (GET /jobs/status)
// instead of vanishing into a console.error nobody's watching. Recording the run
// itself never blocks or fails the job: if this insert throws, it's logged and
// swallowed, same never-block philosophy as everything else in this app.
export async function runAndRecord(jobName: string, fn: () => Promise<unknown>): Promise<void> {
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

// Every cron runs on New York time (2026-12-14). Before this, 21 of 27 ran
// on UTC, so "7 AM" moved with daylight saving and the morning jobs read
// half-synced data. One table, one wrapper (scheduleEt), and a test
// (__tests__/scheduler.test.ts) that every job is ET and the morning order holds.
//
// The morning runs in order so each step reads fresh data:
//   2:00 AM  bug-fix (cloud task, not here)
//   3:30     cost per purchase, LTV
//   3:45     Shopify analytics; decision attribution (last 10 days)
//   3:50     Shopify costs (fix/costs): variant unit costs, actual payment fees
//   3:55     Klaviyo
//   4:00     ad cost sync, through ET yesterday
//   4:20     ad fatigue sync (7-day frequency, link CTR per ad per day)
//   4:45     rulebook evaluate (fix/rules-engine): that morning's verdicts
//   4:50     pause candidates, 4:55 budget reallocation, 5:00 creative fatigue
//   5:05     tracking health, 5:10 anomaly detection, 5:15 creative results
//   5:20     SOP follow-ups (pause or roll back, holds), 5:25 breakouts (fix/sop-gaps)
//   5:30     health check (cloud), 6:00 morning brief (cloud)
//   7:45     performance spike flags (lib/spikeFlags.ts), team channel
//   6:10     Meta ad rejections and account health (read only)
//   8:00     Slack updates (one daily run); weekly and monthly report emails
//   9:00     funnel alerts; Mondays 9:30 Meta automated rules audit (read only)
//   11 PM / 11:30 PM / midnight: audience sync, warehouse export, recommendation outcomes
// Intraday refreshes: ad costs 10 AM, 4 PM, 10 PM (through ET today);
// Shopify 10:05 AM, 4:05 PM, 10:05 PM; Klaviyo 10:10 AM, 4:10 PM, 10:10 PM.

export interface EtJob {
  name: string
  /** node-cron expression, read as America/New_York wall time. */
  cron: string
  /** null = a reserved slot with nothing scheduled yet. */
  run: (() => Promise<unknown>) | null
  /** Interval jobs (every N minutes) skip runAndRecord's job_runs row when false. */
  record?: boolean
  note?: string
}

// The one rulebook (fix/rules-engine): judges every client once at 4:45 AM ET
// and saves the verdicts every card and the brief read. It waits for today's
// 4:00 AM ad_cost_sync, retrying every 5 minutes until 5:30 AM ET.
export const RULEBOOK_EVALUATE: EtJob = { name: 'rulebook_evaluate', cron: '45 4 * * *', run: () => runRulebookEvaluate() }

export const ET_JOBS: EtJob[] = [
  // Morning chain
  { name: 'cost_per_purchase_refresh', cron: '30 3 * * *', run: refreshCostPerPurchase },
  { name: 'ltv_refresh', cron: '30 3 * * *', run: refreshCustomerLtv },
  { name: 'shopify_analytics', cron: '45 3 * * *', run: runShopifyAnalyticsSync },
  { name: 'decision_attribution', cron: '45 3 * * *', run: runDecisionAttributionRecompute },
  // Real costs per product (fix/costs): unit costs and actual fees before the 4:45 rulebook's break-even.
  { name: 'shopify_costs', cron: '50 3 * * *', run: runShopifyCostSync },
  // Daily ad budget: on a new ET month, monthly = $X/day x days in it (lib/dailyBudget.ts). Daily, so a missed run catches up.
  { name: 'daily_budget_roll', cron: '5 0 * * *', run: () => rollDailyBudgets() },
  // Customer reviews from Judge.me (lib/reviews), for the weekly creative plan.
  { name: 'judgeme_sync', cron: '40 3 * * *', run: runJudgemeSync },
  { name: 'klaviyo_sync', cron: '55 3 * * *', run: runKlaviyoSync },
  { name: 'ad_cost_sync', cron: '0 4 * * *', run: () => runAdCostSync() },
  // Meta's real 7-day frequency and link CTR per ad per day (ad_fatigue_daily), before the 4:45 rulebook.
  { name: 'ad_fatigue_sync', cron: '20 4 * * *', run: () => runFatigueSync() },
  RULEBOOK_EVALUATE,
  { name: 'pause_candidates', cron: '50 4 * * *', run: detectPauseCandidates },
  { name: 'budget_reallocation', cron: '55 4 * * *', run: detectReallocationOpportunities },
  { name: 'creative_fatigue', cron: '0 5 * * *', run: detectCreativeFatigue },
  { name: 'tracking_health', cron: '5 5 * * *', run: detectTrackingHealthIssues },
  { name: 'anomaly_detection', cron: '10 5 * * *', run: detectAnomalies },
  // Judges live test ads on the same synced numbers, before the 6 AM brief.
  { name: 'creative_results', cron: '15 5 * * *', run: judgeAllClients },
  // Your own test campaigns (ownTests.ts): same rules, buttons only.
  { name: 'own_test_results', cron: '20 5 * * *', run: judgeOwnAllClients },
  // SCALE check (scaleCheck.ts): new winners on day 4 and 7, room in the campaign.
  { name: 'scale_check', cron: '30 5 * * *', run: checkScaleAllClients },
  // SOP follow-ups on this morning's verdicts: the 3-days-after-a-cut "Pause
  // or roll back" card, hold cards and re-checks (lib/recFollowups.ts).
  { name: 'rec_followups', cron: '20 5 * * *', run: () => runFollowups() },
  // Breakout cards and the breakout copy check (lib/breakout.ts).
  { name: 'breakouts', cron: '25 5 * * *', run: () => runBreakouts() },
  // Rejected ads, the 30-day rejection rate and the ad account's status (creativeTesting/rejectionMonitor.ts). Read only.
  { name: 'meta_rejections', cron: '10 6 * * *', run: () => runMetaRejections() },

  // Intraday refreshes. Ad costs include ET today so pacing sees live spend;
  // the 4 AM run re-pulls each day whole.
  { name: 'ad_cost_sync', cron: '0 10,16,22 * * *', run: () => runAdCostSync(3, { throughToday: true }) },
  { name: 'shopify_analytics', cron: '5 10,16,22 * * *', run: runShopifyAnalyticsSync },
  { name: 'klaviyo_sync', cron: '10 10,16,22 * * *', run: runKlaviyoSync },

  // Daytime posts
  { name: 'setup_checklist_team', cron: '30 7 * * 1-5', run: runTeamChecklists, note: 'after the 6 AM brief' },
  // Performance spike flags (lib/spikeFlags.ts): CPA, ROAS, CPM vs the client's
  // own 14 days. After the 4 AM ad costs and 4:45 rulebook, before 8 AM Slack
  // updates so the weekly cpm_jump skips a CPM move that already posted.
  { name: 'spike_flags', cron: '45 7 * * *', run: () => runSpikeFlags() },
  { name: 'slack_updates', cron: '0 8 * * *', run: runSlackUpdates },
  { name: 'weekly_report_email', cron: '0 8 * * 1', run: sendWeeklyReports },
  { name: 'monthly_report_email', cron: '0 8 1 * *', run: sendMonthlyReports },
  { name: 'client_health', cron: '15 8 * * *', run: runHealthChecks },
  { name: 'creative_alerts', cron: '30 8,14 * * *', run: runCreativeAlerts },
  { name: 'setup_checklist_client', cron: '0 10 * * 1-5', run: runClientChecklists },
  // Ecommerce funnel signals, each at most once an ET week (lib/funnel.ts).
  { name: 'funnel_alerts', cron: '0 9 * * *', run: () => runFunnelAlerts() },
  // Meta automated rules, read only (GET adrules_library), Mondays.
  { name: 'meta_rules_audit', cron: '30 9 * * 1', run: () => runMetaRulesAudit() },

  // Nightly
  { name: 'audience_sync', cron: '0 23 * * *', run: runAudienceSyncs },
  { name: 'warehouse_export', cron: '30 23 * * *', run: runWarehouseExports },
  { name: 'recommendation_outcomes', cron: '0 0 * * *', run: evaluateRecommendationOutcomes },

  // Intervals (same expressions as before, now with the ET time zone set)
  { name: 'creative_build', cron: '*/15 * * * *', run: buildApproved },
  // Budget changes made in Ads Manager: live budgets vs the last snapshot, so
  // the 72h cooldown counts them (lib/budgetSnapshots.ts). Uses no verdicts.
  { name: 'budget_snapshots', cron: '*/15 * * * *', run: runBudgetSnapshots },
  { name: 'shopify_journey', cron: '20 * * * *', run: runShopifyJourneySync },
  { name: 'close_off_recommendations', cron: '10,25,40,55 * * * *', run: closeOffRecommendationsForAll },
  { name: 'call_transcription', cron: '*/15 * * * *', run: transcribeAndScoreCalls },
  { name: 'webhook_retry', cron: '*/2 * * * *', run: retryFailedWebhookDeliveries },
  // Client message drafts (lib/clientDrafts): one reminder at 24 hours on a
  // draft nobody approved, expired (never sent) at 48 hours.
  { name: 'client_draft_sweep', cron: '*/15 * * * *', run: () => runDraftSweep() },
  {
    name: 'ica_questions',
    cron: '*/10 * * * *',
    record: false,
    run: async () => {
      await Promise.all([
        sendDueIcaQuestions().catch((err) => console.error('[ica] question send failed', err)),
        resumeStuckIcaRuns().catch((err) => console.error('[ica] resume failed', err)),
      ])
    },
  },
]

/** Every Kado cron goes through here, so none can run on UTC. */
export function scheduleEt(expr: string, fn: () => void): void {
  cron.schedule(expr, fn, { timezone: ET_TZ })
}

export function startScheduledJobs(): void {
  for (const job of ET_JOBS) {
    const run = job.run
    if (!run) continue // reserved slot
    scheduleEt(job.cron, () => {
      if (job.record === false) void run()
      else void runAndRecord(job.name, run)
    })
  }

  // Run once on startup too, so data isn't stale after a deploy until the next tick.
  console.log('[scheduler] running initial ad cost sync on startup')
  runAndRecord('ad_cost_sync', () => runAdCostSync())
  // This week's client updates that never reached the client (2026-12-21).
  runAndRecord('client_weekly_catchup', () => runClientWeeklyCatchUp())
}
