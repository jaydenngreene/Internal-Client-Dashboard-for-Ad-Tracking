import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { RESOLVERS } from '../lib/ownership'
import { getHeadroom, monthlyBudgetHistory, pacingNote } from '../lib/budgetAware'
import { kadoActor } from '../lib/budgetChanges'
import { explainMonthly, previewDailyBudget, setDailyBudget, validDaily } from '../lib/dailyBudget'

// Monthly ad budget history for Settings (2026-12-14, SOP 7b). Every change to
// clients.monthly_budget_target (Settings or a "Raise the monthly budget and do
// it" click) is logged by the migration 146 trigger; this lists them with the
// headroom and pacing as of now. Read-only: the budget is set with
// PATCH /clients/:id/budget-target.

// The path param is the client id (registered here so lib/ownership.ts, a
// shared file, doesn't change; it fails closed without an entry).
RESOLVERS['/clients/:id/monthly-budget-history'] = 'client'
RESOLVERS['/clients/:id/daily-budget'] = 'client'
RESOLVERS['/clients/:id/daily-budget/preview'] = 'client'

export async function monthlyBudgetRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/monthly-budget-history', async (req, reply) => {
    const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const [history, headroom] = await Promise.all([monthlyBudgetHistory(req.params.id, 50), getHeadroom(req.params.id)])
    return reply.send({ history, headroom, pacing: pacingNote(headroom) })
  })

  // Daily ad budget (2026-12-16, lib/dailyBudget.ts). Preview saves nothing.
  app.get<{ Params: { id: string }; Querystring: { daily?: string } }>('/clients/:id/daily-budget/preview', async (req, reply) => {
    const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const daily = Number(req.query.daily)
    if (!validDaily(daily)) return reply.code(400).send({ error: 'daily must be a number of dollars per day, 0 or more' })
    const math = await previewDailyBudget(req.params.id, daily)
    return reply.send({ ...math, explanation: explainMonthly(math) })
  })

  app.patch<{ Params: { id: string }; Body: { daily_budget: number | null } }>('/clients/:id/daily-budget', async (req, reply) => {
    const daily = req.body?.daily_budget ?? null
    if (daily !== null && !validDaily(daily)) return reply.code(400).send({ error: 'daily_budget must be a number of dollars per day, 0 or more, or null' })
    const { rows } = await db.query(`SELECT 1 FROM clients WHERE id = $1`, [req.params.id])
    if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
    const by = await kadoActor((req as { userId?: string }).userId)
    const { math } = await setDailyBudget(req.params.id, daily, by)
    const { rows: c } = await db.query(`SELECT * FROM clients WHERE id = $1`, [req.params.id])
    return reply.send({ client: c[0], math, explanation: math ? explainMonthly(math) : null })
  })
}
