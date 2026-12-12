import { db } from '../db'
import { ensureChannel, invite, slackCall, SlackError, teamAndBots, uploadFile } from './slackChannels'

// #gcg-employee-onboarding (2026-12-11, Jayden): one private channel with every
// GCG SOP, labeled, with what it is and when to use it. The channel
// description gives the rundown; an index message is pinned at the top and
// each SOP file is posted under it. Run again to post new or updated SOPs.

export const ONBOARDING_CHANNEL = 'gcg-employee-onboarding'

const PURPOSE =
  'Start here. Every GCG SOP lives in this channel: what each one is and when to use it is in the pinned "GCG SOPs" message. Read them in order on day one. Times are US Eastern (ET).'
const TOPIC = 'GCG SOPs: see the pinned index'

/** What each SOP is and when to use it, by file name (without extension). */
export const SOP_INFO: Record<string, { title: string; what: string; when: string; order: number }> = {
  Client_Onboarding_SOP: {
    order: 1,
    title: 'Client Onboarding SOP',
    what: 'Every step from signed contract to first ads live: Slack channels, Kado setup, access, client folder, ICA, rules, launch gate.',
    when: 'Right after a client signs. Work through it top to bottom.',
  },
  Client_Onboarding_Access_Checklist: {
    order: 2,
    title: 'Client Onboarding Access Checklist',
    what: 'The client-facing list of what we need access to (Meta, Shopify, Klaviyo, TikTok, Google) and how to grant it.',
    when: "Post it in the client's #client- channel on day one.",
  },
  Client_Offboarding_SOP: {
    order: 3,
    title: 'Client Offboarding SOP',
    what: 'Ending a client cleanly: final invoice, hand over everything, remove our access, archive Slack, Kado and files.',
    when: 'As soon as a client or GCG gives notice.',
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

export async function buildOnboardingChannel(userId: string, files: SopFile[]): Promise<{ channel: string; status: string; posted: number }> {
  const ch = await ensureChannel(ONBOARDING_CHANNEL, true)
  if (ch.status === 'needs_invite') throw new Error(`#${ONBOARDING_CHANNEL} already exists and Kado isn't in it. Invite the Kado app to the channel, then try again.`)
  if (ch.status === 'webhook') throw new Error('unexpected channel state')
  const { admins } = await teamAndBots()
  await invite(ch.id, [...admins, ...(await teamSlackIds(userId))])
  await slackCall('conversations.setPurpose', { channel: ch.id, purpose: PURPOSE }).catch(() => {})
  await slackCall('conversations.setTopic', { channel: ch.id, topic: TOPIC }).catch(() => {})

  if (files.length) {
    const msg = await slackCall('chat.postMessage', { channel: ch.id, text: sopIndexText(files), unfurl_links: false })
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
      await uploadFile(ch.id, f.filename, `${info?.title ?? baseName(f.filename).replace(/_/g, ' ')} (${kind})`, f.data)
    }
  }
  return { channel: ch.name, status: ch.status, posted: files.length }
}
