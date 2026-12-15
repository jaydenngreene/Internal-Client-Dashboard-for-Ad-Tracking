import type { RuleSettings } from './defaults'
import type { EtDate } from '../metrics/etDate'
import type { DecisionSource, SourcedStats } from './source'
import type { RulebookTarget } from './target'

// Shapes shared by every rule. Rules are pure: they take numbers that
// evaluate.ts gathered and return verdicts. No DB, no clock (today comes in).

export type Level = 'ad' | 'adset' | 'campaign'

/** One window of one entity, with both sources' numbers. */
export interface WindowStats extends SourcedStats {
  impressions: number
  linkClicks: number
  addToCarts: number
  /** Meta's 7-day reach frequency (only meaningful on 7-day windows). */
  frequency7d: number | null
}

export interface EntityWindows {
  /** Settled windows (end ET today minus 2): turn off, pause, cut, hold. */
  settled7: WindowStats
  settled14: WindowStats
  /** Windows through ET yesterday: raises, winners, fatigue, starved. */
  fresh7: WindowStats
  fresh14: WindowStats
  /** The last 3 days through yesterday: only slows a raise. */
  fresh3: WindowStats
  /** The 7 days before fresh7 (fatigue's CTR comparison). */
  prior7?: WindowStats | null
}

export interface BudgetChange {
  /** ISO timestamp. */
  at: string
  before: number | null
  after: number | null
}

export interface RuleEntity {
  level: Level
  id: string
  name: string
  campaignId: string | null
  campaignName: string | null
  adsetId: string | null
  /** The ad set's name (ads and ad sets), for grouped lines like starved ads. */
  adsetName?: string | null
  live: boolean
  /** Meta shows Learning for this ad set (or the ad's ad set). */
  learning: boolean
  /** Warm audience (retargeting) ad set, for the fatigue frequency bar. */
  warm: boolean
  firstSpendDate: EtDate | null
  /** Meta's last significant edit, or any budget change, as an ET date. */
  lastSignificantEdit: EtDate | null
  dailyBudget: number | null
  /** Kado and Ads Manager budget changes, newest first or any order. */
  budgetChanges: BudgetChange[]
  windows: EntityWindows
}

export interface RuleContext {
  today: EtDate
  now: Date
  settings: RuleSettings
  target: RulebookTarget
  source: DecisionSource
  /** clients.niche = 'ecommerce' (the hold rule and the 72h TEST wait). */
  ecommerce: boolean
  /** Ads only, when per-ad break-evens are on (fix/costs): which break-even this ad is judged on. */
  breakEvenUsed?: { scope: 'ad' | 'client'; roas: number | null; orders: number }
}

export type RuleAction =
  | 'turn_off'
  | 'watch'
  | 'cut'
  | 'pause'
  | 'rollback'
  | 'raise'
  | 'wait'
  | 'hold'
  | 'learning'
  | 'cooldown'
  | 'winner'
  | 'fatigued'
  | 'refresh'
  | 'starved'
  | 'shift'
  | 'pending'
  | 'kill'
  | 'early_kill'
  | 'unread'
  | 'turn_back_on_fyi'
  | 'no_target'

export type FactUnit = 'usd' | 'roas' | 'pct' | 'ctr' | 'count' | 'multiple' | 'days' | 'hours' | 'frequency'

/** One number on a card: "14-day CPA $48.20". */
export interface RuleFact {
  key: string
  label: string
  value: number | null
  unit: FactUnit
}

export interface Verdict {
  ruleId: string
  ruleName: string
  action: RuleAction
  level: Level
  entityId: string
  entityName: string
  /** The numbers that decided, on the decision source. */
  source: DecisionSource
  numbers: RuleFact[]
  /** The same numbers on the other source, shown beside them. */
  otherSource: DecisionSource
  otherNumbers: RuleFact[]
  /** Budget step as a fraction (0.2 = 20%), for cut/raise/rollback/shift. */
  step?: number
  newDailyBudget?: number | null
  /** Hold and cut follow-ups: when to look again. */
  recheckOn?: EtDate
  /** Buttons the card offers, e.g. ['make_new_versions'] on a hold. */
  options?: string[]
  /** What the rule would have done when a cooldown or hold stopped it. */
  blocked?: RuleAction
  newWinner?: boolean
  early?: boolean
  /** Paired shift: the ad set the money goes to (this verdict's entity gives it). */
  pairWith?: { entityId: string; entityName: string; step: number; newDailyBudget: number | null }
}
