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
  it('after a click the buttons become one line, the rest of the brief stays', () => {
    const blocks = [{ block_id: 'head' }, ...(recBlocks({ kind: 'f', id, adName: 'a', why: 'b' }) as any[]), { block_id: 'foot' }]
    const out = resolvedRecMessage({ text: 't', blocks }, 'f', id, 'turned off') as any
    expect(out.blocks.map((b: any) => b.block_id)).toEqual(['head', `rec:f:${id}`, 'foot'])
    expect(out.blocks[1].text.text).toBe('turned off')
    expect(resolvedRecMessage({ blocks: [{ block_id: 'x' }] }, 'f', id, 'y')).toBeNull()
  })
})
