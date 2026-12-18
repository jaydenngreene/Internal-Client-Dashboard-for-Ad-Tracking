import { FastifyInstance } from 'fastify'
import { RESOLVERS } from '../lib/ownership'
import { kadoActor } from '../lib/budgetChanges'
import { MetaError } from '../lib/creativeTesting/metaBuilder'
import { isLevel, isStatus, listMetaObjects, switchMetaObject, SwitchError } from '../lib/metaSwitches'

// Turn campaigns, ad sets and ads on or off from the dashboard (2026-12-17).
//   GET   /clients/:id/meta-objects   live list from Meta (on or paused only)
//   POST  /clients/:id/meta-status    { objectId, level, status } (media buyer and up, see access.ts)
RESOLVERS['/clients/:id/meta-objects'] = 'client'
RESOLVERS['/clients/:id/meta-status'] = 'client'

const metaMessage = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500)

export async function metaSwitchRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/meta-objects', async (req, reply) => {
    try {
      return await listMetaObjects(req.params.id)
    } catch (e) {
      return reply.code(502).send({ error: `Meta said: ${metaMessage(e)}` })
    }
  })

  app.post<{ Params: { id: string }; Body: { objectId?: unknown; level?: unknown; status?: unknown } }>('/clients/:id/meta-status', async (req, reply) => {
    const { objectId, level, status } = req.body ?? {}
    if (typeof objectId !== 'string' || !isLevel(level) || !isStatus(status)) {
      return reply.code(400).send({ error: 'Send objectId, level (campaign, adset or ad) and status (ACTIVE or PAUSED).' })
    }
    try {
      const by = await kadoActor((req as { userId?: string }).userId)
      return await switchMetaObject(req.params.id, objectId, level, status, by)
    } catch (e) {
      if (e instanceof SwitchError) return reply.code(e.code).send({ error: e.message })
      if (e instanceof MetaError) return reply.code(502).send({ error: `Meta said: ${metaMessage(e)}` })
      throw e
    }
  })
}
