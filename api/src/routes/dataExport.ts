import { FastifyInstance } from 'fastify'
import { buildClientExport } from '../lib/dataExport'

const DATE = /^\d{4}-\d{2}-\d{2}$/
const MAX_DAYS = 400

// Data Export: GET a zip of CSVs for one client and date range. See
// lib/dataExport.ts.
export async function dataExportRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string; mode?: string } }>('/clients/:id/export', async (req, reply) => {
    const { from, to } = req.query
    if (!from || !to || !DATE.test(from) || !DATE.test(to)) {
      return reply.code(400).send({ error: 'from and to are required as YYYY-MM-DD' })
    }
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1
    if (!Number.isFinite(days) || days < 1) return reply.code(400).send({ error: 'from must be on or before to' })
    if (days > MAX_DAYS) return reply.code(400).send({ error: `Range too long (max ${MAX_DAYS} days)` })

    try {
      const { filename, buffer } = await buildClientExport(req.params.id, from, to, req.query.mode === 'months' ? 'months' : 'days')
      return reply
        .header('Content-Type', 'application/zip')
        .header('Content-Disposition', `attachment; filename="${filename}"`)
        .header('Access-Control-Expose-Headers', 'Content-Disposition')
        .send(buffer)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message === 'Client not found') return reply.code(404).send({ error: message })
      req.log.error({ err }, 'data export failed')
      return reply.code(500).send({ error: 'Export failed. Try a shorter range, and let us know if it keeps happening.' })
    }
  })
}
