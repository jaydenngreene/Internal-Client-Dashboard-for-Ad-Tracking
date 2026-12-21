import { db } from '../../db'
import { getSlackConfig } from '../slackUpdates'
import { postSlack } from '../slackPost'
import { slackCall } from '../slackChannels'
import { kadoUserFor } from '../videoAds/gate'
import { decidedCard, editModal, manualText, pendingCard } from './blocks'
import { sendDraftToClient } from './send'
import {
  claimForAutoSend,
  claimForSend,
  type Draft,
  type DraftKind,
  type DraftPayload,
  failAutoSend,
  getDraft,
  insertDraft,
  markSent,
  recordEdit,
  releaseClaim,
  setCard,
  skipDraft as skipDraftRow,
} from './store'

// Client message approval gate (2026-12-14, Jayden: nothing reaches a client
// without a click). Every client-facing message (weekly summary, monthly
// recap, goal hit, record day/week, winning ad, ICA questions) goes through
// createClientDraft:
//   1. Saved once (client + kind + key), so a retried job never doubles up.
//   2. Posted in the client's gcg- channel with Approve & send / Edit / Skip,
//      for every client (the old auto-send setting is retired).
//   3. Approve claims it atomically (two clicks send once), posts it in the
//      client channel (send.ts, the only place that may), and the card shows
//      who sent it and when (ET).
//   4. One reminder at 24 hours, expired at 48 (sweep.ts, every 15 min ET).
// Who may press: Kado media buyer or higher on that client, matched Slack to
// Kado login by email (videoAds/gate.ts kadoUserFor). KADO_CREATIVE_APPROVERS
// (Slack member ids) is the fallback. Slack guests never.
// A webhook team channel can't carry buttons Kado can update, and a client
// with no client channel can't be sent to: both get a "copy and share it
// yourself" draft instead.
// Exception (2026-12-21, Jayden: "clients get these every week, it's their
// stats"): the weekly update skips the click (sendClientDraftNow). It is
// still saved here first, so it posts once per week however often it runs.

export type { DraftKind } from './store'

export interface NewDraft {
  kind: DraftKind
  /** Same kind + key = same message (e.g. the week's start date). */
  dedupeKey: string
  text: string
  payload?: DraftPayload
}

export type DraftResult = 'card' | 'manual' | 'exists' | 'no_team_channel'

async function clientName(clientId: string): Promise<string> {
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId])
  return rows[0]?.name ?? 'this client'
}

export async function createClientDraft(clientId: string, input: NewDraft): Promise<DraftResult> {
  const { draft, created } = await insertDraft({ clientId, kind: input.kind, dedupeKey: input.dedupeKey, text: input.text, payload: input.payload })
  if (!created) return 'exists'
  const cfg = await getSlackConfig(clientId)
  const name = await clientName(clientId)
  if (!cfg.teamUrl) {
    await setCard(draft.id, 'manual', null, null, 'No team channel to post the draft in')
    console.warn(`[client-drafts] ${input.kind} for client ${clientId} not posted: no team channel`)
    return 'no_team_channel'
  }
  const reason = !cfg.clientUrl
    ? "This client has no client channel set up, so Kado can't send it."
    : !cfg.teamUrl.startsWith('slack-channel:')
      ? "This team channel is a webhook, so Kado can't put Approve buttons here."
      : null
  if (reason) {
    await postSlack(cfg.teamUrl, manualText(draft, name, reason))
    await setCard(draft.id, 'manual', null, null, reason)
    return 'manual'
  }
  const channel = cfg.teamUrl.slice('slack-channel:'.length)
  const card = pendingCard(draft, name)
  const posted = await slackCall('chat.postMessage', { channel, text: card.text, blocks: card.blocks, unfurl_links: false, unfurl_media: false })
  await setCard(draft.id, 'pending', String(posted.channel ?? channel), String(posted.ts ?? ''))
  return 'card'
}

export type AutoSendResult = 'sent' | 'exists' | 'failed' | DraftResult

/**
 * Sends a client message straight to the client channel, no click
 * (the weekly update only, 2026-12-21). Saved as a draft first: a draft that
 * was already sent is never sent again. No client channel: the usual
 * copy-and-share draft. If Slack refuses, the team gets the copy-and-share
 * draft with the reason, and the next run (or a restart) tries again.
 */
export async function sendClientDraftNow(clientId: string, input: NewDraft): Promise<AutoSendResult> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.clientUrl) return createClientDraft(clientId, input)
  const { draft } = await insertDraft({ clientId, kind: input.kind, dedupeKey: input.dedupeKey, text: input.text, payload: input.payload })
  const claimed = await claimForAutoSend(draft.id, input.text, input.payload ?? {})
  if (!claimed) return 'exists'
  const name = await clientName(clientId)
  try {
    await sendDraftToClient(claimed)
  } catch (err) {
    const message = (err as Error).message
    await failAutoSend(claimed.id, message)
    console.error(`[client-drafts] auto-send ${input.kind} for client ${clientId} failed:`, message)
    if (cfg.teamUrl) {
      await postSlack(cfg.teamUrl, manualText(claimed, name, `Kado couldn't post this in the client channel (${message}). It tries again on the next run.`)).catch(() => {})
    }
    return 'failed'
  }
  const sent = (await markSent(claimed.id)) ?? claimed
  // A card from before (Approve buttons) now says it went out.
  await updateCard(sent, decidedCard(sent, name, 'sent'))
  return 'sent'
}

/** Redraws the card in the gcg- channel. Never throws: the decision is already saved. */
export async function updateCard(d: Draft, card: { text: string; blocks: unknown[] }): Promise<void> {
  if (!d.team_channel || !d.team_ts) return
  await slackCall('chat.update', { channel: d.team_channel, ts: d.team_ts, text: card.text, blocks: card.blocks }).catch((err) =>
    console.error('[client-drafts] card update failed', d.id, (err as Error).message)
  )
}

/** Posts in the card's thread (reminders). */
export async function threadReply(d: Draft, text: string): Promise<void> {
  if (!d.team_channel || !d.team_ts) return
  await slackCall('chat.postMessage', { channel: d.team_channel, thread_ts: d.team_ts, reply_broadcast: true, text }).catch((err) =>
    console.error('[client-drafts] reminder failed', d.id, (err as Error).message)
  )
}

export function inApproverFallback(slackUserId: string, env = process.env.KADO_CREATIVE_APPROVERS): boolean {
  return (env ?? '').split(',').map((s) => s.trim()).filter(Boolean).includes(slackUserId)
}

export type Approver = { ok: true; kadoUserId: string | null } | { ok: false; message: string }

const NOT_ALLOWED = 'Only media buyers, account leads, admins and the owner on this client can approve, edit or skip client messages.'

export async function draftApprover(slackUserId: string, clientId: string): Promise<Approver> {
  const r = await kadoUserFor(slackUserId, clientId)
  if (r.ok) return { ok: true, kadoUserId: r.kadoUserId }
  // Slack guests (the client's own people) never, whatever the list says.
  if (/guest/i.test(r.message)) return { ok: false, message: 'Guests in this Slack can not approve client messages.' }
  if (inApproverFallback(slackUserId)) return { ok: true, kadoUserId: null }
  return { ok: false, message: `${NOT_ALLOWED} ${r.message}` }
}

export type ActionResult = { ok: true; message?: string } | { ok: false; message: string }

export async function approveDraft(id: string, slackUserId: string): Promise<ActionResult> {
  const d = await getDraft(id)
  if (!d) return { ok: false, message: 'This draft no longer exists.' }
  const who = await draftApprover(slackUserId, d.client_id)
  if (!who.ok) return who
  const claimed = await claimForSend(id, slackUserId, who.kadoUserId)
  if (!claimed) return { ok: false, message: d.status === 'sent' || d.status === 'sending' ? 'Already sent. Nothing more to do.' : `This draft is ${d.status}, so it can't be sent.` }
  try {
    await sendDraftToClient(claimed)
  } catch (err) {
    const message = (err as Error).message
    await releaseClaim(id, message)
    return { ok: false, message: `Not sent: ${message} Press Approve & send to try again.` }
  }
  const sent = (await markSent(id)) ?? claimed
  await updateCard(sent, decidedCard(sent, await clientName(d.client_id), 'sent'))
  return { ok: true }
}

export async function skipDraft(id: string, slackUserId: string): Promise<ActionResult> {
  const d = await getDraft(id)
  if (!d) return { ok: false, message: 'This draft no longer exists.' }
  const who = await draftApprover(slackUserId, d.client_id)
  if (!who.ok) return who
  const skipped = await skipDraftRow(id, slackUserId, who.kadoUserId)
  if (!skipped) return { ok: false, message: `This draft is already ${d.status}.` }
  await updateCard(skipped, decidedCard(skipped, await clientName(d.client_id), 'skipped'))
  await afterDropped(skipped, 'skipped')
  return { ok: true }
}

export async function openEdit(id: string, slackUserId: string, triggerId: string): Promise<ActionResult> {
  const d = await getDraft(id)
  if (!d) return { ok: false, message: 'This draft no longer exists.' }
  if (d.status !== 'pending') return { ok: false, message: `This draft is already ${d.status}, so it can't be edited.` }
  const who = await draftApprover(slackUserId, d.client_id)
  if (!who.ok) return who
  await slackCall('views.open', { trigger_id: triggerId, view: editModal(d, await clientName(d.client_id)) })
  return { ok: true }
}

export async function saveEdit(id: string, text: string, slackUserId: string): Promise<ActionResult> {
  const clean = text.trim()
  if (!clean) return { ok: false, message: 'The message can not be empty. Press Skip instead.' }
  const d = await getDraft(id)
  if (!d) return { ok: false, message: 'This draft no longer exists.' }
  const who = await draftApprover(slackUserId, d.client_id)
  if (!who.ok) return who
  const edited = await recordEdit(id, clean, slackUserId)
  if (!edited) return { ok: false, message: `This draft is already ${d.status}, so the edit wasn't saved.` }
  await updateCard(edited, pendingCard(edited, await clientName(d.client_id)))
  return { ok: true }
}

/** A draft that will never be sent (skipped or expired): kinds that wait on it carry on. */
export async function afterDropped(d: Draft, why: 'skipped' | 'expired'): Promise<void> {
  if (d.kind === 'ica_questions' && d.payload?.icaRunId) {
    const ica = await import('../ica/pipeline')
    await ica.icaQuestionsDropped(d.payload.icaRunId, why).catch((err) => console.error('[client-drafts] ICA carry-on failed', err))
  }
}
