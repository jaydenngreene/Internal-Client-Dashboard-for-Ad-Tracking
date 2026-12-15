import { RULE_DEFAULTS } from './rulebook'

// Learning Limited Combine (SOP 2026-12-14, item 8): when two ad sets are
// combined, the source's budget moves into the target capped at +20% of the
// target's budget, unless the person picks "Move the full budget ($X/day)".
// The confirm shows both amounts. The 72-hour cooldown still applies to the
// target either way. Pure.

export type CombineMode = 'cap' | 'full' | 'none'

export interface CombineAmounts {
  /** Capped move: the smaller of the source budget and 20% of the target's. Cents. */
  capCents: number
  /** The whole source budget. Cents. */
  fullCents: number
  /** False when either side has no daily budget of its own: nothing moves. */
  canMove: boolean
}

export function combineAmounts(srcCents: number | null, tgtCents: number | null, maxChangePct: number = RULE_DEFAULTS.maxChangePct): CombineAmounts {
  if (!srcCents || !tgtCents || srcCents <= 0 || tgtCents <= 0) return { capCents: 0, fullCents: 0, canMove: false }
  return { capCents: Math.min(srcCents, Math.round(tgtCents * maxChangePct)), fullCents: srcCents, canMove: true }
}

export function moveFor(mode: CombineMode, a: CombineAmounts): number {
  if (!a.canMove || mode === 'none') return 0
  return mode === 'full' ? a.fullCents : a.capCents
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`

/** The confirm text: both amounts, always. */
export function combineConfirmText(srcName: string, tgtName: string, tgtCents: number, a: CombineAmounts, mode: CombineMode): string {
  if (!a.canMove) return `Kado copies the ads of *${srcName}* into *${tgtName}* and pauses *${srcName}*. No budget moves (one of them has its budget on the campaign).`
  const picked = mode === 'full' ? `the full ${money(a.fullCents)}/day` : `${money(a.capCents)}/day (the 20% cap)`
  const other = mode === 'full' ? `The 20% cap would move ${money(a.capCents)}/day.` : `Moving the full budget would be ${money(a.fullCents)}/day.`
  const moved = moveFor(mode, a)
  return `Kado copies the ads of *${srcName}* into *${tgtName}*, moves ${picked} (${money(tgtCents)} to ${money(tgtCents + moved)} a day), and pauses *${srcName}*. ${other}`
}
