import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db'
import { atLeast } from '../lib/access'
import { MetaError } from '../lib/creativeTesting/metaBuilder'
import { adsetsFor, batchStatus, checkLaunch, DashboardLaunch, forPage, formData, launchFromDashboard } from '../lib/videoAds/dashboard'
import { fixHint, MAX_VIDEO_BYTES } from '../lib/videoAds/meta'
import { saveUpload, UploadError } from '../lib/videoAds/uploads'

// Upload ads tab (2026-12-21, Jayden): /kado-ad in the browser. Same rule as
// the Slack form (videoAds/gate.ts): only people with edit access on the
// client (media buyer, account lead, admin, owner). requireOwnership checks
// the POSTs (MUTATION_POLICY); the GETs check here, since they read the ad
// account through Kado's Meta connection.

type Params = { id: string }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function canLaunch(req: FastifyRequest, reply: FastifyReply): boolean {
  if (atLeast(req.clientRole ?? null, 'media_buyer')) return true
  reply.code(403).send({ error: 'You need edit access on this client in Kado (media buyer, account lead or admin) to upload ads.' })
  return false
}

/** A Meta problem as words for the page (never the token). */
function metaProblem(reply: FastifyReply, e: unknown) {
  if (e instanceof MetaError) return reply.code(400).send({ error: e.message, hint: forPage(fixHint(e)) })
  throw e
}

/** The client's "Remove metadata from uploads" setting (on by default, 2026-12-21). */
async function stripSetting(clientId: string): Promise<boolean> {
  const { rows } = await db.query<{ strip_ad_metadata: boolean | null }>(`SELECT strip_ad_metadata FROM clients WHERE id = $1`, [clientId])
  return rows[0]?.strip_ad_metadata !== false
}

export async function adUploadRoutes(app: FastifyInstance) {
  app.get<{ Params: Params }>('/clients/:id/ad-uploads/settings', async (req, reply) => {
    if (!canLaunch(req, reply)) return
    return { stripMetadata: await stripSetting(req.params.id) }
  })

  app.put<{ Params: Params; Body: { stripMetadata?: unknown } }>('/clients/:id/ad-uploads/settings', async (req, reply) => {
    if (!canLaunch(req, reply)) return
    const on = req.body?.stripMetadata
    if (typeof on !== 'boolean') return reply.code(400).send({ error: 'stripMetadata must be true or false.' })
    await db.query(`UPDATE clients SET strip_ad_metadata = $2 WHERE id = $1`, [req.params.id, on])
    req.auditDetails = `${on ? 'Turned on' : 'Turned off'} removing metadata from uploaded ad files`
    return { stripMetadata: on }
  })

  app.get<{ Params: Params }>('/clients/:id/ad-uploads/form', async (req, reply) => {
    if (!canLaunch(req, reply)) return
    try {
      return await formData(req.params.id)
    } catch (e) {
      return metaProblem(reply, e)
    }
  })

  app.get<{ Params: Params; Querystring: { campaignId?: string } }>('/clients/:id/ad-uploads/adsets', async (req, reply) => {
    if (!canLaunch(req, reply)) return
    const campaignId = String(req.query.campaignId ?? '')
    if (!/^[\w-]{1,40}$/.test(campaignId)) return reply.code(400).send({ error: 'Pick a campaign.' })
    try {
      return { adsets: await adsetsFor(req.params.id, campaignId) }
    } catch (e) {
      return metaProblem(reply, e)
    }
  })

  // One file per request, streamed to disk (videos up to 500MB, JPG/PNG up to 30MB).
  app.post<{ Params: Params }>('/clients/:id/ad-uploads/files', async (req, reply) => {
    if (!canLaunch(req, reply)) return
    if (!req.isMultipart()) return reply.code(400).send({ error: 'Send the file as multipart form data.' })
    const file = await req.file({ limits: { fileSize: MAX_VIDEO_BYTES, files: 1 } })
    if (!file) return reply.code(400).send({ error: 'No file uploaded.' })
    try {
      const strip = await stripSetting(req.params.id)
      const u = await saveUpload({ clientId: req.params.id, userId: req.userId!, filename: file.filename, stream: file.file, truncated: () => file.file.truncated, stripMetadata: strip })
      req.auditDetails = `Uploaded ${u.media} ${u.filename} (${Math.round(u.size / 1024 / 1024)}MB) for an ad`
      return reply.code(201).send({ uploadId: u.id, media: u.media, filename: u.filename, size: u.size, metadataRemoved: strip })
    } catch (e) {
      if (e instanceof UploadError) return reply.code(e.status).send({ error: e.message })
      throw e
    }
  })

  app.post<{ Params: Params; Body: DashboardLaunch }>('/clients/:id/ad-uploads/launch', async (req, reply) => {
    if (!canLaunch(req, reply)) return
    let checked
    try {
      checked = await checkLaunch(req.params.id, req.body ?? {})
    } catch (e) {
      return metaProblem(reply, e)
    }
    if (!checked.ok) return reply.code(400).send({ error: 'Fix the fields marked in red.', errors: checked.errors })
    const { batchId } = await launchFromDashboard(checked.req, req.userId!)
    req.auditDetails = `Launched ${checked.req.videos.length} ad(s) to Meta (${checked.req.placement}, ${checked.req.status.toLowerCase()})`
    return reply.code(202).send({ batchId })
  })

  app.get<{ Params: Params & { batchId: string } }>('/clients/:id/ad-uploads/batches/:batchId', async (req, reply) => {
    if (!canLaunch(req, reply)) return
    if (!UUID_RE.test(req.params.batchId)) return reply.code(404).send({ error: 'Not found' })
    const status = await batchStatus(req.params.id, req.params.batchId)
    if (!status) return reply.code(404).send({ error: 'Not found' })
    return status
  })
}
