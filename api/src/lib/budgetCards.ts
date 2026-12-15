import { cooldownLabels } from './rulebook/cooldown'
import { fitFor, freedLine, getHeadroom, headroomLine, pendingRaises } from './budgetAware'
import { SOP_PREFIX } from './sop/blocks'
import type { Headroom } from './rulebook'
import type { RecItem } from './recActions'

// What the raise, cut and shift cards add (SOP 2026-12-14, 7b): the headroom
// line, the cooldown ("Next change allowed Tue Dec 16, 2:05 PM ET" instead of
// buttons), and for a raise that doesn't fit the monthly budget: Shift /
// Raise the monthly budget and do it / Dismiss. A cut says what it frees and
// where that money could go. recActions.ts calls these; the clicks are
// handled in lib/sopActions.ts.

export interface BudgetAnnotation {
  headroom: string
  /** Single raise or cut: "Next change allowed ..." when in cooldown. */
  cooldown: string | null
  /** Pair: per side. */
  cooldownFrom?: string | null
  cooldownTo?: string | null
  /** Raise only: false when it doesn't fit the headroom (null: no monthly budget). */
  fits: boolean | null
  shortByDaily: number
  /** Cut only: "Frees $X/day. It could fund: ..." */
  freed: string | null
}

const stepPct = (r: Pick<RecItem, 'step'>) => {
  const s = r.step != null ? Math.round(Number(r.step) * 100) : 20
  return [10, 15, 20].includes(s) ? s : 20
}

/** Pure: the annotation for one budget item. */
export function annotate(r: RecItem, h: Headroom, cooldown: Map<string, string>, raises: { id: string; name: string; increaseDaily: number }[]): BudgetAnnotation | null {
  if (r.kind !== 'b' && r.kind !== 'd' && r.kind !== 's') return null
  const base: BudgetAnnotation = { headroom: headroomLine(h), cooldown: null, fits: null, shortByDaily: 0, freed: null }
  if (r.kind === 's') {
    return { ...base, cooldownFrom: r.pair?.fromId ? cooldown.get(r.pair.fromId) ?? null : null, cooldownTo: r.pair?.toId ? cooldown.get(r.pair.toId) ?? null : null }
  }
  base.cooldown = r.objectId ? cooldown.get(r.objectId) ?? null : null
  const daily = r.dailyBudget ?? null
  if (r.kind === 'b' && daily !== null) {
    const fit = fitFor((daily * stepPct(r)) / 100, h)
    return { ...base, fits: fit.fits, shortByDaily: fit.shortByDaily }
  }
  if (r.kind === 'd' && daily !== null) {
    const freed = Math.round(daily * 0.2 * 100) / 100
    return { ...base, freed: freedLine(freed, raises.filter((x) => x.id !== r.id)) }
  }
  return base
}

/** Adds headroom, cooldown and fit to the budget items. Never throws: the brief still goes out without them. */
export async function annotateBudgetItems(clientId: string, items: RecItem[], now: Date = new Date()): Promise<RecItem[]> {
  const budget = items.filter((r) => r.kind === 'b' || r.kind === 'd' || r.kind === 's')
  if (!budget.length) return items
  try {
    const ids = budget.flatMap((r) => [r.objectId, r.pair?.fromId, r.pair?.toId]).filter((x): x is string => !!x)
    const [h, cd, raises] = await Promise.all([getHeadroom(clientId, now), cooldownLabels(clientId, ids, now), pendingRaises(clientId)])
    return items.map((r) => {
      const a = annotate(r, h, cd, raises)
      return a ? { ...r, budget: a } : r
    })
  } catch (err) {
    console.warn('[budget-cards] annotate failed', err instanceof Error ? err.message : err)
    return items
  }
}

/** Extra lines under a budget card's why. */
export function budgetCardLines(r: RecItem): string {
  const a = r.budget
  if (!a) return ''
  return ['', a.headroom, ...(a.freed ? [a.freed] : [])].join('\n')
}

const plain = (t: string) => ({ type: 'plain_text', text: t })

/**
 * The buttons a single raise or cut card shows. In cooldown: only Dismiss (the
 * card says when the next change is allowed). A raise that doesn't fit:
 * Shift / Raise the monthly budget and do it / Dismiss. Otherwise the usual.
 */
export function budgetCardElements(r: RecItem, usual: unknown[], dismiss: unknown): unknown[] {
  const a = r.budget
  if (!a) return usual
  if (a.cooldown) return [dismiss]
  if (r.kind === 'b' && a.fits === false) {
    const pct = stepPct(r)
    return [
      {
        type: 'button',
        action_id: `${SOP_PREFIX}:shift:${r.id}:${pct}`,
        value: r.id,
        text: plain(`Shift (+${pct}% from another ad set)`),
      },
      {
        type: 'button',
        style: 'primary',
        action_id: `${SOP_PREFIX}:rmb:${r.id}:${pct}`,
        value: r.id,
        text: plain(`Raise the monthly budget and do it (+${pct}%)`),
        confirm: {
          title: plain('Raise the monthly budget?'),
          text: { type: 'mrkdwn', text: `This raise needs $${a.shortByDaily.toFixed(2)}/day more than the monthly ad budget has left. Kado raises the monthly budget to cover it for the rest of the month, then raises this budget ${pct}%. Account leads and admins only.` },
          confirm: plain('Yes, do both'),
          deny: plain('No'),
        },
      },
      dismiss,
    ]
  }
  return usual
}

/** The cooldown line shown in place of the buttons. */
export function cooldownContext(label: string | null | undefined): unknown[] {
  return label ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: `:hourglass_flowing_sand: ${label}.` }] }] : []
}
