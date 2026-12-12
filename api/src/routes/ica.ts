import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { createIcaRun, publicForm, retryIcaRun, submitForm } from '../lib/ica/pipeline'

// ICA Intelligence System (2026-12-11), see lib/ica/pipeline.ts.

/** Team side (logged in): make a form link, see runs, download results. */
export async function icaRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/ica', async (req, reply) => {
    const { rows } = await db.query(
      `SELECT id, token, status, questions_send_at, respondent, answered_by, error, attempts, created_at, submitted_at, answered_at, finished_at,
              intake->'questions' AS questions, (SELECT COUNT(*) FROM jsonb_object_keys(parts))::int AS parts_done
       FROM ica_runs WHERE client_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [req.params.id]
    )
    const base = process.env.DASHBOARD_URL ?? ''
    return reply.send(rows.map(({ token, ...r }) => ({ ...r, form_url: `${base}/ica/${token}` })))
  })

  app.post<{ Params: { id: string } }>('/clients/:id/ica', async (req, reply) => {
    const run = await createIcaRun(req.params.id, req.userId ?? null)
    return reply.code(201).send(run)
  })

  app.post<{ Params: { id: string; runId: string } }>('/clients/:id/ica/:runId/retry', async (req, reply) => {
    const own = await db.query(`SELECT 1 FROM ica_runs WHERE id = $1 AND client_id = $2`, [req.params.runId, req.params.id])
    if (!own.rowCount) return reply.code(404).send({ error: 'Not found' })
    if (!(await retryIcaRun(req.params.runId))) return reply.code(409).send({ error: 'Only a failed run can be restarted' })
    return reply.send({ ok: true })
  })

  app.get<{ Params: { id: string; runId: string; kind: string } }>('/clients/:id/ica/:runId/file/:kind', async (req, reply) => {
    const { rows } = await db.query<{ final_md: string | null; pdf: Buffer | null; name: string }>(
      `SELECT r.final_md, r.pdf, c.name FROM ica_runs r JOIN clients c ON c.id = r.client_id WHERE r.id = $1 AND r.client_id = $2`,
      [req.params.runId, req.params.id]
    )
    const r = rows[0]
    if (!r) return reply.code(404).send({ error: 'Not found' })
    const base = `${r.name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}_ICA`
    if (req.params.kind === 'pdf' && r.pdf) {
      return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="${base}.pdf"`).send(r.pdf)
    }
    if (req.params.kind === 'md' && r.final_md) {
      return reply.header('Content-Type', 'text/markdown; charset=utf-8').header('Content-Disposition', `attachment; filename="${base}.md"`).send(r.final_md)
    }
    return reply.code(404).send({ error: 'Not ready yet' })
  })
}

/** Client side (public, the token is the credential): the questionnaire form. */
export async function publicIcaRoutes(app: FastifyInstance) {
  app.get<{ Params: { token: string } }>('/public/ica/:token', async (req, reply) => {
    const f = await publicForm(req.params.token)
    if (!f) return reply.code(404).send({ error: 'This link is not valid' })
    return reply.send(f)
  })

  app.post<{ Params: { token: string }; Body: { respondent?: string; answers?: Record<string, string> } }>(
    '/public/ica/:token',
    { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } },
    async (req, reply) => {
      const respondent = String(req.body?.respondent ?? '').trim()
      if (!respondent) return reply.code(400).send({ error: 'Please add your name' })
      const r = await submitForm(req.params.token, respondent, req.body?.answers ?? {})
      if (r === 'not_found') return reply.code(404).send({ error: 'This link is not valid' })
      if (r === 'already') return reply.code(409).send({ error: 'This questionnaire was already submitted' })
      if (r === 'empty') return reply.code(400).send({ error: 'Please answer at least 5 questions' })
      return reply.send({ ok: true })
    }
  )
}
