// The one rulebook (2026-12-14). Import rules, the target and the budget math
// from here. Rules are pure; evaluate.ts (step 3) gathers the numbers.

export * from './defaults'
export * from './types'
export {
  chooseSource,
  sourceChanged,
  numbersFor,
  otherSource,
  SOURCE_LABEL,
  SOURCE_SHORT,
  type DecisionSource,
  type DecisionNumbers,
  type SourceChoice,
  type SourceCounts,
  type SourcedStats,
} from './source'
export {
  breakEvenRoas,
  resolveRulebookTarget,
  getRulebookTarget,
  type RulebookTarget,
  type RulebookTargetSource,
  type Margins,
  type TargetInputs,
} from './target'
export {
  getRuleSettings,
  getRuleOverrides,
  getRuleSettingLog,
  saveRuleOverrides,
  mergeSettings,
  parseOverrides,
  applyPatch,
  invalidValue,
  type Overrides,
  type PatchResult,
  type RuleSettingChange,
} from './settings'
export { RULE_NAMES, ruleName, ruleLine, sourceLine, explain, formatFact, BREAK_EVEN_UNKNOWN, NO_AD_BUDGET, type RuleId } from './explain'
export * from './budget'
export { judgeAd, isTested } from './rules/ad'
export { judgeBudget, CHANGE_LOOKBACK_DAYS } from './rules/budget'
export { holdApplies, holdVerdict } from './rules/hold'
export { learningState, learningVerdict, type LearningState } from './rules/learning'
export { isWinner, isNewWinningAd, isScaleCandidate, isEarlyWinner, judgeWinner, judgeRaise, raisePace, type Pace } from './rules/winner'
export { judgePair, PAIR_RULES } from './rules/pair'
export { judgeFatigue, linkCtr } from './rules/fatigue'
export { judgeStarved } from './rules/starved'
export { judgeTestAd, lateSaleFyi, EARLY_KILL_CTR_GAP, WATCH_DAYS, TEST_DAYS, type TestAdInput } from './rules/test'
export { cpaOver, inCooldown, hoursSinceLastChange } from './rules/common'
export type { EtDate } from '../metrics/etDate'
export type { DateWindow } from '../metrics/windows'
export type { AdDecisionRow, AccountDecisionTotals } from '../metrics/adStats'
