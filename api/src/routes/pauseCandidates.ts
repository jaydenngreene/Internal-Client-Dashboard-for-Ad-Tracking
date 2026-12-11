import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { dismissPauseCandidate, turnOffPauseCandidate } from '../lib/recActions'

// node-pg returns NUMERIC columns as strings, not numbers - the frontend calls
// .toFixed()/does arithmetic directly on daily_spend/daily_revenue/baseline_roas
// (Step: outcome-framed copy), so these need to actually be numbers, same
// parseFloat convention already used for custom_costs.spend/tags.product_value.
const NUMERIC_FIELDS = [
  'daily_spend', 'daily_revenue', 'baseline_roas', 'spend', 'blended_revenue', 'traced_revenue',
  'blended_sales', 'roas', 'recent_roas', 'target_roas', 'outcome_pre_profit', 'outcome_post_profit',
] as const

function normalizePauseCandidate<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row }
  for (const f of NUMERIC_FIELDS) {
    const v = row[f]
    out[f] = v === null || v === undefined ? null : parseFloat(v as string)
  }
  return out as T
}

// Confirm-first review surface for Step 35's ad-level anomaly detection — nothing
// here pauses an ad on its own until a human clicks Confirm, matching the explicit
// user decision made before this was built (auto-pause was rejected as too risky
// for a single anomalous day to act on unattended).
export async function pauseCandidateRoutes(app: FastifyInstance) {
  app.get<{
    Params: { id: string }
    Querystring: { status?: string }
  }>('/clients/:id/pause-candidates', async (req, reply) => {
    const { id } = req.params
    const status = req.query.status ?? 'pending'
    const { rows } = await db.query(
      `SELECT pc.*, o.verdict AS outcome_verdict, o.pre_profit AS outcome_pre_profit, o.post_profit AS outcome_post_profit,
              o.evaluated_at AS outcome_evaluated_at
       FROM pause_candidates pc
       LEFT JOIN recommendation_outcomes o ON o.rec_type = 'pause' AND o.rec_id = pc.id
       WHERE pc.client_id = $1 AND pc.status = $2
       ORDER BY pc.confidence = 'high' DESC NULLS LAST, pc.spend DESC NULLS LAST, pc.created_at DESC`,
      [id, status]
    )
    return reply.send(rows.map(normalizePauseCandidate))
  })

  app.patch<{ Params: { id: string } }>('/pause-candidates/:id/dismiss', async (req, reply) => {
    const r = await dismissPauseCandidate(req.params.id)
    if (!r.ok || !r.row) return reply.code(404).send({ error: 'Not found or not pending' })
    return reply.send(normalizePauseCandidate(r.row))
  })

  // The one endpoint that actually writes back to an ad platform (lib/recActions.ts,
  // shared with the Turn off button in Slack). A failure marks the candidate
  // 'failed' with the real error message rather than leaving it stuck pending.
  app.post<{ Params: { id: string } }>('/pause-candidates/:id/confirm', async (req, reply) => {
    const r = await turnOffPauseCandidate(req.params.id)
    if (r.ok) return reply.send(normalizePauseCandidate(r.row!))
    if (!r.row) return reply.code(404).send({ error: 'Not found or not pending' })
    return reply.code(/integration configured/.test(r.message) ? 400 : 502).send(normalizePauseCandidate(r.row))
  })
}
