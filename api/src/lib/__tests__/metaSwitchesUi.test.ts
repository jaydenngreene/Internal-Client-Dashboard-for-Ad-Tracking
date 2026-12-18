import { describe, it, expect, beforeAll } from 'vitest'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The "Turn on or off" card's logic lives in the dashboard
// (dashboard/src/lib/meta-switches.ts), loaded at run time like overviewBreakEven.
type Obj = { id: string; name: string; status: 'ACTIVE' | 'PAUSED'; effective: string }
type Camp = Obj & { adsets: (Obj & { ads: Obj[] })[] }
let filterTree: (c: Camp[], q: string, showOff: boolean) => Camp[]
let deliveryNote: (o: Obj) => string | null
beforeAll(async () => {
  const file = resolve(__dirname, '..', '..', '..', '..', 'dashboard', 'src', 'lib', 'meta-switches.ts')
  const m = await import(/* @vite-ignore */ pathToFileURL(file).href)
  filterTree = m.filterTree
  deliveryNote = m.deliveryNote
})

const o = (id: string, name: string, on = true, effective?: string): Obj => ({ id, name, status: on ? 'ACTIVE' : 'PAUSED', effective: effective ?? (on ? 'ACTIVE' : 'PAUSED') })
const tree: Camp[] = [
  { ...o('1', 'DW_TOF_VID'), adsets: [{ ...o('10', 'DW_TOF_VID_Adset'), ads: [o('100', 'UGC hook A'), o('101', 'UGC hook B', false)] }] },
  { ...o('2', 'Old retargeting', false), adsets: [{ ...o('20', 'RT_WEB', true, 'CAMPAIGN_PAUSED'), ads: [o('200', 'Static 1')] }] },
]

describe('Turn on or off card', () => {
  it('hides what is off unless asked', () => {
    const on = filterTree(tree, '', false)
    expect(on.map((c) => c.name)).toEqual(['DW_TOF_VID'])
    expect(on[0].adsets[0].ads.map((a) => a.name)).toEqual(['UGC hook A'])
    expect(filterTree(tree, '', true)).toHaveLength(2)
  })

  it('search keeps the match and its parents', () => {
    const r = filterTree(tree, 'hook b', true)
    expect(r.map((c) => c.name)).toEqual(['DW_TOF_VID'])
    expect(r[0].adsets[0].ads.map((a) => a.name)).toEqual(['UGC hook B'])
    // a campaign match keeps everything under it
    expect(filterTree(tree, 'tof', true)[0].adsets[0].ads).toHaveLength(2)
    expect(filterTree(tree, 'nothing like this', true)).toEqual([])
  })

  it('says why something switched on is not running', () => {
    expect(deliveryNote(o('20', 'RT_WEB', true, 'CAMPAIGN_PAUSED'))).toBe('Not running: its campaign is off')
    expect(deliveryNote(o('1', 'x', true, 'ADSET_PAUSED'))).toBe('Not running: its ad set is off')
    expect(deliveryNote(o('1', 'x'))).toBeNull()
    expect(deliveryNote(o('1', 'x', false))).toBeNull()
  })
})
