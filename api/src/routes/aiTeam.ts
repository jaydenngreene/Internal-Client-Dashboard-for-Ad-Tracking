import { FastifyInstance } from 'fastify'
import { handleTeamEvent, withMentions } from '../lib/aiTeam/handle'
import { IncomingEvent } from '../lib/aiTeam/decide'
import { AGENT_KEYS, agentSigningSecret, isAgentKey, teamConfig } from '../lib/aiTeam/roster'
import { AgentKey } from '../lib/aiTeam/roster'
import { agentUserIds, postAs, uploadAs } from '../lib/aiTeam/slack'
import { agentHasTalkedIn, listNotes, listTasks, spentTodayUsd } from '../lib/aiTeam/store'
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
// as an agent in the team channel (or a DM the agent already answers in), and
// upload a preview picture into a thread. Never a client channel.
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
  app.post<{ Body: { agent?: string; tool?: string; input?: Record<string, unknown> } }>('/team/tool', { bodyLimit: UPLOAD_BODY_LIMIT }, async (req, reply) => {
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
    if (thread_ts !== undefined && !TS_RE.test(String(thread_ts))) return reply.code(400).send({ error: 'Bad thread_ts' })
    const team = teamConfig()
    const target = channel ?? team.channels[0]
    if (!target || !(await mayPostIn(agent, target, team.channels))) return reply.code(400).send({ error: CHANNEL_RULE })
    const r = await postAs(agent, target, withMentions(cleanReply(text), await agentUserIds(), team.boss), thread_ts)
    if (!r.ok) return reply.code(502).send({ error: r.error ?? 'Slack refused the post' })
    return reply.send({ ok: true, ts: r.ts, channel: target })
  })

  // A cloud job (gcg-agents jobs/ava-build.md, jobs/marcus-review.md) posts a
  // preview picture into the job's thread as the agent. PNG or JPG, 8 MB at most.
  app.post<{ Body: UploadBody }>('/team/upload', { bodyLimit: UPLOAD_BODY_LIMIT }, async (req, reply) => {
    const v = validateUpload(req.body)
    if (!v.ok) return reply.code(400).send({ error: v.error })
    const team = teamConfig()
    if (!(await mayPostIn(v.agent, v.channel, team.channels))) return reply.code(400).send({ error: CHANNEL_RULE })
    const comment = v.comment ? withMentions(cleanReply(v.comment), await agentUserIds(), team.boss) : undefined
    const r = await uploadAs(v.agent, v.channel, { filename: v.filename, bytes: v.bytes }, { threadTs: v.threadTs, comment })
    if (!r.ok) return reply.code(502).send({ error: r.error ?? 'Slack refused the upload' })
    return reply.send({ ok: true, file_id: r.fileId, channel: v.channel })
  })
}

const TS_RE = /^\d+\.\d+$/
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024
const UPLOAD_BODY_LIMIT = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 64 * 1024
const MAX_COMMENT = 4000
const CHANNEL_RULE = 'channel must be on AI_TEAM_CHANNELS, or a DM this agent has already answered in'

/**
 * Where a job may post as an agent: a team channel (AI_TEAM_CHANNELS), or a
 * DM (id starts with D) where this same agent has already answered a person
 * (a row in ai_team_turns). The agent only answers people on AI_TEAM_HUMANS,
 * so that DM was opened by someone on the team. Never a client channel.
 */
export async function mayPostIn(agent: AgentKey, channel: string, teamChannels: string[]): Promise<boolean> {
  if (teamChannels.includes(channel)) return true
  if (!/^D[A-Z0-9]{6,}$/.test(channel)) return false
  return agentHasTalkedIn(agent, channel)
}

interface UploadBody {
  agent?: string
  channel?: string
  thread_ts?: string
  filename?: string
  image_base64?: string
  comment?: string
}

type Upload = { ok: true; agent: AgentKey; channel: string; threadTs?: string; filename: string; bytes: Buffer; comment?: string } | { ok: false; error: string }

/** Pure: check an upload before anything touches Slack. */
export function validateUpload(b: UploadBody | undefined): Upload {
  if (!b || !isAgentKey(b.agent)) return { ok: false, error: `agent must be one of ${AGENT_KEYS.join(', ')}` }
  if (typeof b.channel !== 'string' || !/^[CDG][A-Z0-9]{6,}$/.test(b.channel)) return { ok: false, error: 'channel is required (a Slack channel id)' }
  if (b.thread_ts !== undefined && !TS_RE.test(String(b.thread_ts))) return { ok: false, error: 'Bad thread_ts' }
  if (typeof b.filename !== 'string' || !/^[\w.-]{1,100}\.(png|jpe?g)$/i.test(b.filename)) return { ok: false, error: 'filename must be a plain name ending in .png, .jpg or .jpeg' }
  if (b.comment !== undefined && (typeof b.comment !== 'string' || b.comment.length > MAX_COMMENT)) return { ok: false, error: `comment must be text (max ${MAX_COMMENT})` }
  if (typeof b.image_base64 !== 'string' || !b.image_base64) return { ok: false, error: 'image_base64 is required' }
  const b64 = b.image_base64.replace(/^data:image\/[a-z]+;base64,/i, '').replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { ok: false, error: 'image_base64 is not base64' }
  if (Math.floor((b64.length * 3) / 4) > MAX_UPLOAD_BYTES + 3) return { ok: false, error: 'Image is over 8 MB. Export it smaller.' }
  const bytes = Buffer.from(b64, 'base64')
  if (bytes.length > MAX_UPLOAD_BYTES) return { ok: false, error: 'Image is over 8 MB. Export it smaller.' }
  const png = bytes.length > 8 && bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const jpg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  if (!png && !jpg) return { ok: false, error: 'Only PNG or JPG images' }
  const ext = b.filename.toLowerCase().endsWith('.png') ? 'png' : 'jpg'
  if ((ext === 'png') !== png) return { ok: false, error: 'filename extension does not match the image type' }
  return { ok: true, agent: b.agent, channel: b.channel, threadTs: b.thread_ts, filename: b.filename, bytes, comment: b.comment?.trim() || undefined }
}
