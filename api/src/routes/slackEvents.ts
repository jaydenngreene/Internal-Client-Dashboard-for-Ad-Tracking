import { FastifyInstance } from 'fastify'
import { verifySlackSignature } from './slackInteractions'
import { onMemberJoined } from '../lib/slackJoin'
import { onAppMention } from '../lib/videoAds/flow'
import { onVariationAsk, SlackFile } from '../lib/creativeTesting/variationAsk'

// Slack Events API (2026-12-11): member_joined_channel, for the client welcome
// in #client- channels (lib/slackJoin.ts), and app_mention ("@Kado new ad"
// opens the video ad form, lib/videoAds). Verified by the Kado app's signing
// secret. Slack wants a 200 within 3 seconds, so the work runs afterwards.
export async function slackEventRoutes(app: FastifyInstance) {
  // Raw body for the signature (this plugin only).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body))

  app.post('/slack/events', async (req, reply) => {
    const secret = process.env.KADO_SLACK_SIGNING_SECRET
    const raw = typeof req.body === 'string' ? req.body : ''
    const ts = String(req.headers['x-slack-request-timestamp'] ?? '')
    const sig = String(req.headers['x-slack-signature'] ?? '')
    if (!secret || !verifySlackSignature(secret, ts, raw, sig)) return reply.code(401).send({ error: 'Bad signature' })
    let p: { type?: string; challenge?: string; event?: { type?: string; user?: string; channel?: string; text?: string; bot_id?: string; ts?: string; thread_ts?: string; files?: SlackFile[] } }
    try {
      p = JSON.parse(raw)
    } catch {
      return reply.code(400).send({ error: 'Bad payload' })
    }
    if (p.type === 'url_verification') return reply.send({ challenge: p.challenge })
    if (p.type === 'event_callback' && p.event?.type === 'member_joined_channel') {
      const ev = p.event
      setImmediate(() => onMemberJoined(ev).catch((e) => console.error('[slack-events] join welcome failed', e)))
    }
    // "@Kado make 2 variations" with an ad's image or name: lib/creativeTesting/variationAsk.
    // "@Kado new ad": reply with a button that opens the video ad form (lib/videoAds).
    if (p.type === 'event_callback' && p.event?.type === 'app_mention') {
      const ev = p.event
      setImmediate(async () => {
        try {
          if ((await onVariationAsk(ev)) === 'ignored') await onAppMention(ev)
        } catch (e) {
          console.error('[slack-events] mention failed', e)
        }
      })
    }
    return reply.send({ ok: true })
  })
}
