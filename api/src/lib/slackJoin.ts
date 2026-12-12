import { db } from '../db'
import { ensureIcaRun } from './ica/pipeline'
import { slackCall } from './slackChannels'
import { testingProfile } from './creativeTesting/businessType'
import { EffectiveRole, highestRole, isRole, ROLE_LABEL } from './access'

// Client joins their #client- channel (2026-12-11). The account lead invites
// the client as a guest by hand (Slack has no guest-invite API on Pro). When
// they land, Kado posts one welcome that tags them: 1. their ICA form, 2. the
// kickoff booking link, 3. the access checklist for their business type, then
// who on the team to add on each platform (access email, Meta Business ID).
// Only in #client- channels Kado made itself (GCG Ops posts its own in the
// ones it made at "Contract Signed"), only for guests or people from another
// workspace (never GCG staff), and once per person per channel.

/** GHL calendar "GCG Onboarding Call" (same link the GCG Ops bot sends). */
export const KICKOFF_URL = 'https://api.leadconnectorhq.com/widget/bookings/partnerwithgcg-onboarding'

/** What we need access to, by the client's business type (clients.niche). */
export function accessChecklist(niche: string | null | undefined): string[] {
  const type = testingProfile(niche).type
  const meta = '*Meta:* partner access to your Business Manager with full control (ad account, pixel, page, Instagram)'
  const ga4 = "*Google Analytics (GA4):* editor access if it's set up. If not, we'll set it up."
  if (type === 'ecommerce' || type === 'other') {
    return [
      '*Shopify:* add us as a collaborator (Settings, Users and permissions, Collaborators)',
      meta.replace('Instagram)', 'Instagram, catalog)'),
      '*Klaviyo:* invite us as an admin user (Settings, Users). Using a different email tool? Let us know.',
      ga4,
      '*TikTok Shop:* seller center access, if you have a shop',
      '*Brand assets:* a shared folder with your logo, fonts, brand guide and product photos',
    ]
  }
  const crm = '*CRM (GoHighLevel or yours):* a user login for GCG, so we can see which leads show up, book and buy'
  const site =
    type === 'info_product'
      ? '*Funnel and checkout:* access to your landing pages, booking calendar and checkout (ClickFunnels, GHL, Kajabi, Stripe or whatever you use)'
      : '*Website:* access to your site or landing pages (WordPress, Webflow, GHL or whatever you use)'
  const out = [meta, crm, site, '*Google Ads:* admin access, if you run Google ads', ga4, '*Brand assets:* a shared folder with your logo, photos, past ads and any reviews or testimonials']
  if (type === 'call') out.splice(3, 0, '*Google Business Profile:* manager access, so we can track calls and reviews')
  return out
}

/** One GCG person the client should add on their platforms. */
export type AccessPerson = { name: string; role: string; email: string | null; metaBusinessId: string | null }

/**
 * GCG's people on this client: the owner, plus everyone with access to it
 * (per-client assignments and agency-wide team members), with their role on
 * it. Viewers are left out (they don't need platform access), and so is anyone
 * who hasn't filled in an access email or Meta Business ID on the Team page.
 * The email shown is their access email, or their login email if that's empty.
 */
export async function clientPeople(clientId: string): Promise<AccessPerson[]> {
  const { rows } = await db.query<{
    user_id: string
    role: string
    first_name: string | null
    last_name: string | null
    email: string
    access_email: string | null
    meta_business_id: string | null
  }>(
    `SELECT p.user_id, p.role, u.first_name, u.last_name, u.email, u.access_email, u.meta_business_id
     FROM clients c
     JOIN LATERAL (
       SELECT c.owner_user_id AS user_id, 'owner' AS role
       UNION ALL SELECT cc.user_id, cc.role FROM client_collaborators cc WHERE cc.client_id = c.id
       UNION ALL SELECT tm.user_id, tm.role FROM team_members tm WHERE tm.owner_user_id = c.owner_user_id AND tm.all_clients
     ) p ON p.user_id IS NOT NULL
     JOIN users u ON u.id = p.user_id
     WHERE c.id = $1`,
    [clientId]
  )
  return peopleToAdd(rows)
}

const ORDER: EffectiveRole[] = ['owner', 'admin', 'media_buyer', 'creative_strategist']

/** Merges each person's roles (highest wins), drops viewers and empty profiles, owner first. */
export function peopleToAdd(
  rows: { user_id: string; role: string; first_name: string | null; last_name: string | null; email: string; access_email: string | null; meta_business_id: string | null }[]
): AccessPerson[] {
  const byUser = new Map<string, (typeof rows)[number] & { best: EffectiveRole | null }>()
  for (const r of rows) {
    const role = r.role === 'owner' || isRole(r.role) ? (r.role as EffectiveRole) : null
    const cur = byUser.get(r.user_id)
    byUser.set(r.user_id, { ...r, best: highestRole(cur?.best, role) })
  }
  return [...byUser.values()]
    .filter((p) => p.best && p.best !== 'viewer' && (p.access_email?.trim() || p.meta_business_id?.trim()))
    .sort((a, b) => ORDER.indexOf(a.best!) - ORDER.indexOf(b.best!))
    .map((p) => ({
      name: [p.first_name, p.last_name].filter((x) => x?.trim()).join(' ').trim() || p.email,
      role: ROLE_LABEL[p.best!],
      email: p.access_email?.trim() || p.email || null,
      metaBusinessId: p.meta_business_id?.trim() || null,
    }))
}

export function joinMessage(
  userId: string,
  firstName: string,
  brand: string,
  checklist: string[],
  ica: string | null,
  people: AccessPerson[] = [],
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
  const type = testingProfile(niche).type
  const platforms = type === 'ecommerce' || type === 'other' ? 'Shopify, Klaviyo, Google and TikTok' : 'your CRM, website, Google and any other tools above'
  const who = people.length
    ? [
        '',
        ':busts_in_silhouette: *Who to add*',
        `Add each of these on every platform above: Meta partner access with the Business IDs, and the emails for ${platforms}.`,
        ...people.map((p) => {
          const ids = [p.email, p.metaBusinessId ? `Meta Business ID ${p.metaBusinessId}` : null].filter(Boolean).join(', ')
          return `• *${p.name}* (${p.role}): ${ids}`
        }),
      ]
    : []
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
  const raw = c.name.trim()
  const brand = raw !== raw.toLowerCase() ? raw : raw.length <= 4 ? raw.toUpperCase() : raw.replace(/\b\w/g, (x) => x.toUpperCase())
  const first = u.profile?.first_name || (u.profile?.real_name ?? '').split(' ')[0] || ''
  const ica = await ensureIcaRun(c.client_id)
    .then((r) => r.url)
    .catch(() => null)
  const people = await clientPeople(c.client_id).catch(() => [])
  await slackCall('chat.postMessage', {
    channel,
    text: joinMessage(user, first, brand, accessChecklist(c.niche), ica, people, c.niche),
    unfurl_links: false,
  })
  return 'posted'
}
