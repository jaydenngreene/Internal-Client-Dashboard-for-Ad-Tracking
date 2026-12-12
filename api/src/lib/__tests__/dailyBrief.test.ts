import { describe, it, expect, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

import { arrow, chartAdName, coveredByDecide, decideOrder, esc, money, validateBriefInput } from '../dailyBrief'

describe('daily brief helpers', () => {
  it('arrows: up, down, flat, and nothing when there is no comparison', () => {
    expect(arrow(7.4)).toBe('▲ 7%')
    expect(arrow(-33.2)).toBe('▼ 33%')
    expect(arrow(0.4)).toBe('• flat')
    expect(arrow(null)).toBe('')
    expect(arrow(Infinity)).toBe('')
  })

  it('money rounds to whole dollars with separators', () => {
    expect(money(4066.4)).toBe('$4,066')
    expect(money(-12.6)).toBe('-$13')
  })

  it('escapes agent text so it cannot add links or @-mentions', () => {
    expect(esc('<!channel> & <https://x.com|click>')).toBe('&lt;!channel&gt; &amp; &lt;https://x.com|click&gt;')
  })

  it('validates the agent input', () => {
    expect(validateBriefInput({})).toBeNull()
    expect(validateBriefInput({ todo: [{ who: 'Media buyer', text: 'Review VSU_UGC' }], ads: [{ name: 'VSU_UGC', note: 'watch' }] })).toBeNull()
    expect(validateBriefInput(undefined)).not.toBeNull()
    expect(validateBriefInput({ date: 'yesterday' })).not.toBeNull()
    expect(validateBriefInput({ todo: [{ who: '', text: 'x' }] })).not.toBeNull()
    expect(validateBriefInput({ todo: Array.from({ length: 21 }, () => ({ who: 'a', text: 'b' })) })).not.toBeNull()
    expect(validateBriefInput({ todo: Array.from({ length: 20 }, () => ({ who: 'a', text: 'b' })) })).toBeNull()
    expect(validateBriefInput({ ads: [{ name: 'x', note: 'y'.repeat(301) }] })).not.toBeNull()
    expect(validateBriefInput({ headline: 'h'.repeat(201) })).not.toBeNull()
  })

  it('keeps to-dos short', () => {
    expect(validateBriefInput({ todo: [{ who: 'a', text: 'b'.repeat(241) }] })).not.toBeNull()
  })

  it('money leaks come before raises under Decide', () => {
    const r = (kind: any) => ({ kind, id: kind, adName: kind, why: '' })
    expect(decideOrder([r('b'), r('f'), r('p'), r('s'), r('d')]).map((x) => x.kind)).toEqual(['p', 'd', 's', 'f', 'b'])
  })

  it('leaves out a to-do Decide already has a button for', () => {
    const names = new Set(['ali_hoodie', 'winter_creatives'])
    expect(coveredByDecide('Make variations of Ali_Hoodie, it is winning.', names)).toBe(true)
    expect(coveredByDecide('Raise Winter_Creatives by 10%.', names)).toBe(true)
    // About another ad that only mentions one under Decide.
    expect(coveredByDecide('Turn off Dr_J_Crewneck: Ali_Hoodie takes the spend.', names)).toBe(false)
    // Same ad, different work.
    expect(coveredByDecide('Update the offer in Ali_Hoodie: the sale ended.', names)).toBe(false)
  })

  it('tags Meta ads that are off now in the ads chart', () => {
    const live = new Set(['111'])
    expect(chartAdName('VSU_UGC', 'facebook_ads', '222', live)).toBe('[OFF] VSU_UGC')
    expect(chartAdName('Retargeting_Static', 'facebook', '111', live)).toBe('Retargeting_Static')
    expect(chartAdName('VSU_UGC', 'facebook_ads', '222', null)).toBe('VSU_UGC')
    expect(chartAdName('Search_Brand', 'google_ads', '333', live)).toBe('Search_Brand')
    expect(chartAdName('No_Id', 'facebook_ads', null, live)).toBe('No_Id')
  })
})
