import crypto from 'node:crypto'
import { FastifyInstance } from 'fastify'
import { isTodoId, openTodoBlock, resolvedTodoBlock, setTodoStatus, StoredTodo } from '../lib/briefTodos'
import { ACTION_PREFIX, applyDecision, decidedMessage, decodeDecision, isApprover } from '../lib/creativeTesting/slackApproval'
import { buildAdset, markManualDone } from '../lib/creativeTesting/metaBuilder'
import { applyRec, decodeRec, REC_PREFIX, resolvedRecMessage } from '../lib/recActions'
import { slackActor } from '../lib/budgetChanges'
import { decodeGraduate, GRAD_PREFIX, graduate, graduatedMessage } from '../lib/creativeTesting/results'

// Slack interactivity (2026-12-09): the Done / Dismiss checkboxes and Undo
// buttons on morning-brief to-dos. Slack posts every click here (set as the
// Kado Slack app's Interactivity Request URL). Each request is verified with
// the app's signing secret (KADO_SLACK_SIGNING_SECRET); nothing else is
// trusted. After saving, the message is updated for everyone via Slack's
// response_url, so the to-do shows who resolved it.

const MAX_AGE_SECONDS = 5 * 60

export function verifySlackSignature(secret: string, timestamp: string, rawBody: string, signature: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const ts = Number(timestamp)
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > MAX_AGE_SECONDS) return false
  const expected = `v0=${crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`
  const a = Buffer.from(expected)
  const b = Buffer.from(signature)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

interface SlackAction {
  action_id?: string
  type?: string
  selected_options?: { value: string }[]
  value?: string
}
interface SlackAttachment {
  color?: string
  fallback?: string
  blocks?: { block_id?: string }[]
}
interface InteractionPayload {
  type?: string
  user?: { id?: string }
  actions?: SlackAction[]
  response_url?: string
  message?: { text?: string; attachments?: SlackAttachment[]; blocks?: { block_id?: string }[] }
  state?: { values?: Record<string, Record<string, { selected_option?: { value?: string } | null; value?: string | null }>> }
}

async function respond(responseUrl: string | undefined, body: Record<string, unknown>): Promise<void> {
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return
  const res = await fetch(responseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch((err) => {
    console.error('[slack] response_url post failed', err)
    return null
  })
  if (res && !res.ok) console.error(`[slack] response_url post failed (${res.status})`)
}

/** What a click means: which to-do, and the status it should get. */
export function decodeAction(a: SlackAction): { id: string; status: 'open' | 'done' | 'dismissed' } | null {
  const [kind, id] = (a.action_id ?? '').split(':')
  if (!id || !isTodoId(id)) return null
  if (kind === 'undo') return { id, status: 'open' }
  if (kind !== 'todo') return null
  const picked = (a.selected_options ?? []).map((o) => o.value.split(':')[0])
  if (picked.includes('done')) return { id, status: 'done' }
  if (picked.includes('dismiss')) return { id, status: 'dismissed' }
  return null // unticked: nothing to do
}

/** The message with one to-do's block swapped out (inside the colored bar or top level). */
export function replaceTodoBlock(message: NonNullable<InteractionPayload['message']>, todoId: string, block: unknown): Record<string, unknown> | null {
  const swap = (blocks: { block_id?: string }[] | undefined) => {
    if (!blocks) return null
    const i = blocks.findIndex((b) => b.block_id === `todo:${todoId}`)
    if (i < 0) return null
    const next = [...blocks]
    next[i] = block as { block_id?: string }
    return next
  }
  const attachments = message.attachments ?? []
  for (let n = 0; n < attachments.length; n++) {
    const blocks = swap(attachments[n].blocks)
    if (blocks) {
      const att = attachments.map((a, k) =>
        k === n ? { color: a.color, fallback: a.fallback, blocks } : { color: a.color, fallback: a.fallback, blocks: a.blocks }
      )
      return { replace_original: true, text: message.text ?? '', attachments: att }
    }
  }
  // Open layout: the brief is the message itself; keep the color tag under it.
  const top = swap(message.blocks)
  if (!top) return null
  const tags = attachments.map((a) => ({ color: a.color, fallback: a.fallback, blocks: a.blocks }))
  return { replace_original: true, text: message.text ?? '', blocks: top, ...(tags.length ? { attachments: tags } : {}) }
}

export async function slackInteractionRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body))

  app.post('/slack/interactions', async (req, reply) => {
    const secret = process.env.KADO_SLACK_SIGNING_SECRET
    const raw = typeof req.body === 'string' ? req.body : ''
    const ts = String(req.headers['x-slack-request-timestamp'] ?? '')
    const sig = String(req.headers['x-slack-signature'] ?? '')
    if (!secret || !verifySlackSignature(secret, ts, raw, sig)) return reply.code(401).send({ error: 'Bad signature' })

    let payload: InteractionPayload
    try {
      payload = JSON.parse(new URLSearchParams(raw).get('payload') ?? '{}')
    } catch {
      return reply.code(400).send({ error: 'Bad payload' })
    }
    if (payload.type !== 'block_actions' || !payload.actions?.length) return reply.send()

    const userId = payload.user?.id ?? ''

    // Creative test approvals (lib/creativeTesting/slackApproval.ts). Dropdown
    // changes also arrive here; only Approve / Reject do anything.
    if ((payload.actions[0].action_id ?? '').startsWith(`${ACTION_PREFIX}:`)) {
      const d = decodeDecision(payload.actions[0].action_id ?? '', payload.state?.values)
      if (!d) return reply.send()
      if (!(await isApprover(userId))) {
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: 'Only admins and media buyers can approve or reject creative tests.' })
        return reply.send()
      }
      const result = await applyDecision(d, userId).catch((err) => {
        console.error('[slack] creative decision failed', err)
        return { ok: false as const, message: 'Kado hit an error saving that. Try again, or tell #dev-internal.' }
      })
      if (!result.ok) await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: result.message })
      else if (payload.message) await respond(payload.response_url, decidedMessage(payload.message, result.summary))
      // Build it in Meta now (the scheduler sweeps anything this misses).
      if (result.ok && d.kind === 'approve') {
        setImmediate(() => buildAdset(d.adsetId).catch((err) => console.error('[creative] build after approve failed', err)))
      }
      return reply.send()
    }

    // Kado recommendations from the brief: Turn off (Slack asks "Are you sure?" first) or Dismiss.
    if ((payload.actions[0].action_id ?? '').startsWith(`${REC_PREFIX}:`)) {
      const d = decodeRec(payload.actions[0].action_id ?? '')
      if (!d) return reply.send()
      if (!(await isApprover(userId))) {
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: 'Only admins and media buyers can turn ads off, change budgets or dismiss recommendations.' })
        return reply.send()
      }
      setImmediate(async () => {
        const r = await applyRec(d, await slackActor(userId)).catch((err) => {
          console.error('[slack] recommendation action failed', err)
          return { ok: false as const, message: 'Kado hit an error. Try again, or use Kado.' }
        })
        if (!r.ok) {
          await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: `Couldn't do that: ${r.message}` })
          return
        }
        const line = d.verb === 'off'
          ? `:no_entry: \`${r.adName}\` *turned off* by <@${userId}> (paused in Meta).`
          : d.verb === 'raise'
            ? `:chart_with_upwards_trend: \`${r.adName}\` budget *raised ${d.pct}%* by <@${userId}> (changed in Meta).`
            : d.verb === 'cut'
              ? `:chart_with_downwards_trend: \`${r.adName}\` budget *cut ${d.pct}%* by <@${userId}> (changed in Meta).`
              : d.verb === 'keep'
                ? `:pushpin: \`${r.adName}\` budget *kept as is* by <@${userId}>.`
                : `:heavy_minus_sign: \`${r.adName}\` dismissed by <@${userId}>.`
        const update = payload.message ? resolvedRecMessage(payload.message, d.kind, d.id, line, d.kind === 's' ? d.side : undefined) : null
        if (update) await respond(payload.response_url, update)
      })
      return reply.send()
    }

    // Graduate a creative test winner into SCALE (lib/creativeTesting/results.ts).
    if ((payload.actions[0].action_id ?? '').startsWith(`${GRAD_PREFIX}:`)) {
      const conceptId = decodeGraduate(payload.actions[0].action_id ?? '')
      if (!conceptId) return reply.send()
      if (!(await isApprover(userId))) {
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: 'Only admins and media buyers can graduate winners.' })
        return reply.send()
      }
      // Meta calls take a few seconds; Slack wants an answer within 3.
      setImmediate(async () => {
        const result = await graduate(conceptId, userId).catch((err) => {
          console.error('[creative] graduate failed', err)
          return { ok: false as const, message: 'Kado hit an error graduating that. Try again, or tell #dev-internal.' }
        })
        if (!result.ok) await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: result.message })
        else if (payload.message) await respond(payload.response_url, graduatedMessage(payload.message, result.summary))
      })
      return reply.send()
    }

    const change = decodeAction(payload.actions[0])
    if (!change) return reply.send()

    const todo = await setTodoStatus(change.id, change.status, userId || null)
    if (!todo) return reply.send()
    if (change.status === 'done') await markManualDone(todo.id).catch((err) => console.error('[creative] manual done failed', err))

    // Update the message for everyone. Slack wants a fast 200, and
    // response_url accepts the update for 30 minutes, so this is fine inline.
    if (payload.response_url && payload.message) {
      const block = change.status === 'open' ? openTodoBlock(todo, todo.latest_brief_date ?? todo.first_brief_date) : resolvedTodoBlock(todo, change.status, userId)
      const update = replaceTodoBlock(payload.message, todo.id, block)
      if (update && /^https:\/\/hooks\.slack\.com\//.test(payload.response_url)) {
        const res = await fetch(payload.response_url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(update),
        }).catch((err) => {
          console.error('[slack] todo message update failed', err)
          return null
        })
        if (res && !res.ok) console.error(`[slack] todo message update failed (${res.status})`)
      }
    }
    return reply.send()
  })
}
