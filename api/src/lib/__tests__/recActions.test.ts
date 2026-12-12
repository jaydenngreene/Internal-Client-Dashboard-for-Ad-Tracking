import { describe, expect, it } from 'vitest'
import { decodeRec, recBlocks, resolvedRecMessage } from '../recActions'

const id = '576afce7-a30a-4685-9339-8150338c4b3b'

describe('Turn off / Dismiss in Slack', () => {
  it('Turn off asks "Are you sure?" with Yes and No before doing anything', () => {
    const [section, actions] = recBlocks({ kind: 'p', id, adName: 'hampton_home_by_the_sea', why: 'ROAS 0.8x vs 2.5x' }) as any[]
    expect(section.block_id).toBe(`rec:p:${id}`)
    const [off, dismiss] = actions.elements
    expect(off.text.text).toBe('Turn off')
    expect(off.confirm.text.text).toContain('Are you sure you want to turn *hampton_home_by_the_sea* off?')
    expect(off.confirm.confirm.text).toBe('Yes, turn it off')
    expect(off.confirm.deny.text).toBe('No')
    expect(dismiss.text.text).toBe('Dismiss')
    expect(dismiss.confirm).toBeUndefined()
    expect(decodeRec(off.action_id)).toEqual({ verb: 'off', kind: 'p', id })
    expect(decodeRec(dismiss.action_id)).toEqual({ verb: 'dismiss', kind: 'p', id })
    expect(decodeRec(`rec:off:x:${id}`)).toBeNull()
    expect(decodeRec('todo:abc')).toBeNull()
  })
  it('a tired ad still making money gets Dismiss but no Turn off', () => {
    const ids = (keep: boolean) => (recBlocks({ kind: 'f', id, adName: 'a', why: 'b', keep }) as any[])[1].elements.map((e: any) => e.action_id)
    expect(ids(true)).toEqual([`rec:dismiss:f:${id}`])
    expect(ids(false)).toEqual([`rec:off:f:${id}`, `rec:dismiss:f:${id}`])
  })
  it('after a click the buttons become one line, the rest of the brief stays', () => {
    const blocks = [{ block_id: 'head' }, ...(recBlocks({ kind: 'f', id, adName: 'a', why: 'b' }) as any[]), { block_id: 'foot' }]
    const out = resolvedRecMessage({ text: 't', blocks }, 'f', id, 'turned off') as any
    expect(out.blocks.map((b: any) => b.block_id)).toEqual(['head', `rec:f:${id}`, 'foot'])
    expect(out.blocks[1].text.text).toBe('turned off')
    expect(resolvedRecMessage({ blocks: [{ block_id: 'x' }] }, 'f', id, 'y')).toBeNull()
  })
})

describe('budget raise buttons', () => {
  it('offers +10/15/20% with the dollars, each asking "Are you sure you want to add $X to <name>?"', () => {
    const [section, actions] = recBlocks({ kind: 'b', id, adName: 'NBB_Main', why: 'ROAS 4.1x', dailyBudget: 100 }) as any[]
    expect(section.text.text).toContain('$100.00/day now')
    const raises = actions.elements.slice(0, 3)
    expect(raises.map((b: any) => b.text.text)).toEqual(['+10% (+$10.00)', '+15% (+$15.00)', '+20% (+$20.00)'])
    expect(raises[1].confirm.text.text).toBe('Are you sure you want to add $15.00 a day to *NBB_Main*? It goes from $100.00 to $115.00 a day.')
    expect(raises[1].confirm.confirm.text).toBe('Yes, raise it')
    expect(raises[1].confirm.deny.text).toBe('No')
    expect(decodeRec(raises[2].action_id)).toEqual({ verb: 'raise', kind: 'b', id, pct: 20 })
    expect(decodeRec(`rec:raise:b:${id}:30`)).toBeNull() // never more than 20%
    expect(decodeRec(`rec:off:b:${id}`)).toBeNull()
    expect(actions.elements[3].text.text).toBe('Dismiss')
  })
})

describe('a slowed-down winner', () => {
  it('only offers +10%', () => {
    const [, actions] = recBlocks({ kind: 'b', id, adName: 'Winter_Creatives', why: 'w', dailyBudget: 24, step: 0.1 }) as any[]
    expect(actions.elements.map((b: any) => b.text.text)).toEqual(['+10% (+$2.40)', 'Dismiss'])
  })
})

describe('budget cut and paired shift buttons', () => {
  it('cuts ask "Are you sure you want to take $X a day off <name>?"', () => {
    const [, actions] = recBlocks({ kind: 'd', id, adName: 'BB4U_Old', why: 'ROAS 1.1x', dailyBudget: 50 }) as any[]
    expect(actions.elements[0].text.text).toBe('-10% (-$5.00)')
    expect(actions.elements[2].confirm.text.text).toBe('Are you sure you want to take $10.00 a day off *BB4U_Old*? It goes from $50.00 to $40.00 a day.')
    expect(actions.elements[2].confirm.confirm.text).toBe('Yes, cut it')
    expect(decodeRec(actions.elements[1].action_id)).toEqual({ verb: 'cut', kind: 'd', id, pct: 15 })
  })

  it('a pair gives each ad set its own row, with Keep as is', () => {
    const blocks = recBlocks({
      kind: 's', id, adName: 'A / B', why: 'A slipping, B climbing',
      pair: { campaign: 'NBB_ABO', from: { name: 'A', daily: 40, suggested: 0.2, open: true }, to: { name: 'B', daily: 20, suggested: 0.2, open: true } },
    }) as any[]
    expect(blocks.map((b) => b.block_id)).toEqual([`rec:s:${id}`, `rec:s:${id}:from`, `recact:s:${id}:from`, `rec:s:${id}:to`, `recact:s:${id}:to`])
    const cutA = blocks[2].elements, raiseB = blocks[4].elements
    expect(cutA[0].confirm.text.text).toContain('take $4.00 a day off *A*')
    expect(raiseB[2].confirm.text.text).toContain('add $4.00 a day to *B*')
    expect(decodeRec(cutA[3].action_id)).toEqual({ verb: 'keep', kind: 's', id, side: 'from' })
    expect(decodeRec(raiseB[0].action_id)).toEqual({ verb: 'raise', kind: 's', id, pct: 10, side: 'to' })
    // Deciding A only replaces A's row; B's buttons stay.
    const out = resolvedRecMessage({ blocks }, 's', id, 'A cut 20%', 'from') as any
    expect(out.blocks.map((b: any) => b.block_id)).toEqual([`rec:s:${id}`, `rec:s:${id}:from`, `rec:s:${id}:to`, `recact:s:${id}:to`])
    // A side already decided in Kado isn't offered again.
    const half = recBlocks({ kind: 's', id, adName: '', why: '', pair: { campaign: null, from: { name: 'A', daily: 40, suggested: null, open: false }, to: { name: 'B', daily: 20, suggested: null, open: true } } }) as any[]
    expect(half).toHaveLength(3)
  })
})
