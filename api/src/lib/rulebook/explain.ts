import { SOURCE_LABEL, SOURCE_SHORT } from './source'
import { RULE_DEFAULTS, RULE_SETTINGS_SPEC, RuleSettingKey, RuleSettings } from './defaults'
import type { RuleFact, Verdict } from './types'

// The rule line on every card: the rule's name and the numbers behind it,
// then the source line with the other source's numbers beside them. No em
// dashes anywhere (tested).

// Names are templates: {key} is replaced with this client's setting, so a
// card never states a threshold the rule didn't use.
export const RULE_NAMES = {
  no_target: 'No target yet',
  // Single ads
  ad_no_sales: 'No purchases after {adNoSaleDays} settled days',
  ad_cpa_over: 'CPA {adOffOverPct}+ over target on 7 and 14 days',
  ad_watch: '7-day CPA {watchOverPct}+ over target',
  // Ad sets and campaigns
  budget_cut: 'CPA {cutOverPct}+ over target on 7 and 14 days: cut {cutStepPct}',
  budget_rollback: 'Over target since a raise: roll the raise back',
  budget_pause: 'Still {pauseOverPct}+ over target {cutFollowupDays} days after a cut: pause or roll back',
  budget_cut_settling: 'Cut in the last {cutFollowupDays} days: waiting to judge it',
  // Shared
  hold: 'Between break-even and target: hold, make new versions',
  learning: 'Learning: no verdict yet',
  learning_no_sales: '0 purchases on {learningKillCpaMultiple}x CPA while learning',
  cooldown: 'Budget changed in the last {cooldownHours} hours',
  // Winners and raises
  winner: 'Winner: at or above target on 14 and 7 days',
  new_winner: 'New winning ad (live {newWinnerMaxDays} days or less)',
  scale_raise_on_target: 'Scale: last {recentDays} days on target, raise {raiseOnTargetPct}',
  scale_raise_slow: 'Scale: last {recentDays} days at least half of target, raise {raiseSlowPct}',
  scale_raise_thin: 'Scale: last {recentDays} days too thin to read, raise {raiseSlowPct}',
  scale_wait: 'Scale: last {recentDays} days under half of target, wait',
  early_winner: 'Early winner: strong 7 days, raise {earlyRaisePct}',
  pair_shift: 'Shift budget from a slipping ad set to a climbing one',
  breakout: '3-day CPA {breakoutUnderPct}+ under target on {breakoutMinPurchases}+ purchases: duplicate at a higher budget',
  breakout_held: 'Breakout copy held target for {breakoutHeldDays} days: turn the original down or off',
  // Fatigue, starved
  fatigue: 'Fatigue: frequency high and link CTR down {fatigueCtrDropPct}+',
  scale_refresh: 'SCALE ad live {scaleRefreshDays}+ days: refresh',
  starved: 'Starved: Meta barely spends on it',
  // TEST ads
  test_pending: 'TEST: not enough spend yet',
  test_early_kill: 'TEST early kill: no add to cart, low link CTR',
  test_wait_72h: 'TEST: no kill before {testMinKillHours} hours',
  test_late_conversions: 'TEST: conversions come in late, no kill yet',
  test_no_sales: 'TEST: 0 purchases on {testedCpaMultiple}x CPA',
  test_cpa_over: 'TEST: CPA {adOffOverPct}+ over target',
  test_watch_over: 'TEST watch: CPA {watchOverPct} to {adOffOverPct} over target',
  test_watch_few: 'TEST watch: on target with 1 to {testWatchMaxPurchases} purchases',
  test_watch_near: 'TEST watch: CPA within {watchOverPct} of target',
  test_watch_slipping: 'TEST watch: last 3 days slipped',
  test_watch_expired: 'TEST: watched 3 days, still not a winner',
  test_faded: 'TEST: started strong, last 3 days kept missing',
  test_winner: 'TEST winner',
  test_unread: 'TEST: under {testedCpaMultiple}x CPA in its week, not tested',
  test_late_sale: 'TEST: late sale after it was turned off',
} as const

export type RuleId = keyof typeof RULE_NAMES

/** The rule's name with this client's thresholds filled in. */
export function ruleName(id: RuleId, settings: RuleSettings = RULE_DEFAULTS): string {
  return RULE_NAMES[id].replace(/\{(\w+)\}/g, (_m, key: string) => {
    if (!(key in RULE_SETTINGS_SPEC)) return key
    const k = key as RuleSettingKey
    const v = settings[k]
    return RULE_SETTINGS_SPEC[k].unit === 'fraction' ? `${Math.round(v * 100)}%` : `${Number(v.toFixed(2))}`
  })
}

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export function formatFact(f: RuleFact): string {
  if (f.value === null) {
    if (f.unit === 'usd' && /cpa/i.test(f.key)) return `${f.label} n/a (0 purchases)`
    return `${f.label} n/a`
  }
  const v = f.value
  switch (f.unit) {
    case 'usd':
      return `${f.label} ${money(v)}`
    case 'roas':
      return `${f.label} ${v.toFixed(2)}`
    case 'pct':
      return `${f.label} ${Math.round(v * 100)}%`
    case 'ctr':
      return `${f.label} ${(v * 100).toFixed(2)}%`
    case 'count':
      return `${f.label} ${Math.round(v)}`
    case 'multiple':
      return `${f.label} ${v.toFixed(1)}x`
    case 'days':
      return `${f.label} ${Math.round(v)} ${Math.round(v) === 1 ? 'day' : 'days'}`
    case 'hours':
      return `${f.label} ${Math.round(v)}h`
    case 'frequency':
      return `${f.label} ${v.toFixed(1)}`
  }
}

/** "CPA 50%+ over target on 7 and 14 days. 14-day CPA $48.20, ..." */
export function ruleLine(v: Pick<Verdict, 'ruleName' | 'numbers'>): string {
  const nums = v.numbers.map(formatFact).join(', ')
  return nums ? `${v.ruleName}. ${nums}.` : `${v.ruleName}.`
}

/** "Kado tracked (last paid click, 7 days). Meta: 14-day CPA $40.10, ..." */
export function sourceLine(v: Pick<Verdict, 'source' | 'otherSource' | 'otherNumbers'>): string {
  const other = v.otherNumbers.map(formatFact).join(', ')
  return `Decided on ${SOURCE_LABEL[v.source]}.${other ? ` ${SOURCE_SHORT[v.otherSource]}: ${other}.` : ''}`
}

/** Both lines, for a card or a log. */
export function explain(v: Verdict): string {
  return `${ruleLine(v)}\n${sourceLine(v)}`
}

export const BREAK_EVEN_UNKNOWN = 'Break-even unknown: add COGS, payment fee and fulfillment in Settings.'
/** Every card whose target is the real 30 days (no manual target) says so. */
export const REAL_TARGET_LINE = 'Target: real 30-day (no manual target)'
export const NO_AD_BUDGET = 'No ad budget set in Settings.'
