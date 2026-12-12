import { FastifyInstance } from 'fastify'
import { verifySlackSignature } from './slackInteractions'
import { clientForChannel } from '../lib/videoAds/gate'
import { openVideoAdForm } from '../lib/videoAds/flow'

// Slack slash commands (2026-12-11). /kado-ad opens the video ad form
// (lib/videoAds). Set as the command's Request URL in the Kado Slack app;
// form-encoded and verified with the app's signing secret. Slack wants an
// answer within 3 seconds, so the form opens in the background. Refusals for
// the wrong channel come straight back, only to the person who typed it.

export async function slackCommandRoutes(app: FastifyInstance) {
  // Raw body for the signature (this plugin only).
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body))

  app.post('/slack/commands', async (req, reply) => {
    const secret = process.env.KADO_SLACK_SIGNING_SECRET
    const raw = typeof req.body === 'string' ? req.body : ''
    const ts = String(req.headers['x-slack-request-timestamp'] ?? '')
    const sig = String(req.headers['x-slack-signature'] ?? '')
    if (!secret || !verifySlackSignature(secret, ts, raw, sig)) return reply.code(401).send({ error: 'Bad signature' })

    const p = new URLSearchParams(raw)
    const command = p.get('command') ?? ''
    if (command !== '/kado-ad') return reply.send({ response_type: 'ephemeral', text: `Kado doesn't know ${command || 'that command'}.` })

    const channelId = p.get('channel_id') ?? ''
    const channelName = p.get('channel_name') ?? ''
    const ch = await clientForChannel(channelId, channelName).catch(() => ({ ok: false as const, message: 'Kado hit an error. Try again in a minute.' }))
    if (!ch.ok) return reply.send({ response_type: 'ephemeral', text: ch.message })

    const args = { triggerId: p.get('trigger_id') ?? '', channelId, channelName, slackUserId: p.get('user_id') ?? '' }
    setImmediate(() => openVideoAdForm(args).catch((err) => console.error('[video-ad] open failed', err)))
    return reply.code(200).send()
  })
}
