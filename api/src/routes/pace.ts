import { FastifyInstance } from 'fastify'
import { etToday } from '../lib/metrics/etDate'
import { db } from '../db'
import { getPaceReport, PaceMode } from '../lib/pace'
import { buildWeeklyUpdate, sendWeeklyUpdate } from '../lib/slackUpdates'

const DATE = /^\d{4}-\d{2}-\d{2}$/

// Pace (2026-12-08): the revenue/profit/orders/new-customer trend + on-pace
// numbers for a range, and the optional monthly revenue goal that scales to it.
export async function paceRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string; mode?: string } }>(
    '/clients/:id/pace',
    async (req, reply) => {
      const { from, to } = req.query
      const mode: PaceMode = req.query.mode === 'months' ? 'months' : 'days'
      if (!from || !to || !DATE.test(from) || !DATE.test(to) || from > to) {
        return reply.code(400).send({ error: 'from and to are required as YYYY-MM-DD, from <= to' })
      }
      try {
        return reply.send(await getPaceReport(req.params.id, from, to, mode))
      } catch (err) {
        if ((err as Error).message === 'Client not found') return reply.code(404).send({ error: 'Not found' })
        throw err
      }
    }
  )

  // 0 = no goal: every goal number is hidden across the app.
  app.patch<{ Params: { id: string }; Body: { monthly_revenue_goal?: number } }>(
    '/clients/:id/revenue-goal',
    async (req, reply) => {
      const goal = req.body?.monthly_revenue_goal ?? 0
      if (typeof goal !== 'number' || !Number.isFinite(goal) || goal < 0) {
        return reply.code(400).send({ error: 'monthly_revenue_goal must be 0 or a positive number' })
      }
      const { rows } = await db.query(`UPDATE clients SET monthly_revenue_goal = $1 WHERE id = $2 RETURNING *`, [
        goal,
        req.params.id,
      ])
      if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
      return reply.send(rows[0])
    }
  )

  // The day GCG started with this client (2026-12-10). null clears it. Only
  // orders on or after it count toward the agency's "revenue since GCG".
  app.patch<{ Params: { id: string }; Body: { gcg_start_date?: string | null } }>(
    '/clients/:id/gcg-start-date',
    async (req, reply) => {
      const v = req.body?.gcg_start_date ?? null
      if (v !== null && (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)))) {
        return reply.code(400).send({ error: 'gcg_start_date must be YYYY-MM-DD or null' })
      }
      if (v !== null && v > etToday()) {
        return reply.code(400).send({ error: 'The start date can’t be in the future' })
      }
      const { rows } = await db.query(`UPDATE clients SET gcg_start_date = $1 WHERE id = $2 RETURNING *`, [v, req.params.id])
      if (rows.length === 0) return reply.code(404).send({ error: 'Not found' })
      return reply.send(rows[0])
    }
  )

  // Weekly Slack update: preview the text, or post a TEST to the team channel
  // only (never the client channel).
  app.get<{ Params: { id: string } }>('/clients/:id/slack-update/preview', async (req, reply) => {
    return reply.send(await buildWeeklyUpdate(req.params.id))
  })

  app.post<{ Params: { id: string } }>('/clients/:id/slack-update/test', async (req, reply) => {
    try {
      return reply.send(await sendWeeklyUpdate(req.params.id, { test: true }))
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message })
    }
  })
}
