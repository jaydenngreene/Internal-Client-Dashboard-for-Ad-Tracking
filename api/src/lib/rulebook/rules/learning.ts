import type { RuleContext, RuleEntity, Verdict } from '../types'
import { cpaMultiple, daysBetween, nums, verdict } from './common'

// Learning (spec 2026-12-14): no verdict within 3 days of launch or a
// significant edit, or while Meta shows Learning. The one exception: 0
// purchases on 3x target CPA of spend (settled 7 days) is turned off anyway.

export interface LearningState {
  learning: boolean
  /** Why: 'launch', 'edit' or 'meta'. */
  why: 'launch' | 'edit' | 'meta' | null
  /** The exception fired: 0 purchases on 3x CPA. */
  noSales: boolean
}

export function learningState(e: RuleEntity, ctx: RuleContext): LearningState {
  const s = ctx.settings
  const recent = (d: string | null) => d !== null && daysBetween(d, ctx.today) < s.learningDays
  const why: LearningState['why'] = recent(e.firstSpendDate) ? 'launch' : recent(e.lastSignificantEdit) ? 'edit' : e.learning ? 'meta' : null
  if (!why) return { learning: false, why: null, noSales: false }
  const n = nums(e.windows.settled7, ctx)
  const cpa = ctx.target.cpa
  const noSales = cpa !== null && n.purchases === 0 && cpaMultiple(n.spend, cpa) >= s.learningKillCpaMultiple
  return { learning: true, why, noSales }
}

/** The learning verdict (no verdict yet, or the 0-purchase exception), or null when not learning. */
export function learningVerdict(e: RuleEntity, ctx: RuleContext): Verdict | null {
  const st = learningState(e, ctx)
  if (!st.learning) return null
  const cpa = ctx.target.cpa
  const n = nums(e.windows.settled7, ctx)
  const extra = cpa !== null ? [{ key: 'spendCpaMultiple', label: 'spend vs target CPA', value: cpaMultiple(n.spend, cpa), unit: 'multiple' as const }] : []
  const w = [{ label: '7-day', stats: e.windows.settled7, keys: ['spend', 'purchases'] as Array<'spend' | 'purchases'> }]
  if (st.noSales) {
    const action = e.level === 'ad' ? 'turn_off' : 'pause'
    return verdict('learning_no_sales', action, e, ctx, w, extra)
  }
  const since = st.why === 'launch' ? e.firstSpendDate : st.why === 'edit' ? e.lastSignificantEdit : null
  const days = since ? [{ key: 'daysSince', label: st.why === 'launch' ? 'days since launch' : 'days since edit', value: daysBetween(since, ctx.today), unit: 'days' as const }] : []
  return verdict('learning', 'learning', e, ctx, w, [...days, ...extra])
}
