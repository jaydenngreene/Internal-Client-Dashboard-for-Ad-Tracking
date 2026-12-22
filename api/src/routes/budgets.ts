import { FastifyInstance } from 'fastify'
import { kadoActor } from '../lib/budgetChanges'
import { MetaError } from '../lib/creativeTesting/metaBuilder'
import { BudgetError, changeBudget, listBudgets, parseChange } from '../lib/manualBudgets'

// Budgets card on the Campaigns page (2026-12-21, Jayden).
//   GET   /clients/:id/budgets          live CBO campaign and ad set budgets, last change, cooldown
//   POST  /clients/:id/budgets/change   { objectId, level?, mode: 'pct', pct } or { objectId, level?, mode: 'amount', daily },
//                                       override?, expected? (media buyer and up, see access.ts)
// Ownership (RESOLVERS) and the role policy (MUTATION_POLICY) are in ownership.ts and access.ts.

const metaMessage = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500)

export async function budgetRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/budgets', async (req, reply) => {
    try {
      return await listBudgets(req.params.id)
    } catch (e) {
      return reply.code(502).send({ error: `Meta said: ${metaMessage(e)}` })
    }
  })

  app.post<{ Params: { id: string }; Body: unknown }>('/clients/:id/budgets/change', async (req, reply) => {
    const parsed = parseChange(req.body)
    if (typeof parsed === 'string') return reply.code(400).send({ error: parsed })
    try {
      const by = await kadoActor((req as { userId?: string }).userId)
      return await changeBudget(req.params.id, parsed, by)
    } catch (e) {
      if (e instanceof BudgetError) return reply.code(e.code).send({ error: e.message, ...e.extra })
      if (e instanceof MetaError) return reply.code(502).send({ error: `Meta said: ${metaMessage(e)}` })
      throw e
    }
  })
}
