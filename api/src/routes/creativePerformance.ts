import { FastifyInstance } from 'fastify'
import { creativeDetail, creativeOverview } from '../lib/creativePerformance'

// Creative tab (2026-12-15): top 3 video and static ads, last 90 days and all
// time, and one ad's full numbers, weekly trend and copy. Behind the same login
// and client access check as the campaign pages (index.ts).
export async function creativePerformanceRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/creative-performance', async (req, reply) => reply.send(await creativeOverview(req.params.id)))
  app.get<{ Params: { id: string; adId: string } }>('/clients/:id/creative-performance/ads/:adId', async (req, reply) => {
    if (!/^\d{5,25}$/.test(req.params.adId)) return reply.code(400).send({ error: 'Not a Meta ad id' })
    const d = await creativeDetail(req.params.id, req.params.adId)
    return d ? reply.send(d) : reply.code(404).send({ error: 'No data for this ad' })
  })
}
