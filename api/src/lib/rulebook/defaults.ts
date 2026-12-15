// The one rulebook (2026-12-14, Jayden's spec). Every threshold a rule uses
// lives here as a typed key with the spec's default. A client can override
// any key in Settings (client_rule_settings.overrides, migration 135); keys
// that aren't overridden always follow these defaults.
//
// Fractions are stored as fractions (0.2 = 20%). Multiples are of the target
// CPA unless the label says otherwise.

export type SettingUnit = 'fraction' | 'multiple' | 'days' | 'hours' | 'roas' | 'count' | 'frequency' | 'flag'

export interface SettingSpec {
  default: number
  min: number
  max: number
  unit: SettingUnit
  /** Integer only. */
  int?: boolean
  label: string
  group: 'numbers' | 'tested' | 'ads' | 'budgets' | 'hold' | 'learning' | 'winner' | 'scale' | 'fatigue' | 'starved' | 'test_ads' | 'client_budget' | 'breakout' | 'funnel'
}

const s = (group: SettingSpec['group'], d: number, min: number, max: number, unit: SettingUnit, label: string, int = false): SettingSpec => ({
  group,
  default: d,
  min,
  max,
  unit,
  label,
  ...(int ? { int: true } : {}),
})

export const RULE_SETTINGS_SPEC = {
  // Numbers
  trackingMinShare: s('numbers', 0.5, 0.1, 1, 'fraction', 'Use Meta numbers when Kado tracks under this share of Meta purchases (7 days)'),
  trackingCheckDays: s('numbers', 7, 3, 28, 'days', 'Days in the tracking check', true),
  trackingCheckMinMetaPurchases: s('numbers', 3, 0, 50, 'count', 'Tracking check: only switch to Meta numbers when Meta reports at least this many purchases in the 7 days (0 = always check)', true),
  settledLagDays: s('numbers', 2, 1, 7, 'days', 'Turn off, pause and cut use windows ending this many days ago', true),

  // Tested
  testedCpaMultiple: s('tested', 2, 1, 10, 'multiple', 'Tested = spend of at least this many target CPAs'),

  // Single ads (not TEST_)
  adNoSaleDays: s('ads', 7, 3, 28, 'days', 'Turn off an ad with 0 purchases after this many settled days', true),
  adNoSaleCpaMultiple: s('ads', 2, 1, 10, 'multiple', '... and spend of at least this many target CPAs'),
  adOffOverPct: s('ads', 0.5, 0.1, 5, 'fraction', 'Turn off an ad when CPA is this far over target on 7 and 14 days'),
  adOffMinSpendCpaMultiple: s('ads', 3, 1, 20, 'multiple', '... with 14-day spend of at least this many target CPAs'),
  watchOverPct: s('ads', 0.2, 0.05, 1, 'fraction', 'Watch when 7-day CPA is at least this far over target'),

  // Ad sets and campaigns
  cutOverPct: s('budgets', 0.2, 0.05, 1, 'fraction', 'Cut when CPA is at least this far over target on 7 and 14 days'),
  cutStepPct: s('budgets', 0.2, 0.05, 0.5, 'fraction', 'Cut size'),
  cutMinSpendCpaMultiple: s('budgets', 3, 1, 20, 'multiple', '... with 14-day spend of at least this many target CPAs'),
  pauseOverPct: s('budgets', 0.2, 0.05, 5, 'fraction', 'Pause or roll back when still this far over target on settled 7 and 14 days, 3 days after a cut'),
  cutFollowupDays: s('budgets', 3, 1, 14, 'days', 'Days after a cut before it is judged again', true),
  recentDays: s('budgets', 3, 1, 7, 'days', 'The last N days only slow a raise, never cut or pause', true),

  // Hold (ecommerce)
  holdDefaultRoas: s('hold', 2.5, 1, 10, 'roas', 'Hold ROAS when margins are missing (else break-even)'),
  holdRecheckDays: s('hold', 7, 1, 28, 'days', 'Re-check a hold after this many days', true),
  holdBlocksRaises: s('hold', 0, 0, 1, 'flag', 'Hold also blocks raises (0 = the hold only stops pauses, cuts and turn offs; 1 = it blocks raises too)', true),

  // Learning
  learningDays: s('learning', 3, 1, 14, 'days', 'No verdict within this many days of launch or a significant edit', true),
  learningKillCpaMultiple: s('learning', 3, 1, 20, 'multiple', 'Except: 0 purchases on this many target CPAs of spend'),

  // Winner
  winnerMinPurchases: s('winner', 5, 1, 100, 'count', 'Winner: purchases in 14 days', true),
  newWinnerMaxDays: s('winner', 21, 7, 60, 'days', 'New winning ad: live this many days or less', true),

  // Scale
  scaleLongMultiple: s('scale', 1.2, 1, 5, 'multiple', 'Scale: 14-day ROAS at least this many times target'),
  scaleRecentMultiple: s('scale', 1.1, 1, 5, 'multiple', 'Scale: 7-day ROAS at least this many times target'),
  scaleMaxCpaDrift: s('scale', 0.15, 0, 1, 'fraction', 'Scale: 7-day CPA at most this much worse than 14-day'),
  raiseOnTargetPct: s('scale', 0.2, 0.05, 0.2, 'fraction', 'Raise when the last 3 days are on target'),
  raiseSlowPct: s('scale', 0.1, 0.05, 0.2, 'fraction', 'Raise when the last 3 days are at least half of target'),
  raiseWaitBelow: s('scale', 0.5, 0.1, 1, 'fraction', 'Wait when the last 3 days are under this share of target ROAS'),
  raiseWaitMinCpaMultiple: s('scale', 3, 1, 20, 'multiple', '... after this many target CPAs of spend in those days'),
  earlyRecentMultiple: s('scale', 1.2, 1, 5, 'multiple', 'Early winner: 7-day ROAS at least this many times target'),
  earlyMinPurchases: s('scale', 5, 1, 100, 'count', 'Early winner: purchases in 7 days', true),
  earlyRaisePct: s('scale', 0.1, 0.05, 0.2, 'fraction', 'Early winner raise'),
  maxChangePct: s('scale', 0.2, 0.05, 0.2, 'fraction', 'Largest budget change at once'),
  cooldownHours: s('scale', 72, 24, 168, 'hours', 'Hours between budget changes', true),

  // Fatigue
  fatigueFrequencyCold: s('fatigue', 3, 1, 10, 'frequency', 'Fatigue: 7-day frequency, cold'),
  fatigueFrequencyWarm: s('fatigue', 5, 1, 15, 'frequency', 'Fatigue: 7-day frequency, warm'),
  fatigueCtrDropPct: s('fatigue', 0.2, 0.05, 0.9, 'fraction', 'Fatigue: link CTR down at least this much (7 days vs the 7 before)'),
  fatigueMinImpressions: s('fatigue', 2000, 100, 100000, 'count', 'Fatigue: impressions needed in each window', true),
  scaleRefreshDays: s('fatigue', 21, 14, 28, 'days', 'SCALE ads: refresh after this many days live', true),

  // Starved
  starvedMinDays: s('starved', 3, 1, 14, 'days', 'Starved: live at least this many days', true),
  starvedSpendShare: s('starved', 0.1, 0.01, 0.5, 'fraction', "Starved: under this share of the ad set's 7-day spend"),
  starvedCpaMultiple: s('starved', 0.5, 0.1, 2, 'multiple', '... and under this many target CPAs'),

  // TEST ads
  testWatchMaxPurchases: s('test_ads', 2, 1, 10, 'count', 'TEST watch: on target with at most this many purchases', true),
  testMinKillHours: s('test_ads', 72, 0, 168, 'hours', 'TEST (ecommerce): no kill before this many hours, except the early kill', true),

  // Client budget
  newAdsetCpaMultiple: s('client_budget', 2, 1, 10, 'multiple', 'New ad set: target CPAs per ad over the test'),
  newAdsetTestDays: s('client_budget', 7, 3, 28, 'days', 'New ad set: test length', true),
  minAdsPerAdset: s('client_budget', 2, 1, 10, 'count', 'Fewest ads in a new ad set', true),
  consolidateWeeklyPurchases: s('client_budget', 50, 10, 100, 'count', 'Suggest consolidating when the budget is under target CPA x this / 7 per day', true),

  // Breakout (SOP 2026-12-14): duplicate a strong ad set at a higher budget
  breakoutUnderPct: s('breakout', 0.3, 0.1, 0.9, 'fraction', 'Breakout: 3-day CPA at least this far under target'),
  breakoutMinPurchases: s('breakout', 5, 1, 100, 'count', 'Breakout: purchases in those 3 days', true),
  breakoutHeldDays: s('breakout', 3, 1, 14, 'days', 'Breakout: days the copy holds target before the original is turned down', true),
  breakoutReofferDays: s('breakout', 7, 1, 28, 'days', 'Breakout: days before the same ad set is offered again', true),

  // Funnel signals (ecommerce, weekly)
  funnelGoodCtr: s('funnel', 0.01, 0.001, 0.1, 'fraction', 'Funnel: link CTR at or above this is a good click-through'),
  funnelCheapCpcShare: s('funnel', 0.05, 0.01, 0.5, 'fraction', 'Funnel: cost per link click at or under this share of target CPA is cheap'),
  funnelLowAtcRate: s('funnel', 0.03, 0.005, 0.2, 'fraction', 'Funnel: add to cart rate under this is few add to carts'),
  funnelHighAtcRate: s('funnel', 0.08, 0.01, 0.5, 'fraction', 'Funnel: add to cart rate at or above this is lots of add to carts'),
  funnelLowCartToPurchase: s('funnel', 0.2, 0.05, 0.9, 'fraction', 'Funnel: purchases per add to cart under this is few purchases'),
  funnelMinLinkClicks: s('funnel', 500, 50, 100000, 'count', 'Funnel: link clicks needed in the week', true),
  funnelMinSessions: s('funnel', 300, 50, 100000, 'count', 'Funnel: store sessions needed in the week', true),
  funnelMinAddToCarts: s('funnel', 30, 5, 10000, 'count', 'Funnel: add to carts needed in the week', true),
} as const satisfies Record<string, SettingSpec>

export type RuleSettingKey = keyof typeof RULE_SETTINGS_SPEC
export type RuleSettings = { [K in RuleSettingKey]: number }

export const RULE_SETTING_KEYS = Object.keys(RULE_SETTINGS_SPEC) as RuleSettingKey[]

export const RULE_DEFAULTS: RuleSettings = Object.fromEntries(
  RULE_SETTING_KEYS.map((k) => [k, RULE_SETTINGS_SPEC[k].default])
) as RuleSettings

/** DW Appeal's own fatigue frequency (its rules file: refresh around 2.5 to 3.5). Seeded as data by migration 135. */
export const DW_APPEAL_OVERRIDES: Partial<RuleSettings> = { fatigueFrequencyCold: 2.5, fatigueFrequencyWarm: 3.5 }

/** Campaign naming: creative testing builds TEST_<group>_<brand> and SCALE_<group>_<brand>. */
export const isTestCampaign = (name: string | null | undefined): boolean => /^TEST_/i.test((name ?? '').trim())
export const isScaleCampaign = (name: string | null | undefined): boolean => /^SCALE_/i.test((name ?? '').trim())
