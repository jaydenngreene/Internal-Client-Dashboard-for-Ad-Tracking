import { FastifyInstance } from 'fastify'
import { getSetup, isOwnerOnlyItem, refreshChecks } from '../lib/clientSetup'
import { setItemFromKado } from '../lib/setupSlack/run'
import { kadoActor } from '../lib/budgetChanges'
import { ensureClientChannels, SlackError } from '../lib/slackChannels'

// Per-client setup checklist (2026-12-11). Reads use stored check results;
// "Recheck" runs the automatic checks live.
export async function clientSetupRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/setup', async (req, reply) => reply.send(await getSetup(req.params.id)))

  app.post<{ Params: { id: string } }>('/clients/:id/setup/recheck', async (req, reply) => {
    await refreshChecks(req.params.id)
    return reply.send(await getSetup(req.params.id))
  })

  // Build (or repair) the client's Slack channels. Safe to run again: it reuses
  // channels that exist and never makes "-2" copies.
  app.post<{ Params: { id: string } }>('/clients/:id/slack-channels', async (req, reply) => {
    try {
      const r = await ensureClientChannels(req.params.id)
      await refreshChecks(req.params.id)
      return reply.send(r)
    } catch (err) {
      const scope = err instanceof SlackError && err.slackError === 'missing_scope'
      return reply.code(502).send({ error: scope ? 'The Kado Slack app is missing permissions to build channels (see Settings).' : (err as Error).message })
    }
  })

  app.patch<{ Params: { id: string; key: string }; Body: { status?: string } }>('/clients/:id/setup/items/:key', async (req, reply) => {
    const status = req.body?.status
    if (status !== 'done' && status !== 'not_needed' && status !== 'todo') return reply.code(400).send({ error: "status must be 'done', 'not_needed' or 'todo'" })
    // The gcg-agents rules step is Jayden's alone (2026-12-11).
    if (isOwnerOnlyItem(req.params.key) && req.clientRole !== 'owner') {
      return reply.code(403).send({ error: 'Jayden only: only the account owner can tick this.' })
    }
    const by = (await kadoActor(req.userId)).label
    // Same rows as the Slack checklists: both live lists redraw right away, and
    // unticking a "client says done" item tells the client in their thread.
    if (!(await setItemFromKado(req.params.id, req.params.key, status, by))) {
      return reply.code(400).send({ error: 'Not a checklist item you can tick (or it can’t be marked not needed).' })
    }
    return reply.send(await getSetup(req.params.id))
  })
}
