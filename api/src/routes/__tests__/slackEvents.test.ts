import { describe, it, expect, vi } from 'vitest'
import crypto from 'node:crypto'
import Fastify from 'fastify'

vi.mock('../../lib/slackJoin', () => ({ onMemberJoined: vi.fn(async () => 'skipped') }))
import { slackEventRoutes } from '../slackEvents'

const SECRET = 'test-secret'
function signed(body: string) {
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = `v0=${crypto.createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex')}`
  return { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }
}

describe('/slack/events', () => {
  it('answers the URL check, rejects bad signatures, leaves other JSON routes alone', async () => {
    process.env.KADO_SLACK_SIGNING_SECRET = SECRET
    const app = Fastify()
    app.register(slackEventRoutes)
    app.post('/other', async (req) => ({ got: (req.body as { a: number }).a }))
    const body = JSON.stringify({ type: 'url_verification', challenge: 'abc' })
    const ok = await app.inject({ method: 'POST', url: '/slack/events', payload: body, headers: signed(body) })
    expect(ok.json()).toEqual({ challenge: 'abc' })
    const bad = await app.inject({ method: 'POST', url: '/slack/events', payload: body, headers: { ...signed(body), 'x-slack-signature': 'v0=nope' } })
    expect(bad.statusCode).toBe(401)
    const other = await app.inject({ method: 'POST', url: '/other', payload: { a: 1 } })
    expect(other.json()).toEqual({ got: 1 })
  })
})
