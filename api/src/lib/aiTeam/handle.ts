import { etToday } from '../metrics/etDate'
import { dailyCapUsd } from './cost'
import { decide, IncomingEvent } from './decide'
import { AGENTS, AgentKey, teamConfig } from './roster'
import { NO_API_KEY, runTurn, teamModel } from './runner'
import { agentUserIds, postAs, react, recentMessages, SlackMessage, threadMessages, userName } from './slack'
import { claimMessage, listNotes, listTasks, logTurn, spentTodayUsd } from './store'
import { cleanReply, linkAgentMentions, Speaker, splitForSlack, threadTranscript } from './text'
import { turnPrompt } from './prompts'

// One Slack message reaches one agent's app: decide, then answer in the thread.

/** "@Ava", "@Marcus" and "@Jayden" in a post become real Slack mentions. */
export function withMentions(text: string, idToAgent: Map<string, AgentKey>, boss: string | null): string {
  const byKey = new Map([...idToAgent.entries()].map(([id, k]) => [k, id] as const))
  const out = linkAgentMentions(text, byKey)
  return boss ? out.replace(/(^|[^<\w])@Jayden\b/g, `$1<@${boss}>`) : out
}

function nowEt(): string {
  return new Date().toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export async function handleTeamEvent(agent: AgentKey, event: IncomingEvent): Promise<void> {
  const team = teamConfig()
  const idToAgent = await agentUserIds()
  const selfUserId = [...idToAgent.entries()].find(([, k]) => k === agent)?.[0]
  if (!selfUserId) return

  const thread: SlackMessage[] = event.thread_ts ? await threadMessages(agent, event.channel, event.thread_ts) : []
  const d = decide({ self: agent, selfUserId, event, agentIds: idToAgent, team, thread })
  if (!d.respond) return
  if (!(await claimMessage(agent, event.channel, event.ts))) return

  const cap = dailyCapUsd()
  if ((await spentTodayUsd()) >= cap) {
    if (d.senderKind === 'human') {
      await postAs(agent, event.channel, `I've hit today's AI budget ($${cap}). I'll pick this up tomorrow, or raise AI_TEAM_DAILY_USD in Railway.`, d.postTs)
    }
    return
  }
  await react(agent, event.channel, event.ts, 'eyes')

  // Who's who, for the transcript.
  const speakers = new Map<string, Speaker>()
  const names = new Map<string, string>()
  for (const [id, key] of idToAgent) {
    speakers.set(id, { name: AGENTS[key].name, kind: key === agent ? 'self' : 'agent' })
    names.set(id, AGENTS[key].name)
  }
  // A DM answered right in the chat has no thread, so the recent chat is the context.
  const history = !thread.length && d.postTs === undefined ? await recentMessages(agent, event.channel) : []
  const messages = thread.length ? thread : history.length ? history : [{ ts: event.ts, user: event.user, text: event.text }]
  for (const m of messages) {
    if (!m.user || speakers.has(m.user)) continue
    const n = await userName(agent, m.user)
    speakers.set(m.user, { name: n, kind: m.user === team.boss ? 'boss' : team.humans.includes(m.user) ? 'human' : 'other' })
    names.set(m.user, n)
  }

  const [notes, tasks] = await Promise.all([listNotes(agent), listTasks({ assignee: agent })])
  const sender = (event.user && speakers.get(event.user)?.name) || 'someone'
  const prompt = turnPrompt({
    todayEt: etToday(),
    nowEt: nowEt(),
    where: event.channel_type === 'im' ? `a DM with ${sender}` : `a thread in the team channel`,
    notes: notes.map((n) => `- [note ${n.id}]${n.client_name ? ` (${n.client_name})` : ''} ${n.note}${n.source ? ` (${n.source})` : ''}`).join('\n'),
    tasks: tasks.map((t) => `- [task ${t.id}] ${t.status}: ${t.title}${t.client_name ? ` (${t.client_name})` : ''}${t.due_date ? `, due ${t.due_date}` : ''}`).join('\n'),
    transcript: threadTranscript(messages, speakers, names),
  })

  const ctx = { agent, channel: event.channel, threadTs: d.threadTs, askedBy: sender }
  try {
    const r = await runTurn(agent, prompt, ctx)
    const reply = withMentions(cleanReply(r.text || "I didn't get to an answer on that one. Can you say it another way?"), idToAgent, team.boss)
    for (const part of splitForSlack(reply)) await postAs(agent, event.channel, part, d.postTs)
    await logTurn({
      agent,
      channel: event.channel,
      threadTs: d.threadTs,
      triggerTs: event.ts,
      model: r.model,
      inputTokens: r.usage.input,
      outputTokens: r.usage.output,
      cacheReadTokens: r.usage.cacheRead,
      cacheWriteTokens: r.usage.cacheWrite,
      costUsd: r.costUsd,
      toolCalls: r.toolCalls,
      error: null,
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error(`[ai-team] ${agent} turn failed`, msg)
    await logTurn({
      agent,
      channel: event.channel,
      threadTs: d.threadTs,
      triggerTs: event.ts,
      model: teamModel(),
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      toolCalls: [],
      error: msg.slice(0, 500),
    }).catch(() => undefined)
    const text = msg === NO_API_KEY ? NO_API_KEY : `Something broke on my end, so I couldn't finish this (${msg.slice(0, 200)}).`
    await postAs(agent, event.channel, cleanReply(text), d.postTs)
  }
}
