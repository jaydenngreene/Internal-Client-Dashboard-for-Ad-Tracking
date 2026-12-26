import { describe, it, expect, vi, beforeEach } from 'vitest'
import crypto from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import Fastify from 'fastify'

const query = vi.fn()
vi.mock('../../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
vi.mock('../handle', async (orig) => {
  const real = await orig<typeof import('../handle')>()
  return { ...real, handleTeamEvent: vi.fn(async () => undefined) }
})

import { decide, agentRunLength, MAX_AGENT_RUN, IncomingEvent } from '../decide'
import { cleanReply, splitForSlack, threadTranscript, linkAgentMentions } from '../text'
import { callCostUsd, dailyCapUsd } from '../cost'
import { AGENTS, teamConfig, AgentKey } from '../roster'
import { runTool, toolDefsFor, TOOL_NAMES } from '../tools'
import { runTurn, MessagesClient, NO_API_KEY, withRollingCache } from '../runner'
import { systemPrompt, turnPrompt } from '../prompts'
import { slugMap, playbookPart } from '../clientRules'
import { withMentions, handleTeamEvent } from '../handle'
import { aiTeamSlackRoutes, aiTeamAgentRoutes } from '../../../routes/aiTeam'

const MARCUS = 'UMARCUS'
const AVA = 'UAVA'
const JAYDEN = 'UJAYDEN'
const agentIds = new Map<string, AgentKey>([
  [MARCUS, 'marcus'],
  [AVA, 'ava'],
])
const team = { humans: [JAYDEN], channels: ['CTEAM'], boss: JAYDEN, dmThreads: false }
const ev = (e: Partial<IncomingEvent>): IncomingEvent => ({ type: 'message', channel: 'CTEAM', ts: '100.1', user: JAYDEN, text: 'hi', ...e })
const ava = (e: Partial<IncomingEvent>, thread: { ts: string; user: string; text?: string }[] = []) =>
  decide({ self: 'ava', selfUserId: AVA, event: ev(e), agentIds, team, thread })

describe('who answers', () => {
  it('answers a DM from Jayden, never one from an agent', () => {
    expect(ava({ channel: 'D1', channel_type: 'im' }).respond).toBe(true)
    expect(ava({ channel: 'D1', channel_type: 'im', user: MARCUS }).respond).toBe(false)
  })
  it('ignores people not on the team, its own posts, edits and other channels', () => {
    expect(ava({ user: 'USTRANGER', text: `<@${AVA}> do it` }).reason).toBe('sender not on the team')
    expect(ava({ user: AVA, text: `<@${AVA}>` }).reason).toBe('own message')
    expect(ava({ subtype: 'message_changed', text: `<@${AVA}>` }).respond).toBe(false)
    expect(ava({ channel: 'CCLIENT', text: `<@${AVA}>` }).respond).toBe(false)
  })
  it('answers a mention, stays quiet when only another agent is mentioned', () => {
    expect(ava({ text: `<@${AVA}> check NBB` }).respond).toBe(true)
    expect(ava({ text: `<@${MARCUS}> what's up` }).respond).toBe(false)
    expect(ava({ user: MARCUS, text: `<@${AVA}> draft 2 subject lines` }).respond).toBe(true)
    expect(ava({ text: 'morning all' }).respond).toBe(false)
  })
  it('a reply in a thread with no mention goes to the agent that spoke last', () => {
    const mine = [
      { ts: '90.1', user: JAYDEN },
      { ts: '95.1', user: AVA },
    ]
    const marcusLast = [...mine, { ts: '97.1', user: MARCUS }]
    expect(ava({ ts: '100.1', thread_ts: '90.1', text: 'no, do Wed 7 PM' }, mine).respond).toBe(true)
    expect(ava({ ts: '100.1', thread_ts: '90.1', text: 'no, do Wed 7 PM' }, marcusLast).respond).toBe(false)
    expect(ava({ ts: '100.1', thread_ts: '90.1', text: 'no, do Wed 7 PM' }, mine).threadTs).toBe('90.1')
  })
  it('stops two agents from looping without a person', () => {
    const thread = [{ ts: '1.0', user: JAYDEN }]
    for (let i = 0; i < MAX_AGENT_RUN - 1; i++) thread.push({ ts: `${2 + i}.0`, user: i % 2 ? AVA : MARCUS })
    expect(agentRunLength(thread, agentIds, '50.0')).toBe(MAX_AGENT_RUN - 1)
    expect(ava({ ts: '50.0', thread_ts: '1.0', user: MARCUS, text: `<@${AVA}> again` }, thread).reason).toMatch(/loop limit/)
    expect(ava({ ts: '50.0', thread_ts: '1.0', user: JAYDEN, text: `<@${AVA}> again` }, thread).respond).toBe(true)
  })
})

describe('house style', () => {
  it('no em dashes, Slack bold, secrets redacted', () => {
    const out = cleanReply('**Done** — sent to draft. Token xoxb-123-abc and https://hooks.slack.com/services/T/B/x – ok')
    expect(out).not.toMatch(/[—–]/)
    expect(out).toContain('*Done*, sent to draft.')
    expect(out).not.toContain('xoxb-123')
    expect(out).not.toContain('hooks.slack.com')
  })
  it('splits long replies for Slack', () => {
    const parts = splitForSlack(`${'a'.repeat(50)}\n\n${'b'.repeat(50)}`, 60)
    expect(parts).toEqual(['a'.repeat(50), 'b'.repeat(50)])
    expect(splitForSlack('x'.repeat(130), 60).every((p) => p.length <= 60)).toBe(true)
  })
  it('labels Jayden as final say and the agent as itself in the transcript', () => {
    const speakers = new Map([
      [JAYDEN, { name: 'Jayden', kind: 'boss' as const }],
      [AVA, { name: 'Ava', kind: 'self' as const }],
    ])
    const t = threadTranscript(
      [
        { ts: '1', user: JAYDEN, text: `<@${AVA}> 27% off for BlackB4U` },
        { ts: '2', user: AVA, text: 'On it' },
      ],
      speakers,
      new Map([[AVA, 'Ava']])
    )
    expect(t).toContain('[Jayden (Jayden, the owner: final say)]: @Ava 27% off')
    expect(t).toContain('[Ava (you)]: On it')
  })
  it('turns @Name into real mentions', () => {
    expect(linkAgentMentions('@Ava can you, and email ava@x.com', new Map([['ava', AVA]]))).toBe(`<@${AVA}> can you, and email ava@x.com`)
    expect(withMentions('@Jayden OK to schedule? @Marcus', agentIds, JAYDEN)).toBe(`<@${JAYDEN}> OK to schedule? <@${MARCUS}>`)
  })
  it('the prompt says follow the rules, ask Jayden before an exception, drafts only, ET, no dashes', () => {
    const p = systemPrompt('ava')
    expect(p).toMatch(/stop and ask him once/)
    expect(p).toMatch(/Do you want 27% anyway\?/)
    expect(p).toMatch(/Just this time, or from now on\?/)
    expect(p).toMatch(/Drafts only/)
    expect(p).toMatch(/US Eastern \(ET\)/)
    expect(p).not.toMatch(/[—–]/)
    expect(systemPrompt('marcus')).toMatch(/Ava, Email & SMS VA \(reports to you\)/)
    expect(turnPrompt({ todayEt: '2026-12-26', nowEt: 'x', where: 'y', notes: '', tasks: '', transcript: 't' })).toContain('(none yet)')
  })
})

describe('config and cost', () => {
  it('boss defaults to the first human and is always on the list', () => {
    expect(teamConfig({ AI_TEAM_HUMANS: 'U1, U2', AI_TEAM_CHANNELS: 'C1' })).toEqual({ humans: ['U1', 'U2'], channels: ['C1'], boss: 'U1', dmThreads: false })
    expect(teamConfig({ AI_TEAM_HUMANS: 'U2', AI_TEAM_BOSS: 'U1' }).humans).toEqual(['U1', 'U2'])
  })
  it('prices a call', () => {
    expect(callCostUsd('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 100_000 })).toBe(6)
    expect(callCostUsd('claude-opus-5-5', { cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 })).toBe(5.2)
    expect(dailyCapUsd({}, '2026-12-27')).toBe(3.3)
    expect(dailyCapUsd({}, '2026-12-26')).toBe(6)
    expect(dailyCapUsd({ AI_TEAM_DAILY_USD: '10' }, '2026-12-26')).toBe(6)
    expect(dailyCapUsd({ AI_TEAM_DAILY_USD: '2.5' }, '2026-12-27')).toBe(2.5)
  })
})

describe('tools', () => {
  beforeEach(() => query.mockReset())
  it('each agent only gets its own tools, and no tool sends or schedules anything', async () => {
    expect(toolDefsFor('marcus').map((t) => t.name)).not.toContain('klaviyo_flows')
    expect(toolDefsFor('ava').map((t) => t.name)).toContain('klaviyo_flows')
    const r = await runTool('marcus', 'klaviyo_flows', {}, { agent: 'marcus', channel: 'C', threadTs: '1', askedBy: 'x' })
    expect(r.isError).toBe(true)
    for (const n of TOOL_NAMES) expect(n).not.toMatch(/send|schedule|publish|post/)
    for (const a of Object.values(AGENTS)) for (const t of a.tools) expect(TOOL_NAMES).toContain(t)
  })
  it('refuses a made-up client id before touching the database', async () => {
    const r = await runTool('ava', 'store_snapshot', { client_id: 'nbb' }, { agent: 'ava', channel: 'C', threadTs: '1', askedBy: 'x' })
    expect(r.isError).toBe(true)
    expect(query).not.toHaveBeenCalled()
  })
  it('saves a note for the agent, or team-wide', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 7 }] })
    const r = await runTool('ava', 'save_note', { note: 'BlackB4U: 27% off is OK from now on', source: 'Jayden, Dec 26' }, { agent: 'ava', channel: 'C', threadTs: '1', askedBy: 'Jayden' })
    expect(JSON.parse(r.content)).toEqual({ saved: true, id: 7 })
    expect(query.mock.calls[0][1]).toEqual(['ava', null, 'BlackB4U: 27% off is OK from now on', 'Jayden, Dec 26'])
  })
  it('the AI team code only makes Klaviyo drafts: no send, schedule, live, edit, delete, consent or forms; never a client channel', () => {
    const dir = resolve(__dirname, '..')
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))
    const read = (f: string) => readFileSync(resolve(dir, f), 'utf8')
    // Never, in any file, goLive.ts included.
    const never: RegExp[] = [
      /method:\s*['"`]DELETE/i,
      /profile-(subscription|suppression)|subscription-bulk|suppression-bulk|-subscriptions\b|suppress/i,
      /['"`/]forms\b|form-versions|publish_form/i,
      /slack_client|clientUrl|slackUrls/,
      /[—–]/,
    ]
    // Only goLive.ts (Jayden's Yes card, part B) may send, schedule, set live or edit.
    const goLiveOnly: RegExp[] = [/campaign-send-job/i, /send[-_]strategy/i, /status['"]?\s*:\s*['"`](live|manual)['"`]/i, /method:\s*['"`]PATCH/i]
    for (const f of files) {
      const src = read(f)
      for (const re of never) expect(src, `${f} matches ${re}`).not.toMatch(re)
      if (f === 'goLive.ts') continue
      for (const re of goLiveOnly) expect(src, `${f} matches ${re}`).not.toMatch(re)
      // Every Klaviyo write outside goLive.ts goes through klaviyoPost's allowlist.
      if (f !== 'klaviyoDrafts.ts' && /klaviyo/i.test(src)) expect(src, `${f} writes to Klaviyo outside klaviyoPost`).not.toMatch(/method:\s*['"`](POST|PUT)/i)
    }
    // The two write paths in klaviyoDrafts.ts are POSTs behind isDraftPath: JSON creates, and the image file upload.
    const drafts = read('klaviyoDrafts.ts')
    expect(drafts.match(/method:\s*'POST'/g)).toHaveLength(2)
    expect(drafts).toMatch(/if \(!isDraftPath\(path\)\) throw/)
    expect(drafts).toMatch(/if \(!isDraftPath\('image-upload'\)\) throw/)
    expect(drafts).toMatch(/fetch\(`\$\{BASE\}image-upload`/)
  })
})

describe('runner', () => {
  it('loops through tool calls, then returns the reply and what it cost', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: 1, name: 'Nothing But Buckets', niche: 'ecommerce', klaviyo: true }] })
    const calls: unknown[] = []
    const fake: MessagesClient = {
      beta: {
        messages: {
          create: vi.fn(async (p) => {
            calls.push(p)
            if (calls.length === 1)
              return {
                model: 'claude-opus-5-5',
                stop_reason: 'tool_use',
                usage: { input_tokens: 1000, output_tokens: 100 },
                content: [{ type: 'tool_use', id: 't1', name: 'list_clients', input: {} }],
              } as never
            return { model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 2000, output_tokens: 50 }, content: [{ type: 'text', text: 'NBB is connected.' }] } as never
          }),
        },
      },
    }
    const r = await runTurn('ava', 'which clients have Klaviyo?', { agent: 'ava', channel: 'C', threadTs: '1', askedBy: 'Jayden' }, fake)
    expect(r.text).toBe('NBB is connected.')
    expect(r.toolCalls).toEqual(['list_clients'])
    expect(r.costUsd).toBeCloseTo(0.015, 4)
    const first = calls[0] as { model: string; fallbacks: unknown; betas: string[] }
    expect(first.model).toBe('claude-opus-5-5')
    expect(first.fallbacks).toEqual([{ model: 'claude-opus-4-8' }])
    const second = calls[1] as { messages: Array<{ role: string; content: Array<{ type: string; content?: string }> }> }
    expect(second.messages[2].content[0].type).toBe('tool_result')
    expect(second.messages[2].content[0].content).toContain('Nothing But Buckets')
  })
  it('a safety decline hands it to Jayden', async () => {
    const fake: MessagesClient = {
      beta: { messages: { create: vi.fn(async () => ({ model: 'claude-opus-5-5', stop_reason: 'refusal', usage: {}, content: [] }) as never) } },
    }
    const r = await runTurn('ava', 'x', { agent: 'ava', channel: 'C', threadTs: '1', askedBy: 'Jayden' }, fake)
    expect(r.text).toMatch(/@Jayden/)
  })
})

describe('client rules', () => {
  it('maps Kado ids to repo folders from client.json', () => {
    const m = slugMap([
      { slug: 'nothing-but-buckets', json: { kado_client_id: 'abc' } },
      { slug: 'oko', json: null },
    ])
    expect([...m]).toEqual([['abc', 'nothing-but-buckets']])
  })
})

const SECRET = 'ava-secret'
function signed(body: string, secret = SECRET) {
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`
  return { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }
}

describe('routes', () => {
  it('checks each agent app with its own signing secret, then hands the event off', async () => {
    process.env.AI_TEAM_AVA_SIGNING_SECRET = SECRET
    const app = Fastify()
    app.register(aiTeamSlackRoutes)
    const url = JSON.stringify({ type: 'url_verification', challenge: 'c1' })
    expect((await app.inject({ method: 'POST', url: '/slack/team/ava/events', payload: url, headers: signed(url) })).json()).toEqual({ challenge: 'c1' })
    expect((await app.inject({ method: 'POST', url: '/slack/team/marcus/events', payload: url, headers: signed(url) })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/slack/team/bob/events', payload: url, headers: signed(url) })).statusCode).toBe(404)
    const msg = JSON.stringify({ type: 'event_callback', event: { type: 'message', channel: 'CTEAM', ts: '1.1', user: JAYDEN, text: 'hi' } })
    expect((await app.inject({ method: 'POST', url: '/slack/team/ava/events', payload: msg, headers: signed(msg) })).statusCode).toBe(200)
    await new Promise((r) => setImmediate(r))
    expect(handleTeamEvent).toHaveBeenCalledWith('ava', expect.objectContaining({ ts: '1.1' }))
  })
  it('/team/say only posts in the team channel', async () => {
    process.env.AI_TEAM_CHANNELS = 'CTEAM'
    const app = Fastify()
    app.register(aiTeamAgentRoutes)
    const r = await app.inject({ method: 'POST', url: '/team/say', payload: { agent: 'ava', text: 'hi', channel: 'CCLIENT' } })
    expect(r.statusCode).toBe(400)
    const bad = await app.inject({ method: 'POST', url: '/team/say', payload: { agent: 'bob', text: 'hi' } })
    expect(bad.statusCode).toBe(400)
    const notHers = await app.inject({ method: 'POST', url: '/team/tool', payload: { agent: 'marcus', tool: 'klaviyo_flows', input: {} } })
    expect(notHers.statusCode).toBe(400)
  })
})

describe('playbook', () => {
  const text = '# Book\n\nIntro line.\n\n## 1. Rules\n\nRule one.\n\n## 2. The job\n\nStep one.\n'
  it('gives the contents with no section', () => {
    const out = playbookPart(text)
    expect(out).toContain('Intro line.')
    expect(out).toContain('1. Rules')
    expect(out).toContain('2. The job')
    expect(out).not.toContain('Rule one.')
  })
  it('gives one section by number', () => {
    expect(playbookPart(text, 2)).toBe('## 2. The job\n\nStep one.')
    expect(playbookPart(text, 1)).not.toContain('Step one.')
    expect(playbookPart(text, 9)).toContain('No section 9')
  })
  it('lists parts in the contents and gives one part by name', () => {
    const t = '# B\n\n## 1. Rules\n\nR.\n\n## 12. Flows\n\nTop.\n\n### Overview\n\nO.\n\n### How to decide the flow design\n\nDecide.\n\n### Rebuilding all of a client\'s flows\n\nRebuild.\n'
    expect(playbookPart(t)).toContain('   - How to decide the flow design')
    expect(playbookPart(t, 12, 'how to decide')).toBe('### How to decide the flow design\n\nDecide.')
    expect(playbookPart(t, 12, 'rebuilding')).toBe("### Rebuilding all of a client's flows\n\nRebuild.")
    expect(playbookPart(t, 12, 'flow design')).toContain('Decide.')
    expect(playbookPart(t, 12, 'nope')).toContain('No part "nope"')
    expect(playbookPart(t, 12)).toContain('Rebuild.')
  })
  it('the real klaviyo playbook has 16 sections and no dashes', async () => {
    const fs = await import('node:fs')
    const path = 'C:/Users/socia/Projects/gcg-agents/playbooks/klaviyo.md'
    if (!fs.existsSync(path)) return
    const real = fs.readFileSync(path, 'utf8')
    expect(playbookPart(real)).toContain('16. Client card')
    expect(real).not.toMatch(/[\u2014\u2013]/)
  })
})

describe('review chain and missing key', () => {
  it('a missing API key gives a plain message, not an SDK error', async () => {
    const old = process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_API_KEY
    await expect(runTurn('ava', 'x', { agent: 'ava', channel: 'C', threadTs: '1', askedBy: 'Jayden' })).rejects.toThrow(NO_API_KEY)
    if (old !== undefined) process.env.ANTHROPIC_API_KEY = old
  })
  it('Ava sends drafts to Marcus, and Marcus reports to Jayden', async () => {
    const { AGENTS } = await import('../roster')
    expect(AGENTS.ava.job.join(' ')).toContain('tag @Marcus')
    expect(AGENTS.marcus.job.join(' ')).toContain('What Marcus checks')
    expect(AGENTS.marcus.tools).toContain('get_playbook')
  })
})

describe('DM replies', () => {
  it('answers a DM right in the chat by default, for both agents', () => {
    expect(ava({ channel: 'D1', channel_type: 'im' }).postTs).toBeUndefined()
    const m = decide({ self: 'marcus', selfUserId: MARCUS, event: ev({ channel: 'D2', channel_type: 'im' }), agentIds, team, thread: [] })
    expect(m.respond).toBe(true)
    expect(m.postTs).toBeUndefined()
  })
  it('stays in a thread if Jayden replied in one, and threads everything with AI_TEAM_DM_THREADS=on', () => {
    expect(ava({ channel: 'D1', channel_type: 'im', thread_ts: '90.1' }).postTs).toBe('90.1')
    const threaded = decide({ self: 'ava', selfUserId: AVA, event: ev({ channel: 'D1', channel_type: 'im' }), agentIds, team: { ...team, dmThreads: true }, thread: [] })
    expect(threaded.postTs).toBe('100.1')
    expect(teamConfig({ AI_TEAM_DM_THREADS: 'on' }).dmThreads).toBe(true)
  })
  it('channel replies still go in threads', () => {
    expect(ava({ text: `<@${AVA}> hi` }).postTs).toBe('100.1')
  })
})

describe('rolling prompt cache', () => {
  it('puts one breakpoint on the last block only, without changing the original', () => {
    const msgs = [
      { role: 'user' as const, content: 'hi' },
      { role: 'assistant' as const, content: [{ type: 'tool_use' as const, id: 't1', name: 'x', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 't1', content: 'a' }, { type: 'tool_result' as const, tool_use_id: 't2', content: 'b' }] },
    ]
    const out = withRollingCache(msgs)
    expect(JSON.stringify(out).match(/cache_control/g)).toHaveLength(1)
    expect((out[2].content as Array<{ cache_control?: unknown }>)[1].cache_control).toEqual({ type: 'ephemeral' })
    expect(JSON.stringify(msgs)).not.toContain('cache_control')
  })
  it('turns a plain first prompt into a cached text block', () => {
    expect(withRollingCache([{ role: 'user', content: 'hello' }])[0].content).toEqual([{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }])
  })
})
