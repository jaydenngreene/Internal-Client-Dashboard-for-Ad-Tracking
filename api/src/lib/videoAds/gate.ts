import { db } from '../../db'
import { atLeast, EffectiveRole, getClientRole } from '../access'
import { slackCall } from '../slackChannels'

// Who may launch a video ad from Slack, and where (2026-12-11, Jayden).
// Only in a client's internal #gcg- channel (the client is the one whose
// alerts config has that channel as slack_team_channel_id), never in the
// shared #client- channel, never for Slack guests, and only for Kado users
// with edit access (media buyer, account lead, admin or owner) on that client. Slack people are
// matched to Kado logins by email (needs users:read.email).

export type ChannelGate = { ok: true; clientId: string; clientName: string } | { ok: false; message: string }
export type UserGate = { ok: true; kadoUserId: string } | { ok: false; message: string }

export const NOT_GCG_CHANNEL = "Video ads can only be made in a client's internal #gcg- channel. Run /kado-ad there."
export const CLIENT_CHANNEL = "Not here: this channel is shared with the client. Run /kado-ad in the client's internal #gcg- channel."

/** The client whose internal #gcg- channel this is. */
export async function clientForChannel(channelId: string, channelName?: string): Promise<ChannelGate> {
  if (channelName && /^client-/i.test(channelName)) return { ok: false, message: CLIENT_CHANNEL }
  if (!channelId) return { ok: false, message: NOT_GCG_CHANNEL }
  const { rows } = await db.query<{ client_id: string; name: string; team: string | null; client: string | null }>(
    `SELECT ci.client_id, c.name, ci.config->>'slack_team_channel_id' AS team, ci.config->>'slack_client_channel_id' AS client
     FROM client_integrations ci JOIN clients c ON c.id = ci.client_id
     WHERE ci.platform = 'alerts' AND (ci.config->>'slack_team_channel_id' = $1 OR ci.config->>'slack_client_channel_id' = $1)`,
    [channelId]
  )
  if (rows.some((r) => r.client === channelId)) return { ok: false, message: CLIENT_CHANNEL }
  const hit = rows.filter((r) => r.team === channelId)
  if (hit.length === 1) return { ok: true, clientId: hit[0].client_id, clientName: hit[0].name }
  if (hit.length > 1) return { ok: false, message: NOT_GCG_CHANNEL }
  return clientForChannelName(channelId, channelName)
}

/** Lowercase letters and digits only: "DW Appeal" and "dw-appeal" both become "dwappeal". */
const compact = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '')

/** What a #gcg-<x> channel may be called for this client: its slug, its name, its initials (NBB) or its first word (DW). */
export function channelKeys(name: string, slug: string | null): string[] {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean)
  const keys = [compact(name), slug ? compact(slug) : '', words.length >= 2 ? compact(words.map((w) => w[0]).join('')) : '', words.length >= 2 ? compact(words[0]) : '']
  return [...new Set(keys.filter((k) => k.length >= 2))]
}

/**
 * Clients connected to Slack by webhook (2026-12-17: BlackB4U, DW Appeal, NBB)
 * have no saved channel id, so match the #gcg-<x> channel by its name.
 * Only clients without a saved team channel, and only one match counts.
 */
async function clientForChannelName(channelId: string, channelName?: string): Promise<ChannelGate> {
  let name = channelName
  if (!name) {
    const info = await slackCall('conversations.info', { channel: channelId }, true).catch(() => null)
    name = (info?.channel as { name?: string } | undefined)?.name
  }
  if (!name) return { ok: false, message: NOT_GCG_CHANNEL }
  if (/^client-/i.test(name)) return { ok: false, message: CLIENT_CHANNEL }
  const m = /^gcg-(.+)$/i.exec(name)
  if (!m) return { ok: false, message: NOT_GCG_CHANNEL }
  const key = compact(m[1])
  const { rows } = await db.query<{ client_id: string; name: string; slug: string | null }>(
    `SELECT c.id AS client_id, c.name, ci.config->>'slack_slug' AS slug
     FROM clients c JOIN client_integrations ci ON ci.client_id = c.id AND ci.platform = 'alerts'
     WHERE NULLIF(ci.config->>'slack_team_channel_id', '') IS NULL`
  )
  const hit = rows.filter((r) => channelKeys(r.name, r.slug).includes(key))
  if (hit.length !== 1) return { ok: false, message: NOT_GCG_CHANNEL }
  return { ok: true, clientId: hit[0].client_id, clientName: hit[0].name }
}

export type RoleGate = { ok: true; kadoUserId: string; role: EffectiveRole | null } | { ok: false; message: string }

/** The Kado user behind a Slack user and their role on this client (team members only, never guests). */
export async function kadoRoleFor(slackUserId: string, clientId: string): Promise<RoleGate> {
  if (!slackUserId) return { ok: false, message: "Kado couldn't tell who you are in Slack." }
  const info = await slackCall('users.info', { user: slackUserId }, true).catch(() => null)
  const u = info?.user as { is_bot?: boolean; deleted?: boolean; is_restricted?: boolean; is_ultra_restricted?: boolean; profile?: { email?: string } } | undefined
  if (!u) return { ok: false, message: "Kado couldn't look you up in Slack. Try again in a minute." }
  if (u.is_bot || u.deleted) return { ok: false, message: 'Only GCG team members can do this.' }
  if (u.is_restricted || u.is_ultra_restricted) return { ok: false, message: "Guests in this Slack can't do this." }
  const email = (u.profile?.email ?? '').trim().toLowerCase()
  if (!email) return { ok: false, message: "Kado can't see your Slack email, so it can't match you to a Kado login." }
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1`, [email])
  if (!rows[0]) return { ok: false, message: `No Kado login uses ${email}. Ask an admin to add you in Kado (Team).` }
  return { ok: true, kadoUserId: rows[0].id, role: await getClientRole(clientId, rows[0].id) }
}

/** The Kado user behind a Slack user, if they may edit this client. */
export async function kadoUserFor(slackUserId: string, clientId: string): Promise<UserGate> {
  const r = await kadoRoleFor(slackUserId, clientId)
  if (!r.ok) return r
  if (!atLeast(r.role, 'media_buyer')) return { ok: false, message: 'You need edit access on this client in Kado (media buyer, account lead or admin) to make ads.' }
  return { ok: true, kadoUserId: r.kadoUserId }
}

/** Both checks. */
export async function gate(channelId: string, slackUserId: string, channelName?: string): Promise<{ ok: true; clientId: string; clientName: string; kadoUserId: string } | { ok: false; message: string }> {
  const ch = await clientForChannel(channelId, channelName)
  if (!ch.ok) return ch
  const user = await kadoUserFor(slackUserId, ch.clientId)
  if (!user.ok) return user
  return { ok: true, clientId: ch.clientId, clientName: ch.clientName, kadoUserId: user.kadoUserId }
}
