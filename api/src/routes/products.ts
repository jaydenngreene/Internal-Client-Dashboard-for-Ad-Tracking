import { FastifyInstance } from 'fastify'
import { RESOLVERS } from '../lib/ownership'
import { isEtDate } from '../lib/metrics/etDate'
import { getProductsReport } from '../lib/products/report'
import { defaultRange } from './reports'

// Products page and Overview's Top products card (2026-12-20).
//   GET /clients/:id/products?from=YYYY-MM-DD&to=YYYY-MM-DD   (ET days; default last 30)
RESOLVERS['/clients/:id/products'] = 'client'

export async function productRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/clients/:id/products', async (req, reply) => {
    const { from, to } = defaultRange(req.query.from, req.query.to)
    if (!isEtDate(from) || !isEtDate(to) || from > to) {
      return reply.code(400).send({ error: 'Send from and to as YYYY-MM-DD, with from on or before to.' })
    }
    return getProductsReport(req.params.id, from, to)
  })
}
