import { SlackImage, slackBlocks } from './slackCharts'

// Slack posting + the GCG color key (2026-12-09). Every message type gets a
// colored bar so the team can tell at a glance who it's for. Keep this in
// sync with the GCG site (api/_lib/slack.ts) and the pinned key in Slack.
export const SLACK_COLORS = {
  daily: '#7DD3FC', // light blue: daily morning brief
  weekly: '#1D4ED8', // navy: weekly report
  monthly: '#0D9488', // teal: monthly (30-day) report
  urgent: '#DC2626', // red: data problem / needs attention
  win: '#16A34A', // green: wins (goal hit, records, new winning ad)
  creative: '#7C3AED', // purple: creative strategists
  lead: '#F97316', // orange: new lead / application (GCG site)
  call: '#EC4899', // pink: calls (GCG site)
  followUp: '#EAB308', // yellow: missed / needs a follow-up
  fyi: '#9CA3AF', // gray: FYI, no action; code fixes in #dev-internal
} as const
// Client-facing messages are never colored (see slackUpdates.ts).

/**
 * Where a client's Slack posts go, from its alerts config: the webhook if one
 * is set, otherwise the channel Kado built (`slack-channel:<id>`, posted by
 * id with Kado's bot). Every team-side and client-side post resolves this way.
 */
export function slackUrls(config: object | null | undefined): { teamUrl: string | null; clientUrl: string | null } {
  const c = (config ?? {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const channel = (id: string | null) => (id ? `slack-channel:${id}` : null)
  return {
    teamUrl: str(c.slack_webhook_url) ?? channel(str(c.slack_team_channel_id)),
    clientUrl: str(c.slack_client_webhook_url) ?? channel(str(c.slack_client_channel_id)),
  }
}

/**
 * POST a message to a Slack webhook URL, or (2026-12-11) to a channel by id
 * when the "url" is `slack-channel:<id>` (channels Kado built itself: Slack
 * apps can't create webhooks, so those are posted with Kado's bot).
 */
export async function slackSend(url: string, body: Record<string, unknown>): Promise<Response> {
  if (url.startsWith('slack-channel:')) {
    const token = process.env.KADO_SLACK_BOT_TOKEN
    if (!token) return new Response('KADO_SLACK_BOT_TOKEN not set', { status: 500 })
    const res = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ unfurl_links: false, unfurl_media: false, ...body, channel: url.slice('slack-channel:'.length) }),
    })
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string }
    return j.ok ? new Response('ok', { status: 200 }) : new Response(j.error ?? `HTTP ${res.status}`, { status: 400 })
  }
  return send(url, body)
}

async function send(url: string, body: Record<string, unknown>): Promise<Response> {
  if (url.startsWith('slack-channel:')) return slackSend(url, body)
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ unfurl_links: false, unfurl_media: false, ...body }),
  })
}

/** Plain message (no color bar). Charts go in as image blocks. */
export async function postSlack(url: string, text: string, images: SlackImage[] = []): Promise<void> {
  if (images.length > 0) {
    const res = await send(url, { text, blocks: slackBlocks(text, images) })
    if (res.ok) return
    // A chart Slack couldn't fetch must never cost us the report: resend as text.
    console.error(`[slack] post with charts failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}; resending text only`)
  }
  const res = await send(url, { text })
  if (!res.ok) throw new Error(`Slack webhook failed (${res.status})`)
}

export interface ColoredMessage {
  color: string
  /** Shown above the bar and used for the notification (put @mentions here). */
  title?: string
  /** Shown inside the colored bar. */
  body: string
  images?: SlackImage[]
  /**
   * Ready-made Block Kit layout for inside the bar (charts included). Tried
   * first; if Slack rejects it, the message falls back to `body` as text.
   */
  blocks?: unknown[]
  /**
   * With `blocks`: show them fully open as the message itself, with only this
   * short label inside the colored bar underneath. Slack collapses long
   * content inside a bar behind "Show more" and has no setting to stop it.
   */
  openTag?: string
}

/**
 * Message with a colored bar: the title sits above it (mentions there
 * notify), the body and charts sit inside it. Falls back to no charts, then
 * to plain text, so a Slack hiccup never loses the message.
 */
export async function postColored(url: string, m: ColoredMessage): Promise<void> {
  const images = m.images ?? []
  const plain = [m.title, m.body].filter(Boolean).join('\n')
  const fallback = plain.slice(0, 300)
  const inBar = (blocks: unknown[]) => ({
    ...(m.title ? { text: m.title } : {}),
    attachments: [{ color: m.color, fallback, blocks }],
  })
  const tries: Record<string, unknown>[] = []
  if (m.blocks && m.openTag) {
    tries.push({
      text: m.title ?? fallback,
      blocks: [...(m.title ? [{ type: 'section', text: { type: 'mrkdwn', text: m.title } }] : []), ...m.blocks],
      attachments: [{ color: m.color, fallback, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: m.openTag }] }] }],
    })
  } else if (m.blocks) tries.push(inBar(m.blocks))
  else if (images.length > 0) tries.push(inBar(slackBlocks(m.body, images)))
  tries.push(inBar(slackBlocks(m.body, [])))
  for (const body of tries) {
    const res = await send(url, body)
    if (res.ok) return
    console.error(`[slack] colored post failed (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}; retrying simpler`)
  }
  const res = await send(url, { text: plain })
  if (!res.ok) throw new Error(`Slack webhook failed (${res.status})`)
}
