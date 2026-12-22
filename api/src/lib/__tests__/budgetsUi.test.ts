import { describe, it, expect, beforeAll } from 'vitest'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The Budgets card's logic lives in the dashboard (dashboard/src/lib/budgets.ts),
// loaded at run time like metaSwitchesUi.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let m: any
beforeAll(async () => {
  const file = resolve(__dirname, '..', '..', '..', '..', 'dashboard', 'src', 'lib', 'budgets.ts')
  m = await import(/* @vite-ignore */ pathToFileURL(file).href)
})

const rules = { cooldownHours: 72, maxChangePct: 0.2 }
const owner = (hoursAgo: number | null, over: Record<string, unknown> = {}) => ({
  name: 'Prospecting',
  daily: 50,
  lifetime: false,
  lastChange: hoursAgo === null ? null : { at: '', atLabel: 'Sat Dec 19, 2:05 PM ET', by: 'Jordan Buyer', via: 'dashboard', daysAgo: Math.round((hoursAgo / 24) * 10) / 10, hoursAgo },
  watchingSinceLabel: null,
  cooldown: { inCooldown: hoursAgo !== null && hoursAgo < 72, nextAt: null, label: hoursAgo !== null && hoursAgo < 72 ? 'Next change allowed Tue Dec 22, 2:05 PM ET' : null },
  ...over,
})

describe('Budgets card', () => {
  it('button amounts match the API math', () => {
    expect(m.STEPS).toEqual([10, 20, -10, -20])
    expect(m.STEPS.map((p: number) => m.stepped(50, p))).toEqual([55, 60, 45, 40])
    expect(m.stepped(33.33, 10)).toBe(36.66)
  })

  it('confirm text', () => {
    expect(m.confirmText('Prospecting', 50, 55, 'USD')).toBe('Raise Prospecting from $50.00 to $55.00/day?')
    expect(m.confirmText('Prospecting', 50, 40, 'USD')).toBe('Lower Prospecting from $50.00 to $40.00/day?')
  })

  it('red under 48 hours, amber in the cooldown, calm after', () => {
    expect(m.tone(owner(20))).toBe('critical')
    expect(m.tone(owner(50))).toBe('warning')
    expect(m.tone(owner(80))).toBe('ok')
    expect(m.tone(owner(null))).toBe('ok')
  })

  it('last changed line', () => {
    expect(m.lastChangedText(owner(36))).toBe('Last changed 36 hours ago (1.5 days) by Jordan Buyer, in Kado (Sat Dec 19, 2:05 PM ET)')
    expect(m.lastChangedText(owner(96))).toBe('Last changed 4.0 days ago by Jordan Buyer, in Kado (Sat Dec 19, 2:05 PM ET)')
    const am = owner(96)
    am.lastChange!.via = 'ads_manager'
    expect(m.lastChangedText(am)).toBe('Last changed 4.0 days ago, in Ads Manager (Sat Dec 19, 2:05 PM ET)')
    expect(m.lastChangedText(owner(null, { watchingSinceLabel: 'Mon Dec 14, 10:00 AM ET' }))).toBe('No change on record. Kado has watched it since Mon Dec 14, 10:00 AM ET.')
    expect(m.lastChangedText(owner(null))).toBe('No change on record.')
  })

  it('warns in the confirm for the cooldown and for more than 20%', () => {
    expect(m.ruleWarnings(owner(80), 60, rules)).toEqual([])
    expect(m.ruleWarnings(owner(20), 55, rules)).toEqual(['This budget changed less than 72 hours ago. Next change allowed Tue Dec 22, 2:05 PM ET'])
    expect(m.ruleWarnings(owner(80), 75, rules)).toEqual(['That is a 50% change. Budgets move at most 20% at a time.'])
  })

  it('custom amount', () => {
    expect(m.parseCustom('$62.50', 50)).toEqual({ ok: true, value: 62.5 })
    expect(m.parseCustom('0', 50).ok).toBe(false)
    expect(m.parseCustom('0.5', 50).ok).toBe(false)
    expect(m.parseCustom('50', 50).ok).toBe(false)
    expect(m.parseCustom('abc', 50).ok).toBe(false)
  })
})
