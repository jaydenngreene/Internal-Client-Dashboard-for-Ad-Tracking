import { db } from '../db'

// Client Slack channels, built by Kado (2026-12-11). Every client gets:
//   gcg-<brand>     private, GCG team only: briefs, alerts, approvals
//   client-<brand>  private, shared with the client (added as a guest by hand;
//                   Slack has no API for guest invites on Pro)
// New clients get them when they're added to Kado; existing clients through
// the backfill. If a channel with that name already exists (the GCG Ops bot
// on the website makes the same two at "Contract Signed"), Kado reuses it
// instead of making a "-2" copy; Kado must be in it (/invite @Kado) to see a
// private channel someone else made. Kado posts by channel id with its bot
// (Slack apps can't create webhooks), see slackPost.ts.
//
// Kado app scopes needed: channels:read, groups:read, channels:manage,
// groups:write, channels:join, chat:write, pins:write, users:read,
// users:read.email.

export const SLACK_CHANNEL_PREFIX = 'slack-channel:'

export class SlackError extends Error {
  constructor(public method: string, public slackError: string) {
    super(`Slack ${method} failed: ${slackError}`)
  }
}

export async function slackCall(method: string, params: Record<string, unknown>, form = false): Promise<Record<string, any>> {
  const token = process.env.KADO_SLACK_BOT_TOKEN
  if (!token) throw new SlackError(method, 'KADO_SLACK_BOT_TOKEN not set')
  const res = form
    ? await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params as Record<string, string>)}`, { headers: { Authorization: `Bearer ${token}` } })
    : await fetch(`https://slack.com/api/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
        body: JSON.stringify(params),
      })
  const json = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!json.ok) throw new SlackError(method, json.error ?? `HTTP ${res.status}`)
  return json
}

/** "Nothing But Buckets" -> "nothing-but-buckets" (Slack: lowercase, max 80, no spaces/periods). */
export function brandSlug(name: string): string {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'client'
}

interface Channel { id: string; name: string; is_private: boolean; is_member: boolean }

export async function allChannels(): Promise<Channel[]> {
  const out: Channel[] = []
  let cursor = ''
  for (let i = 0; i < 20; i++) {
    const r = await slackCall('conversations.list', { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '1000', ...(cursor ? { cursor } : {}) }, true)
    out.push(...(r.channels as Channel[]))
    cursor = (r.response_metadata?.next_cursor ?? '').trim()
    if (!cursor) break
  }
  return out
}

export type EnsureResult =
  | { status: 'created' | 'found'; id: string; name: string }
  | { status: 'webhook'; name: string } // already posting there through a webhook: left alone
  | { status: 'needs_invite'; name: string } // exists (private, made by someone else) and Kado isn't in it

/** Find a channel by exact name, or create it. Never makes "-2" copies. */
export async function ensureChannel(name: string, isPrivate: boolean, known?: Channel[]): Promise<EnsureResult> {
  const list = known ?? (await allChannels())
  // Exact name first, then the same letters ignoring hyphens ("dwappeal" = "dw-appeal").
  const norm = (n: string) => n.replace(/[^a-z0-9]/g, '')
  const hit = list.find((c) => c.name === name) ?? list.find((c) => norm(c.name) === norm(name))
  if (hit) {
    if (!hit.is_member && !hit.is_private) await slackCall('conversations.join', { channel: hit.id })
    return { status: 'found', id: hit.id, name: hit.name }
  }
  try {
    const r = await slackCall('conversations.create', { name, is_private: isPrivate })
    return { status: 'created', id: r.channel.id, name }
  } catch (err) {
    // A private channel Kado can't see already has this name.
    if (err instanceof SlackError && err.slackError === 'name_taken') return { status: 'needs_invite', name }
    throw err
  }
}

/** Workspace owners/admins (always in client channels) and other bots worth inviting (GCG Ops). */
export async function teamAndBots(): Promise<{ admins: string[]; gcgOpsBot: string | null }> {
  const admins: string[] = []
  let gcgOpsBot: string | null = null
  let cursor = ''
  for (let i = 0; i < 10; i++) {
    const r = await slackCall('users.list', { limit: '200', ...(cursor ? { cursor } : {}) }, true)
    for (const u of r.members as { id: string; is_owner?: boolean; is_admin?: boolean; is_bot?: boolean; deleted?: boolean; real_name?: string; name?: string; profile?: { real_name?: string } }[]) {
      if (u.deleted) continue
      if (u.is_bot && /gcg ops/i.test(u.real_name ?? u.profile?.real_name ?? u.name ?? '')) gcgOpsBot = u.id
      else if (!u.is_bot && (u.is_owner || u.is_admin) && u.id !== 'USLACKBOT') admins.push(u.id)
    }
    cursor = (r.response_metadata?.next_cursor ?? '').trim()
    if (!cursor) break
  }
  return { admins, gcgOpsBot }
}

/** Slack ids of the Kado people assigned to this client (by their login email). */
async function assignedSlackIds(clientId: string): Promise<string[]> {
  const { rows } = await db.query<{ email: string }>(
    `SELECT DISTINCT u.email FROM users u
     WHERE u.email IS NOT NULL AND (
       u.id IN (SELECT user_id FROM client_collaborators WHERE client_id = $1)
       OR u.id IN (SELECT tm.user_id FROM team_members tm JOIN clients c ON c.owner_user_id = tm.owner_user_id WHERE c.id = $1 AND tm.all_clients)
       OR u.id = (SELECT owner_user_id FROM clients WHERE id = $1))`,
    [clientId]
  )
  const ids: string[] = []
  for (const r of rows) {
    try {
      const u = await slackCall('users.lookupByEmail', { email: r.email }, true)
      if (u.user?.id) ids.push(u.user.id)
    } catch {
      // not in Slack (yet)
    }
  }
  return ids
}

export async function invite(channel: string, users: string[]) {
  const unique = [...new Set(users)].filter(Boolean)
  if (!unique.length) return
  try {
    await slackCall('conversations.invite', { channel, users: unique.join(',') })
  } catch (err) {
    // already_in_channel for some is fine; others are reported but don't stop setup
    if (!(err instanceof SlackError && ['already_in_channel', 'cant_invite_self'].includes(err.slackError))) console.warn('[slack-channels] invite', err)
  }
}

export interface ClientChannelsResult {
  team: EnsureResult
  client: EnsureResult
  notes: string[]
}

/** Make sure both channels exist, the right people are in them, and Kado posts there. */
export async function ensureClientChannels(clientId: string): Promise<ClientChannelsResult> {
  const { rows } = await db.query<{ name: string; slug: string | null; team_hook: string | null; client_hook: string | null }>(
    `SELECT c.name, ci.config->>'slack_slug' AS slug, NULLIF(TRIM(ci.config->>'slack_webhook_url'), '') AS team_hook,
            NULLIF(TRIM(ci.config->>'slack_client_webhook_url'), '') AS client_hook FROM clients c LEFT JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts' WHERE c.id = $1`,
    [clientId]
  )
  if (!rows[0]) throw new Error('client not found')
  const slug = rows[0].slug || brandSlug(rows[0].name)
  const list = await allChannels()
  // A side that already posts through a webhook has its channel: never make another.
  const team: EnsureResult = rows[0].team_hook ? { status: 'webhook', name: `gcg-${slug}` } : await ensureChannel(`gcg-${slug}`, true, list)
  const client: EnsureResult = rows[0].client_hook ? { status: 'webhook', name: `client-${slug}` } : await ensureChannel(`client-${slug}`, true, list)
  const notes: string[] = []
  const { admins, gcgOpsBot } = await teamAndBots()
  const assigned = await assignedSlackIds(clientId)
  if (team.status === 'created' || team.status === 'found') await invite(team.id, [...admins, ...assigned, ...(gcgOpsBot ? [gcgOpsBot] : [])])
  if (client.status === 'created' || client.status === 'found') await invite(client.id, [...admins, ...(gcgOpsBot ? [gcgOpsBot] : [])])
  for (const r of [team, client]) if (r.status === 'needs_invite') notes.push(`#${r.name} already exists but Kado isn't in it: type /invite @Kado in that channel, then run setup again.`)

  // Welcome posts, pinned, the same ones the GCG Ops bot pins at "Contract
  // Signed" (copy from the website's src/config/onboarding.ts, existing-client
  // version). Only in channels Kado made itself, so a channel GCG Ops already
  // set up never gets a second copy. Once per channel.
  const { rows: flags } = await db.query<{ team_w: string | null; client_w: string | null }>(
    `SELECT config->>'slack_team_welcome' AS team_w, config->>'slack_client_welcome' AS client_w FROM client_integrations WHERE client_id = $1 AND platform = 'alerts'`,
    [clientId]
  )
  const welcomed: Record<string, string> = {}
  // "oko" -> "OKO", "acme brand" -> "Acme Brand"; names with capitals stay as typed.
  const raw = rows[0].name.trim()
  const clientName = raw !== raw.toLowerCase() ? raw : raw.length <= 4 ? raw.toUpperCase() : raw.replace(/\b\w/g, (c) => c.toUpperCase())
  if (client.status === 'created' || client.status === 'found') {
    if (flags[0]?.client_w !== client.id && (await madeByKado(client.id, notes))) {
      await postPinned(client.id, clientWelcome(clientName))
      welcomed.slack_client_welcome = client.id
    }
  }
  if (team.status === 'created' || team.status === 'found') {
    if (flags[0]?.team_w !== team.id && (await madeByKado(team.id, notes))) {
      await postPinned(team.id, [teamWelcome(clientName, client.status === 'created' || client.status === 'found' ? client.id : null)])
      welcomed.slack_team_welcome = team.id
    }
  }

  // Save channel ids for posting (webhooks, if set, keep working and win).
  const patch: Record<string, string> = { slack_slug: slug, ...welcomed }
  if (team.status === 'created' || team.status === 'found') patch.slack_team_channel_id = team.id
  if (client.status === 'created' || client.status === 'found') patch.slack_client_channel_id = client.id
  await db.query(
    `INSERT INTO client_integrations (client_id, platform, config) VALUES ($1, 'alerts', $2::jsonb)
     ON CONFLICT (client_id, platform) DO UPDATE SET config = client_integrations.config || EXCLUDED.config`,
    [clientId, JSON.stringify(patch)]
  )
  return { team, client, notes }
}

/** The id of a channel Kado can post files to, by name (ignoring hyphens), or null. */
export async function findChannelId(name: string): Promise<string | null> {
  const norm = (n: string) => n.replace(/[^a-z0-9]/g, '')
  const list = await allChannels()
  const hit = list.find((c) => c.name === name) ?? list.find((c) => norm(c.name) === norm(name))
  return hit && hit.is_member ? hit.id : null
}

/** Upload a file into a channel (Kado app needs files:write and must be in the channel). Returns the Slack file id. */
export async function uploadFile(channelId: string, filename: string, title: string, data: Buffer, comment?: string): Promise<string> {
  const token = process.env.KADO_SLACK_BOT_TOKEN
  if (!token) throw new SlackError('files.upload', 'KADO_SLACK_BOT_TOKEN not set')
  const url = await slackCall('files.getUploadURLExternal', { filename, length: String(data.length) }, true)
  const up = await fetch(url.upload_url as string, { method: 'POST', body: new Uint8Array(data) })
  if (!up.ok) throw new SlackError('files.upload', `HTTP ${up.status}`)
  await slackCall('files.completeUploadExternal', {
    files: [{ id: url.file_id, title }],
    channel_id: channelId,
    ...(comment ? { initial_comment: comment } : {}),
  })
  return String(url.file_id)
}

/**
 * Several files in ONE message (2026-12-11, Jayden): Slack shows a
 * multi-file message as compact file cards with a download button, not full
 * previews. Returns the file ids in the order given.
 */
export async function uploadFiles(channelId: string, items: { filename: string; title: string; data: Buffer }[]): Promise<string[]> {
  const token = process.env.KADO_SLACK_BOT_TOKEN
  if (!token) throw new SlackError('files.upload', 'KADO_SLACK_BOT_TOKEN not set')
  const ids: { id: string; title: string }[] = []
  for (const it of items) {
    const url = await slackCall('files.getUploadURLExternal', { filename: it.filename, length: String(it.data.length) }, true)
    const up = await fetch(url.upload_url as string, { method: 'POST', body: new Uint8Array(it.data) })
    if (!up.ok) throw new SlackError('files.upload', `HTTP ${up.status}`)
    ids.push({ id: String(url.file_id), title: it.title })
  }
  await slackCall('files.completeUploadExternal', { files: ids, channel_id: channelId })
  return ids.map((f) => f.id)
}

const mentionCache = new Map<string, { text: string; at: number }>()

/**
 * Who to @ at the top of every message Kado posts in a client channel
 * (2026-12-11, Jayden: the client must get the notification). In order:
 * the Slack people set on the client (alerts config `slack_client_mention_ids`,
 * comma-separated member ids), else the guests in the client- channel (the
 * client's people; GCG staff are full members), else @channel.
 */
export async function clientMention(clientId: string): Promise<string> {
  const hit = mentionCache.get(clientId)
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit.text
  const { rows } = await db.query<{ ids: string | null; ch: string | null; slug: string | null; name: string }>(
    `SELECT ci.config->>'slack_client_mention_ids' AS ids, ci.config->>'slack_client_channel_id' AS ch, ci.config->>'slack_slug' AS slug, c.name
     FROM clients c LEFT JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts' WHERE c.id = $1`,
    [clientId]
  )
  const r = rows[0]
  let text = '<!channel>'
  const explicit = (r?.ids ?? '').split(/[\s,]+/).map((s) => s.trim()).filter((s) => /^[UW][A-Z0-9]+$/.test(s))
  if (explicit.length) text = explicit.map((id) => `<@${id}>`).join(' ')
  else if (r && process.env.KADO_SLACK_BOT_TOKEN) {
    try {
      const channel = r.ch ?? (await findChannelId(`client-${r.slug || brandSlug(r.name)}`))
      if (channel) {
        const m = await slackCall('conversations.members', { channel, limit: '200' }, true)
        const guests: string[] = []
        for (const id of (m.members as string[]) ?? []) {
          const u = await slackCall('users.info', { user: id }, true).catch(() => null)
          const user = u?.user as { is_bot?: boolean; deleted?: boolean; is_restricted?: boolean; is_ultra_restricted?: boolean } | undefined
          if (user && !user.is_bot && !user.deleted && (user.is_restricted || user.is_ultra_restricted)) guests.push(id)
        }
        if (guests.length) text = guests.map((id) => `<@${id}>`).join(' ')
      }
    } catch (err) {
      console.warn('[slack] client mention lookup failed, using @channel', err)
    }
  }
  mentionCache.set(clientId, { text, at: Date.now() })
  return text
}


// ---------- Welcome posts (copy matches the GCG Ops bot, reviewed 2026-12-08) ----------

let kadoUserId: string | null = null
/** Who made the channel. Kado's bot user id or Kado's app (bot id) both count. */
async function madeByKado(channelId: string, notes: string[]): Promise<boolean> {
  try {
    const me = await slackCall('auth.test', {})
    kadoUserId = String(me.user_id)
    const info = await slackCall('conversations.info', { channel: channelId }, true)
    const creator = info.channel?.creator
    if (creator === kadoUserId) return true
    notes.push(`#${info.channel?.name ?? channelId}: no welcome post, it was made by someone else (Slack user ${creator}), so GCG Ops' posts are already there.`)
    return false
  } catch (err) {
    notes.push(`Welcome post check failed for ${channelId}: ${(err as Error).message}`)
    return false
  }
}

async function postPinned(channel: string, texts: string[]) {
  for (const text of texts) {
    const posted = await slackCall('chat.postMessage', { channel, text, unfurl_links: false })
    await slackCall('pins.add', { channel, timestamp: posted.ts }).catch((err) => console.warn('[slack-channels] pin', err))
  }
}

export const clientWelcome = (brand: string): string[] => [
  [
    `:wave: *Welcome to your GCG channel, ${brand} team!*`,
    '',
    "This is your direct line to our team. It's private: only you and the GCG team can see it.",
    '',
    '*Use it for:*',
    '• Questions, big or small',
    '• Approvals on creative, offers and launches',
    '• Sharing files, product updates and anything new on your end',
    '• Wins (we want to hear about them)',
    '',
    'Post whenever you want and someone on the team will jump in. Anything that feels off, flag it here first.',
  ].join('\n'),
]

export const teamWelcome = (brand: string, clientChannelId: string | null): string =>
  [
    `:lock: *GCG internal: ${brand}*`,
    '',
    `Team only. The client can't see this channel.${clientChannelId ? ` Their shared channel is <#${clientChannelId}>.` : ''}`,
    '',
    '*Use it for:* tracking and Kado reports, performance and pricing talk, internal notes, and anything we want to sort out before it goes to the client.',
  ].join('\n')
