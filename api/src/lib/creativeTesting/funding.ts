import { db } from '../../db'
import { fundingPlan, neededForNewAdset, type FundingPlan, type FundingStep, type Headroom, type ShiftSource } from '../rulebook'
import { getRuleSettings } from '../rulebook/settings'
import { getVerdicts, type SavedVerdict } from '../rulebook/store'
import { loadBudgetChanges, cooldownStatus } from '../rulebook/cooldown'
import { getHeadroom, headroomLine, monthlyRaiseFor } from '../budgetAware'
import { getAccountRunRate, type RunRateObject } from '../metrics/spend'
import { etDayRangeUtc, etToday } from '../metrics/etDate'

// Funding guard for new creative ad sets (2026-12-16, item 4).
//
// Kado never builds an underfunded ad set. A new ad set is funded when the
// client's headroom (monthly ad budget left per day) plus money Kado already
// freed today (cuts and pauses not yet in the run rate) covers its daily
// budget, and that budget covers what its ads need (ads x 2 x target CPA over
// 7 days, rulebook/budget.ts). Shifts from other ad sets never count until a
// person presses "Move ... and build", which changes the budget in Meta, logs
// it and starts the 72-hour cooldown, then builds.
//
// Shift sources, losers first (rulebook/budget.ts fundingPlan): today's
// turn_off/pause/cut verdicts, worst CPA vs target first, then the others by
// size. Never winners, ad sets in Learning, the 72-hour cooldown, or running
// creative tests. A client with no monthly ad budget set is let through.
//
// Only new builds are guarded. Live ad sets and running tests are never touched.

export const FUND_PREFIX = 'fund'

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)

export interface FundingNeed {
  clientId: string
  /** Ads in the new ad set. */
  ads: number
  /** Target CPA its test is judged on (null = unknown). */
  targetCpa: number | null
  /** The ad set's daily budget (null = unknown). */
  adsetDaily: number | null
}

export type FundingCheck =
  | { ok: true; note: string }
  | { ok: false; reason: 'underfunded_adset' | 'no_headroom'; message: string; plan: FundingPlan | null; headroom: Headroom; targetCpa: number | null }

export interface FundingState {
  headroom: Headroom
  freed: Array<{ id: string; name: string; daily: number }>
  sources: ShiftSource[]
  settings: Awaited<ReturnType<typeof getRuleSettings>>
}

// ---------- pure ----------

const LOSER_ACTIONS = new Set(['turn_off', 'pause', 'cut'])

/** The CPA a verdict was judged on: its first cpa<window> fact. */
export function verdictCpa(v: Pick<SavedVerdict, 'numbers'>): number | null {
  const f = v.numbers.find((n) => /^cpa\d+$/.test(n.key))
  return f && typeof f.value === 'number' && Number.isFinite(f.value) ? f.value : null
}

/** Budget owners (ad sets or CBO campaigns) as shift sources, with today's verdicts. */
export function shiftSourcesFrom(
  objects: Pick<RunRateObject, 'id' | 'name' | 'dailyBudget'>[],
  verdicts: Pick<SavedVerdict, 'entityId' | 'action' | 'newDailyBudget' | 'numbers'>[],
  hoursSinceChange: Map<string, number | null>,
  creativeTestIds: Set<string>
): ShiftSource[] {
  const byId = new Map<string, typeof verdicts>()
  for (const v of verdicts) byId.set(v.entityId, [...(byId.get(v.entityId) ?? []), v])
  return objects
    .filter((o) => o.dailyBudget > 0 && !creativeTestIds.has(o.id))
    .map((o) => {
      const vs = byId.get(o.id) ?? []
      const loser = vs.find((v) => LOSER_ACTIONS.has(v.action))
      const cpaFrom = loser ?? vs.find((v) => verdictCpa(v) !== null)
      return {
        id: o.id,
        name: o.name ?? o.id,
        daily: o.dailyBudget,
        isWinner: vs.some((v) => v.action === 'winner'),
        learning: vs.some((v) => v.action === 'learning'),
        hoursSinceChange: hoursSinceChange.get(o.id) ?? null,
        loser: loser ? { action: loser.action as 'turn_off' | 'pause' | 'cut', cutTo: loser.newDailyBudget } : null,
        cpa: cpaFrom ? verdictCpa(cpaFrom) : null,
      }
    })
}

/** Decide from loaded state. */
export function decideFunding(need: FundingNeed, state: FundingState): FundingCheck {
  const h = state.headroom
  if (!h.known || h.headroomDaily === null) return { ok: true, note: headroomLine(h) }
  if (need.targetCpa !== null && need.targetCpa > 0 && need.adsetDaily !== null) {
    const n = neededForNewAdset(need.ads, need.targetCpa, state.settings)
    if (need.adsetDaily + 0.005 < n.perDay) {
      return {
        ok: false,
        reason: 'underfunded_adset',
        targetCpa: need.targetCpa,
        headroom: h,
        plan: null,
        message: `This ad set is set to ${usd(need.adsetDaily)}/day, but its ${need.ads} ads need ${usd(n.perDay)}/day (${need.ads} x 2 x ${usd(need.targetCpa)} target CPA over ${n.days} days). Raise its budget or take ads out, then try again.`,
      }
    }
  }
  if (need.targetCpa === null && need.adsetDaily === null) return { ok: true, note: 'No target CPA or ad set budget, so funding was not checked.' }
  const plan = fundingPlan({
    ads: need.ads,
    targetCpa: need.targetCpa ?? 0,
    headroomDaily: h.headroomDaily,
    freed: state.freed,
    shiftSources: state.sources,
    settings: state.settings,
    requiredDaily: need.adsetDaily,
  })
  const required = Math.max(plan.needed.perDay, need.adsetDaily ?? 0)
  if (plan.fundedNow) return { ok: true, note: `Funded: ${usd(required)}/day fits. ${headroomLine(h)}` }
  const short = plan.steps.filter((s) => s.kind !== 'shift' && s.kind !== 'add_budget').reduce((t, s) => t + s.amountDaily, 0)
  return {
    ok: false,
    reason: 'no_headroom',
    targetCpa: need.targetCpa,
    headroom: h,
    plan,
    message: `Not built: this ad set needs ${usd(required)}/day and only ${usd(short)}/day is free (headroom plus money freed today). ${headroomLine(h)}`,
  }
}

/** One shift line: "Move $30.00/day from X (CPA $50.00 vs $25.00 target) and build". */
export function moveLabel(s: FundingStep, targetCpa: number | null): string {
  const cpa = s.cpa === null || s.cpa === undefined ? 'no sales' : `CPA ${usd(s.cpa)}`
  const vs = targetCpa ? ` vs ${usd(targetCpa)} target` : ''
  return `Move ${usd(s.amountDaily)}/day from ${s.name ?? s.id} (${cpa}${vs}) and build`
}

function moveDetail(s: FundingStep): string {
  return s.move === 'pause'
    ? `pauses it (${usd(s.fromDaily ?? s.amountDaily)}/day, a loser today)`
    : `cuts it from ${usd(s.fromDaily ?? 0)} to ${usd(s.toDaily ?? 0)}/day${s.loser ? ' (a loser today)' : ' (20% max)'}`
}

export interface FundingButtonContext {
  adsetId: string
  /** The Approve choices to apply after the move (budget, start day, landing), or null for a failed build. */
  decision: { m: number; l: string | null; h: 'product' | 'home' } | null
}

/** The refusal card: needed budget, headroom, shift options with Move buttons, Raise monthly budget. */
export function fundingBlocks(adsetName: string, check: Extract<FundingCheck, { ok: false }>, ctx: FundingButtonContext): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [
    { type: 'section', text: { type: 'mrkdwn', text: `:no_entry: *Not built: ${esc(adsetName)} isn't funded.*\n${esc(check.message)}` } },
  ]
  if (!check.plan) return blocks
  const p = check.plan
  const value = JSON.stringify(ctx.decision ?? {})
  const shifts = p.steps.filter((s) => s.kind === 'shift')
  const gap = p.steps.find((s) => s.kind === 'add_budget')?.amountDaily ?? 0
  const neededLine = check.targetCpa
    ? `Needed: ${usd(Math.max(p.needed.perDay, p.coveredDaily + gap))}/day (${p.needed.ads} ads x 2 x ${usd(check.targetCpa)} target CPA over ${p.needed.days} days, or the ad set's own budget if more).`
    : `Needed: ${usd(p.coveredDaily + gap)}/day (the ad set's budget).`
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: neededLine } })
  if (shifts.length) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: 'Move money from (losers first, never winners, Learning or the 72-hour cooldown). Each button changes the budget in Meta, logs it, starts its cooldown, then builds:' }] })
    for (const s of shifts) {
      const cents = Math.round(s.amountDaily * 100)
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: `${esc(moveLabel(s, check.targetCpa))}: ${moveDetail(s)}.` },
        accessory: {
          type: 'button',
          action_id: `${FUND_PREFIX}:move:${ctx.adsetId}:${s.id}:${cents}:${s.move === 'pause' ? 'p' : 'c'}`,
          text: { type: 'plain_text', text: cut(moveLabel(s, check.targetCpa), 75) },
          value,
          confirm: {
            title: { type: 'plain_text', text: 'Change Meta?' },
            text: { type: 'mrkdwn', text: `Kado ${moveDetail(s)} in Meta now, then builds *${esc(adsetName)}*. If Meta refuses, nothing is built.` },
            confirm: { type: 'plain_text', text: 'Move and build' },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        },
      })
    }
  } else {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: 'No ad set can give money today (none are losers or big enough, or they are winners, in Learning or in the 72-hour cooldown).' }] })
  }
  if (gap > 0.005) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `Even after every move above, ${usd(gap)}/day is still short.` }] })
  const short = Math.max(0, Math.max(p.needed.perDay, p.coveredDaily + gap) - p.steps.filter((s) => s.kind === 'headroom' || s.kind === 'freed').reduce((t, s) => t + s.amountDaily, 0))
  const raise = monthlyRaiseFor(short, check.headroom)
  blocks.push({
    type: 'actions',
    elements: [
      {
        type: 'button',
        action_id: `${FUND_PREFIX}:raise:${ctx.adsetId}:${Math.round(raise * 100)}`,
        text: { type: 'plain_text', text: `Raise monthly budget +${usd(raise)} and build` },
        value,
        confirm: {
          title: { type: 'plain_text', text: 'Raise the budget?' },
          text: { type: 'mrkdwn', text: `Raises this client's monthly ad budget by ${usd(raise)} (account leads and up only), then builds *${esc(adsetName)}*.` },
          confirm: { type: 'plain_text', text: 'Raise and build' },
          deny: { type: 'plain_text', text: 'Cancel' },
        },
      },
    ],
  })
  return blocks
}

/** Text only, for places with no build button (Test this, new versions, Graduate). */
export function fundingText(check: Extract<FundingCheck, { ok: false }>): string {
  const lines = [check.message]
  const shifts = check.plan?.steps.filter((s) => s.kind === 'shift') ?? []
  if (shifts.length) lines.push(`Money could come from: ${shifts.map((s) => `${s.name} (${usd(s.amountDaily)}/day, ${s.cpa === null || s.cpa === undefined ? 'no sales' : `CPA ${usd(s.cpa)}`})`).join(', ')}.`)
  lines.push('Move money or raise the monthly ad budget (account leads), then press it again.')
  return lines.join(' ')
}

export type FundingClick = { kind: 'move'; adsetId: string; objectId: string; cents: number; move: 'pause' | 'cut' } | { kind: 'raise'; adsetId: string; cents: number }

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

export function decodeFunding(actionId: string): FundingClick | null {
  const mv = new RegExp(`^${FUND_PREFIX}:move:(${UUID}):(\\d{1,30}):(\\d{1,9}):(p|c)$`, 'i').exec(actionId)
  if (mv) return { kind: 'move', adsetId: mv[1], objectId: mv[2], cents: Number(mv[3]), move: mv[4] === 'p' ? 'pause' : 'cut' }
  const rs = new RegExp(`^${FUND_PREFIX}:raise:(${UUID}):(\\d{1,9})$`, 'i').exec(actionId)
  if (rs) return { kind: 'raise', adsetId: rs[1], cents: Number(rs[2]) }
  return null
}

// ---------- loading ----------

/** Creative test ad sets and campaigns: running tests are never a source. */
async function creativeTestIds(clientId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ a: string | null; c: string | null }>(
    `SELECT meta_adset_id AS a, meta_campaign_id AS c FROM creative_adsets WHERE client_id = $1 AND kind = 'test'`,
    [clientId]
  )
  return new Set(rows.flatMap((r) => [r.a, r.c]).filter((x): x is string => !!x))
}

/** Kado's own cuts and pauses today (ET) that Meta's budgets Kado last read don't show yet. */
async function freedToday(clientId: string, since: Date | null, now: Date): Promise<FundingState['freed']> {
  const { start } = etDayRangeUtc(etToday(now), etToday(now))
  const from = since && since > start ? since : start
  const { rows } = await db.query<{ object_id: string; object_name: string | null; freed: string }>(
    `SELECT object_id, MAX(object_name) AS object_name, SUM(before_daily - after_daily) AS freed
     FROM budget_changes
     WHERE client_id = $1 AND via IN ('slack', 'dashboard') AND created_at > $2 AND after_daily < before_daily
     GROUP BY object_id`,
    [clientId, from]
  )
  return rows.map((r) => ({ id: r.object_id, name: r.object_name ?? r.object_id, daily: Math.round(Number(r.freed) * 100) / 100 })).filter((r) => r.daily > 0)
}

export async function loadFundingState(clientId: string, now: Date = new Date()): Promise<FundingState> {
  const [headroom, runRate, settings, verdicts, testIds] = await Promise.all([
    getHeadroom(clientId, now),
    getAccountRunRate(clientId),
    getRuleSettings(clientId),
    getVerdicts(clientId, { asOf: etToday(now) }),
    creativeTestIds(clientId),
  ])
  const changes = await loadBudgetChanges(clientId, runRate.byObject.map((o) => o.id))
  const hours = new Map<string, number | null>()
  for (const o of runRate.byObject) {
    const list = changes.get(o.id) ?? []
    const last = list.reduce<number | null>((m, c) => {
      const t = Date.parse(c.at)
      return m === null || t > m ? t : m
    }, null)
    // Cooling (72 hours by default) reads as 0 hours so fundingPlan skips it.
    hours.set(o.id, cooldownStatus(list, now, settings).inCooldown ? 0 : last === null ? null : (now.getTime() - last) / 3_600_000)
  }
  const freed = await freedToday(clientId, runRate.checkedAt, now)
  return { headroom, freed, sources: shiftSourcesFrom(runRate.byObject, verdicts, hours, testIds), settings }
}

export async function checkFunding(need: FundingNeed, now: Date = new Date()): Promise<FundingCheck> {
  return decideFunding(need, await loadFundingState(need.clientId, now))
}

/**
 * Can this week's slots be funded (the weekly plan's check before posting)?
 * All slots' ad sets together against headroom plus money freed today. The
 * plan still posts either way (strategy costs nothing); the line tells the
 * strategist to move money before Thursday, since Kado won't build unfunded.
 */
export function weeklyFundingLine(check: FundingCheck, slots: number, perAdsetDaily: number | null): string {
  const each = perAdsetDaily ? ` (${usd(perAdsetDaily)}/day each)` : ''
  if (check.ok) return `:moneybag: ${slots} slot${slots === 1 ? '' : 's'}${each}: ${check.note}`
  const shifts = check.plan?.steps.filter((s) => s.kind === 'shift') ?? []
  const from = shifts.length ? ` Losers that could give money: ${shifts.slice(0, 3).map((s) => `${s.name} (${usd(s.amountDaily)}/day)`).join(', ')}.` : ''
  return `:warning: *Not funded yet:* ${slots} slot${slots === 1 ? '' : 's'}${each}. ${check.message}${from} Move money or raise the monthly ad budget before Thursday, or Kado won't build them.`
}

/** The target CPA a new test ad set is judged on (the plan's: rulebook target for COLD, rt_target_cpa for RT). */
export async function testTargetCpa(clientId: string, audience: string): Promise<number | null> {
  const { getPlan, getSettings } = await import('./store')
  const s = await getSettings(clientId)
  const p = await getPlan(clientId, s, audience === 'RT' ? 'RT' : 'COLD')
  return p.inputs.targetCpa
}
