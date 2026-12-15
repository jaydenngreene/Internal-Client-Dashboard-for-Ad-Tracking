import { describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))

import { decodeLL, LimitedAdset, limitedCardBlocks, suggestFix, updatedCard, widened, widenPlan } from '../learningLimited'

const C = '11111111-2222-3333-4444-555555555555'
const base: LimitedAdset = {
  clientId: C, adsetId: '120200', name: 'Retargeting_ABC', campaignId: '9', campaignName: 'Main',
  days: 5, warm: false, spend: 300, conversions: 6, value: 900, event: 'purchase',
}
const target = { targetRoas: 2, targetCpa: 40 }

describe("Kado's suggestion", () => {
  it('raise when it beats the target', () => {
    const s = suggestFix(base, target) // 3.0x vs 2.0x
    expect(s.fix).toBe('raise')
    expect(s.why).toContain('3.00x Meta ROAS vs your 2.00x target')
  })
  it('combine when under target', () => {
    expect(suggestFix({ ...base, value: 300 }, target).fix).toBe('combine')
  })
  it('combine for a warm ad set that is not paying off, and with too few conversions', () => {
    expect(suggestFix({ ...base, value: 300, warm: true }, target).why).toContain('Warm audiences are small')
    expect(suggestFix({ ...base, conversions: 1 }, target).why).toContain('1 purchase in 7 days')
  })
  it('lead clients are judged on cost per lead', () => {
    expect(suggestFix({ ...base, event: 'lead', value: 0, spend: 150, conversions: 5 }, target).fix).toBe('raise') // $30 vs $40
  })
})

describe('the card', () => {
  it('shows the numbers, Kado pick in green, and Dismiss', () => {
    const [head, row] = limitedCardBlocks(base, suggestFix(base, target)) as any[]
    expect(head.block_id).toBe('ll:120200')
    expect(head.text.text).toContain('Limited 5 days')
    expect(head.text.text).toContain('about $357/day') // $50 each x 50 / 7
    const els = row.elements
    expect(els.map((e: any) => e.text.text)).toEqual(['Combine with another ad set', 'Raise budget', 'Widen audience', 'Dismiss'])
    expect(els[1].style).toBe('primary')
    expect(els[0].style).toBeUndefined()
    expect(decodeLL(els[1].action_id)).toEqual({ verb: 'open', fix: 'raise', clientId: C, adsetId: '120200' })
  })
})

describe('decoding clicks', () => {
  it('reads each kind and refuses junk', () => {
    expect(decodeLL(`ll:combine:${C}:120200`, '999')).toEqual({ verb: 'combine', clientId: C, adsetId: '120200', target: '999' })
    expect(decodeLL(`ll:combine:${C}:120200`, '120200')).toBeNull() // into itself
    expect(decodeLL(`ll:raise:${C}:120200:20:5000`)).toEqual({ verb: 'raise', clientId: C, adsetId: '120200', pct: 20, cents: 5000 })
    expect(decodeLL(`ll:raise:${C}:120200:50:5000`)).toBeNull()
    expect(decodeLL(`ll:widen:${C}:120200:adv`)).toMatchObject({ opt: 'adv' })
    expect(decodeLL(`ll:widen:${C}:120200:drop_all`)).toBeNull()
    expect(decodeLL(`ll:addaud:${C}:120200`, '777')).toMatchObject({ audience: '777' })
    expect(decodeLL(`ll:dismiss:not-a-client:120200`)).toBeNull()
    expect(decodeLL(`ll:dismiss:${C}:abc`)).toBeNull()
  })
})

describe('widen options', () => {
  const auds = [
    { id: '1', name: 'Website Visitors - 45 Days', subtype: 'WEBSITE' },
    { id: '2', name: 'Lookalike (US, 1%) - Purchase', subtype: 'LOOKALIKE' },
    { id: '3', name: 'Lookalike (US, 3%) - ATC', subtype: 'LOOKALIKE' },
  ]
  it('Advantage+ on, broad: nothing to open; lookalikes only as suggestions', () => {
    const p = widenPlan({ age_min: 18, age_max: 65, targeting_automation: { advantage_audience: 1 }, custom_audiences: [{ id: '2', name: 'Lookalike (US, 1%) - Purchase' }] }, auds, 18)
    expect(p.opts).toEqual([])
    expect(p.audiences.map((a) => a.id)).toEqual(['3'])
    expect(p.audienceNote).toContain('suggestion')
  })
  it('a warm ad set without Advantage+: turn it on, open ages, add warm audiences', () => {
    const p = widenPlan({ age_min: 25, age_max: 54, custom_audiences: [{ id: '9', name: 'ATC 30d' }], flexible_spec: [{ interests: [{ id: 'x' }] }] }, auds, 21)
    expect(p.warm).toBe(true)
    expect(p.opts.map((o) => o.opt)).toEqual(['adv', 'broad', 'ages'])
    expect(p.opts[2].label).toBe('Open ages to 21-65')
    expect(p.audiences.map((a) => a.id)).toEqual(['1'])
  })
  it('no audiences and Advantage+ off: a lookalike would narrow it, so none offered', () => {
    const p = widenPlan({ age_min: 18, age_max: 65 }, auds, 18)
    expect(p.audiences).toEqual([])
    expect(p.audienceNote).toContain('narrow')
  })
  it('changes the targeting Meta gets', () => {
    const t = { age_min: 30, age_max: 50, flexible_spec: [{}], custom_audiences: [{ id: '9', name: 'ATC' }] }
    expect(widened(t, { opt: 'adv' }, 18)).toMatchObject({ targeting_automation: { advantage_audience: 1 }, age_max: 65, custom_audiences: [{ id: '9' }] })
    expect(widened(t, { opt: 'broad' }, 18).flexible_spec).toBeUndefined()
    expect(widened(t, { opt: 'ages' }, 18)).toMatchObject({ age_min: 18, age_max: 65 })
    expect(widened(t, { audience: '1' }, 18).custom_audiences).toEqual([{ id: '9' }, { id: '1' }])
  })
})

describe('updating the Slack message', () => {
  const msg = {
    text: 'brief',
    blocks: [
      { block_id: 'top' },
      { block_id: 'll:120200', type: 'section', text: { type: 'mrkdwn', text: '*3.* *Learning Limited* `Retargeting_ABC`' } },
      { block_id: 'llx:120200:0' },
      { block_id: 'after' },
    ],
  }
  it('swaps in option rows under the card', () => {
    const r = updatedCard(msg, '120200', { rows: [{ block_id: 'llx:120200:1' }, { block_id: 'llx:120200:2' }] }) as any
    expect(r.blocks.map((b: any) => b.block_id)).toEqual(['top', 'll:120200', 'llx:120200:1', 'llx:120200:2', 'after'])
  })
  it('turns the card into one line, keeping its number', () => {
    const r = updatedCard(msg, '120200', { line: 'done' }) as any
    expect(r.blocks.map((b: any) => b.block_id)).toEqual(['top', 'll:120200', 'after'])
    expect(r.blocks[1].text.text).toBe('*3.* done')
  })
  it('works inside a colored bar too', () => {
    const r = updatedCard({ text: 't', attachments: [{ color: '#f00', blocks: msg.blocks }] }, '120200', { line: 'x' }) as any
    expect(r.attachments[0].blocks).toHaveLength(3)
  })
  it('leaves other messages alone', () => {
    expect(updatedCard(msg, '555', { line: 'x' })).toBeNull()
  })
})
