import { FastifyInstance } from 'fastify'
import { handleTeamEvent, withMentions } from '../lib/aiTeam/handle'
import { IncomingEvent } from '../lib/aiTeam/decide'
import { AGENT_KEYS, agentSigningSecret, isAgentKey, teamConfig } from '../lib/aiTeam/roster'
import { agentUserIds, postAs } from '../lib/aiTeam/slack'
import { listNotes, listTasks, spentTodayUsd } from '../lib/aiTeam/store'
import { cleanReply } from '../lib/aiTeam/text'
import { dailyCapUsd } from '../lib/aiTeam/cost'
import { runTool } from '../lib/aiTeam/tools'
import { verifySlackSignature } from './slackInteractions'
import { handleGoLivePayload, isGoLivePayload } from '../lib/aiTeam/goLive'

// AI team (lib/aiTeam). Each agent's Slack app sends its events to
// /slack/team/<agent>/events, checked with that app's own signing secret.
// Slack wants a 200 within 3 seconds, so the reply runs afterwards.
export async function aiTeamSlackRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body))

  app.post<{ Params: { agent: string } }>('/slack/team/:agent/events', async (req, reply) => {
    const agent = req.params.agent
    if (!isAgentKey(agent)) return reply.code(404).send({ error: 'No such agent' })
    const secret = agentSigningSecret(agent)
    const raw = typeof req.body === 'string' ? req.body : ''
    const ts = String(req.headers['x-slack-request-timestamp'] ?? '')
    const sig = String(req.headers['x-slack-signature'] ?? '')
    if (!secret || !verifySlackSignature(secret, ts, raw, sig)) return reply.code(401).send({ error: 'Bad signature' })
    let p: { type?: string; challenge?: string; event?: IncomingEvent }
    try {
      p = JSON.parse(raw)
    } catch {
      return reply.code(400).send({ error: 'Bad payload' })
    }
    if (p.type === 'url_verification') return reply.send({ challenge: p.challenge })
    const ev = p.event
    if (p.type === 'event_callback' && ev && (ev.type === 'message' || ev.type === 'app_mention')) {
      setImmediate(() => handleTeamEvent(agent, ev).catch((e) => console.error(`[ai-team] ${agent} event failed`, e)))
    }
    return reply.send({ ok: true })
  })

  // Button presses on the agent's cards (go-live Yes / No, lib/aiTeam/goLive.ts).
  // Slack sends them form-encoded (payload=...), checked with the same
  // signing secret. Answer at once; the work runs afterwards.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body))
  app.post<{ Params: { agent: string } }>('/slack/team/:agent/interactions', async (req, reply) => {
    const agent = req.params.agent
    if (!isAgentKey(agent)) return reply.code(404).send({ error: 'No such agent' })
    const secret = agentSigningSecret(agent)
    const raw = typeof req.body === 'string' ? req.body : ''
    const ts = String(req.headers['x-slack-request-timestamp'] ?? '')
    const sig = String(req.headers['x-slack-signature'] ?? '')
    if (!secret || !verifySlackSignature(secret, ts, raw, sig)) return reply.code(401).send({ error: 'Bad signature' })
    let payload: Parameters<typeof handleGoLivePayload>[0]
    try {
      payload = JSON.parse(new URLSearchParams(raw).get('payload') ?? '{}')
    } catch {
      return reply.code(400).send({ error: 'Bad payload' })
    }
    if (isGoLivePayload(payload)) handleGoLivePayload(payload)
    return reply.code(200).send()
  })
}

const MAX_SAY = 12000

// For the scheduled cloud jobs (gcg-agents jobs/team-morning.md), under
// /api/v1/agents with AGENT_API_KEY: see the team's tasks and notes, and post
// as an agent in the team channel. Never a client channel.
export async function aiTeamAgentRoutes(app: FastifyInstance) {
  app.get('/team', async (_req, reply) => {
    const team = teamConfig()
    const out: Record<string, unknown> = {}
    for (const k of AGENT_KEYS) {
      const [tasks, notes] = await Promise.all([listTasks({ assignee: k }), listNotes(k)])
      out[k] = { tasks, notes }
    }
    return reply.send({
      agents: out,
      team_channel: team.channels[0] ?? null,
      spent_today_usd: await spentTodayUsd(),
      daily_cap_usd: dailyCapUsd(),
    })
  })

  // The same tools the agent uses in Slack (read data, notes, tasks), for the scheduled job.
  app.post<{ Body: { agent?: string; tool?: string; input?: Record<string, unknown> } }>('/team/tool', async (req, reply) => {
    const { agent, tool, input } = req.body ?? {}
    if (!isAgentKey(agent)) return reply.code(400).send({ error: `agent must be one of ${AGENT_KEYS.join(', ')}` })
    if (typeof tool !== 'string') return reply.code(400).send({ error: 'tool is required' })
    const team = teamConfig()
    const r = await runTool(agent, tool, input ?? {}, { agent, channel: team.channels[0] ?? '', threadTs: '', askedBy: 'schedule' })
    if (r.isError) return reply.code(400).send({ error: r.content })
    return reply.type('application/json').send(r.content)
  })

  app.post<{ Body: { agent?: string; text?: string; thread_ts?: string; channel?: string } }>('/team/say', async (req, reply) => {
    const { agent, text, thread_ts, channel } = req.body ?? {}
    if (!isAgentKey(agent)) return reply.code(400).send({ error: `agent must be one of ${AGENT_KEYS.join(', ')}` })
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_SAY) return reply.code(400).send({ error: `text is required (max ${MAX_SAY})` })
    if (thread_ts !== undefined && !/^\d+\.\d+$/.test(String(thread_ts))) return reply.code(400).send({ error: 'Bad thread_ts' })
    const team = teamConfig()
    const target = channel ?? team.channels[0]
    if (!target || !team.channels.includes(target)) return reply.code(400).send({ error: 'channel must be on AI_TEAM_CHANNELS' })
    const r = await postAs(agent, target, withMentions(cleanReply(text), await agentUserIds(), team.boss), thread_ts)
    if (!r.ok) return reply.code(502).send({ error: r.error ?? 'Slack refused the post' })
    return reply.send({ ok: true, ts: r.ts, channel: target })
  })
}
