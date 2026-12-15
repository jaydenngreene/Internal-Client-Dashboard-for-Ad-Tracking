import { getSlackConfig } from '../slackUpdates'
import { postSlack, slackSend } from '../slackPost'
import { clientMention } from '../slackChannels'
import type { Draft } from './store'

// THE ONLY PLACE IN KADO THAT POSTS TO A CLIENT'S SLACK CHANNEL (2026-12-14).
// It is only called after a team member pressed Approve & send on a draft
// (lib/clientDrafts/index.ts approveDraft). A test (clientFacingGuard.test.ts)
// fails if any other file posts to a client channel.
// Exceptions that were already client-facing and are unchanged by request:
// the channel welcome posts (slackChannels.ts, slackJoin.ts) and the setup
// checklist (setupSlack/).

/** Lines of an ICA questions draft (one question per line, numbering dropped). */
export function questionLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/^\s*(\*?\d+[.)]\*?|[-•])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 10)
}

export async function sendDraftToClient(d: Draft): Promise<void> {
  const cfg = await getSlackConfig(d.client_id)
  if (!cfg.clientUrl) throw new Error('This client has no client channel set up, so Kado has nowhere to send it.')
  // Every message in the client channel @s the client (2026-12-11).
  const at = await clientMention(d.client_id)
  if (d.kind === 'ica_questions') {
    const runId = d.payload?.icaRunId
    if (!runId) throw new Error('ICA draft has no run')
    const questions = questionLines(d.text)
    if (!questions.length) throw new Error('No questions left to send')
    const ica = await import('../ica/pipeline')
    const blocks = ica.icaQuestionBlocks(runId, questions) as { type: string; text?: { text: string } }[]
    if (blocks[0]?.text) blocks[0].text.text = `${at} ${blocks[0].text.text}`
    const res = await slackSend(cfg.clientUrl, { text: `${at} A few questions about your ICA questionnaire`, blocks })
    if (!res.ok) throw new Error(`Posting ICA questions failed: ${await res.text().catch(() => res.status)}`)
    await ica.icaQuestionsSent(runId, questions)
    return
  }
  await postSlack(cfg.clientUrl, `${at} ${d.text}`, d.payload?.images ?? [])
}
