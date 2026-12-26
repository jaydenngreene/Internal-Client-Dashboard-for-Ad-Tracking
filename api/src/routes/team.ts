import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db'
import { buildOnboardingChannel, SopFile } from '../lib/onboardingChannel'
import { SlackError } from '../lib/slackChannels'
import { atLeast, displayNameSql, getAgencyContext, isRole, ROLE_LABEL, roleOrderSql } from '../lib/access'
import { createInvite } from '../lib/invites'
import { afterRoleSet } from '../lib/creativeChannel'
import { isValidEmail } from '../lib/validation'
import { parseAllowlistInput, getTeamAllowlist, saveTeamAllowlist, teamEmailError } from '../lib/teamAllowlist'

// Team page (2026-12-08): the agency's people, their roles, and invites.
// Everyone on the team can see the list; only the owner and admins can invite,
// change roles or remove people. Nobody can change or remove the owner.

async function adminContext(req: FastifyRequest, reply: FastifyReply) {
  const ctx = await getAgencyContext(req.userId!)
  if (!atLeast(ctx.role, 'admin')) {
    reply.code(403).send({ error: `Only admins can manage the team. Your role: ${ROLE_LABEL[ctx.role]}.` })
    return null
  }
  return ctx
}

export async function teamRoutes(app: FastifyInstance) {
  app.get('/team', async (req, reply) => {
    const ctx = await getAgencyContext(req.userId!)
    const [owner, members, invites, clients] = await Promise.all([
      db.query(
        `SELECT u.id AS user_id, u.email, u.first_name, u.last_name, ${displayNameSql('u')} AS name, u.agency_name,
                u.access_email, u.meta_business_id
         FROM users u WHERE u.id = $1`,
        [ctx.ownerUserId]
      ),
      db.query(
        `SELECT u.id AS user_id, u.email, u.first_name, u.last_name, ${displayNameSql('u')} AS name,
                tm.role, tm.all_clients, tm.added_at,
                COALESCE((SELECT json_agg(json_build_object('client_id', c.id, 'name', c.name, 'role', cc.role) ORDER BY c.name)
                          FROM client_collaborators cc JOIN clients c ON c.id = cc.client_id
                          WHERE cc.user_id = u.id AND c.owner_user_id = $1), '[]') AS clients
         FROM team_members tm JOIN users u ON u.id = tm.user_id
         WHERE tm.owner_user_id = $1
         ORDER BY ${roleOrderSql('tm.role')}, u.first_name, u.email`,
        [ctx.ownerUserId]
      ),
      atLeast(ctx.role, 'admin')
        ? db.query(
            // Expired ones stay listed for 30 days so they can be sent again (2026-12-26).
            `SELECT ti.id, ti.email, ti.first_name, ti.last_name, ti.role, ti.all_clients, ti.client_ids, ti.created_at, ti.expires_at,
                    ti.expires_at <= NOW() AS expired
             FROM team_invites ti
             WHERE ti.owner_user_id = $1 AND ti.accepted_at IS NULL AND ti.revoked_at IS NULL AND ti.expires_at > NOW() - INTERVAL '30 days'
             ORDER BY ti.created_at DESC`,
            [ctx.ownerUserId]
          )
        : Promise.resolve({ rows: [] }),
      db.query(`SELECT id, name FROM clients WHERE owner_user_id = $1 ORDER BY name`, [ctx.ownerUserId]),
    ])
    return reply.send({
      my_role: ctx.role,
      my_user_id: req.userId,
      can_manage: atLeast(ctx.role, 'admin'),
      owner: owner.rows[0] ?? null,
      members: members.rows,
      invites: invites.rows,
      clients: clients.rows,
    })
  })

  // #gcg-employee-onboarding: build the channel and post the SOP files sent.
  app.post('/team/onboarding-channel', async (req, reply) => {
    const ctx = await adminContext(req, reply)
    if (!ctx) return
    const files: SopFile[] = []
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (!/\.(docx|md|pdf)$/i.test(part.filename)) return reply.code(400).send({ error: `${part.filename}: only .docx, .md or .pdf SOP files.` })
        files.push({ filename: part.filename, data: await part.toBuffer() })
      }
    }
    if (files.length > 30) return reply.code(400).send({ error: 'Up to 30 files at a time.' })
    try {
      return reply.send(await buildOnboardingChannel(req.userId!, files))
    } catch (err) {
      const scope = err instanceof SlackError && err.slackError === 'missing_scope'
      return reply.code(502).send({ error: scope ? 'The Kado Slack app is missing a permission for this.' : (err as Error).message })
    }
  })

  app.post<{
    Body: { email?: string; first_name?: string; last_name?: string; role?: string; all_clients?: boolean; client_ids?: string[] }
  }>('/team/invites', async (req, reply) => {
    const ctx = await adminContext(req, reply)
    if (!ctx) return
    const email = req.body.email?.toLowerCase().trim() ?? ''
    const firstName = req.body.first_name?.trim() ?? ''
    const lastName = req.body.last_name?.trim() ?? ''
    const role = req.body.role
    if (!isValidEmail(email)) return reply.code(400).send({ error: 'Enter a valid email' })
    const notTeam = await teamEmailError(email)
    if (notTeam) return reply.code(400).send({ error: notTeam })
    if (!firstName || !lastName) return reply.code(400).send({ error: 'First and last name are required' })
    if (!isRole(role)) return reply.code(400).send({ error: 'Pick a role' })
    const allClients = role === 'admin' ? true : req.body.all_clients !== false
    const clientIds = Array.isArray(req.body.client_ids) ? req.body.client_ids.filter((c) => typeof c === 'string') : []
    if (!allClients && clientIds.length === 0) return reply.code(400).send({ error: 'Pick at least one client, or give access to all clients' })
    if (!allClients) {
      const { rows } = await db.query(`SELECT COUNT(*)::int n FROM clients WHERE id = ANY($1::uuid[]) AND owner_user_id = $2`, [
        clientIds,
        ctx.ownerUserId,
      ])
      if (rows[0].n !== clientIds.length) return reply.code(400).send({ error: 'One of those clients is not part of this agency' })
    }
    const { rows: existing } = await db.query(
      `SELECT 1 FROM users u WHERE u.email = $1 AND (u.id = $2 OR EXISTS (SELECT 1 FROM team_members tm WHERE tm.owner_user_id = $2 AND tm.user_id = u.id))`,
      [email, ctx.ownerUserId]
    )
    if (existing.length > 0) return reply.code(409).send({ error: `${email} is already on the team. Change their role below instead.` })

    const invite = await createInvite({
      ownerUserId: ctx.ownerUserId,
      invitedBy: req.userId!,
      email,
      firstName,
      lastName,
      role,
      allClients,
      clientIds,
    })
    return reply.code(201).send({ id: invite.id, link: invite.link, expires_at: invite.expiresAt })
  })

  // Resend (2026-12-26): a fresh link and email for an open or expired invite,
  // with the same name, role and clients. The old link stops working.
  app.post<{ Params: { inviteId: string } }>('/team/invites/:inviteId/resend', async (req, reply) => {
    const ctx = await adminContext(req, reply)
    if (!ctx) return
    const { rows } = await db.query<{ email: string; first_name: string; last_name: string; role: string; all_clients: boolean; client_ids: string[] }>(
      `SELECT email, first_name, last_name, role, all_clients, client_ids FROM team_invites
       WHERE id = $1 AND owner_user_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [req.params.inviteId, ctx.ownerUserId]
    )
    const inv = rows[0]
    if (!inv) return reply.code(404).send({ error: 'That invite was accepted or cancelled. Send a new one instead.' })
    if (!isRole(inv.role)) return reply.code(400).send({ error: 'That invite has a role Kado no longer uses. Send a new one instead.' })
    const notTeam = await teamEmailError(inv.email)
    if (notTeam) return reply.code(400).send({ error: notTeam })
    const { rows: existing } = await db.query(
      `SELECT 1 FROM users u WHERE u.email = $1 AND (u.id = $2 OR EXISTS (SELECT 1 FROM team_members tm WHERE tm.owner_user_id = $2 AND tm.user_id = u.id))`,
      [inv.email, ctx.ownerUserId]
    )
    if (existing.length > 0) return reply.code(409).send({ error: `${inv.email} is already on the team.` })
    const invite = await createInvite({
      ownerUserId: ctx.ownerUserId,
      invitedBy: req.userId!,
      email: inv.email,
      firstName: inv.first_name,
      lastName: inv.last_name,
      role: inv.role,
      allClients: inv.all_clients,
      clientIds: inv.client_ids ?? [],
    })
    return reply.code(201).send({ id: invite.id, link: invite.link, expires_at: invite.expiresAt })
  })

  app.delete<{ Params: { inviteId: string } }>('/team/invites/:inviteId', async (req, reply) => {
    const ctx = await adminContext(req, reply)
    if (!ctx) return
    await db.query(`UPDATE team_invites SET revoked_at = NOW() WHERE id = $1 AND owner_user_id = $2 AND accepted_at IS NULL`, [
      req.params.inviteId,
      ctx.ownerUserId,
    ])
    return reply.code(204).send()
  })

  // Team allowlist (2026-12-14, lib/teamAllowlist.ts): the email domains that
  // may have a Kado login or get alert emails, and the phones alert SMS may
  // go to. Admins and the owner only.
  app.get('/team/allowlist', async (req, reply) => {
    const ctx = await adminContext(req, reply)
    if (!ctx) return
    return reply.send(await getTeamAllowlist())
  })

  app.put<{ Body: { domains?: unknown; phones?: unknown } }>('/team/allowlist', async (req, reply) => {
    const ctx = await adminContext(req, reply)
    if (!ctx) return
    const parsed = parseAllowlistInput(req.body ?? {})
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
    return reply.send(await saveTeamAllowlist({ domains: parsed.domains, phones: parsed.phones }, req.userId ?? null))
  })

  app.patch<{ Params: { userId: string }; Body: { role?: string; all_clients?: boolean; client_ids?: string[] } }>(
    '/team/members/:userId',
    async (req, reply) => {
      const ctx = await adminContext(req, reply)
      if (!ctx) return
      const { userId } = req.params
      if (userId === ctx.ownerUserId) return reply.code(400).send({ error: "The owner's access can't be changed" })
      const { rows: cur } = await db.query<{ role: string; all_clients: boolean }>(
        `SELECT role, all_clients FROM team_members WHERE owner_user_id = $1 AND user_id = $2`,
        [ctx.ownerUserId, userId]
      )
      if (!cur[0]) return reply.code(404).send({ error: 'Not on this team' })
      const role = req.body.role ?? cur[0].role
      if (!isRole(role)) return reply.code(400).send({ error: 'Pick a role' })
      const allClients = role === 'admin' ? true : (req.body.all_clients ?? cur[0].all_clients)
      await db.query(`UPDATE team_members SET role = $3, all_clients = $4 WHERE owner_user_id = $1 AND user_id = $2`, [
        ctx.ownerUserId,
        userId,
        role,
        allClients,
      ])
      // Per-client access follows the team role; a client list replaces theirs.
      if (Array.isArray(req.body.client_ids) && !allClients) {
        await db.query(
          `DELETE FROM client_collaborators cc USING clients c
           WHERE cc.client_id = c.id AND c.owner_user_id = $1 AND cc.user_id = $2 AND NOT (c.id = ANY($3::uuid[]))`,
          [ctx.ownerUserId, userId, req.body.client_ids]
        )
        await db.query(
          `INSERT INTO client_collaborators (client_id, user_id, role)
           SELECT c.id, $2, $3 FROM clients c WHERE c.owner_user_id = $1 AND c.id = ANY($4::uuid[])
           ON CONFLICT (client_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
          [ctx.ownerUserId, userId, role, req.body.client_ids]
        )
      } else {
        await db.query(
          `UPDATE client_collaborators cc SET role = $3 FROM clients c
           WHERE cc.client_id = c.id AND c.owner_user_id = $1 AND cc.user_id = $2`,
          [ctx.ownerUserId, userId, role]
        )
      }
      afterRoleSet(userId, role)
      return reply.send({ ok: true })
    }
  )

  // Removes them from the team AND every client of this agency, immediately.
  app.delete<{ Params: { userId: string } }>('/team/members/:userId', async (req, reply) => {
    const ctx = await adminContext(req, reply)
    if (!ctx) return
    const { userId } = req.params
    if (userId === ctx.ownerUserId) return reply.code(400).send({ error: "The owner can't be removed" })
    if (userId === req.userId) return reply.code(400).send({ error: "You can't remove yourself. Ask another admin." })
    await db.query(`DELETE FROM team_members WHERE owner_user_id = $1 AND user_id = $2`, [ctx.ownerUserId, userId])
    await db.query(
      `DELETE FROM client_collaborators cc USING clients c WHERE cc.client_id = c.id AND c.owner_user_id = $1 AND cc.user_id = $2`,
      [ctx.ownerUserId, userId]
    )
    return reply.code(204).send()
  })

  // Access identities (2026-12-11): the email clients invite on their platforms
  // and GCG's Meta Business ID for partner requests. Since 2026-12-11 (Jayden)
  // clients add only the account owner, who then gives the team access inside
  // his own Business portfolio, so only the owner has these and only he edits
  // them. The Slack join welcome lists them.
  app.patch<{ Params: { userId: string }; Body: { access_email?: string | null; meta_business_id?: string | null } }>(
    '/team/access/:userId',
    async (req, reply) => {
      const ctx = await getAgencyContext(req.userId!)
      const { userId } = req.params
      if (ctx.role !== 'owner' || userId !== req.userId) {
        return reply.code(403).send({ error: 'Only the account owner has access details. Clients add only him; he gives the team access.' })
      }
      const parsed = parseAccessIds(req.body ?? {})
      if ('error' in parsed) return reply.code(400).send({ error: parsed.error })
      const sets: string[] = []
      const vals: (string | null)[] = [userId]
      for (const [col, v] of Object.entries(parsed.values)) {
        vals.push(v)
        sets.push(`${col} = $${vals.length}`)
      }
      if (!sets.length) return reply.code(400).send({ error: 'Nothing to update' })
      const { rows } = await db.query(
        `UPDATE users SET ${sets.join(', ')} WHERE id = $1 RETURNING access_email, meta_business_id`,
        vals
      )
      return reply.send(rows[0])
    }
  )
}

/**
 * Checks the access identity fields. A key that's present updates (blank
 * clears it); a missing key is left alone. Spaces and dashes in a Business ID
 * are dropped, since people paste it formatted.
 */
export function parseAccessIds(body: {
  access_email?: unknown
  meta_business_id?: unknown
}): { values: { access_email?: string | null; meta_business_id?: string | null } } | { error: string } {
  const values: { access_email?: string | null; meta_business_id?: string | null } = {}
  if (body.access_email !== undefined) {
    if (body.access_email !== null && typeof body.access_email !== 'string') return { error: 'Access email must be text' }
    const email = (body.access_email ?? '').trim().toLowerCase()
    if (email && !isValidEmail(email)) return { error: 'Enter a valid access email, or leave it blank to use your login email' }
    values.access_email = email || null
  }
  if (body.meta_business_id !== undefined) {
    // Text only: a 16-digit ID sent as a JSON number can lose digits.
    if (body.meta_business_id !== null && typeof body.meta_business_id !== 'string') return { error: 'Send the Meta Business ID as text' }
    const id = String(body.meta_business_id ?? '').replace(/[\s-]/g, '')
    if (id && !/^[0-9]{5,20}$/.test(id)) return { error: 'Meta Business ID is digits only (find it in business.facebook.com > Settings > Business info)' }
    values.meta_business_id = id || null
  }
  return { values }
}
