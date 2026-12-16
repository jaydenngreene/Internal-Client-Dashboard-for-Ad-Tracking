import { metaFor, setStatus } from '../sop/meta'
import { executeBudgetStep, getDailyBudgetBase } from '../adBudget'
import { recordBudgetChange, slackActor } from '../budgetChanges'
import { checkMonthlyRaise, raiseMonthlyBudget } from '../budgetAware'
import { loadFundingState, type FundingClick } from './funding'
import { applyDecision, loadApprovalAdset } from './slackApproval'

// The buttons on the funding card (funding.ts, 2026-12-16). A person presses
// one: Kado makes that change in Meta (pause or cut the source) or raises the
// monthly budget, logs it (change log + budget_changes, which starts the
// 72-hour cooldown), then approves and builds. If Meta refuses the change,
// nothing is built.

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export type FundingOutcome =
  | { ok: true; summary: string; build: { adsetId: string; from: 'approved' | 'failed' } }
  | { ok: false; message: string; ping?: string | null; blocks?: Record<string, unknown>[] }

interface SavedDecision {
  m?: number
  l?: string | null
  h?: 'product' | 'home'
}

function readDecision(value: string | undefined): SavedDecision {
  try {
    const v = JSON.parse(value ?? '{}') as SavedDecision
    return {
      m: typeof v.m === 'number' && v.m > 0 && v.m <= 3 ? v.m : 1,
      l: typeof v.l === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.l) ? v.l : null,
      h: v.h === 'home' ? 'home' : 'product',
    }
  } catch {
    return { m: 1, l: null, h: 'product' }
  }
}

export async function fundAndBuild(click: FundingClick, value: string | undefined, slackUserId: string): Promise<FundingOutcome> {
  const a = await loadApprovalAdset(click.adsetId)
  if (!a) return { ok: false, message: 'That ad set no longer exists. Nothing was changed.' }
  if (a.status !== 'pending_approval' && a.status !== 'failed') {
    return { ok: false, message: `This ad set is ${a.status.replace('_', ' ')} now, so nothing was changed.` }
  }
  const by = await slackActor(slackUserId)
  let did: string

  if (click.kind === 'move') {
    // Fresh look: the source must still be allowed to give money right now.
    const state = await loadFundingState(a.client_id)
    const src = state.sources.find((s) => s.id === click.objectId)
    const cooling = src && src.hoursSinceChange !== null && src.hoursSinceChange < state.settings.cooldownHours
    if (!src || src.isWinner || src.learning || cooling) {
      return { ok: false, message: `${src?.name ?? click.objectId} can't give money anymore (a winner, in Learning, in its 72-hour cooldown, or no longer live). Nothing was changed in Meta and nothing was built.` }
    }
    const m = await metaFor(a.client_id)
    if (!m) return { ok: false, message: 'This client has no Meta connection in Kado. Nothing was changed.' }
    try {
      if (click.move === 'pause') {
        await setStatus(m, src.id, 'PAUSED')
        await recordBudgetChange({
          clientId: a.client_id, platform: 'facebook_ads', objectId: src.id, objectName: src.name, beforeDaily: src.daily, afterDaily: 0, by,
          note: `Paused to fund ${a.name}.`, followup: false,
        })
        did = `paused \`${src.name}\` (${usd(src.daily)}/day)`
      } else {
        const live = await getDailyBudgetBase(a.client_id, m.config, src.id)
        if (live.daily === null) return { ok: false, message: `${src.name} has no daily budget of its own. Nothing was changed and nothing was built.` }
        const amount = Math.min(click.cents / 100, live.daily - 1)
        if (!(amount > 0)) return { ok: false, message: `${src.name} is already at the $1/day minimum. Nothing was changed and nothing was built.` }
        const step = await executeBudgetStep('facebook_ads', m.config, src.id, 'decrease', amount / live.daily)
        await recordBudgetChange({
          clientId: a.client_id, platform: 'facebook_ads', objectId: src.id, objectName: src.name,
          beforeDaily: step.beforeCents / 100, afterDaily: step.afterCents / 100, by, note: `Cut to fund ${a.name}.`,
        })
        did = `cut \`${src.name}\` from ${usd(step.beforeCents / 100)} to ${usd(step.afterCents / 100)}/day`
      }
    } catch (e) {
      return { ok: false, message: `Meta refused the change to ${src.name}: ${(e as Error).message} Nothing was built.` }
    }
  } else {
    const allowed = await checkMonthlyRaise(a.client_id, slackUserId)
    if (!allowed.allowed) return { ok: false, message: allowed.message, ping: allowed.ping }
    const r = await raiseMonthlyBudget(a.client_id, click.cents / 100, { label: by.label, via: 'slack' }, `Fund ${a.name}`)
    did = `raised the monthly ad budget ${r.before !== null ? `from ${usd(r.before)} ` : ''}to ${usd(r.after)}`
  }

  const head = `:left_right_arrow: <@${slackUserId}> ${did} to fund \`${a.name}\` (logged, 72-hour cooldown started).`
  if (a.status === 'failed') return { ok: true, summary: `${head} Kado builds it now.`, build: { adsetId: a.id, from: 'failed' } }
  // Approve with the choices from the first press; the funding check runs again with the money moved.
  const d = readDecision(value)
  const res = await applyDecision({ kind: 'approve', adsetId: a.id, budgetMultiplier: d.m ?? 1, launchDate: d.l ?? null, landing: d.h ?? 'product', note: '' }, slackUserId)
  if (!res.ok) return { ok: false, message: `${head.replace(':left_right_arrow: ', '')} It still isn't approved: ${res.message}`, blocks: res.blocks }
  return { ok: true, summary: `${head}\n${res.summary}`, build: { adsetId: a.id, from: 'approved' } }
}
