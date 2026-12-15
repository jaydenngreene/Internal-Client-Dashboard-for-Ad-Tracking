import { BREAK_EVEN_UNKNOWN, formatFact, NO_AD_BUDGET, REAL_TARGET_LINE } from './explain'
import { otherSource, SOURCE_LABEL, SOURCE_SHORT } from './source'
import type { SavedVerdict } from './store'
import type { RulebookTarget } from './target'

// Card text from a saved verdict (step 4, 2026-12-14). Every card, to-do and
// brief line built from a verdict uses these lines, so they all say the same
// thing: which rule fired, its numbers on the decision source, and the other
// source's numbers beside them.

export function verdictRuleLine(v: Pick<SavedVerdict, 'ruleName' | 'numbers'>): string {
  const nums = v.numbers.map(formatFact).join(', ')
  return nums ? `${v.ruleName}. ${nums}.` : `${v.ruleName}.`
}

export function verdictSourceLine(v: Pick<SavedVerdict, 'source' | 'otherNumbers'>): string {
  const other = v.otherNumbers.map(formatFact).join(', ')
  return `Decided on ${SOURCE_LABEL[v.source]}.${other ? ` ${SOURCE_SHORT[otherSource(v.source)]}: ${other}.` : ''}`
}

export interface CardNotes {
  /** clients.monthly_budget_target is empty: raise cards say so. */
  noAdBudget?: boolean
}

/** Rule line, source line, then any notes that apply. */
export function cardText(v: SavedVerdict, target: (Pick<RulebookTarget, 'breakEvenKnown'> & Partial<Pick<RulebookTarget, 'source'>>) | null, notes: CardNotes = {}): string {
  const lines = [verdictRuleLine(v), verdictSourceLine(v)]
  if (target?.source === 'real_30d') lines.push(REAL_TARGET_LINE)
  if (target && !target.breakEvenKnown && (v.action === 'hold' || v.blocked || ['turn_off', 'cut', 'pause', 'rollback'].includes(v.action))) {
    lines.push(BREAK_EVEN_UNKNOWN)
  }
  if (notes.noAdBudget && (v.action === 'raise' || v.action === 'shift')) lines.push(NO_AD_BUDGET)
  return lines.join('\n')
}

/** The decision number a card shows in its own column (14-day or 7-day ROAS/CPA), when present. */
export function factValue(v: Pick<SavedVerdict, 'numbers'>, ...keys: string[]): number | null {
  for (const k of keys) {
    const f = v.numbers.find((n) => n.key === k)
    if (f && f.value !== null) return f.value
  }
  return null
}
