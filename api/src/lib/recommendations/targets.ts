import { getRulebookTarget, RulebookTarget, RulebookTargetSource } from '../rulebook/target'
import type { DecisionSource } from '../rulebook/source'

// Thin wrapper (2026-12-14): the target now comes from the rulebook
// (lib/rulebook/target.ts): the manual target in Settings, else the real
// settled 30-day CPA/ROAS on the decision source, floored at break-even. The
// historical "best 30/60-day" target and the revenue floor are gone. This
// shape stays so existing callers (creative testing included) don't change.

export { breakEvenRoas } from '../rulebook/target'

export type TargetSource = RulebookTargetSource

export interface ClientTarget {
  targetRoas: number | null
  targetCpa: number | null
  source: TargetSource
  breakEvenRoas: number | null
  breakEvenKnown: boolean
  /** Hold bar: break-even, or 2.50 when margins are missing. */
  holdRoas: number
  aov: number | null
  decisionSource: DecisionSource
  label: string
}

export function toClientTarget(t: RulebookTarget): ClientTarget {
  return {
    targetRoas: t.roas,
    targetCpa: t.cpa,
    source: t.source,
    breakEvenRoas: t.breakEvenRoas,
    breakEvenKnown: t.breakEvenKnown,
    holdRoas: t.holdRoas,
    aov: t.aov,
    decisionSource: t.decisionSource,
    label: t.label,
  }
}

export async function getClientTarget(clientId: string): Promise<ClientTarget> {
  return toClientTarget(await getRulebookTarget(clientId))
}
