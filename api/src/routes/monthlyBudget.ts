import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { RESOLVERS } from '../lib/ownership'
import { getHeadroom, monthlyBudgetHistory, pacingNote } from '../lib/budgetAware'

// Monthly ad budget history for Settings (2026-12-14, SOP 7b). Every change to
// clients.monthly_budget_target (Settings or a "Raise the monthly budget and do
// it" click) is logged by the migration 146 trigger; this lists them with the
// headroom and pacing as of now. Read-only: the budget is set with
// PATCH /clients/:id/budget-target.

// The path param is the client id (registered here so lib/ownership.ts, a
// shared file, doesn't change; it fails closed without an entry).
RESOLVERS['/clients/:id/monthly-budget-history'] = 'client'

export async function monthlyBudgetRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/monthly-budget-history', async (req, reply) => {
    const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const [history, headroom] = await Promise.all([monthlyBudgetHistory(req.params.id, 50), getHeadroom(req.params.id)])
    return reply.send({ history, headroom, pacing: pacingNote(headroom) })
  })
}
