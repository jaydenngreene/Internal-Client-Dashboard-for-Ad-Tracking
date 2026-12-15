import { handledBudgetIds } from './handled'
import { db } from '../db'
import { cardText, factValue } from './rulebook/cards'
import { etToday } from './rulebook/metricsPort'
import { getVerdicts, latestEvaluation, recordStaleVerdicts, requireTodaysVerdicts, type SavedVerdict } from './rulebook/store'

// Budget cards (rebuilt on the one rulebook, 2026-12-14). This no longer
// judges anything: rulebook_evaluate decides at 4:45 AM ET, on whichever
// object owns the budget (the campaign with its own budget, else each ad
// set), and this turns today's verdicts into cards:
//   - cut: CPA 20%+ over target on 7 and 14 days with 3x target CPA spent
//   - rollback (new kind): the same, right after a raise: undo the raise
//   - raise: winners, on pace (20%), slowing (10%), early winners (10%)
//   - pair: cut a slipping ad set and raise a climbing one in one campaign
// Every card shows the rule, its numbers on the decision source and the
// other source's beside them. A 'pause' verdict on an ad set or campaign has
// no button yet: it shows in /daily and the brief as a to-do.
// Without today's verdicts the client is skipped (stale_verdicts).
export const JOB_NAME = 'budget_reallocation'

const KIND: Record<string, 'decrease' | 'increase' | 'rollback'> = { cut: 'decrease', rollback: 'rollback', raise: 'increase' }

const round2 = (n: number) => Math.round(n * 100) / 100

export async function detectReallocationOpportunities(): Promise<number> {
  const today = etToday()
  const { rows: clients } = await db.query<{ client_id: string }>(`SELECT DISTINCT client_id FROM rule_evaluations WHERE as_of >= ($1::date - 1)`, [today])
  const clientIds = clients.map((c) => c.client_id)
  let created = 0

  for (const clientId of clientIds) {
    const check = await requireTodaysVerdicts(clientId)
    if (!check.ok) {
      await recordStaleVerdicts(JOB_NAME, clientId, check.reason)
      continue
    }
    const [verdicts, evaluation, handled, budgetRow] = await Promise.all([
      getVerdicts(clientId, { actions: ['cut', 'rollback', 'raise', 'shift'] }),
      latestEvaluation(clientId),
      handledBudgetIds(clientId),
      db.query<{ monthly_budget_target: string | null }>(`SELECT monthly_budget_target FROM clients WHERE id = $1`, [clientId]),
    ])
    const target = evaluation?.target ?? null
    const noAdBudget = budgetRow.rows[0]?.monthly_budget_target == null
    const stillFlagged = new Set<string>()
    const parentOf = (v: SavedVerdict) => (v.level === 'adset' ? v.campaignName : null)

    for (const v of verdicts) {
      if (v.level === 'ad') continue
      if (v.action === 'shift' && v.pairWith) {
        const fromId = v.entityId
        const toId = v.pairWith.entityId
        if (handled.has(fromId) || handled.has(toId)) continue
        stillFlagged.add(`facebook_ads::pair::${fromId}>${toId}`)
        const step = v.step ?? 0
        const aDaily = v.dailyBudget
        const bDaily = v.pairWith.newDailyBudget !== null ? round2(v.pairWith.newDailyBudget / (1 + v.pairWith.step)) : null
        const { rows } = await db.query<{ inserted: boolean }>(
          `INSERT INTO budget_reallocation_suggestions
             (client_id, platform, kind, level, from_campaign_id, from_campaign_name, from_roas, from_parent_name, from_spend,
              to_campaign_id, to_campaign_name, to_roas, to_parent_name, to_spend, suggested_shift_amount,
              from_daily_budget, to_daily_budget, from_step_percent, step_percent,
              target_roas, target_source, confidence, reasoning, rule_id, rule_numbers, decision_source, updated_at)
           VALUES ($1,'facebook_ads','pair','adset',$2,$3,$4,$5,$6,$7,$8,$9,$5,NULL,0,$10,$11,$12,$13,$14,$15,'high',$16,$17,$18,$19,NOW())
           ON CONFLICT (client_id, platform, kind, (COALESCE(from_campaign_id, '')), (COALESCE(to_campaign_id, ''))) WHERE status = 'pending'
           DO UPDATE SET
             from_roas = EXCLUDED.from_roas, to_roas = EXCLUDED.to_roas, from_spend = EXCLUDED.from_spend,
             from_daily_budget = EXCLUDED.from_daily_budget, to_daily_budget = EXCLUDED.to_daily_budget,
             from_step_percent = EXCLUDED.from_step_percent, step_percent = EXCLUDED.step_percent,
             target_roas = EXCLUDED.target_roas, target_source = EXCLUDED.target_source, reasoning = EXCLUDED.reasoning,
             rule_id = EXCLUDED.rule_id, rule_numbers = EXCLUDED.rule_numbers, decision_source = EXCLUDED.decision_source, updated_at = NOW()
           RETURNING (xmax = 0) AS inserted`,
          [
            clientId, fromId, v.entityName ?? fromId, factValue(v, 'roas7day'), parentOf(v), factValue(v, 'spend14day', 'spend7day'),
            toId, v.pairWith.entityName, factValue(v, 'bRoas7'),
            aDaily, bDaily, step, v.pairWith.step,
            target?.roas ?? null, target?.source ?? null, cardText(v, target, { noAdBudget }),
            v.ruleId, JSON.stringify({ numbers: v.numbers, otherNumbers: v.otherNumbers, asOf: v.asOf }), v.source,
          ]
        )
        if (rows[0]?.inserted) created++
        continue
      }

      const kind = KIND[v.action]
      if (!kind) continue
      if (handled.has(v.entityId)) continue
      const isIncrease = kind === 'increase'
      stillFlagged.add(`facebook_ads::${kind}::${v.entityId}`)
      const step = v.step ?? 0
      const current = v.dailyBudget
      const delta = current !== null ? current * step : 0
      const suggested = v.newDailyBudget ?? (current !== null ? current + (isIncrease ? delta : -delta) : null)
      const roas = factValue(v, 'roas14day', 'roas7day')
      const spend = factValue(v, 'spend14day', 'spend7day')
      const name = v.entityName ?? v.entityId
      const { rows } = await db.query<{ inserted: boolean }>(
        `INSERT INTO budget_reallocation_suggestions
           (client_id, platform, kind, level, from_campaign_id, from_campaign_name, from_roas, from_parent_name, from_spend,
            to_campaign_id, to_campaign_name, to_roas, to_parent_name, to_spend,
            suggested_shift_amount, current_daily_budget, suggested_daily_budget, step_percent,
            target_roas, target_source, confidence, reasoning, rule_id, rule_numbers, decision_source, updated_at)
         VALUES ($1,'facebook_ads',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'high',$20,$21,$22,$23,NOW())
         ON CONFLICT (client_id, platform, kind, (COALESCE(from_campaign_id, '')), (COALESCE(to_campaign_id, ''))) WHERE status = 'pending'
         DO UPDATE SET
           level = EXCLUDED.level, from_roas = EXCLUDED.from_roas, to_roas = EXCLUDED.to_roas,
           from_spend = EXCLUDED.from_spend, to_spend = EXCLUDED.to_spend,
           suggested_shift_amount = EXCLUDED.suggested_shift_amount, current_daily_budget = EXCLUDED.current_daily_budget,
           suggested_daily_budget = EXCLUDED.suggested_daily_budget, step_percent = EXCLUDED.step_percent,
           target_roas = EXCLUDED.target_roas, target_source = EXCLUDED.target_source, reasoning = EXCLUDED.reasoning,
           rule_id = EXCLUDED.rule_id, rule_numbers = EXCLUDED.rule_numbers, decision_source = EXCLUDED.decision_source, updated_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [
          clientId,
          kind,
          v.level,
          isIncrease ? null : v.entityId,
          isIncrease ? null : name,
          isIncrease ? null : roas,
          isIncrease ? null : parentOf(v),
          isIncrease ? null : spend,
          isIncrease ? v.entityId : null,
          isIncrease ? name : null,
          isIncrease ? roas : null,
          isIncrease ? parentOf(v) : null,
          isIncrease ? spend : null,
          round2(delta),
          current,
          suggested === null ? null : round2(suggested),
          step,
          target?.roas ?? null,
          target?.source ?? null,
          cardText(v, target, { noAdBudget }),
          v.ruleId,
          JSON.stringify({ numbers: v.numbers, otherNumbers: v.otherNumbers, asOf: v.asOf }),
          v.source,
        ]
      )
      if (rows[0]?.inserted) created++
    }

    // Expire pending rows (legacy shifts included) whose verdict is gone.
    const { rows: pending } = await db.query<{ id: string; platform: string; kind: string; from_campaign_id: string | null; to_campaign_id: string | null; from_decision: string | null; to_decision: string | null }>(
      `SELECT id, platform, kind, from_campaign_id, to_campaign_id, from_decision, to_decision FROM budget_reallocation_suggestions WHERE client_id = $1 AND status = 'pending'`,
      [clientId]
    )
    const stale = pending
      .filter(
        (p) =>
          p.kind === 'shift' ||
          (!(p.from_decision || p.to_decision) &&
            !stillFlagged.has(
              p.kind === 'pair'
                ? `${p.platform}::pair::${p.from_campaign_id}>${p.to_campaign_id}`
                : `${p.platform}::${p.kind}::${p.kind === 'increase' ? p.to_campaign_id : p.from_campaign_id}`
            ))
      )
      .map((p) => p.id)
    if (stale.length > 0) {
      await db.query(`UPDATE budget_reallocation_suggestions SET status = 'expired', resolved_at = NOW() WHERE id = ANY($1::uuid[]) AND status = 'pending'`, [stale])
    }
  }

  await db.query(
    `UPDATE budget_reallocation_suggestions SET status = 'expired', resolved_at = NOW()
     WHERE status = 'pending' AND NOT (client_id = ANY($1::uuid[]))`,
    [clientIds]
  )
  return created
}
