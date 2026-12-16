import { db } from '../db'
import { afterRoleSet } from './creativeChannel'
import { generateRandomToken, hashToken } from './auth'
import { sendEmail } from './email'
import { Role, ROLE_LABEL } from './access'
import { assertTeamEmail } from './teamAllowlist'

// Team invites (2026-12-08). The invitee gets an email with a link to set
// their own password; the inviter also gets the link back to send by hand in
// case email isn't set up or lands in spam. Links expire after 7 days.

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000

function dashboardUrl(path: string): string {
  return `${process.env.DASHBOARD_URL ?? 'http://localhost:3000'}${path}`
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export interface InviteInput {
  ownerUserId: string
  invitedBy: string
  email: string
  firstName: string
  lastName: string
  role: Role
  allClients: boolean
  clientIds: string[]
}

export async function createInvite(input: InviteInput): Promise<{ id: string; link: string; expiresAt: Date }> {
  // GCG team emails only (lib/teamAllowlist.ts). The routes check first with
  // a friendly message; this throws NotTeamEmailError if one ever doesn't.
  await assertTeamEmail(input.email)
  const token = generateRandomToken()
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS)
  // A newer invite for the same email replaces any still-open one.
  await db.query(
    `UPDATE team_invites SET revoked_at = NOW()
     WHERE owner_user_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    [input.ownerUserId, input.email]
  )
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO team_invites (owner_user_id, email, first_name, last_name, role, all_clients, client_ids, token_hash, invited_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [
      input.ownerUserId,
      input.email,
      input.firstName,
      input.lastName,
      input.role,
      input.role === 'admin' ? true : input.allClients,
      input.role === 'admin' || input.allClients ? [] : input.clientIds,
      hashToken(token),
      input.invitedBy,
      expiresAt,
    ]
  )
  const link = dashboardUrl(`/accept-invite?token=${token}`)

  const { rows: who } = await db.query<{ agency_name: string | null; inviter: string }>(
    `SELECT o.agency_name, COALESCE(NULLIF(TRIM(CONCAT_WS(' ', i.first_name, i.last_name)), ''), i.email) AS inviter
     FROM users o, users i WHERE o.id = $1 AND i.id = $2`,
    [input.ownerUserId, input.invitedBy]
  )
  const agency = who[0]?.agency_name || 'the team'
  const inviter = who[0]?.inviter ?? 'Your team'
  sendEmail(
    input.email,
    `You're invited to ${agency} on Kado`,
    `<p>Hi ${esc(input.firstName)},</p>
     <p>${esc(inviter)} invited you to join <strong>${esc(agency)}</strong> on Kado as <strong>${ROLE_LABEL[input.role]}</strong>.</p>
     <p><a href="${link}">Accept the invite and set your password</a></p>
     <p style="color:#888;font-size:12px">This link expires in 7 days. If you weren't expecting this, you can ignore it.</p>`
  ).catch(() => {})

  return { id: rows[0].id, link, expiresAt }
}

export interface OpenInvite {
  id: string
  owner_user_id: string
  email: string
  first_name: string
  last_name: string
  role: Role
  all_clients: boolean
  client_ids: string[]
  agency_name: string | null
}

export async function findOpenInvite(token: string): Promise<OpenInvite | null> {
  const { rows } = await db.query<OpenInvite>(
    `SELECT ti.id, ti.owner_user_id, ti.email, ti.first_name, ti.last_name, ti.role, ti.all_clients, ti.client_ids, o.agency_name
     FROM team_invites ti JOIN users o ON o.id = ti.owner_user_id
     WHERE ti.token_hash = $1 AND ti.accepted_at IS NULL AND ti.revoked_at IS NULL AND ti.expires_at > NOW()`,
    [hashToken(token)]
  )
  return rows[0] ?? null
}

// Grants what the invite describes to userId and marks it accepted. Never
// lowers an existing higher role.
export async function applyInvite(inv: OpenInvite, userId: string): Promise<void> {
  if (inv.all_clients) {
    await db.query(
      `INSERT INTO team_members (owner_user_id, user_id, role, all_clients) VALUES ($1, $2, $3, true)
       ON CONFLICT (owner_user_id, user_id) DO UPDATE SET role = EXCLUDED.role, all_clients = true`,
      [inv.owner_user_id, userId, inv.role]
    )
  } else {
    // Listed clients only, and only ones that agency actually owns.
    await db.query(
      `INSERT INTO client_collaborators (client_id, user_id, role)
       SELECT c.id, $2, $3 FROM clients c WHERE c.id = ANY($1::uuid[]) AND c.owner_user_id = $4
       ON CONFLICT (client_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [inv.client_ids, userId, inv.role, inv.owner_user_id]
    )
    await db.query(
      `INSERT INTO team_members (owner_user_id, user_id, role, all_clients) VALUES ($1, $2, $3, false)
       ON CONFLICT (owner_user_id, user_id) DO NOTHING`,
      [inv.owner_user_id, userId, inv.role]
    )
  }
  await db.query(`UPDATE team_invites SET accepted_at = NOW() WHERE id = $1`, [inv.id])
  afterRoleSet(userId, inv.role)
}
