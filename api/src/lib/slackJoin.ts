import { db } from '../db'
import { ensureIcaRun } from './ica/pipeline'
import { slackCall } from './slackChannels'
import { testingProfile } from './creativeTesting/businessType'
import { accessItemDefs, brandName, KICKOFF_URL, welcomeIntro } from './setupSlack/render'
import { postWelcome } from './setupSlack/run'

// Client joins their #client- channel (2026-12-11). The account lead invites
// the client as a guest by hand (Slack has no guest-invite API on Pro). When
// they land, Kado posts one welcome that tags them, with their setup
// checklist as real Slack checkboxes (setupSlack/): 1. their ICA form, 2. the
// kickoff booking link, 3. the access items for their business type, then
// who to add: only the account owner (his access email and GCG's Meta
// Business ID). He gives the rest of the team access himself. The welcome
// becomes the live checklist that carries over each weekday at 10 AM ET.
// Only in #client- channels Kado made itself (GCG Ops posts its own in the
// ones it made at "Contract Signed"), only for guests or people from another
// workspace (never GCG staff), and once per person per channel.

export { KICKOFF_URL } from './setupSlack/render'

/** What we need access to, by the client's business type (clients.niche). Same lines as the Slack checklist. */
export function accessChecklist(niche: string | null | undefined): string[] {
  return accessItemDefs(niche).map((d) => d.text)
}

/**
 * Who the client adds (2026-12-11, Jayden): only the account owner. Clients
 * give GCG access through his access email and GCG's Meta Business ID; he then
 * gives the team access inside his own Business portfolio and accounts, so the
 * rest of the team is never listed here.
 */
export type OwnerAccess = { email: string | null; metaBusinessId: string | null }

/** The client owner's access email (login email if blank) and Meta Business ID. */
export async function clientOwnerAccess(clientId: string): Promise<OwnerAccess | null> {
  const { rows } = await db.query<{ email: string | null; access_email: string | null; meta_business_id: string | null }>(
    `SELECT u.email, u.access_email, u.meta_business_id
     FROM clients c JOIN users u ON u.id = c.owner_user_id
     WHERE c.id = $1`,
    [clientId]
  )
  return ownerAccess(rows[0])
}

export function ownerAccess(row: { email: string | null; access_email: string | null; meta_business_id: string | null } | undefined): OwnerAccess | null {
  if (!row) return null
  const email = row.access_email?.trim() || row.email?.trim() || null
  const metaBusinessId = row.meta_business_id?.trim() || null
  return email || metaBusinessId ? { email, metaBusinessId } : null
}

/** The "Who to add" line, e.g. "Add GCG on every platform above: Meta partner access with Business ID 1, and a@b.c for Shopify, ...". */
export function whoToAddLine(owner: OwnerAccess, niche?: string | null): string {
  const type = testingProfile(niche).type
  const platforms = type === 'ecommerce' || type === 'other' ? 'Shopify, Klaviyo, Google and TikTok' : 'your CRM, website and Google'
  const parts = [
    owner.metaBusinessId ? `Meta partner access with Business ID ${owner.metaBusinessId}` : null,
    owner.email ? `${owner.email} for ${platforms}` : null,
  ].filter(Boolean)
  return `Add GCG on every platform above: ${parts.join(', and ')}.`
}

export function joinMessage(
  userId: string,
  firstName: string,
  brand: string,
  checklist: string[],
  ica: string | null,
  owner: OwnerAccess | null = null,
  niche?: string | null
): string {
  const steps = [
    ...(ica
      ? [
          `<${ica}|Fill out the ICA questionnaire> (about 15 minutes: who your best customers are and why they buy)`,
          "   _Why it's first: it's how we learn your customers, everything we build starts from it._",
        ]
      : []),
    `<${KICKOFF_URL}|Book your kickoff call>`,
    'Give us access (checklist below)',
  ]
  let n = 0
  const numbered = steps.map((s) => (s.startsWith('   ') ? s : `${++n}. ${s}`))
  const who = owner ? ['', ':busts_in_silhouette: *Who to add*', whoToAddLine(owner, niche)] : []
  return [
    `:tada: Hey <@${userId}>, welcome in${firstName ? `, ${firstName}` : ''}! This is ${brand}'s private channel with the GCG team.`,
    '',
    '*To get started:*',
    ...numbered,
    '',
    ':key: *Access checklist*',
    ...checklist.map((c) => `• ${c}`),
    ...who,
    '',
    "Stuck on any of these? Post here and we'll walk you through it.",
  ].join('\n')
}

let myTeam: string | null = null

export async function onMemberJoined(event: { user?: string; channel?: string }): Promise<'posted' | 'skipped'> {
  const { user, channel } = event
  if (!user || !channel) return 'skipped'
  const { rows } = await db.query<{ client_id: string; name: string; niche: string | null; joined: string[] | null }>(
    `SELECT c.id AS client_id, c.name, c.niche, ci.config->'slack_client_joined' AS joined
     FROM client_integrations ci JOIN clients c ON c.id = ci.client_id
     WHERE ci.platform = 'alerts' AND ci.config->>'slack_client_channel_id' = $1 AND ci.config->>'slack_client_welcome' = $1`,
    [channel]
  )
  const c = rows[0]
  if (!c || (c.joined ?? []).includes(user)) return 'skipped'
  const info = await slackCall('users.info', { user }, true)
  const u = info.user as { is_bot?: boolean; is_restricted?: boolean; is_ultra_restricted?: boolean; team_id?: string; profile?: { first_name?: string; real_name?: string } }
  if (!myTeam) myTeam = String((await slackCall('auth.test', {})).team_id)
  const outsider = u.is_restricted || u.is_ultra_restricted || (u.team_id && u.team_id !== myTeam)
  if (u.is_bot || !outsider) return 'skipped'
  // Claim first, so a retried event can't post twice.
  const { rowCount } = await db.query(
    `UPDATE client_integrations SET config = jsonb_set(config, '{slack_client_joined}', COALESCE(config->'slack_client_joined', '[]'::jsonb) || to_jsonb($2::text))
     WHERE client_id = $1 AND platform = 'alerts' AND NOT COALESCE(config->'slack_client_joined', '[]'::jsonb) ? $2`,
    [c.client_id, user]
  )
  if (!rowCount) return 'skipped'
  const brand = brandName(c.name)
  const first = u.profile?.first_name || (u.profile?.real_name ?? '').split(' ')[0] || ''
  const ica = await ensureIcaRun(c.client_id)
    .then((r) => r.url)
    .catch(() => null)
  const owner = await clientOwnerAccess(c.client_id).catch(() => null)
  await postWelcome({
    clientId: c.client_id,
    channel,
    intro: welcomeIntro(user, first, brand),
    // Notification and fallback text: the same steps in plain words.
    fallback: joinMessage(user, first, brand, accessChecklist(c.niche), ica, owner, c.niche),
    icaUrl: ica,
    whoToAdd: owner ? whoToAddLine(owner, c.niche) : null,
  })
  return 'posted'
}
