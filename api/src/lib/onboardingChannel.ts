import { db } from '../db'
import { ensureChannel, invite, slackCall, SlackError, teamAndBots, uploadFile } from './slackChannels'

// #gcg-employee-onboarding (2026-12-11, Jayden): one private channel with every
// GCG SOP, labeled, with what it is and when to use it. The channel
// description gives the rundown; an index message is pinned at the top and
// each SOP file is posted under it. Run again to post new or updated SOPs.
//
// Re-posting replaces (2026-12-11): every message and file Kado posts here is
// saved (onboarding_channel_posts, migration 092). Before posting a new set,
// Kado deletes the ones it posted before (chat.delete / files.delete with its
// own bot token), so the channel only ever holds one current set. Posts made
// by people are never touched: only what Kado saved is deleted.

export const ONBOARDING_CHANNEL = 'gcg-employee-onboarding'

const PURPOSE =
  'Start here. Every GCG SOP lives in this channel: what each one is and when to use it is in the pinned "GCG SOPs" message. Read them in order on day one. Times are US Eastern (ET).'
const TOPIC = 'GCG SOPs: see the pinned index'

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
    'Every standard operating procedure for Greene Consulting Group, one page each. Each SOP is posted below as Word (.docx, for reading) and Markdown (.md, for Claude).',
    '',
    lines.join('\n\n'),
    '',
    '_New SOPs get posted here and added to this list._',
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

export async function buildOnboardingChannel(userId: string, files: SopFile[]): Promise<{ channel: string; status: string; posted: number; replaced: number }> {
  const ch = await ensureChannel(ONBOARDING_CHANNEL, true)
  if (ch.status === 'needs_invite') throw new Error(`#${ONBOARDING_CHANNEL} already exists and Kado isn't in it. Invite the Kado app to the channel, then try again.`)
  if (ch.status === 'webhook') throw new Error('unexpected channel state')
  const { admins } = await teamAndBots()
  await invite(ch.id, [...admins, ...(await teamSlackIds(userId))])
  await slackCall('conversations.setPurpose', { channel: ch.id, purpose: PURPOSE }).catch(() => {})
  await slackCall('conversations.setTopic', { channel: ch.id, topic: TOPIC }).catch(() => {})

  let replaced = 0
  if (files.length) {
    replaced = (await deletePreviousPosts(ch.id)).deleted
    const msg = await slackCall('chat.postMessage', { channel: ch.id, text: sopIndexText(files), unfurl_links: false })
    await recordPost(ch.id, 'message', String(msg.ts))
    try {
      await slackCall('pins.add', { channel: ch.id, timestamp: msg.ts })
    } catch (err) {
      if (!(err instanceof SlackError && err.slackError === 'already_pinned')) console.warn('[onboarding] pin', err)
    }
    const ordered = [...files].sort(
      (a, b) => (SOP_INFO[baseName(a.filename)]?.order ?? 99) - (SOP_INFO[baseName(b.filename)]?.order ?? 99) || a.filename.localeCompare(b.filename)
    )
    for (const f of ordered) {
      const info = SOP_INFO[baseName(f.filename)]
      const kind = /\.md$/i.test(f.filename) ? 'Markdown, for Claude' : /\.docx$/i.test(f.filename) ? 'Word' : 'file'
      const fileId = await uploadFile(ch.id, f.filename, `${info?.title ?? baseName(f.filename).replace(/_/g, ' ')} (${kind})`, f.data)
      await recordPost(ch.id, 'file', fileId)
    }
  }
  return { channel: ch.name, status: ch.status, posted: files.length, replaced }
}
