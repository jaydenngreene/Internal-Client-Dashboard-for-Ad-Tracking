import crypto from 'node:crypto'
import { FastifyInstance } from 'fastify'
import { isTodoId, openTodoBlocks, resolvedTodoBlock, setTodoStatus, StoredTodo, turnedOffTodoBlock } from '../lib/briefTodos'
import { turnOffTodo } from '../lib/todoOff'
import { ACTION_PREFIX, applyDecision, decidedMessage, decodeDecision, isApprover } from '../lib/creativeTesting/slackApproval'
import { canDecidePlan, planItemClient } from '../lib/creativeTesting/planAccess'
import { decodeFunding, FUND_PREFIX } from '../lib/creativeTesting/funding'
import { fundAndBuild } from '../lib/creativeTesting/fundingActions'
import {
  addStrategistAngle, angleModal, approveAll, approveItem, decodeWP, editItem, editModal, loadPlan, Outcome, readAngle, readEdit, readReject, refreshedPlan,
  rejectItem, rejectModal, swapItem, WP_ANGLE_VIEW, WP_EDIT_VIEW, WP_PREFIX, WP_REJECT_VIEW,
} from '../lib/creativeTesting/weeklyPlan'
import { slackCall } from '../lib/slackChannels'
import { db } from '../db'
import { buildAdset, markManualDone, retryBuild, withoutImages } from '../lib/creativeTesting/metaBuilder'
import { applyRec, decodeRec, REC_PREFIX, resolvedRecMessage } from '../lib/recActions'
import { decodeVariation, dismissVariations, requestedMessage, requestVariations, VAR_PREFIX } from '../lib/creativeTesting/variations'
import { CMP_PREFIX, decodeCompetitorAction, requestCompetitorTest, testedMessage } from '../lib/creativeTesting/competitorIdeas'
import { CMP_VIEW, handleFeedbackView, openFeedback } from '../lib/creativeTesting/competitorFeedback'
import { slackActor } from '../lib/budgetChanges'
import { decodeLL, handleLL, LL_PREFIX, updatedCard } from '../lib/learningLimited'
import { decodeGraduate, GRAD_PREFIX, graduate, graduatedMessage } from '../lib/creativeTesting/results'
import { decodeOwnAction, graduateOwn, OWN_PREFIX, ownActedMessage, turnOffOwn } from '../lib/creativeTesting/ownTests'
import { decodeScaleAction, SCL_PREFIX, scaleActedMessage, turnOffWinnerAdset } from '../lib/creativeTesting/scaleCheck'
import { handleCtrev } from '../lib/ctrev'
import { ICA_ACTION, ICA_VIEW, openAnswersModal, receiveAnswers } from '../lib/ica/pipeline'
import { isVideoAdAction, VAD_OPEN, VIDEO_VIEW, ViewState } from '../lib/videoAds/modal'
import { openVideoAdForm, refreshVideoAdForm, submitVideoAd } from '../lib/videoAds/flow'
import { decodeChecklistAction, isChecklistAction } from '../lib/setupSlack/render'
import { handleChecklistAction, onSetupChanged } from '../lib/setupSlack/run'
import { handleSopAction, isSopAction } from '../lib/sopActions'
import { handleClientDraftPayload, isClientDraftPayload } from '../lib/clientDrafts/interactions'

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
  selected_option?: { value?: string } | null
  value?: string
}
interface SlackAttachment {
  color?: string
  fallback?: string
  blocks?: { block_id?: string }[]
}
interface InteractionPayload {
  type?: string
  trigger_id?: string
  view?: { id?: string; hash?: string; callback_id?: string; private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string | null; selected_option?: { value?: string } | null }>> } }
  channel?: { id?: string; name?: string }
  container?: { channel_id?: string }
  user?: { id?: string; name?: string; username?: string }
  actions?: SlackAction[]
  response_url?: string
  message?: { text?: string; attachments?: SlackAttachment[]; blocks?: { block_id?: string }[] }
  state?: { values?: Record<string, Record<string, { selected_option?: { value?: string } | null; value?: string | null }>> }
}

async function respond(responseUrl: string | undefined, body: Record<string, unknown>): Promise<boolean> {
  if (!responseUrl || !/^https:\/\/hooks\.slack\.com\//.test(responseUrl)) return false
  const res = await fetch(responseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch((err) => {
    console.error('[slack] response_url post failed', err)
    return null
  })
  if (res && !res.ok) console.error(`[slack] response_url post failed (${res.status})`)
  return !!res?.ok
}

/** What a click means: which to-do, and the status it should get. */
export function decodeAction(a: SlackAction): { id: string; status: 'open' | 'done' | 'dismissed' } | null {
  const [kind, id] = (a.action_id ?? '').split(':')
  if (!id || !isTodoId(id)) return null
  if (kind === 'undo') return { id, status: 'open' }
  if (kind === 'tododis') return { id, status: 'dismissed' }
  if (kind !== 'todo') return null
  const picked = (a.selected_options ?? []).map((o) => o.value.split(':')[0])
  if (picked.includes('done')) return { id, status: 'done' }
  if (picked.includes('dismiss')) return { id, status: 'dismissed' }
  return null // unticked: nothing to do
}

/** The message with one to-do's block swapped out (inside the colored bar or top level). */
export function replaceTodoBlock(message: NonNullable<InteractionPayload['message']>, todoId: string, block: unknown | unknown[]): Record<string, unknown> | null {
  const swap = (blocks: { block_id?: string }[] | undefined) => {
    if (!blocks) return null
    const i = blocks.findIndex((b) => b.block_id === `todo:${todoId}`)
    if (i < 0) return null
    const fresh = (Array.isArray(block) ? block : [block]) as { block_id?: string }[]
    // A turn-off to-do also has a row of buttons under it.
    return [...blocks.slice(0, i), ...fresh, ...blocks.slice(i + 1).filter((b) => b.block_id !== `todoact:${todoId}`)]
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

async function slackName(userId: string, fallback: string): Promise<string> {
  const token = process.env.KADO_SLACK_BOT_TOKEN
  if (!token || !userId) return fallback
  try {
    const res = await fetch(`https://slack.com/api/users.info?user=${encodeURIComponent(userId)}`, { headers: { Authorization: `Bearer ${token}` } })
    const j = (await res.json()) as { ok?: boolean; user?: { real_name?: string; profile?: { real_name?: string; display_name?: string } } }
    return (j.ok && (j.user?.profile?.real_name || j.user?.real_name || j.user?.profile?.display_name)) || fallback
  } catch {
    return fallback
  }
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
    const userId = payload.user?.id ?? ''
    // Client message drafts: Approve & send / Edit / Skip (lib/clientDrafts).
    if (isClientDraftPayload(payload)) return reply.send(await handleClientDraftPayload(payload))

    // Competitor rebuild forms: Test with changes / Dismiss (lib/creativeTesting/competitorFeedback).
    if (payload.type === 'view_submission' && (payload.view?.callback_id ?? '').startsWith(`${CMP_VIEW}:`)) {
      if (!(await isApprover(userId))) return reply.send({ response_action: 'errors', errors: { note: 'Only admins and media buyers can do this.' } })
      return reply.send(handleFeedbackView(payload.view!, userId))
    }

    // ICA clarification answers (the Slack form). Slack wants an empty 200
    // within 3 seconds to close the form, so the work runs afterwards.
    if (payload.type === 'view_submission' && (payload.view?.callback_id ?? '').startsWith(`${ICA_VIEW}:`)) {
      const runId = (payload.view?.callback_id ?? '').slice(ICA_VIEW.length + 1)
      let responseUrl: string | null = null
      try {
        responseUrl = JSON.parse(payload.view?.private_metadata ?? '{}').responseUrl ?? null
      } catch {
        // no metadata
      }
      setImmediate(async () => {
        const who = await slackName(userId, payload.user?.name ?? payload.user?.username ?? 'the client')
        receiveAnswers(runId, payload.view?.state?.values ?? {}, who, responseUrl).catch((err) => console.error('[ica] answers failed', err))
      })
      return reply.send()
    }

    // Video ad form (lib/videoAds): Slack field errors come back right away;
    // the upload and build run afterwards and post in the channel.
    if (payload.type === 'view_submission' && payload.view?.callback_id === VIDEO_VIEW) {
      let res: ReturnType<typeof submitVideoAd>
      try {
        res = submitVideoAd({ ...payload.view, state: { values: (payload.view.state?.values ?? {}) as ViewState } }, userId)
      } catch (err) {
        console.error('[video-ad] submit failed', err)
        res = { errors: { ad_name: 'Kado hit an error. Try again in a minute.' } }
      }
      // Over 6 ads: Next pushes page 2; the last page closes both pages.
      if ('errors' in res) return reply.send({ response_action: 'errors', errors: res.errors })
      if ('push' in res) return reply.send({ response_action: 'push', view: res.push })
      return reply.send({ response_action: 'clear' })
    }

    // Weekly plan forms (lib/creativeTesting/weeklyPlan.ts): Edit, Reject, Add an angle.
    const cb = payload.view?.callback_id ?? ''
    if (payload.type === 'view_submission' && [WP_EDIT_VIEW, WP_REJECT_VIEW, WP_ANGLE_VIEW].some((v) => cb.startsWith(`${v}:`))) {
      let meta: { responseUrl?: string; slots?: number } = {}
      try {
        meta = JSON.parse(payload.view?.private_metadata ?? '{}')
      } catch {
        // no metadata
      }
      const values = payload.view?.state?.values ?? {}
      const [, a, b] = cb.split(':')
      // The Kado role on this client decides (planAccess.ts): the angle form carries the client, the others a plan item.
      const allowed = await canDecidePlan(userId, cb.startsWith(`${WP_ANGLE_VIEW}:`) ? a : await planItemClient(a))
      if (!allowed.ok) return reply.send({ response_action: 'errors', errors: { [cb.startsWith(WP_REJECT_VIEW) ? 'reason' : cb.startsWith(WP_ANGLE_VIEW) ? 'name' : 'concept']: allowed.message } })
      let run: () => Promise<Outcome | { ok: true } | { ok: false; message: string }>
      let refresh: { clientId: string; week: string } | null = null
      if (cb.startsWith(`${WP_EDIT_VIEW}:`)) {
        const r = readEdit(values)
        if ('errors' in r) return reply.send({ response_action: 'errors', errors: r.errors })
        run = () => editItem(a, r.edit, userId)
      } else if (cb.startsWith(`${WP_REJECT_VIEW}:`)) {
        const r = readReject(values)
        if ('errors' in r) return reply.send({ response_action: 'errors', errors: r.errors })
        run = () => rejectItem(a, r.reason, userId)
      } else {
        const r = readAngle(values)
        if ('errors' in r) return reply.send({ response_action: 'errors', errors: r.errors })
        refresh = { clientId: a, week: b }
        run = () => addStrategistAngle(a, r.angle, userId)
      }
      setImmediate(async () => {
        const out = await run().catch((err) => {
          console.error('[plan] form failed', err)
          return { ok: false as const, message: 'Kado hit an error saving that. Nothing changed. Try again in a minute.' }
        })
        if (!out.ok) return void respond(meta.responseUrl, { response_type: 'ephemeral', replace_original: false, text: out.message })
        const where = 'clientId' in out ? { clientId: out.clientId, week: out.week } : refresh
        if (refresh) await respond(meta.responseUrl, { response_type: 'ephemeral', replace_original: false, text: 'Angle added. The next plan has to use it or say why not.' })
        if (where) await respond(meta.responseUrl, await refreshedPlan(where.clientId, where.week, meta.slots ?? 0))
      })
      return reply.send()
    }

    if (payload.type !== 'block_actions' || !payload.actions?.length) return reply.send()
    // SOP cards (lib/sopActions.ts): follow-ups, breakout, raise options.
    if (isSopAction(payload.actions[0].action_id)) return reply.send(handleSopAction(payload, userId))

    // Weekly plan buttons: Approve, Edit, Reject, Swap, Approve all, Add an angle.
    if ((payload.actions[0].action_id ?? '').startsWith(`${WP_PREFIX}:`)) {
      const act = decodeWP(payload.actions[0].action_id ?? '', payload.actions[0].selected_option?.value ?? null)
      if (!act) return reply.send()
      const say = (text: string) => respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text })
      const allowed = await canDecidePlan(userId, 'clientId' in act ? act.clientId : await planItemClient(act.itemId))
      if (!allowed.ok) {
        await say(allowed.message)
        return reply.send()
      }
      const meta = JSON.stringify({ responseUrl: payload.response_url, slots: act.slots })
      if (act.kind === 'edit' || act.kind === 'reject' || act.kind === 'angle') {
        // Forms must open within 3 seconds of the click (trigger_id expiry).
        try {
          let view: Record<string, unknown>
          if (act.kind === 'angle') view = angleModal(act.clientId, act.week, payload.response_url ?? '', act.slots)
          else if (act.kind === 'reject') view = rejectModal(act.itemId, payload.response_url ?? '', act.slots)
          else {
            const itemId = (act as { itemId: string }).itemId
            const { rows } = await db.query<{ client_id: string; week_of: string }>(`SELECT client_id, week_of::text AS week_of FROM creative_plan_items WHERE id = $1`, [itemId])
            const item = rows[0] ? (await loadPlan(rows[0].client_id, rows[0].week_of)).find((r) => r.id === itemId) : null
            if (!item || item.status !== 'proposed') {
              await say(item ? `Already decided (${item.status}).` : 'That concept is gone.')
              return reply.send()
            }
            view = editModal(item, payload.response_url ?? '', act.slots)
          }
          view.private_metadata = meta
          await slackCall('views.open', { trigger_id: payload.trigger_id, view })
        } catch (err) {
          console.error('[plan] modal failed', err)
          await say('Kado could not open the form. Try again in a minute.')
        }
        return reply.send()
      }
      const decide =
        act.kind === 'approve' ? () => approveItem(act.itemId, userId)
        : act.kind === 'swap' ? () => swapItem(act.itemId, act.withId, userId)
        : act.kind === 'all' ? () => approveAll(act.clientId, act.week, act.slots, userId)
        : null
      if (!decide) return reply.send()
      setImmediate(async () => {
        const out = await decide().catch((err) => {
          console.error('[plan] decision failed', err)
          return { ok: false as const, message: 'Kado hit an error saving that. Nothing changed. Try again in a minute.' }
        })
        if (!out.ok) return void say(out.message)
        await respond(payload.response_url, await refreshedPlan(out.clientId, out.week, act.slots))
      })
      return reply.send()
    }

    // Video ad form: the "Open the form" button under "@Kado new ad", and the
    // form's own "Where it goes" / campaign pickers (rebuild the form).
    if (isVideoAdAction(payload.actions[0].action_id)) {
      if (payload.actions[0].action_id === VAD_OPEN) {
        const args = { triggerId: payload.trigger_id ?? '', channelId: payload.channel?.id ?? payload.container?.channel_id ?? '', channelName: payload.channel?.name, slackUserId: userId }
        setImmediate(() => openVideoAdForm(args).catch((err) => console.error('[video-ad] open failed', err)))
      } else if (payload.view) {
        const view = { ...payload.view, state: { values: (payload.view.state?.values ?? {}) as ViewState } }
        setImmediate(() => refreshVideoAdForm(view).catch((err) => console.error('[video-ad] refresh failed', err)))
      }
      return reply.send()
    }

    // Setup checklists (lib/setupSlack): the client's list in #client-<brand>
    // (a tick = "client says done") and the team's in #gcg-<brand> (ticks the
    // Kado item; owner-only items need the account owner). Either way both
    // live lists are redrawn from the database, which also undoes a refused tick.
    if (isChecklistAction(payload.actions[0].action_id)) {
      const a = decodeChecklistAction(payload.actions[0])
      if (!a) return reply.send()
      const channelId = payload.channel?.id ?? payload.container?.channel_id ?? ''
      setImmediate(async () => {
        const r = await handleChecklistAction(a, userId, channelId).catch((err) => {
          console.error('[setup-slack] click failed', err)
          return { ok: false as const, message: 'Kado hit an error saving that. Try again in a minute.' }
        })
        if (!r.ok) await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: r.message })
        await onSetupChanged(a.clientId).catch((err) => console.error('[setup-slack] redraw failed', err))
      })
      return reply.send()
    }

    // ICA "Answer these questions" button: anyone in the channel may answer.
    if ((payload.actions[0].action_id ?? '').startsWith(`${ICA_ACTION}:`)) {
      const runId = (payload.actions[0].action_id ?? '').slice(ICA_ACTION.length + 1)
      const msg = await openAnswersModal(runId, payload.trigger_id ?? '', payload.response_url).catch((err) => {
        console.error('[ica] modal failed', err)
        return 'Something went wrong opening the questions. Please try again in a minute.'
      })
      if (msg) await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: msg })
      return reply.send()
    }

    // Try again on a failed build's red post (lib/creativeTesting/metaBuilder.ts).
    const retry = new RegExp(`^${ACTION_PREFIX}:retry:([0-9a-f-]{36})$`, 'i').exec(payload.actions[0].action_id ?? '')
    if (retry) {
      const say = (text: string) => respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text })
      if (!(await isApprover(userId))) {
        await say('Only admins and media buyers can retry a build.')
        return reply.send()
      }
      // The check and build take up to a minute; Slack wants an answer within 3 seconds.
      setImmediate(async () => {
        await say('Trying again. This post updates when Kado is done, usually within a minute.')
        const r = await retryBuild(retry[1]).catch((err) => {
          console.error('[creative] retry failed', err)
          return { ok: false as const, message: 'Kado hit an error trying again. Press it once more, or tell #dev-internal.' }
        })
        if (!r.ok) await say(r.message)
        else if (!(await respond(payload.response_url, { replace_original: true, ...r.body }))) await respond(payload.response_url, { replace_original: true, ...withoutImages(r.body) })
      })
      return reply.send()
    }

    // Creative test approvals (lib/creativeTesting/slackApproval.ts). Dropdown
    // changes also arrive here; only Approve / Reject do anything.
    // The funding card (lib/creativeTesting/funding.ts): Move $X/day from <ad set> and build, or Raise monthly budget and build.
    if ((payload.actions[0].action_id ?? '').startsWith(`${FUND_PREFIX}:`)) {
      const click = decodeFunding(payload.actions[0].action_id ?? '')
      if (!click) return reply.send()
      if (!(await isApprover(userId))) {
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: 'Only admins and media buyers can move budget or build creative tests.' })
        return reply.send()
      }
      setImmediate(async () => {
        const r = await fundAndBuild(click, payload.actions![0].value, userId).catch((err) => {
          console.error('[creative] funding action failed', err)
          return { ok: false as const, message: 'Kado hit an error. Nothing was built. Try again, or tell #dev-internal.' }
        })
        if (!r.ok) {
          const blocks = 'blocks' in r && r.blocks ? r.blocks : null
          await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: r.message, ...(blocks ? { blocks } : {}) })
          if ('ping' in r && r.ping) await respond(payload.response_url, { response_type: 'in_channel', replace_original: false, text: r.ping })
          return
        }
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: true, text: r.summary })
        const build = r.build.from === 'failed' ? buildAdset(r.build.adsetId, { from: 'failed', announce: true }) : buildAdset(r.build.adsetId)
        await build.catch((err) => console.error('[creative] build after funding failed', err))
      })
      return reply.send()
    }

    if ((payload.actions[0].action_id ?? '').startsWith(`${ACTION_PREFIX}:`)) {
      const d = decodeDecision(payload.actions[0].action_id ?? '', payload.state?.values)
      if (!d) return reply.send()
      if (!(await isApprover(userId))) {
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: 'Only admins and media buyers can approve or reject creative tests.' })
        return reply.send()
      }
      // The setup check asks Meta, which can take longer than the 3 seconds Slack allows.
      setImmediate(async () => {
        const result = await applyDecision(d, userId).catch((err) => {
          console.error('[slack] creative decision failed', err)
          return { ok: false as const, message: 'Kado hit an error saving that. Try again, or tell #dev-internal.' }
        })
        if (!result.ok) {
          // Not funded: the card with Move and Raise buttons, only for the person who pressed it.
          const blocks = 'blocks' in result && result.blocks ? result.blocks : null
          await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: result.message, ...(blocks ? { blocks } : {}) })
        } else if (payload.message) await respond(payload.response_url, decidedMessage(payload.message, result.summary))
        // Build it in Meta now (the scheduler sweeps anything this misses).
        if (result.ok && d.kind === 'approve') await buildAdset(d.adsetId).catch((err) => console.error('[creative] build after approve failed', err))
      })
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

    // Learning Limited cards (lib/learningLimited.ts): open Combine / Raise /
    // Widen options in the card, Back, Dismiss, and the changes themselves.
    if ((payload.actions[0].action_id ?? '').startsWith(`${LL_PREFIX}:`)) {
      const act = decodeLL(payload.actions[0].action_id ?? '', payload.actions[0].selected_option?.value ?? null)
      if (!act) return reply.send()
      if (!(await isApprover(userId))) {
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: 'Only admins and media buyers can change ad sets or dismiss these.' })
        return reply.send()
      }
      setImmediate(async () => {
        const r = await handleLL(act, userId, await slackActor(userId)).catch((err) => {
          console.error('[slack] learning limited action failed', err)
          return { ok: false as const, message: 'Kado hit an error. Nothing more was changed. Try again, or do it in Meta.' }
        })
        if (!r.ok) {
          await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: r.message })
          return
        }
        const update = payload.message ? updatedCard(payload.message, act.adsetId, r) : null
        if (update) await respond(payload.response_url, update)
      })
      return reply.send()
    }

    // Make 1 / 2 / 3 new versions of a winning ad (lib/creativeTesting/variations.ts).
    if ((payload.actions[0].action_id ?? '').startsWith(`${VAR_PREFIX}:`)) {
      const c = decodeVariation(payload.actions[0].action_id ?? '', payload.actions[0].value)
      if (!c) return reply.send()
      if (!(await isApprover(userId))) {
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: 'Only admins and media buyers can ask for new versions or dismiss them.' })
        return reply.send()
      }
      setImmediate(async () => {
        const r = await (c.verb === 'dismiss' ? dismissVariations(c, userId || null) : requestVariations(c, userId || null)).catch((err) => {
          console.error('[variations] request failed', err)
          return { ok: false as const, message: 'Kado hit an error reading that ad from Meta. Nothing was started. Try again in a minute.' }
        })
        if (!r.ok) {
          await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: r.message })
          return
        }
        const update = payload.message ? requestedMessage(payload.message, c.adId, r.summary) : null
        if (update) await respond(payload.response_url, update)
      })
      return reply.send()
    }

    // "Test this" under a competitor rebuild (lib/creativeTesting/competitorIdeas.ts).
    if ((payload.actions[0].action_id ?? '').startsWith(`${CMP_PREFIX}:`)) {
      const a = decodeCompetitorAction(payload.actions[0].action_id ?? '', payload.actions[0].value)
      if (!a) return reply.send()
      if (!(await isApprover(userId))) {
        await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: 'Only admins and media buyers can test or dismiss a version.' })
        return reply.send()
      }
      const c = { clientId: a.clientId, rebuildId: a.rebuildId, daily: a.daily }
      if (a.verb !== 'test') {
        // The form needs Slack's trigger within 3 seconds: open it now.
        await openFeedback(a.verb, c, payload.trigger_id ?? '', payload.response_url ?? null, payload.message ?? null).catch(async (err) => {
          console.error('[competitor] form failed to open', err)
          await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: "Kado couldn't open the form. Try again in a minute." })
        })
        return reply.send()
      }
      setImmediate(async () => {
        const r = await requestCompetitorTest(c, userId || null).catch((err) => {
          console.error('[competitor] test request failed', err)
          return { ok: false as const, message: 'Kado hit an error saving that. Nothing was started. Try again in a minute.' }
        })
        if (!r.ok) {
          await respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text: r.message })
          return
        }
        const update = payload.message ? testedMessage(payload.message, c.rebuildId, r.summary) : null
        if (update) await respond(payload.response_url, update)
      })
      return reply.send()
    }

    // Turn back on a killed TEST ad after a late sale (lib/ctrev.ts).
    if (await handleCtrev(payload, userId, respond, isApprover)) return reply.send()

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

    // SCALE check (lib/creativeTesting/scaleCheck.ts): Turn off a WIN_ ad set.
    if ((payload.actions[0].action_id ?? '').startsWith(`${SCL_PREFIX}:`)) {
      const id = decodeScaleAction(payload.actions[0].action_id ?? '')
      if (!id) return reply.send()
      const say = (text: string) => respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text })
      if (!(await isApprover(userId))) {
        await say('Only admins and media buyers can turn ad sets off.')
        return reply.send()
      }
      setImmediate(async () => {
        const r = await turnOffWinnerAdset(id, userId).catch((err) => {
          console.error('[scale check] turn off failed', err)
          return { ok: false as const, message: 'Kado hit an error. Try again, or turn it off in Ads Manager.' }
        })
        if (!r.ok) await say(r.message)
        else if (payload.message) await respond(payload.response_url, scaleActedMessage(payload.message, id, r.line))
      })
      return reply.send()
    }

    // Your own test campaigns (lib/creativeTesting/ownTests.ts): Graduate and Turn off.
    if ((payload.actions[0].action_id ?? '').startsWith(`${OWN_PREFIX}:`)) {
      const act = decodeOwnAction(payload.actions[0].action_id ?? '')
      if (!act) return reply.send()
      const say = (text: string) => respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text })
      if (!(await isApprover(userId))) {
        await say(act.kind === 'grad' ? 'Only admins and media buyers can graduate winners.' : 'Only admins and media buyers can turn ads off.')
        return reply.send()
      }
      setImmediate(async () => {
        const r = await (act.kind === 'grad' ? graduateOwn(act.id, userId) : turnOffOwn(act.id, userId)).catch((err) => {
          console.error('[own tests] button failed', err)
          return { ok: false as const, message: 'Kado hit an error. Try again, or do it in Ads Manager.' }
        })
        if (!r.ok) await say(r.message)
        else if (payload.message) await respond(payload.response_url, ownActedMessage(payload.message, act.id, r.line))
      })
      return reply.send()
    }

    // Turn off on a to-do (lib/todoOff.ts): really pauses the ads it names in Meta.
    const offId = /^todooff:(.+)$/.exec(payload.actions[0].action_id ?? '')?.[1]
    if (offId) {
      if (!isTodoId(offId)) return reply.send()
      const say = (text: string) => respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text })
      if (!(await isApprover(userId))) {
        await say('Only admins and media buyers can turn ads off.')
        return reply.send()
      }
      setImmediate(async () => {
        const r = await turnOffTodo(offId, userId).catch((err) => {
          console.error('[slack] to-do turn off failed', err)
          return { ok: false as const, message: 'Kado hit an error. Try again, or turn it off in Meta.' }
        })
        if (!r.ok) {
          await say(r.message)
          return
        }
        const update = payload.message ? replaceTodoBlock(payload.message, offId, turnedOffTodoBlock(r.todo, userId)) : null
        if (update) await respond(payload.response_url, update)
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
      const block = change.status === 'open' ? openTodoBlocks(todo, todo.latest_brief_date ?? todo.first_brief_date) : resolvedTodoBlock(todo, change.status, userId)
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
