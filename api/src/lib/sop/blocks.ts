import { getSlackConfig } from '../slackUpdates'
import { postColored } from '../slackPost'

// Slack building blocks for the SOP cards (follow-ups, breakout, budget
// options). Every action id starts with SOP_PREFIX and is handled in
// lib/sopActions.ts.

export const SOP_PREFIX = 'sop'

export const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
export const plain = (t: string) => ({ type: 'plain_text', text: cut(t, 75) })
export const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export const section = (blockId: string, text: string) => ({ type: 'section', block_id: blockId, text: { type: 'mrkdwn', text: cut(text, 2900) } })
export const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text: cut(text, 2900) }] })

export function button(actionId: string, text: string, opts: { style?: 'primary' | 'danger'; confirm?: { title: string; text: string; yes: string } } = {}) {
  return {
    type: 'button',
    action_id: actionId,
    value: actionId.split(':').slice(-1)[0] ?? 'x',
    text: plain(text),
    ...(opts.style ? { style: opts.style } : {}),
    ...(opts.confirm
      ? {
          confirm: {
            title: plain(opts.confirm.title),
            text: { type: 'mrkdwn', text: cut(opts.confirm.text, 300) },
            confirm: plain(opts.confirm.yes),
            deny: plain('No'),
            ...(opts.style === 'danger' ? { style: 'danger' } : {}),
          },
        }
      : {}),
  }
}

export const actions = (blockId: string, elements: unknown[]) => ({ type: 'actions', block_id: blockId, elements })

/** Post a card to the client's team channel (gcg-<brand>). False when there's no team channel. */
export async function postTeamCard(clientId: string, color: string, title: string, blocks: unknown[], body: string): Promise<boolean> {
  const { teamUrl } = await getSlackConfig(clientId)
  if (!teamUrl) return false
  await postColored(teamUrl, { color, title, body, blocks })
  return true
}

/** The message after a click: the card's action rows go and its first section becomes `line`. */
export function resolvedCard(
  message: { text?: string; blocks?: { block_id?: string }[]; attachments?: { color?: string; fallback?: string; blocks?: { block_id?: string }[] }[] },
  key: string,
  line: string
): Record<string, unknown> | null {
  const swap = (blocks: { block_id?: string }[] | undefined) => {
    if (!blocks || !blocks.some((b) => b.block_id === `${SOP_PREFIX}c:${key}`)) return null
    return blocks
      .filter((b) => !(b.block_id ?? '').startsWith(`${SOP_PREFIX}a:${key}`))
      .map((b) => (b.block_id === `${SOP_PREFIX}c:${key}` ? section(b.block_id!, line) : b))
  }
  const top = swap(message.blocks)
  if (top) return { replace_original: true, text: message.text ?? '', blocks: top, ...(message.attachments ? { attachments: message.attachments } : {}) }
  const atts = message.attachments ?? []
  for (let i = 0; i < atts.length; i++) {
    const b = swap(atts[i].blocks)
    if (b) {
      return {
        replace_original: true,
        text: message.text ?? '',
        attachments: atts.map((a, k) => (k === i ? { color: a.color, fallback: a.fallback, blocks: b } : a)),
        ...(message.blocks ? { blocks: message.blocks } : {}),
      }
    }
  }
  return null
}

/** Card section / actions block ids: sopc:<key>, sopa:<key>. */
export const cardId = (key: string) => `${SOP_PREFIX}c:${key}`
export const actId = (key: string, n = 0) => `${SOP_PREFIX}a:${key}${n ? `:${n}` : ''}`
