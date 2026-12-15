import { db } from '../../db'
import { cardText, factValue } from '../../lib/rulebook/cards'
import { etToday } from '../../lib/rulebook/metricsPort'
import { getVerdicts, latestEvaluation, recordStaleVerdicts, requireTodaysVerdicts } from '../../lib/rulebook/store'

// Tired creative cards (rebuilt on the one rulebook, 2026-12-14). One fatigue
// detector, in lib/rulebook/rules/fatigue.ts, replaces every other definition
// (this job's old ROAS/CTR/CPA/CPM/frequency trend checks and the fatigue
// rule in diagnosticAlerts): 7-day frequency 3+ cold or 5+ warm (per client
// settings) AND link CTR down 20%+ vs the 7 days before, 2,000+ impressions
// in each. SCALE_ ads past their refresh age get a refresh card. This job
// turns today's verdicts into cards; without them the client is skipped.
export const JOB_NAME = 'creative_fatigue'

export async function detectCreativeFatigue(): Promise<number> {
  const today = etToday()
  const { rows: clients } = await db.query<{ client_id: string }>(`SELECT DISTINCT client_id FROM rule_evaluations WHERE as_of >= ($1::date - 1)`, [today])
  const stillFlagged: string[] = []
  const skipped: string[] = []
  let flagged = 0
  for (const { client_id: clientId } of clients) {
    const check = await requireTodaysVerdicts(clientId)
    if (!check.ok) {
      skipped.push(clientId)
      await recordStaleVerdicts(JOB_NAME, clientId, check.reason)
      continue
    }
    const [verdicts, evaluation] = await Promise.all([getVerdicts(clientId, { actions: ['fatigued', 'refresh'] }), latestEvaluation(clientId)])
    for (const v of verdicts) {
      if (v.level !== 'ad') continue
      const key = `${clientId}::facebook_ads::${v.entityId}`
      if (stillFlagged.includes(key)) continue
      stillFlagged.push(key)
      const ctrNow = factValue(v, 'ctr7')
      const ctrBefore = factValue(v, 'ctrPrior7')
      const drop = factValue(v, 'ctrDrop')
      const days = factValue(v, 'daysLive')
      const isRefresh = v.action === 'refresh'
      const { rows: saved } = await db.query<{ inserted: boolean }>(
        `INSERT INTO creative_fatigue_signals
           (client_id, platform, ad_id, ad_name, campaign_name, recent_ctr, prior_ctr, decline_pct, primary_metric,
            days_live, spend, metrics_triggered, rule_id, rule_numbers, decision_source)
         VALUES ($1, 'facebook_ads', $2, $3, $4, $5, $6, $7, $8, $9, 0, $10, $11, $12, $13)
         ON CONFLICT (client_id, platform, ad_id) WHERE status = 'active' DO UPDATE SET
           recent_ctr = EXCLUDED.recent_ctr, prior_ctr = EXCLUDED.prior_ctr, decline_pct = EXCLUDED.decline_pct,
           primary_metric = EXCLUDED.primary_metric, days_live = EXCLUDED.days_live, metrics_triggered = EXCLUDED.metrics_triggered,
           rule_id = EXCLUDED.rule_id, rule_numbers = EXCLUDED.rule_numbers, decision_source = EXCLUDED.decision_source
         RETURNING (xmax = 0) AS inserted`,
        [
          clientId,
          v.entityId,
          v.entityName,
          v.campaignName,
          // Legacy columns: CTR in percent, decline in percent.
          ctrNow !== null ? Math.round(ctrNow * 100 * 1000) / 1000 : 0,
          ctrBefore !== null ? Math.round(ctrBefore * 100 * 1000) / 1000 : 0,
          drop !== null ? Math.round(drop * 10000) / 100 : 0,
          isRefresh ? 'days_live' : 'ctr',
          days,
          JSON.stringify({ rule: cardText(v, evaluation?.target ?? null) }),
          v.ruleId,
          JSON.stringify({ numbers: v.numbers, otherNumbers: v.otherNumbers, asOf: v.asOf }),
          v.source,
        ]
      )
      if (saved[0]?.inserted) flagged++
    }
  }
  // A flag closes once today's verdict no longer says tired (clients skipped
  // for stale verdicts keep theirs until the next good run).
  await db.query(
    `UPDATE creative_fatigue_signals SET status = 'expired', resolved_at = NOW()
     WHERE status = 'active' AND NOT (client_id::text = ANY($2::text[]))
       AND NOT (client_id::text || '::' || platform || '::' || ad_id = ANY($1::text[]))`,
    [stillFlagged, skipped]
  )
  return flagged
}
