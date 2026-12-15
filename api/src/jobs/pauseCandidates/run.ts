import { db } from '../../db'
import { sendAlert } from '../../lib/alerts'
import { handledAdIds } from '../../lib/handled'
import { getLiveMeta, isOff } from '../../lib/liveAds'
import { cardText, factValue } from '../../lib/rulebook/cards'
import { getVerdicts, latestEvaluation, recordStaleVerdicts, requireTodaysVerdicts } from '../../lib/rulebook/store'
import { etToday } from '../../lib/rulebook/metricsPort'
import type { RulebookTarget } from '../../lib/rulebook/target'

// Turn off cards (rebuilt on the one rulebook, 2026-12-14). This job no
// longer judges anything: rulebook_evaluate decides at 4:45 AM ET, and this
// turns today's "turn off" verdicts for ads into Recommendations cards. A
// card says which rule fired (no sales after 7 settled days, or CPA 50%+ over
// target on 7 and 14 days, or the learning exception), the numbers on the
// decision source, and the other source's numbers beside them. Protected ads
// (settled 7-day ROAS at or above break-even) never get one. Without today's verdicts the
// client is skipped and stale_verdicts is recorded. Pending cards whose
// verdict is gone expire.
export const JOB_NAME = 'pause_candidates'

export async function detectPauseCandidates(): Promise<number> {
  const today = etToday()
  const { rows: clients } = await db.query<{ client_id: string }>(
    `SELECT DISTINCT client_id FROM rule_evaluations WHERE as_of >= ($1::date - 1)`,
    [today]
  )
  const clientIds = clients.map((c) => c.client_id)
  let created = 0
  for (const clientId of clientIds) {
    const check = await requireTodaysVerdicts(clientId)
    if (!check.ok) {
      await recordStaleVerdicts(JOB_NAME, clientId, check.reason)
      continue
    }
    const [verdicts, evaluation, live, handled] = await Promise.all([
      getVerdicts(clientId, { actions: ['turn_off'] }),
      latestEvaluation(clientId),
      getLiveMeta(clientId),
      handledAdIds(clientId),
    ])
    const target: RulebookTarget | null = evaluation?.target ?? null
    const stillFlagged = new Set<string>()
    for (const v of verdicts) {
      if (v.level !== 'ad') continue
      if (isOff(live, 'ads', 'facebook_ads', v.entityId)) continue
      if (handled.has(v.entityId)) continue
      stillFlagged.add(`facebook_ads::${v.entityId}`)
      const spend14 = factValue(v, 'spend14day', 'spend7day') ?? 0
      const reason = cardText(v, target)
      const { rows } = await db.query<{ inserted: boolean }>(
        `INSERT INTO pause_candidates
           (client_id, platform, ad_id, ad_name, campaign_id, campaign_name, adset_id, reason, window_days, spend,
            roas, recent_roas, target_roas, target_source, rule_id, rule_numbers, decision_source, updated_at)
         VALUES ($1,'facebook_ads',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW())
         ON CONFLICT (client_id, platform, ad_id) WHERE status = 'pending' DO UPDATE SET
           reason = EXCLUDED.reason, window_days = EXCLUDED.window_days, spend = EXCLUDED.spend, roas = EXCLUDED.roas,
           recent_roas = EXCLUDED.recent_roas, target_roas = EXCLUDED.target_roas, target_source = EXCLUDED.target_source,
           rule_id = EXCLUDED.rule_id, rule_numbers = EXCLUDED.rule_numbers, decision_source = EXCLUDED.decision_source, updated_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [
          clientId,
          v.entityId,
          v.entityName,
          v.campaignId,
          v.campaignName,
          v.adsetId,
          reason,
          v.numbers.some((n) => n.key === 'spend14day') ? 14 : 7,
          spend14,
          factValue(v, 'roas14day'),
          factValue(v, 'roas7day'),
          target?.roas ?? null,
          target?.source ?? null,
          v.ruleId,
          JSON.stringify({ numbers: v.numbers, otherNumbers: v.otherNumbers, asOf: v.asOf }),
          v.source,
        ]
      )
      if (rows[0]?.inserted) {
        created++
        await sendAlert(clientId, 'Ad flagged for review', `"${v.entityName ?? v.entityId}" (${v.campaignName ?? 'no campaign'}): ${reason.split('\n')[0]} Review it in Recommendations.`)
      }
    }

    const { rows: pending } = await db.query<{ id: string; platform: string; ad_id: string }>(
      `SELECT id, platform, ad_id FROM pause_candidates WHERE client_id = $1 AND status = 'pending'`,
      [clientId]
    )
    const stale = pending.filter((p) => !stillFlagged.has(`${p.platform}::${p.ad_id}`)).map((p) => p.id)
    if (stale.length > 0) {
      await db.query(`UPDATE pause_candidates SET status = 'expired', resolved_at = NOW() WHERE id = ANY($1::uuid[]) AND status = 'pending'`, [stale])
    }
  }

  // Clients with no evaluation in two days have nothing running: pending cards are moot.
  await db.query(
    `UPDATE pause_candidates SET status = 'expired', resolved_at = NOW()
     WHERE status = 'pending' AND NOT (client_id = ANY($1::uuid[]))`,
    [clientIds]
  )
  return created
}
