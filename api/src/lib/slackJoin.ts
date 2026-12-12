import { db } from '../db'
import { createIcaRun, formUrl } from './ica/pipeline'
import { slackCall } from './slackChannels'
import { testingProfile } from './creativeTesting/businessType'

// Client joins their #client- channel (2026-12-11). The account lead invites
// the client as a guest by hand (Slack has no guest-invite API on Pro). When
// they land, Kado posts one welcome that tags them, with the kickoff booking
// link, the access checklist for their business type, and their ICA form.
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

/** The open ICA form for this client, made if there isn't one. Null once it's been filled out. */
async function icaLink(clientId: string): Promise<string | null> {
  const { rows } = await db.query<{ token: string; status: string }>(
    `SELECT token, status FROM ica_runs WHERE client_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [clientId]
  )
  if (rows[0]?.status === 'awaiting_form') return formUrl(rows[0].token)
  if (rows[0] && rows[0].status !== 'failed') return null
  return (await createIcaRun(clientId, null)).url
}

export function joinMessage(userId: string, firstName: string, brand: string, checklist: string[], ica: string | null): string {
  const steps = [
    `1. <${KICKOFF_URL}|Book your kickoff call>`,
    '2. Give us access (checklist below)',
    ...(ica ? [`3. <${ica}|Fill out the ICA questionnaire> (about 15 minutes: who your best customers are and why they buy)`] : []),
  ]
  return [
    `:tada: Hey <@${userId}>, welcome in${firstName ? `, ${firstName}` : ''}! This is ${brand}'s private channel with the GCG team.`,
    '',
    '*To get started:*',
    ...steps,
    '',
    ':key: *Access checklist*',
    ...checklist.map((c) => `• ${c}`),
    '',
    'Stuck on any of these? Post here and we\'ll walk you through it.',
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
  const ica = await icaLink(c.client_id).catch(() => null)
  await slackCall('chat.postMessage', { channel, text: joinMessage(user, first, brand, accessChecklist(c.niche), ica), unfurl_links: false })
  return 'posted'
}
