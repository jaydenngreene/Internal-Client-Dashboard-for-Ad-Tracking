import { db } from '../db'

// Team roles (2026-12-08, migration 063). One place that answers "what can this
// person do on this client?" for every route.

// 2026-12-11 (migration 091): account_lead sits between media_buyer and admin.
export const ROLES = ['viewer', 'creative_strategist', 'media_buyer', 'account_lead', 'admin'] as const
export type Role = (typeof ROLES)[number]
export type EffectiveRole = Role | 'owner'

export const ROLE_LABEL: Record<EffectiveRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  account_lead: 'Account lead',
  media_buyer: 'Media buyer',
  creative_strategist: 'Creative strategist',
  viewer: 'Viewer',
}

const RANK: Record<EffectiveRole, number> = { viewer: 0, creative_strategist: 1, media_buyer: 2, account_lead: 3, admin: 4, owner: 5 }

// SQL ORDER BY expression for a role column, highest first.
export function roleOrderSql(col: string): string {
  return `CASE ${col} WHEN 'admin' THEN 0 WHEN 'account_lead' THEN 1 WHEN 'media_buyer' THEN 2 WHEN 'creative_strategist' THEN 3 ELSE 4 END`
}

export function isRole(v: unknown): v is Role {
  return typeof v === 'string' && (ROLES as readonly string[]).includes(v)
}

export function atLeast(role: EffectiveRole | null, needed: EffectiveRole): boolean {
  return role !== null && RANK[role] >= RANK[needed]
}

export function highestRole(...roles: (EffectiveRole | null | undefined)[]): EffectiveRole | null {
  let out: EffectiveRole | null = null
  for (const r of roles) if (r && (out === null || RANK[r] > RANK[out])) out = r
  return out
}

// The person's role on one client: owner, an agency-wide team role
// (team_members.all_clients), or a per-client role (client_collaborators),
// whichever is highest. null = no access.
export async function getClientRole(clientId: string, userId: string): Promise<EffectiveRole | null> {
  const { rows } = await db.query<{ is_owner: boolean; collab_role: Role | null; team_role: Role | null }>(
    `SELECT c.owner_user_id = $2 AS is_owner,
            (SELECT cc.role FROM client_collaborators cc WHERE cc.client_id = c.id AND cc.user_id = $2) AS collab_role,
            (SELECT tm.role FROM team_members tm
              WHERE tm.owner_user_id = c.owner_user_id AND tm.user_id = $2 AND tm.all_clients) AS team_role
     FROM clients c WHERE c.id = $1`,
    [clientId, userId]
  )
  const r = rows[0]
  if (!r) return null
  return highestRole(r.is_owner ? 'owner' : null, r.collab_role, r.team_role)
}

// SQL condition (for `FROM clients c`) matching every client $n can see.
export function accessibleClientsWhere(param: string): string {
  return `(c.owner_user_id = ${param}
    OR EXISTS (SELECT 1 FROM client_collaborators cc WHERE cc.client_id = c.id AND cc.user_id = ${param})
    OR EXISTS (SELECT 1 FROM team_members tm WHERE tm.owner_user_id = c.owner_user_id AND tm.user_id = ${param} AND tm.all_clients))`
}

// The agency a user acts for on the Team page: the agency they're an ADMIN
// member of, otherwise their own (they own it). Returns that agency's owner id
// and the user's role there.
export async function getAgencyContext(userId: string): Promise<{ ownerUserId: string; role: EffectiveRole }> {
  const { rows } = await db.query<{ owner_user_id: string; role: Role }>(
    `SELECT owner_user_id, role FROM team_members WHERE user_id = $1
     ORDER BY ${roleOrderSql('role')}, added_at
     LIMIT 1`,
    [userId]
  )
  if (rows[0]) return { ownerUserId: rows[0].owner_user_id, role: rows[0].role }
  return { ownerUserId: userId, role: 'owner' }
}

// ---------- route policy ----------
// What a role needs to CHANGE something on each route (reads only need any
// access). Anything not listed defaults to admin, so a new route fails closed.
type Need = 'view' | 'creative_strategist' | 'media_buyer' | 'account_lead' | 'admin' | 'owner'

const MUTATION_POLICY: Record<string, Need> = {
  // Creative work. Since 2026-12-11 (Jayden): viewers and creative
  // strategists can't change anything; media buyers, admins and the owner can.
  '/clients/:id/creative-tags': 'media_buyer',
  '/clients/:id/creative-tags/generate': 'media_buyer',
  '/creative-fatigue/:id/dismiss': 'media_buyer',
  '/clients/:id/report-schedule': 'media_buyer',
  '/clients/:id/setup/recheck': 'media_buyer',
  '/clients/:id/ica': 'media_buyer',
  '/clients/:id/ica/:runId/retry': 'media_buyer',
  '/clients/:id/slack-channels': 'admin',
  '/clients/:id/setup/items/:key': 'media_buyer',

  // Media buying: acts on ad accounts, targets, goals, costs, tests, leads
  '/pause-candidates/:id/confirm': 'media_buyer',
  '/clients/:id/creative-testing/settings': 'media_buyer',
  '/clients/:id/creative-testing/own-campaigns': 'media_buyer',
  '/clients/:id/creative-testing/warm-audiences': 'media_buyer',
  // Pre-launch score: POST scores the unlaunched ads again. GET reads, like the rest of the page.
  '/clients/:id/creative-testing/scoring': 'media_buyer',
  // GET /clients/:id/creative-testing/ad-health is media_buyer too, checked in its handler (reads are 'view' here).
  '/pause-candidates/:id/dismiss': 'media_buyer',
  '/budget-reallocations/:id/confirm': 'media_buyer',
  '/budget-reallocations/:id/dismiss': 'media_buyer',
  '/budget-reallocations/:id/side': 'media_buyer',
  '/clients/:id/targets': 'media_buyer',
  '/clients/:id/revenue-goal': 'media_buyer',
  '/clients/:id/gcg-start-date': 'admin',
  '/clients/:id/recommendation-target': 'media_buyer',
  '/clients/:id/rule-settings': 'account_lead',
  '/clients/:id/slack-update/test': 'media_buyer',
  '/clients/:id/budget-target': 'media_buyer',
  '/clients/:id/daily-budget': 'media_buyer',
  '/clients/:id/meta-status': 'media_buyer',
  '/clients/:id/custom-costs': 'media_buyer',
  '/custom-costs/:costId': 'media_buyer',
  '/clients/:id/audience-syncs': 'media_buyer',
  '/audience-syncs/:syncId/run': 'media_buyer',
  '/clients/:id/incrementality-tests': 'media_buyer',
  '/incrementality-tests/:testId': 'media_buyer',
  '/clients/:id/geo-lift-tests': 'media_buyer',
  '/geo-lift-tests/:testId': 'media_buyer',
  '/remarketing/:id/approve': 'media_buyer',
  '/remarketing/:id/reject': 'media_buyer',
  '/remarketing/:id/dispatch': 'media_buyer',
  '/calls/:id/qualified': 'media_buyer',
  '/calls/:id/qualification': 'media_buyer',
  '/tracking-health/:id/dismiss': 'media_buyer',
  '/clients/:id/pre-launch': 'media_buyer',
  '/clients/:id/tags': 'media_buyer',
  '/tags/:tagId': 'media_buyer',
  '/clients/:id/leads/:email/tags': 'media_buyer',
  '/clients/:id/leads/:email/tags/:tagId': 'media_buyer',
  // Upload ads tab (2026-12-21): same people who can run /kado-ad.
  '/clients/:id/ad-uploads/files': 'media_buyer',
  '/clients/:id/ad-uploads/launch': 'media_buyer',
  '/clients/:id/ad-uploads/settings': 'media_buyer',
  // Budgets card (2026-12-21): change a CBO campaign or ad set budget.
  '/clients/:id/budgets/change': 'media_buyer',

  // Who is on a client. Account leads manage people on the clients they're
  // on (2026-12-11); the handlers stop them granting or touching anyone
  // ranked above account lead (see canManageRole).
  '/clients/:id/collaborators': 'account_lead',
  '/clients/:id/collaborators/:userId': 'account_lead',

  // Calculators sent as POST but only read data
  '/clients/:id/reports/mmm-scenario': 'view',
}

export function neededFor(method: string, path: string): Need {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return 'view'
  if (path === '/clients/:id' && method === 'DELETE') return 'owner'
  return MUTATION_POLICY[path] ?? 'admin'
}

// Can someone with role `actor` give `target` to a person, or change / remove
// a person who has `target`? Admins and the owner can do anything except
// touch the owner; an account lead can only manage roles up to their own.
export function canManageRole(actor: EffectiveRole | null, target: EffectiveRole): boolean {
  if (actor === null || target === 'owner') return false
  if (atLeast(actor, 'admin')) return true
  return actor === 'account_lead' && RANK[target] <= RANK.account_lead
}

export function permits(role: EffectiveRole | null, need: Need): boolean {
  if (role === null) return false
  if (need === 'view') return true
  return atLeast(role, need)
}

export function deniedMessage(role: EffectiveRole, need: Need): string {
  const what =
    need === 'owner'
      ? 'Only the account owner can do this.'
      : need === 'admin'
        ? 'Only admins can change this.'
        : need === 'account_lead'
          ? 'Only account leads and admins can do this.'
          : need === 'media_buyer'
          ? 'Only media buyers, account leads and admins can do this.'
          : 'Your role can’t make changes here.'
  return `${what} Your role on this client: ${ROLE_LABEL[role]}.`
}

// "First Last", falling back to the email.
export function displayNameSql(alias: string): string {
  return `COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ${alias}.first_name, ${alias}.last_name)), ''), ${alias}.email)`
}
