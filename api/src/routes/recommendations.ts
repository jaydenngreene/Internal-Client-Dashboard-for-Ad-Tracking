import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { getClientTarget } from '../lib/recommendations/targets'
import { getOutcomeSummary } from '../lib/recommendations/outcomes'
import { ruleSettingsRoutes } from './ruleSettings'

// Shared Recommendations-page endpoints (2026-12-04 rebuild): the target every
// recommendation is judged against, how to set it, and the outcome scorecard.
export async function recommendationRoutes(app: FastifyInstance) {
  // The rulebook's thresholds (2026-12-14) sit with the target they judge against.
  await ruleSettingsRoutes(app)

  app.get<{ Params: { id: string } }>('/clients/:id/recommendation-target', async (req, reply) => {
    return reply.send(await getClientTarget(req.params.id))
  })

  // Manual targets. Either may be null (cleared); omitted fields clear too,
  // same convention as /margin.
  app.patch<{ Params: { id: string }; Body: { target_roas?: number | null; target_cpa?: number | null } }>(
    '/clients/:id/targets',
    async (req, reply) => {
      const { target_roas = null, target_cpa = null } = req.body ?? {}
      for (const [key, value] of Object.entries({ target_roas, target_cpa })) {
        if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
          return reply.code(400).send({ error: `${key} must be a positive number or null` })
        }
      }
      const { rows } = await db.query(
        `UPDATE clients SET target_roas = $1, target_cpa = $2 WHERE id = $3 RETURNING *`,
        [target_roas, target_cpa, req.params.id]
      )
      if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
      return reply.send(rows[0])
    }
  )

  app.get<{ Params: { id: string } }>('/clients/:id/recommendation-outcomes', async (req, reply) => {
    return reply.send(await getOutcomeSummary(req.params.id))
  })
}
