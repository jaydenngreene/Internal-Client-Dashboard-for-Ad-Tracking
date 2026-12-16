import { slackCall } from '../slackChannels'
import { TEST_DAYS } from './decisions'
import { CompetitorClick, dismissRebuild, MAX_NOTE, requestCompetitorTest, testedMessage, type CompetitorResult } from './competitorIdeas'

// "Test with changes" and "Dismiss" under a competitor rebuild (2026-12-15,
// Jayden). Each opens a small Slack form with a text box: the changes the
// creative agent must make, or why the idea is dismissed. The note is saved on
// the rebuild and comes back to the monthly competitor job, so later picks
// learn from it. routes/slackInteractions.ts hands these over.

export const CMP_VIEW = 'cmpview'
const plain = (t: string) => ({ type: 'plain_text', text: t })

interface Meta extends CompetitorClick { verb: 'change' | 'dismiss'; responseUrl: string | null }

// The clicked message, to swap its buttons for what happened once the form is
// sent. It's too big for the form's private_metadata (3,000 characters), so it
// waits here for as long as Slack's response_url lasts (30 minutes).
const FORM_TTL_MS = 30 * 60_000
const openForms = new Map<string, { message: unknown; at: number }>()
function remember(rebuildId: string, message: unknown, now = Date.now()) {
  for (const [k, v] of openForms) if (now - v.at > FORM_TTL_MS) openForms.delete(k)
  if (message) openForms.set(rebuildId, { message, at: now })
}
function recall(rebuildId: string, now = Date.now()): unknown {
  const f = openForms.get(rebuildId)
  openForms.delete(rebuildId)
  return f && now - f.at <= FORM_TTL_MS ? f.message : null
}

export function feedbackModal(verb: 'change' | 'dismiss', c: CompetitorClick, responseUrl: string | null): Record<string, unknown> {
  const change = verb === 'change'
  const meta = JSON.stringify({ verb, ...c, responseUrl })
  return {
    type: 'modal',
    callback_id: `${CMP_VIEW}:${verb}`,
    private_metadata: meta,
    title: plain(change ? 'Test with changes' : 'Dismiss this idea'),
    submit: plain(change ? `Test it ($${c.daily}/day)` : 'Dismiss'),
    close: plain('Cancel'),
    blocks: [
      {
        type: 'input',
        block_id: 'note',
        optional: !change,
        label: plain(change ? 'What should change or be added?' : 'Why? (optional, helps next month’s picks)'),
        element: {
          type: 'plain_text_input',
          action_id: 'v',
          multiline: true,
          max_length: MAX_NOTE,
          placeholder: plain(change ? 'e.g. Use the green colorway, make the headline "Know Their Names", add the free shipping line.' : 'e.g. Too close to their design, wrong product, not our audience.'),
        },
      },
      ...(change
        ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: `Runs in its own ad set at $${c.daily}/day for ${TEST_DAYS} days, on top of the planned weekly tests, once the client has OK'd it. The agent makes the ad with your changes and posts it here for approval first.` }] }]
        : []),
    ],
  }
}

/** Opens the form. views.open needs the trigger within 3 seconds, so call this right away. */
export async function openFeedback(verb: 'change' | 'dismiss', c: CompetitorClick, triggerId: string, responseUrl: string | null, message: unknown): Promise<void> {
  await slackCall('views.open', { trigger_id: triggerId, view: feedbackModal(verb, c, responseUrl) })
  remember(c.rebuildId, message)
}

function readMeta(raw: string | undefined): Meta | null {
  try {
    const m = JSON.parse(raw ?? '{}') as Meta
    return m && (m.verb === 'change' || m.verb === 'dismiss') && m.clientId && m.rebuildId ? m : null
  } catch {
    return null
  }
}

async function respond(responseUrl: string | null, body: Record<string, unknown>): Promise<void> {
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return
  await fetch(responseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch((err) =>
    console.error('[competitor] response_url post failed', err)
  )
}

export interface FeedbackView { callback_id?: string; private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string | null }>> } }

/**
 * A submitted form. Returns what to answer Slack with right away: field errors
 * keep the form open with the note; undefined closes it. The work runs in
 * `defer` so Slack gets its answer inside 3 seconds.
 */
export function handleFeedbackView(
  view: FeedbackView,
  slackUserId: string,
  defer: (fn: () => Promise<void>) => void = (fn) => setImmediate(() => void fn())
): Record<string, unknown> | undefined {
  const m = readMeta(view.private_metadata)
  if (!m) return undefined
  const note = (view.state?.values?.note?.v?.value ?? '').trim()
  if (m.verb === 'change' && !note) return { response_action: 'errors', errors: { note: 'Say what should change, or use Test this instead.' } }
  defer(async () => {
    const r: CompetitorResult = await (m.verb === 'change'
      ? requestCompetitorTest({ clientId: m.clientId, rebuildId: m.rebuildId, daily: m.daily }, slackUserId || null, note)
      : dismissRebuild(m.clientId, m.rebuildId, slackUserId || null, note)
    ).catch((err) => {
      console.error('[competitor] feedback failed', err)
      return { ok: false as const, message: 'Kado hit an error saving that. Nothing changed. Try again in a minute.' }
    })
    if (!r.ok) return respond(m.responseUrl, { response_type: 'ephemeral', replace_original: false, text: r.message })
    const msg = recall(m.rebuildId) as Parameters<typeof testedMessage>[0] | null
    const update = msg ? testedMessage(msg, m.rebuildId, r.summary) : null
    await respond(m.responseUrl, update ?? { response_type: 'in_channel', replace_original: false, text: r.summary })
  })
  return undefined
}
