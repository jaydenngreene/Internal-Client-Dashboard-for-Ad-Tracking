import { db } from '../db'
import { ensureChannel, invite, slackCall, SlackError, teamAndBots, uploadFiles } from './slackChannels'

// Two channels (2026-12-11, Jayden):
// - #gcg-sops holds every SOP: a pinned index (what each one is, when to use
//   it) and each SOP file under it, as Word and Markdown.
// - #gcg-employee-onboarding is the welcome channel: a pinned welcome that
//   covers the Kado login and role, Slack channels and who to ask, and links to
//   #gcg-sops (also named in the channel description). No SOP files there.
//
// Re-posting replaces: every message and file Kado posts in either channel is
// saved (onboarding_channel_posts, migration 092). Before posting a new set,
// Kado deletes what it posted before in that channel (chat.delete /
// files.delete with its own bot token), so each channel holds one current set.
// Posts made by people are never touched.

export const ONBOARDING_CHANNEL = 'gcg-employee-onboarding'
export const SOPS_CHANNEL = 'gcg-sops'

const SOPS_PURPOSE =
  'Every GCG SOP, one page each: Word for reading, Markdown for Claude. What each one is and when to use it is in the pinned "GCG SOPs" message. Times are US Eastern (ET).'
const SOPS_TOPIC = 'GCG SOPs: see the pinned index'
const ONBOARDING_PURPOSE =
  'Welcome to GCG. Start here on day one: your Kado login and role, your Slack channels, who to ask. Every SOP is in #gcg-sops. Times are US Eastern (ET).'
const ONBOARDING_TOPIC = 'New here? Read the pinned welcome. SOPs live in #gcg-sops'

/** What each SOP is and when to use it, by file name (without extension). */
export const SOP_INFO: Record<string, { title: string; what: string; when: string; order: number }> = {
  Client_Onboarding_SOP: {
    order: 1,
    title: 'Client Onboarding SOP',
    what: 'Every step from signed contract to first ads live: add the client in Kado, Slack guest invite (Kado posts the ICA, kickoff link and checklist), ICA first, access, rules file, Kado setup, launch gate.',
    when: 'Right after a client signs. Work through it top to bottom.',
  },
  Client_Onboarding_Access_Checklist: {
    order: 2,
    title: 'Client Onboarding Access Checklist',
    what: "The client-facing list of what we need and how to grant it. Kado posts it as a live checklist in the client's #client- channel.",
    when: 'Use it to walk a client through any access step.',
  },
  Kado_Shopify_App_Install_SOP: {
    order: 3,
    title: 'Kado Shopify App Install SOP',
    what: "Connecting a Shopify client's store to Kado with the read-only Kado app, checking it worked, and fixing common errors. Done internally.",
    when: 'Onboarding step 9 for every Shopify client, or when Kado says the Shopify app broke.',
  },
  Client_Offboarding_SOP: {
    order: 4,
    title: 'Client Offboarding SOP',
    what: 'Ending a client cleanly: final invoice, pull the creative archive, hand over everything, remove our access, archive Slack, Kado and files.',
    when: 'As soon as a client or GCG gives notice.',
  },
  Ad_Creative_Framework_SOP: {
    order: 5,
    title: 'Direct Response Ad Creative Framework',
    what: 'How we write and structure ads that get one specific action (video and static): who the ad is for, its structure, and what goes in each part. Ecom, info and local services.',
    when: 'Every time you write a new ad concept, script or static.',
  },
  Hooks_Headlines_Swipe_File_SOP: {
    order: 6,
    title: 'Hooks & Headlines Swipe File',
    what: '18 hook patterns with GCG examples by niche, plus which content video formats to use for cold and warm traffic.',
    when: 'When you write the first line of any ad: a static headline, the first 1 to 3 seconds of a video, or card 1 of a carousel.',
  },
  Ad_Creative_Production_SOP: {
    order: 7,
    title: 'Ad Creative Production Workflow',
    what: 'The weekly production line: brief, script, shoot, edit, approve and upload new ads, with roles and naming.',
    when: 'For every batch of new ads.',
  },
  Ad_to_Landing_Page_Match_SOP: {
    order: 8,
    title: 'Ad to Landing Page Match',
    what: 'Making the page after the click deliver exactly what the ad promised. Friction and qualifiers by niche.',
    when: 'When launching a new angle, building or changing a landing page, or when ads get cheap clicks but few sales, opt-ins or bookings.',
  },
  Media_Buying_Decision_Rules_SOP: {
    order: 9,
    title: 'Media Buying Decision Rules',
    what: 'If this, then that rules for when to kill, watch, scale or fix, so no decision is made on gut feel.',
    when: 'On the daily check of every account, whenever a Kado alert lands in #gcg-<brand>, and before any budget change.',
  },
  Creative_Testing_and_Scaling_SOP: {
    order: 9.5,
    title: 'Creative Testing and Scaling',
    what: "How we test new ads and scale winners: your own test campaigns and Kado's TEST_ campaigns, how Kado judges each ad every morning, the Graduate and Turn off buttons, the SCALE campaign (CBO, cost cap once a client is ready), and how the target CPA is set (10% profit default).",
    when: 'Before building any test campaign, when the morning results post lands in #gcg-<brand>, and before graduating a winner or changing a SCALE campaign.',
  },
  Funnel_Bottleneck_Diagnosis_SOP: {
    order: 10,
    title: 'Funnel Bottleneck Diagnosis',
    what: 'Finding the one step losing the most people when the ads look healthy. Separate sections for ecom, info offers and local services.',
    when: 'When conversions are low but CTR and CPM look normal, or the decision rules point you here.',
  },
  Warm_Audience_Content_Funnel_SOP: {
    order: 11,
    title: 'Warm Audience Content Funnel',
    what: 'Cheap value content to cold traffic, then offers only to the people who watched. Best for info offers; partial fit for planned local services and higher-priced ecom.',
    when: 'When setting up or running warm and retargeting campaigns.',
  },
}

export interface SopFile {
  filename: string
  data: Buffer
}

const baseName = (f: string) => f.replace(/\.[^.]+$/, '')

export function sopIndexText(files: SopFile[]): string {
  const names = [...new Set(files.map((f) => baseName(f.filename)))]
  names.sort((a, b) => (SOP_INFO[a]?.order ?? 99) - (SOP_INFO[b]?.order ?? 99) || a.localeCompare(b))
  const lines = names.map((n, i) => {
    const info = SOP_INFO[n]
    const title = info?.title ?? n.replace(/_/g, ' ')
    return info ? `*${i + 1}. ${title}*\n${info.what}\n_When to use it:_ ${info.when}` : `*${i + 1}. ${title}*`
  })
  return [
    ':books: *GCG SOPs*',
    'Every standard operating procedure for Greene Consulting Group, one page each. Each SOP is posted below as two files side by side:',
    '• *Word* (.docx): open it and read it.',
    '• *Markdown* (.md): for Claude. If you want help working through an SOP, download its Markdown file and give it to Claude so it can read the process and walk you through it.',
    '',
    lines.join('\n\n'),
    '',
    '_New SOPs get posted here and added to this list._',
  ].join('\n')
}

/** The pinned welcome in #gcg-employee-onboarding. */
export function welcomeText(sopsChannelId: string, dashboardUrl: string | null): string {
  const kado = dashboardUrl ? `<${dashboardUrl}|Kado>` : 'Kado'
  return [
    ':wave: *Welcome to Greene Consulting Group*',
    'This channel gets you set up. Work through it on day one.',
    '',
    `*1. Your Kado login*`,
    `${kado} is where we track every client's ads, run creative tests and get alerts. Jayden or your account lead invites you from Kado's Team page and you get an email to set your password.`,
    '',
    '*2. Your role*',
    'Your role decides what you can do. The clients you are given decide what you can see.',
    '• *Media buyer*: all data on your clients. Confirms pauses and budget changes, edits targets, goals and costs, launches video ads with `/kado-ad`.',
    '• *Creative strategist*: all data. Manages creative tags and fatigue. No ad account or settings changes.',
    "• *Account lead*: everything a media buyer can do, plus adding and removing people on the clients they're on.",
    '• *Admin*: everything, including settings and inviting people.',
    'Wrong role or missing a client? DM Jayden or an admin.',
    '',
    '*3. Your Slack channels*',
    "You get added to the private #gcg-<brand> channel for each client you work on: team only, and where Kado's briefs, checklists and alerts land. #client-<brand> channels include the client, so keep internal talk in #gcg-.",
    '',
    '*4. SOPs*',
    `Every SOP is in <#${sopsChannelId}>, with a pinned list of what each one is and when to use it. Start with the Client Onboarding SOP and the Media Buying Decision Rules.`,
    '',
    '*5. Questions*',
    'Ask here. All times are US Eastern (ET).',
  ].join('\n')
}

async function teamSlackIds(userId: string): Promise<string[]> {
  const { rows } = await db.query<{ email: string }>(
    `WITH o AS (SELECT COALESCE((SELECT owner_user_id FROM team_members WHERE user_id = $1 LIMIT 1), $1) AS id)
     SELECT email FROM users WHERE email IS NOT NULL AND (id = (SELECT id FROM o) OR id IN (SELECT user_id FROM team_members WHERE owner_user_id = (SELECT id FROM o)))`,
    [userId]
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

async function recordPost(channelId: string, kind: 'message' | 'file', ref: string): Promise<void> {
  if (!ref || ref === 'undefined') return
  await db.query(`INSERT INTO onboarding_channel_posts (channel_id, kind, ref) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [channelId, kind, ref])
}

/** Already gone in Slack: fine, forget it. */
const GONE = new Set(['message_not_found', 'file_not_found', 'file_deleted', 'channel_not_found'])

/**
 * Deletes the SOP messages and files Kado posted here before. Only rows Kado
 * saved itself are deleted. A post Slack won't delete stays saved, so the next
 * run tries again.
 */
export async function deletePreviousPosts(channelId: string): Promise<{ deleted: number; failed: number }> {
  const { rows } = await db.query<{ id: string; kind: 'message' | 'file'; ref: string }>(
    `SELECT id, kind, ref FROM onboarding_channel_posts WHERE channel_id = $1 ORDER BY posted_at`,
    [channelId]
  )
  let deleted = 0, failed = 0
  for (const r of rows) {
    try {
      if (r.kind === 'file') await slackCall('files.delete', { file: r.ref })
      else await slackCall('chat.delete', { channel: channelId, ts: r.ref })
    } catch (err) {
      if (!(err instanceof SlackError && GONE.has(err.slackError))) {
        console.warn(`[onboarding] could not delete old ${r.kind} ${r.ref}`, err)
        failed++
        continue
      }
    }
    await db.query(`DELETE FROM onboarding_channel_posts WHERE id = $1`, [r.id])
    deleted++
  }
  return { deleted, failed }
}

async function setUp(name: string, purpose: string, topic: string, people: string[]) {
  const ch = await ensureChannel(name, true)
  if (ch.status === 'needs_invite') throw new Error(`#${name} already exists and Kado isn't in it. Invite the Kado app to the channel, then try again.`)
  if (ch.status === 'webhook') throw new Error('unexpected channel state')
  await invite(ch.id, people)
  await slackCall('conversations.setPurpose', { channel: ch.id, purpose }).catch(() => {})
  await slackCall('conversations.setTopic', { channel: ch.id, topic }).catch(() => {})
  return ch
}

async function postPinned(channelId: string, text: string): Promise<void> {
  const msg = await slackCall('chat.postMessage', { channel: channelId, text, unfurl_links: false })
  await recordPost(channelId, 'message', String(msg.ts))
  try {
    await slackCall('pins.add', { channel: channelId, timestamp: msg.ts })
  } catch (err) {
    if (!(err instanceof SlackError && err.slackError === 'already_pinned')) console.warn('[onboarding] pin', err)
  }
}

/**
 * Sets up #gcg-sops (SOP index + files, when files are sent) and
 * #gcg-employee-onboarding (welcome, linked to #gcg-sops). The welcome is
 * re-posted each run; SOPs only when files are picked.
 */
export async function buildOnboardingChannel(
  userId: string,
  files: SopFile[]
): Promise<{ channel: string; sops_channel: string; status: string; posted: number; replaced: number }> {
  const { admins } = await teamAndBots()
  const people = [...admins, ...(await teamSlackIds(userId))]
  const sops = await setUp(SOPS_CHANNEL, SOPS_PURPOSE, SOPS_TOPIC, people)
  const onb = await setUp(ONBOARDING_CHANNEL, ONBOARDING_PURPOSE, ONBOARDING_TOPIC, people)

  // Onboarding: everything Kado posted before (old welcome and the SOP files
  // that used to live here) goes, then one fresh pinned welcome.
  let replaced = (await deletePreviousPosts(onb.id)).deleted
  const base = (process.env.DASHBOARD_URL ?? '').trim().replace(/\/+$/, '')
  await postPinned(onb.id, welcomeText(sops.id, base || null))

  if (files.length) {
    replaced += (await deletePreviousPosts(sops.id)).deleted
    await postPinned(sops.id, sopIndexText(files))
    // One message per SOP: the Word file, then its Markdown right under it.
    const groups = new Map<string, SopFile[]>()
    for (const f of files) groups.set(baseName(f.filename), [...(groups.get(baseName(f.filename)) ?? []), f])
    const names = [...groups.keys()].sort((a, b) => (SOP_INFO[a]?.order ?? 99) - (SOP_INFO[b]?.order ?? 99) || a.localeCompare(b))
    const rank = (f: string) => (/\.docx$/i.test(f) ? 0 : /\.pdf$/i.test(f) ? 1 : /\.md$/i.test(f) ? 3 : 2)
    for (const [i, n] of names.entries()) {
      const title = SOP_INFO[n]?.title ?? n.replace(/_/g, ' ')
      const items = groups.get(n)!.sort((a, b) => rank(a.filename) - rank(b.filename)).map((f) => ({
        filename: f.filename,
        title: `${i + 1}. ${title} (${/\.md$/i.test(f.filename) ? 'Markdown, for Claude' : /\.docx$/i.test(f.filename) ? 'Word' : 'file'})`,
        data: f.data,
      }))
      for (const id of await uploadFiles(sops.id, items)) await recordPost(sops.id, 'file', id)
    }
  }
  return { channel: onb.name, sops_channel: sops.name, status: onb.status, posted: files.length, replaced }
}
