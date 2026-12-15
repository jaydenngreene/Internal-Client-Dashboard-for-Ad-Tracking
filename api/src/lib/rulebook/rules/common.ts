import { ruleName, RuleId } from '../explain'
import { breakEvenFactLabel } from '../adBreakEven'
import { addDays, daysBetween as inclusiveDays, type EtDate } from '../../metrics/etDate'
import { DecisionNumbers, numbersFor, otherSource } from '../source'
import type { RuleAction, RuleContext, RuleEntity, RuleFact, Verdict, WindowStats } from '../types'

// Small helpers every rule family shares.

export const nums = (w: WindowStats, ctx: Pick<RuleContext, 'source'>): DecisionNumbers => numbersFor(w, ctx.source)

/**
 * How far CPA is over target, as a fraction (0.5 = 50% over). Spend with no
 * purchases is infinitely over; no spend is null (nothing to judge).
 */
export function cpaOver(n: DecisionNumbers, targetCpa: number): number | null {
  if (n.spend <= 0) return null
  if (n.cpa === null) return Number.POSITIVE_INFINITY
  return fix(n.cpa / targetCpa - 1)
}

/** Ratios rounded to 9 places, so 36 / 30 - 1 is exactly 0.2 at a boundary. */
export const fix = (x: number): number => Math.round(x * 1e9) / 1e9

/** a >= b, ignoring float noise (3.3 >= 3 x 1.1). */
export const gte = (a: number, b: number): boolean => a >= b - 1e-9

export const finiteOrNull = (v: number | null): number | null => (v === null || !Number.isFinite(v) ? null : v)

/** Spend / target CPA. */
export const cpaMultiple = (spend: number, targetCpa: number): number => (targetCpa > 0 ? fix(spend / targetCpa) : 0)

export const daysLive = (e: Pick<RuleEntity, 'firstSpendDate'>, today: string): number | null =>
  e.firstSpendDate ? daysFrom(e.firstSpendDate, today) : null

/** Facts for one window: spend, purchases, CPA, ROAS. */
export function windowFacts(label: string, n: DecisionNumbers, keys: Array<'spend' | 'purchases' | 'cpa' | 'roas'> = ['spend', 'purchases', 'cpa', 'roas']): RuleFact[] {
  const out: RuleFact[] = []
  const k = label.replace(/[^0-9a-z]/gi, '')
  for (const key of keys) {
    if (key === 'spend') out.push({ key: `spend${k}`, label: `${label} spend`, value: n.spend, unit: 'usd' })
    if (key === 'purchases') out.push({ key: `purchases${k}`, label: `${label} purchases`, value: n.purchases, unit: 'count' })
    if (key === 'cpa') out.push({ key: `cpa${k}`, label: `${label} CPA`, value: n.cpa, unit: 'usd' })
    if (key === 'roas') out.push({ key: `roas${k}`, label: `${label} ROAS`, value: n.roas, unit: 'roas' })
  }
  return out
}

export interface FactWindow {
  label: string
  stats: WindowStats
  keys?: Array<'spend' | 'purchases' | 'cpa' | 'roas'>
}

/** Build a verdict with the decision source's numbers and the other source's beside them. */
export function verdict(
  id: RuleId,
  action: RuleAction,
  e: Pick<RuleEntity, 'level' | 'id' | 'name'>,
  ctx: RuleContext,
  windows: FactWindow[],
  extra: RuleFact[] = [],
  more: Partial<Verdict> = {}
): Verdict {
  const other = otherSource(ctx.source)
  const targetFacts: RuleFact[] = []
  if (ctx.target.cpa !== null) targetFacts.push({ key: 'targetCpa', label: 'target CPA', value: ctx.target.cpa, unit: 'usd' })
  if (ctx.target.roas !== null) targetFacts.push({ key: 'targetRoas', label: 'target ROAS', value: ctx.target.roas, unit: 'roas' })
  // Per-ad break-even (fix/costs): every ad verdict says which break-even it used.
  if (ctx.breakEvenUsed && !extra.some((f) => f.key === 'holdRoas')) {
    targetFacts.push({ key: 'breakEvenRoas', label: breakEvenFactLabel(ctx.breakEvenUsed), value: ctx.breakEvenUsed.roas, unit: 'roas' })
  }
  return {
    ruleId: id,
    ruleName: ruleName(id, ctx.settings),
    action,
    level: e.level,
    entityId: e.id,
    entityName: e.name,
    source: ctx.source,
    numbers: [...windows.flatMap((w) => windowFacts(w.label, numbersFor(w.stats, ctx.source), w.keys)), ...extra, ...targetFacts],
    otherSource: other,
    otherNumbers: windows.flatMap((w) => windowFacts(w.label, numbersFor(w.stats, other), w.keys)),
    ...more,
  }
}

/** Fraction fact, e.g. "7-day CPA over target 61%". Infinite (no purchases) shows as n/a. */
export const overFact = (key: string, label: string, over: number | null): RuleFact => ({ key, label, value: finiteOrNull(over), unit: 'pct' })

/** Hours since the most recent budget change, or null with none on record. */
export function hoursSinceLastChange(e: Pick<RuleEntity, 'budgetChanges'>, now: Date): number | null {
  let latest: number | null = null
  for (const c of e.budgetChanges) {
    const t = Date.parse(c.at)
    if (Number.isFinite(t) && (latest === null || t > latest)) latest = t
  }
  return latest === null ? null : (now.getTime() - latest) / 3600000
}

/** In the 72h cooldown after any budget change. */
export function inCooldown(e: Pick<RuleEntity, 'budgetChanges'>, ctx: Pick<RuleContext, 'now' | 'settings'>): boolean {
  const h = hoursSinceLastChange(e, ctx.now)
  return h !== null && h < ctx.settings.cooldownHours
}

export const round2 = (n: number) => Math.round(n * 100) / 100

/** Whole days from a to b (b - a; same day = 0). lib/metrics daysBetween counts inclusively. */
export const daysFrom = (a: EtDate, b: EtDate): number => inclusiveDays(a, b) - 1

export { addDays }
