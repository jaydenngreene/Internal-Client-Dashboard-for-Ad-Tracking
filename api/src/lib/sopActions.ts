import { db } from '../db'
import { isApprover } from './creativeTesting/slackApproval'
import { slackActor, recordBudgetChange, type Actor } from './budgetChanges'
import { actOnPauseCard, type PauseCardVerb } from './pauseOrRollback'
import { decideOriginal, dismissBreakout, duplicateBreakout } from './breakout'
import { checkMonthlyRaise, fitFor, getHeadroom, monthlyRaiseFor, raiseMonthlyBudget } from './budgetAware'
import { stepSingleBudget, resolvedRecMessage } from './recActions'
import { executeBudgetStep, getDailyBudgetBase } from './adBudget'
import { guardBudgetChange, loadBudgetChanges, cooldownStatus } from './rulebook/cooldown'
import { getRuleSettings } from './rulebook'
import { getAccountRunRate } from './metrics/spend'
import { metaFor } from './sop/meta'
import { esc, money, plain, resolvedCard, SOP_PREFIX } from './sop/blocks'

// Slack clicks on the SOP cards (2026-12-14, Agent 4). slackInteractions.ts
// sends every action id starting with "sop:" here (a one-line hook), so the
// shared route file barely changes. Actions:
//   sop:fu:<rollback|pause|keep|dismiss>:<followupId> Pause or roll back card (lib/pauseOrRollback.ts)
//   sop:bo:go:<breakoutId>:<15|20>                     breakout: duplicate at 1.5x / 2x
//   sop:bo:<dismiss|origcut|origoff|keep>:<breakoutId> breakout cards
//   sop:shift:<suggestionId>:<pct>                     raise that doesn't fit: pick where it comes from
//   sop:shiftgo:<suggestionId>:<pct>                   (the picker) value = source object id
//   sop:rmb:<suggestionId>:<pct>                       raise the monthly budget and do it
// Every click is checked with isApprover (admins and media buyers), and the
// monthly budget raise also needs account lead or up on that client.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const META_ID = /^\d{5,25}$/
const STEPS = [10, 15, 20]

export type SopAction =
  | { kind: 'fu'; verb: PauseCardVerb; id: string }
  | { kind: 'bo'; verb: 'go'; id: string; multiplier: number }
  | { kind: 'bo'; verb: 'dismiss' | 'origcut' | 'origoff' | 'keep'; id: string }
  | { kind: 'shift'; id: string; pct: number }
  | { kind: 'shiftgo'; id: string; pct: number; source: string }
  | { kind: 'rmb'; id: string; pct: number }

export const isSopAction = (actionId: string | undefined): boolean => (actionId ?? '').startsWith(`${SOP_PREFIX}:`)

export function decodeSop(actionId: string, picked?: string | null): SopAction | null {
  const [prefix, kind, a, b, c] = actionId.split(':')
  if (prefix !== SOP_PREFIX) return null
  if (kind === 'fu') return ['rollback', 'pause', 'keep', 'dismiss'].includes(a) && UUID.test(b ?? '') ? { kind, verb: a as PauseCardVerb, id: b } : null
  if (kind === 'bo') {
    if (!UUID.test(b ?? '')) return null
    if (a === 'go') {
      const m = Number(c) / 10
      return m === 1.5 || m === 2 ? { kind, verb: 'go', id: b, multiplier: m } : null
    }
    return ['dismiss', 'origcut', 'origoff', 'keep'].includes(a) ? { kind, verb: a as 'dismiss' | 'origcut' | 'origoff' | 'keep', id: b } : null
  }
  if (kind === 'shift' || kind === 'rmb') {
    const pct = Number(b)
    return UUID.test(a ?? '') && STEPS.includes(pct) ? { kind, id: a, pct } : null
  }
  if (kind === 'shiftgo') {
    const pct = Number(b)
    return UUID.test(a ?? '') && STEPS.includes(pct) && picked && META_ID.test(picked) ? { kind, id: a, pct, source: picked } : null
  }
  return null
}

type Msg = { text?: string; blocks?: { block_id?: string }[]; attachments?: { color?: string; fallback?: string; blocks?: { block_id?: string }[] }[] }
export interface SopPayload {
  actions?: { action_id?: string; selected_option?: { value?: string } | null }[]
  response_url?: string
  message?: Msg
  channel?: { id?: string }
}

export type SopOutcome =
  | { ok: true; line: string; key: { rec?: string } | { card: string } }
  | { ok: true; rows: unknown[]; recId: string }
  | { ok: false; message: string; ping?: string | null }

async function respond(url: string | undefined, body: Record<string, unknown>): Promise<void> {
  if (!url || !/^https:\/\/hooks\.slack\.com\//.test(url)) return
  await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch((err) => console.error('[sop] response_url post failed', err))
}

// ---------- raise that doesn't fit ----------

type Sugg = { id: string; client_id: string; platform: string; kind: string; status: string; to_campaign_id: string | null; to_campaign_name: string | null; current_daily_budget: string | null }

/** The raise itself must be allowed (cooldown, 20%) before anything else changes. */
async function raiseAllowed(s: Sugg, pct: number): Promise<string | null> {
  if (!s.to_campaign_id || s.current_daily_budget === null) return 'This recommendation has no budget to raise.'
  const cur = Number(s.current_daily_budget)
  const g = await guardBudgetChange(s.client_id, s.to_campaign_id, cur, cur * (1 + pct / 100))
  return g.ok ? null : g.message
}

async function openRaise(id: string): Promise<Sugg | null> {
  const { rows } = await db.query<Sugg>(`SELECT * FROM budget_reallocation_suggestions WHERE id = $1 AND kind = 'increase' AND status = 'pending'`, [id])
  return rows[0] ?? null
}

export interface ShiftSourceOption {
  id: string
  name: string
  daily: number
}

/** Pure: ad sets or campaigns that can give `amount` a day (20% max each), not the target, not in cooldown, not winners. */
export function shiftSources(
  snaps: { objectId: string; name: string | null; dailyBudget: number | null; level: string }[],
  targetId: string,
  amount: number,
  coolingIds: Set<string>,
  winnerIds: Set<string>,
  maxChangePct: number
): ShiftSourceOption[] {
  return snaps
    .filter((s) => s.objectId !== targetId && s.dailyBudget !== null && s.dailyBudget * maxChangePct + 0.005 >= amount && !coolingIds.has(s.objectId) && !winnerIds.has(s.objectId))
    .sort((a, b) => (b.dailyBudget ?? 0) - (a.dailyBudget ?? 0))
    .map((s) => ({ id: s.objectId, name: s.name ?? s.objectId, daily: s.dailyBudget! }))
}

async function shiftPicker(a: { id: string; pct: number }): Promise<SopOutcome> {
  const s = await openRaise(a.id)
  if (!s || !s.to_campaign_id || s.current_daily_budget === null) return { ok: false, message: 'This raise was already answered or changed. Nothing was changed.' }
  const amount = Math.round(Number(s.current_daily_budget) * a.pct) / 100
  const [runRate, settings] = await Promise.all([getAccountRunRate(s.client_id), getRuleSettings(s.client_id)])
  const snaps = runRate.byObject.map((o) => ({ objectId: o.id, name: o.name, dailyBudget: o.dailyBudget, level: o.level }))
  const changes = await loadBudgetChanges(s.client_id, snaps.map((x) => x.objectId))
  const cooling = new Set(snaps.filter((x) => cooldownStatus(changes.get(x.objectId) ?? [], new Date(), settings).inCooldown).map((x) => x.objectId))
  const { rows: w } = await db.query<{ id: string }>(
    `SELECT to_campaign_id AS id FROM budget_reallocation_suggestions WHERE client_id = $1 AND status = 'pending' AND kind = 'increase' AND to_campaign_id IS NOT NULL`,
    [s.client_id]
  )
  const options = shiftSources(snaps, s.to_campaign_id, amount, cooling, new Set(w.map((x) => x.id)), settings.maxChangePct)
  const name = s.to_campaign_name ?? s.to_campaign_id
  if (!options.length) {
    return { ok: false, message: `No live ad set or campaign can give ${money(amount)}/day for *${esc(name)}* (each gives ${Math.round(settings.maxChangePct * 100)}% at most, none in cooldown, never from a winner). Raise the monthly budget instead, or dismiss.` }
  }
  return {
    ok: true,
    recId: s.id,
    rows: [
      {
        type: 'actions',
        block_id: `recact:b:${s.id}`,
        elements: [
          {
            type: 'static_select',
            action_id: `${SOP_PREFIX}:shiftgo:${s.id}:${a.pct}`,
            placeholder: plain(`Take ${money(amount)}/day from...`),
            options: options.slice(0, 25).map((o) => ({ text: plain(`${o.name} (${money(o.daily)}/day)`), value: o.id })),
            confirm: {
              title: plain('Shift this budget?'),
              text: { type: 'mrkdwn', text: `Kado takes ${money(amount)} a day off the one you picked and adds it to *${esc(name)}* (+${a.pct}%). Both are changed in Meta.` },
              confirm: plain('Yes, shift it'),
              deny: plain('No'),
            },
          },
          { type: 'button', action_id: `rec:dismiss:b:${s.id}`, value: s.id, text: plain('Dismiss') },
        ],
      },
    ],
  }
}

async function doShift(a: { id: string; pct: number; source: string }, by: Actor): Promise<SopOutcome> {
  const s = await openRaise(a.id)
  if (!s || !s.to_campaign_id || s.current_daily_budget === null) return { ok: false, message: 'This raise was already answered or changed. Nothing was changed.' }
  const blocked = await raiseAllowed(s, a.pct)
  if (blocked) return { ok: false, message: blocked }
  const m = await metaFor(s.client_id)
  if (!m) return { ok: false, message: 'This client has no Meta connection in Kado.' }
  const amount = Math.round(Number(s.current_daily_budget) * a.pct) / 100
  const live = await getDailyBudgetBase(s.client_id, m.config, a.source)
  if (live.daily === null) return { ok: false, message: 'That one has no daily budget of its own. Nothing was changed.' }
  const after = Math.round((live.daily - amount) * 100) / 100
  const guard = await guardBudgetChange(s.client_id, a.source, live.daily, after)
  if (!guard.ok) return { ok: false, message: guard.message }
  const { rows: sn } = await db.query<{ name: string | null }>(`SELECT name FROM meta_delivery_status WHERE client_id = $1 AND entity_id = $2 LIMIT 1`, [s.client_id, a.source])
  const sourceName = sn[0]?.name ?? a.source
  const step = await executeBudgetStep('facebook_ads', m.config, a.source, 'decrease', amount / live.daily)
  await recordBudgetChange({ clientId: s.client_id, platform: 'facebook_ads', objectId: a.source, objectName: sourceName, beforeDaily: step.beforeCents / 100, afterDaily: step.afterCents / 100, by, note: `Shifted to ${s.to_campaign_name ?? s.to_campaign_id}.` })
  const r = await stepSingleBudget(s.id, 'increase', a.pct, by)
  if (!r.ok) return { ok: false, message: `Kado cut ${sourceName} by ${money(amount)}/day, then the raise failed: ${r.message} Put the money back in Ads Manager or raise it there.` }
  return { ok: true, key: { rec: s.id }, line: `:left_right_arrow: ${money(amount)}/day *shifted* from \`${esc(sourceName)}\` to \`${esc(r.adName)}\` (+${a.pct}%) by ${esc(by.label)} (changed in Meta).` }
}

async function raiseMonthlyAndDo(a: { id: string; pct: number }, slackUserId: string, by: Actor): Promise<SopOutcome> {
  const s = await openRaise(a.id)
  if (!s || s.current_daily_budget === null) return { ok: false, message: 'This raise was already answered or changed. Nothing was changed.' }
  const blocked = await raiseAllowed(s, a.pct)
  if (blocked) return { ok: false, message: blocked }
  const allowed = await checkMonthlyRaise(s.client_id, slackUserId)
  if (!allowed.allowed) return { ok: false, message: allowed.message, ping: allowed.ping }
  const h = await getHeadroom(s.client_id)
  const fit = fitFor((Number(s.current_daily_budget) * a.pct) / 100, h)
  const name = s.to_campaign_name ?? s.to_campaign_id ?? ''
  let note = ''
  if (fit.fits === false) {
    const add = monthlyRaiseFor(fit.shortByDaily, h)
    const r = await raiseMonthlyBudget(s.client_id, add, { label: by.label, via: 'slack' }, `Raise ${name} ${a.pct}%`)
    note = ` Monthly ad budget ${r.before !== null ? money(r.before) : 'not set'} to ${money(r.after)}.`
  }
  const r = await stepSingleBudget(s.id, 'increase', a.pct, by)
  if (!r.ok) return { ok: false, message: `${note ? `${note.trim()} ` : ''}The raise itself failed: ${r.message}` }
  return { ok: true, key: { rec: s.id }, line: `:moneybag: \`${esc(r.adName)}\` budget *raised ${a.pct}%* by ${esc(by.label)} (changed in Meta).${note}` }
}

// ---------- dispatch ----------

export async function applySop(a: SopAction, slackUserId: string, by: Actor): Promise<SopOutcome> {
  switch (a.kind) {
    case 'fu': {
      const r = await actOnPauseCard(a.id, a.verb, by)
      return r.ok ? { ok: true, line: r.line, key: { card: `fu:${a.id}` } } : r
    }
    case 'bo': {
      const r =
        a.verb === 'go' ? await duplicateBreakout(a.id, a.multiplier, by)
        : a.verb === 'dismiss' ? await dismissBreakout(a.id, by)
        : await decideOriginal(a.id, a.verb, by)
      const key = a.verb === 'go' || a.verb === 'dismiss' ? `bo:${a.id}` : `bo2:${a.id}`
      return r.ok ? { ok: true, line: r.line, key: { card: key } } : r
    }
    case 'shift':
      return shiftPicker(a)
    case 'shiftgo':
      return doShift(a, by)
    case 'rmb':
      return raiseMonthlyAndDo(a, slackUserId, by)
  }
}

/** The click, start to finish. Answers Slack right away; the work runs after. */
export function handleSopAction(payload: SopPayload, slackUserId: string): void {
  const act = payload.actions?.[0]
  const a = decodeSop(act?.action_id ?? '', act?.selected_option?.value ?? null)
  if (!a) return
  const say = (text: string) => respond(payload.response_url, { response_type: 'ephemeral', replace_original: false, text })
  setImmediate(async () => {
    try {
      if (!(await isApprover(slackUserId))) {
        await say('Only admins and media buyers can act on these cards.')
        return
      }
      const r = await applySop(a, slackUserId, await slackActor(slackUserId))
      if (!r.ok) {
        await say(`Couldn't do that: ${r.message}`)
        if (r.ping) await respond(payload.response_url, { response_type: 'in_channel', replace_original: false, text: r.ping })
        return
      }
      if (!payload.message) return
      if ('rows' in r) {
        // Swap the raise card's buttons for the picker.
        const blocks = (payload.message.blocks ?? []).flatMap((b) => (b.block_id === `recact:b:${r.recId}` ? r.rows : [b]))
        await respond(payload.response_url, { replace_original: true, text: payload.message.text ?? '', blocks, ...(payload.message.attachments ? { attachments: payload.message.attachments } : {}) })
        return
      }
      const line = r.line
      const update = 'rec' in r.key && r.key.rec ? resolvedRecMessage(payload.message, 'b', r.key.rec, line) : 'card' in r.key ? resolvedCard(payload.message, r.key.card, line) : null
      if (update) await respond(payload.response_url, update)
    } catch (err) {
      console.error('[sop] click failed', err)
      await say('Kado hit an error. Try again, or tell #dev-internal.')
    }
  })
}
