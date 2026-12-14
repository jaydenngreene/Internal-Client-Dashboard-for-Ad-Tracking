import { approveDraft, openEdit, saveEdit, skipDraft, type ActionResult } from './index'
import { decodeDraftAction, DRAFT_EDIT_VIEW, DRAFT_PREFIX } from './blocks'

// Slack clicks on client message drafts (cdraft: buttons and the Edit form).
// routes/slackInteractions.ts hands these over with one dispatch line.
// Slack wants an answer within 3 seconds, so the work runs afterwards and any
// refusal comes back as a message only the clicker sees.

interface DraftPayload {
  type?: string
  trigger_id?: string
  user?: { id?: string }
  actions?: { action_id?: string }[]
  response_url?: string
  view?: { callback_id?: string; state?: { values?: Record<string, Record<string, { value?: string | null }>> } }
}

export function isClientDraftPayload(p: DraftPayload): boolean {
  if (p.type === 'view_submission') return (p.view?.callback_id ?? '').startsWith(`${DRAFT_EDIT_VIEW}:`)
  return p.type === 'block_actions' && (p.actions?.[0]?.action_id ?? '').startsWith(`${DRAFT_PREFIX}:`)
}

async function ephemeral(responseUrl: string | undefined, text: string): Promise<void> {
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text }),
  }).catch((err) => console.error('[client-drafts] response_url post failed', err))
}

const failed = (err: unknown): ActionResult => {
  console.error('[client-drafts] action failed', err)
  return { ok: false, message: 'Kado hit an error. Nothing was sent. Try again in a minute.' }
}

/** Returns what to answer Slack with right away (undefined = empty 200). */
export async function handleClientDraftPayload(p: DraftPayload, defer: (fn: () => Promise<void>) => void = (fn) => setImmediate(() => void fn())): Promise<unknown> {
  const slackUserId = p.user?.id ?? ''
  if (p.type === 'view_submission') {
    const id = (p.view?.callback_id ?? '').slice(DRAFT_EDIT_VIEW.length + 1)
    const text = p.view?.state?.values?.text?.v?.value ?? ''
    // Answer inside the form if it's refused, so the edit isn't lost.
    const r = await saveEdit(id, text, slackUserId).catch(failed)
    return r.ok ? undefined : { response_action: 'errors', errors: { text: r.message.slice(0, 150) } }
  }
  const a = decodeDraftAction(p.actions?.[0]?.action_id)
  if (!a) return undefined
  if (a.verb === 'edit') {
    // views.open needs the trigger within 3 seconds: do it now.
    const r = await openEdit(a.id, slackUserId, p.trigger_id ?? '').catch(failed)
    if (!r.ok) await ephemeral(p.response_url, r.message)
    return undefined
  }
  defer(async () => {
    const r = await (a.verb === 'approve' ? approveDraft(a.id, slackUserId) : skipDraft(a.id, slackUserId)).catch(failed)
    if (!r.ok) await ephemeral(p.response_url, r.message)
  })
  return undefined
}
