import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { todayIn } from '../lib/recommendations/performance'
import {
  AngleInput, BatchInput, checkBatch, checkRedo, getPlan, getSettings, judgeAll, listAngles, listConcepts, listRedosOwed, RedoInput,
  saveBatch, saveRedo, topSellers, upsertAngles, validateAngle,
} from '../lib/creativeTesting/store'
import { FORMATS, HOOKS } from '../lib/creativeTesting/naming'
import { PRESENTATIONS } from '../lib/creativeTesting/uniqueness'
import { loadApprovalAdset, postApprovals } from '../lib/creativeTesting/slackApproval'

// Creative testing agent API (2026-12-11), under /api/v1/agents (same agent
// key, registered from agentRoutes). The creative strategist agent reads the
// plan, angle bank, concept log and results here, and submits each weekly
// batch. Kado runs every hard check in code: a batch with any error is never
// saved. Nothing here touches Meta; building happens only after the team
// approves an ad set in Slack.

export async function creativeAgentRoutes(app: FastifyInstance) {
  const clientExists = async (id: string) => {
    const { rows } = await db.query<{ timezone: string | null }>(`SELECT timezone FROM clients WHERE id = $1`, [id])
    return rows[0] ?? null
  }

  // Everything the agent needs before planning or reviewing.
  app.get<{ Params: { id: string } }>('/clients/:id/creative', async (req, reply) => {
    const client = await clientExists(req.params.id)
    if (!client) return reply.code(404).send({ error: 'Client not found' })
    const id = req.params.id
    const settings = await getSettings(id)
    const cold = await getPlan(id, settings, 'COLD')
    const rt = settings.rt_enabled ? await getPlan(id, settings, 'RT') : null
    const angles = await listAngles(id)
    const concepts = judgeAll(
      await listConcepts(id),
      {
        COLD: { targetCpa: cold.inputs.targetCpa, targetRoas: settings.target_roas, mode: settings.test_mode },
        RT: { targetCpa: rt?.inputs.targetCpa ?? null, targetRoas: settings.target_roas, mode: settings.test_mode },
      },
      todayIn(client.timezone)
    )
    const { rows: adsets } = await db.query(
      `SELECT s.id, s.kind, s.name, s.audience, s.slot, a.name AS angle, s.launch_date::text, s.daily_budget, s.status, s.meta_adset_id, s.reject_note, s.error
       FROM creative_adsets s LEFT JOIN creative_angles a ON a.id = s.angle_id
       WHERE s.client_id = $1 ORDER BY s.launch_date DESC, s.slot`,
      [id]
    )
    let sellers: { last14: unknown; last30: unknown; error?: string } = { last14: null, last30: null }
    try {
      sellers = { last14: await topSellers(id, 14), last30: await topSellers(id, 30) }
    } catch (err) {
      sellers.error = (err as Error).message
    }
    return reply.send({
      settings,
      plan: { cold, retargeting: rt },
      // Rejected ad sets the agent must redo before launch. Never skip one.
      redosOwed: await listRedosOwed(id),
      angles,
      adsets,
      concepts,
      topSellers: sellers,
      vocab: { formats: Object.keys(FORMATS), hooks: Object.keys(HOOKS), presentations: PRESENTATIONS },
    })
  })

  // Add or update angles in the bank. New angles start Untested.
  app.post<{ Params: { id: string }; Body: { angles?: AngleInput[] } }>('/clients/:id/creative/angles', async (req, reply) => {
    if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
    const angles = req.body?.angles
    if (!Array.isArray(angles) || angles.length === 0 || angles.length > 50) return reply.code(400).send({ error: 'angles: 1 to 50 required' })
    for (const a of angles) {
      const e = validateAngle(a)
      if (e) return reply.code(400).send({ error: e })
    }
    await upsertAngles(req.params.id, angles)
    return reply.send({ saved: angles.length, angles: await listAngles(req.params.id) })
  })

  // Submit a weekly batch. ?dryRun=1 runs every check and saves nothing.
  // Errors come back as a list (422) so the agent can rewrite the concepts.
  app.post<{ Params: { id: string }; Querystring: { dryRun?: string }; Body: BatchInput }>('/clients/:id/creative/batch', async (req, reply) => {
    if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
    const settings = await getSettings(req.params.id)
    if (!settings.enabled) return reply.code(409).send({ error: 'Creative testing is not turned on for this client in Kado.' })
    const checked = await checkBatch(req.params.id, req.body)
    if (!checked.ok) return reply.code(422).send(checked)
    if (req.query.dryRun === '1') return reply.send({ ...checked, saved: false })
    try {
      const saved = await saveBatch(req.params.id, req.body, checked)
      return reply.send({ ...checked, saved: true, adsetIds: saved.adsetIds })
    } catch (err) {
      // Most likely a name already taken (unique per client).
      return reply.code(409).send({ error: (err as Error).message })
    }
  })

  // Redo a rejected ad set: same slot, launch date and number of ads, and
  // clearly different from what the team rejected. ?dryRun=1 saves nothing.
  app.post<{ Params: { id: string; adsetId: string }; Querystring: { dryRun?: string }; Body: RedoInput }>(
    '/clients/:id/creative/adsets/:adsetId/redo',
    async (req, reply) => {
      if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
      const checked = await checkRedo(req.params.id, req.params.adsetId, req.body)
      if (!checked.ok) return reply.code(422).send(checked)
      if (req.query.dryRun === '1') return reply.send({ ...checked, saved: false })
      try {
        const saved = await saveRedo(req.params.id, req.params.adsetId, checked)
        return reply.send({ ...checked, saved: true, adsetId: saved.adsetId })
      } catch (err) {
        return reply.code(409).send({ error: (err as Error).message })
      }
    }
  )

  // Post ad sets to the client's TEAM channel for Approve / Reject, once every
  // ad has its image. ?allowNoImages=1 is for testing the post only.
  app.post<{ Params: { id: string }; Querystring: { allowNoImages?: string }; Body: { adsetIds?: string[] } }>(
    '/clients/:id/creative/approvals',
    async (req, reply) => {
      if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
      const ids = Array.isArray(req.body?.adsetIds) ? req.body.adsetIds.filter((x) => typeof x === 'string') : []
      if (ids.length === 0 || ids.length > 6) return reply.code(400).send({ error: 'adsetIds: 1 to 6 ad set ids' })
      const problems: string[] = []
      for (const id of ids) {
        const a = await loadApprovalAdset(id)
        if (!a || a.client_id !== req.params.id) { problems.push(`${id}: not this client's ad set`); continue }
        if (a.status !== 'pending_approval') problems.push(`${a.name}: is ${a.status}, not waiting for approval`)
        if (req.query.allowNoImages !== '1') {
          for (const ad of a.ads) if (!ad.image_url || !ad.image_url_916) problems.push(`${ad.concept_id}: needs both images (4:5 and 9:16) before approval`)
        }
      }
      if (problems.length) return reply.code(422).send({ errors: problems })
      try {
        return reply.send(await postApprovals(req.params.id, ids))
      } catch (err) {
        return reply.code(502).send({ error: (err as Error).message })
      }
    }
  )
}
