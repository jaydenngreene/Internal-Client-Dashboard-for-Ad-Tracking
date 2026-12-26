import { AGENT_KEYS, AgentKey, agentToken } from './roster'

// Slack Web API calls made as one agent (its own bot token).

export interface SlackMessage {
  ts: string
  thread_ts?: string
  user?: string
  bot_id?: string
  text?: string
  subtype?: string
}

async function call<T>(token: string, method: string, body: Record<string, unknown>, get = false): Promise<T & { ok: boolean; error?: string }> {
  const url = `https://slack.com/api/${method}`
  const res = get
    ? await fetch(`${url}?${new URLSearchParams(Object.entries(body).map(([k, v]): [string, string] => [k, String(v)]))}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    : await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      })
  return (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as T & { ok: boolean; error?: string }
}

const botUserIds = new Map<AgentKey, string>()

/** The agent's own Slack user id (auth.test), cached. Null if its token isn't set or is bad. */
export async function agentUserId(key: AgentKey): Promise<string | null> {
  const cached = botUserIds.get(key)
  if (cached) return cached
  const token = agentToken(key)
  if (!token) return null
  const r = await call<{ user_id?: string }>(token, 'auth.test', {})
  if (!r.ok || !r.user_id) return null
  botUserIds.set(key, r.user_id)
  return r.user_id
}

/** Slack user id -> agent key, for every agent whose token is set. */
export async function agentUserIds(): Promise<Map<string, AgentKey>> {
  const out = new Map<string, AgentKey>()
  for (const k of AGENT_KEYS) {
    const id = await agentUserId(k)
    if (id) out.set(id, k)
  }
  return out
}

export function resetAgentUserIdCache(): void {
  botUserIds.clear()
}

/** The whole thread (oldest first), or just the one message if it isn't in a thread. */
export async function threadMessages(key: AgentKey, channel: string, threadTs: string): Promise<SlackMessage[]> {
  const token = agentToken(key)
  if (!token) return []
  const r = await call<{ messages?: SlackMessage[] }>(token, 'conversations.replies', { channel, ts: threadTs, limit: 100 }, true)
  return r.ok ? (r.messages ?? []) : []
}

/** Recent top-level messages in a channel or DM, oldest first (for DMs without threads). */
export async function recentMessages(key: AgentKey, channel: string, limit = 20): Promise<SlackMessage[]> {
  const token = agentToken(key)
  if (!token) return []
  const r = await call<{ messages?: Array<SlackMessage & { thread_ts?: string }> }>(token, 'conversations.history', { channel, limit }, true)
  return r.ok ? (r.messages ?? []).filter((m) => !m.thread_ts || m.thread_ts === m.ts).reverse() : []
}

/** One message by its ts: top level first, then as a thread reply. Null if Slack can't find it. */
export async function messageAt(key: AgentKey, channel: string, ts: string): Promise<SlackMessage | null> {
  const token = agentToken(key)
  if (!token) return null
  const h = await call<{ messages?: SlackMessage[] }>(token, 'conversations.history', { channel, latest: ts, oldest: ts, inclusive: true, limit: 1 }, true)
  const top = h.ok ? (h.messages ?? []).find((m) => m.ts === ts) : undefined
  if (top) return top
  const r = await call<{ messages?: SlackMessage[] }>(token, 'conversations.replies', { channel, ts, latest: ts, oldest: ts, inclusive: true, limit: 1 }, true)
  return r.ok ? ((r.messages ?? []).find((m) => m.ts === ts) ?? null) : null
}

export async function postAs(
  key: AgentKey,
  channel: string,
  text: string,
  threadTs?: string
): Promise<{ ok: boolean; ts?: string; error?: string }> {
  const token = agentToken(key)
  if (!token) return { ok: false, error: `AI_TEAM_${key.toUpperCase()}_BOT_TOKEN not set` }
  const r = await call<{ ts?: string }>(token, 'chat.postMessage', {
    channel,
    text,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    unfurl_links: false,
    unfurl_media: false,
  })
  return r.ok ? { ok: true, ts: r.ts } : { ok: false, error: r.error }
}

export async function react(key: AgentKey, channel: string, ts: string, name: string): Promise<void> {
  const token = agentToken(key)
  if (!token) return
  await call(token, 'reactions.add', { channel, timestamp: ts, name }).catch(() => undefined)
}

const names = new Map<string, string>()

/** A person's display name, cached. Falls back to the id. */
export async function userName(key: AgentKey, userId: string): Promise<string> {
  const cached = names.get(userId)
  if (cached) return cached
  const token = agentToken(key)
  if (!token) return userId
  const r = await call<{ user?: { real_name?: string; profile?: { display_name?: string; real_name?: string } } }>(
    token,
    'users.info',
    { user: userId },
    true
  )
  const n = (r.ok && (r.user?.profile?.display_name || r.user?.profile?.real_name || r.user?.real_name)) || userId
  names.set(userId, n)
  return n
}

async function callForm<T>(token: string, method: string, body: Record<string, string>): Promise<T & { ok: boolean; error?: string }> {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Bearer ${token}` },
    body: new URLSearchParams(body).toString(),
  })
  return (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as T & { ok: boolean; error?: string }
}

/**
 * Upload one file into a channel or thread as the agent (needs the files:write
 * bot scope): files.getUploadURLExternal, send the bytes, files.completeUploadExternal.
 */
export async function uploadAs(
  key: AgentKey,
  channel: string,
  file: { filename: string; bytes: Buffer; title?: string },
  opts: { threadTs?: string; comment?: string } = {}
): Promise<{ ok: boolean; fileId?: string; error?: string }> {
  const token = agentToken(key)
  if (!token) return { ok: false, error: `AI_TEAM_${key.toUpperCase()}_BOT_TOKEN not set` }
  const start = await callForm<{ upload_url?: string; file_id?: string }>(token, 'files.getUploadURLExternal', {
    filename: file.filename,
    length: String(file.bytes.length),
  })
  if (!start.ok || !start.upload_url || !start.file_id) return { ok: false, error: start.error ?? 'no upload url' }
  const put = await fetch(start.upload_url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file.bytes })
  if (!put.ok) return { ok: false, error: `upload HTTP ${put.status}` }
  const done = await callForm(token, 'files.completeUploadExternal', {
    files: JSON.stringify([{ id: start.file_id, title: file.title ?? file.filename }]),
    channel_id: channel,
    ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}),
    ...(opts.comment ? { initial_comment: opts.comment } : {}),
  })
  return done.ok ? { ok: true, fileId: start.file_id } : { ok: false, error: done.error }
}
