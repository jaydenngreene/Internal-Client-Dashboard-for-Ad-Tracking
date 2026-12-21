import type { Draft, DraftKind } from './store'
import { AUTO_SENDER, EXPIRE_AFTER_HOURS } from './store'

// Slack cards for client message drafts, in the client's gcg- channel.
// Client-facing text is never colored (color bars mark team "tickets"), so
// the card is plain blocks.

export const DRAFT_PREFIX = 'cdraft'
export const DRAFT_EDIT_VIEW = 'cdraft_edit'

export const KIND_LABEL: Record<DraftKind, string> = {
  weekly_summary: 'Weekly summary',
  monthly_recap: 'Monthly recap',
  goal_hit: 'Monthly goal hit',
  record_day: 'Record day',
  record_week: 'Record week',
  winning_ad: 'New winning ad',
  ica_questions: 'ICA follow-up questions',
}

/** "Mon, Dec 14, 3:05 PM ET". */
export function etStamp(d: Date | string): string {
  return `${new Date(d).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ET`
}

export function expiresAt(d: Pick<Draft, 'created_at'>): Date {
  return new Date(new Date(d.created_at).getTime() + EXPIRE_AFTER_HOURS * 3_600_000)
}

/** The draft text as quoted sections (Slack sections max 3000 characters). */
function quoted(text: string): unknown[] {
  const lines = text.split('\n').map((l) => `>${l}`)
  const sections: string[] = []
  let cur = ''
  for (const line of lines) {
    if (cur && cur.length + line.length + 1 > 2900) {
      sections.push(cur)
      cur = line
    } else cur = cur ? `${cur}\n${line}` : line
  }
  if (cur) sections.push(cur)
  return sections.map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t.slice(0, 3000) } }))
}

function images(d: Draft): unknown[] {
  return (d.payload?.images ?? []).map((i) => ({ type: 'image', image_url: i.url, alt_text: i.alt }))
}

export function actionId(verb: 'approve' | 'edit' | 'skip', id: string): string {
  return `${DRAFT_PREFIX}:${verb}:${id}`
}

export function decodeDraftAction(actionIdValue: string | undefined): { verb: 'approve' | 'edit' | 'skip'; id: string } | null {
  const m = /^cdraft:(approve|edit|skip):([0-9a-f-]{36})$/i.exec(actionIdValue ?? '')
  return m ? { verb: m[1] as 'approve' | 'edit' | 'skip', id: m[2] } : null
}

/** The approval card: the message as the client would see it, plus the three buttons. */
export function pendingCard(d: Draft, clientName: string): { text: string; blocks: unknown[] } {
  const label = KIND_LABEL[d.kind] ?? d.kind
  const edited = d.edits?.length ? d.edits[d.edits.length - 1] : null
  return {
    text: `Client message for ${clientName} waiting for approval: ${label}`,
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `:envelope_with_arrow: *Client message for ${clientName}: ${label}*\nNothing goes to the client until someone presses *Approve & send*. If nobody does, it expires ${etStamp(expiresAt(d))} and is never sent.`,
        },
      },
      ...quoted(d.text),
      ...images(d),
      {
        type: 'actions',
        block_id: `${DRAFT_PREFIX}:${d.id}`,
        elements: [
          {
            type: 'button',
            style: 'primary',
            action_id: actionId('approve', d.id),
            text: { type: 'plain_text', text: 'Approve & send' },
            value: d.id,
            confirm: {
              title: { type: 'plain_text', text: 'Send to the client?' },
              text: { type: 'mrkdwn', text: `This posts the message above in ${clientName}'s client channel.` },
              confirm: { type: 'plain_text', text: 'Send it' },
              deny: { type: 'plain_text', text: 'Not yet' },
            },
          },
          { type: 'button', action_id: actionId('edit', d.id), text: { type: 'plain_text', text: 'Edit' }, value: d.id },
          { type: 'button', action_id: actionId('skip', d.id), text: { type: 'plain_text', text: 'Skip' }, value: d.id },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `Media buyers, account leads, admins and the owner on this client can approve.${edited ? ` Edited by <@${edited.by}> ${etStamp(edited.at)}.` : ''}`,
          },
        ],
      },
    ],
  }
}

/** After a decision: the text stays for the record, the buttons go. */
export function decidedCard(d: Draft, clientName: string, outcome: 'sent' | 'skipped' | 'expired'): { text: string; blocks: unknown[] } {
  const label = KIND_LABEL[d.kind] ?? d.kind
  const when = etStamp(d.sent_at ?? d.decided_at ?? new Date())
  const line =
    outcome === 'sent'
      ? d.decided_by === AUTO_SENDER
        ? `:white_check_mark: *Sent to the client* automatically ${when}.`
        : `:white_check_mark: *Sent to the client* by <@${d.decided_by}> ${when}.`
      : outcome === 'skipped'
        ? `:heavy_minus_sign: *Skipped* by <@${d.decided_by}> ${when}. Not sent to the client.`
        : `:hourglass: *Expired* ${etStamp(new Date())}. Nobody approved it within ${EXPIRE_AFTER_HOURS} hours, so it was not sent.`
  return {
    text: `Client message for ${clientName} (${label}): ${outcome}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `*Client message for ${clientName}: ${label}*\n${line}` } },
      ...quoted(d.text),
      ...images(d),
    ],
  }
}

/**
 * Where Kado can't put buttons (the team channel is a webhook) or can't post
 * for you (no client channel): a draft to copy and share by hand.
 */
export function manualText(d: Pick<Draft, 'kind' | 'text'>, clientName: string, reason: string): string {
  const label = KIND_LABEL[d.kind] ?? d.kind
  return `:envelope_with_arrow: *Client message for ${clientName}: ${label}* (draft)\n_${reason} Copy it and share it with the client yourself if it looks right._\n\n${d.text}`
}

export function editModal(d: Draft, clientName: string): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: `${DRAFT_EDIT_VIEW}:${d.id}`,
    title: { type: 'plain_text', text: 'Edit client message' },
    submit: { type: 'plain_text', text: 'Save' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      { type: 'context', elements: [{ type: 'mrkdwn', text: `${clientName}: ${KIND_LABEL[d.kind] ?? d.kind}. Saving doesn't send it: press Approve & send after.` }] },
      {
        type: 'input',
        block_id: 'text',
        label: { type: 'plain_text', text: d.kind === 'ica_questions' ? 'Questions (one per line)' : 'Message' },
        element: { type: 'plain_text_input', action_id: 'v', multiline: true, initial_value: d.text.slice(0, 3000), max_length: 3000 },
      },
    ],
  }
}
