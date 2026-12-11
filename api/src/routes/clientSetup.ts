import { FastifyInstance } from 'fastify'
import { getSetup, refreshChecks, setManualItem } from '../lib/clientSetup'
import { kadoActor } from '../lib/budgetChanges'

// Per-client setup checklist (2026-12-11). Reads use stored check results;
// "Recheck" runs the automatic checks live.
export async function clientSetupRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/setup', async (req, reply) => reply.send(await getSetup(req.params.id)))

  app.post<{ Params: { id: string } }>('/clients/:id/setup/recheck', async (req, reply) => {
    await refreshChecks(req.params.id)
    return reply.send(await getSetup(req.params.id))
  })

  app.patch<{ Params: { id: string; key: string }; Body: { status?: string } }>('/clients/:id/setup/items/:key', async (req, reply) => {
    const status = req.body?.status
    if (status !== 'done' && status !== 'not_needed' && status !== 'todo') return reply.code(400).send({ error: "status must be 'done', 'not_needed' or 'todo'" })
    const by = (await kadoActor(req.userId)).label
    if (!(await setManualItem(req.params.id, req.params.key, status, by))) {
      return reply.code(400).send({ error: 'Not a checklist item you can tick (or it can’t be marked not needed).' })
    }
    return reply.send(await getSetup(req.params.id))
  })
}
