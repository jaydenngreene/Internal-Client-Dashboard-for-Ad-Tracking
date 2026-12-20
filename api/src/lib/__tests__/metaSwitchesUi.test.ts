import { describe, it, expect, beforeAll } from 'vitest'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The "Turn on or off" card's logic lives in the dashboard
// (dashboard/src/lib/meta-switches.ts), loaded at run time like overviewBreakEven.
type Obj = { id: string; name: string; status: 'ACTIVE' | 'PAUSED'; effective: string }
type Camp = Obj & { adsets: (Obj & { ads: Obj[] })[] }
let filterTree: (c: Camp[], q: string, showOff: boolean) => Camp[]
let deliveryNote: (o: Obj) => string | null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let m: any
beforeAll(async () => {
  const file = resolve(__dirname, '..', '..', '..', '..', 'dashboard', 'src', 'lib', 'meta-switches.ts')
  m = await import(/* @vite-ignore */ pathToFileURL(file).href)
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

describe('switches on the Campaigns pages: matching rows to Meta', () => {
  const t: Camp[] = [
    ...tree,
    // the same ad name in two ad sets of one campaign
    { ...o('3', 'Evergreen'), adsets: [
      { ...o('30', 'Cold'), ads: [o('300', 'Winner v2')] },
      { ...o('31', 'Warm'), ads: [o('310', 'Winner v2')] },
    ] },
    // two campaigns with the same name
    { ...o('4', 'Twin'), adsets: [] },
    { ...o('5', 'twin '), adsets: [] },
  ]

  it('knows which platforms are Meta', () => {
    expect(m.isMetaPlatform('facebook')).toBe(true)
    expect(m.isMetaPlatform('facebook_ads')).toBe(true)
    expect(m.isMetaPlatform('google')).toBe(false)
    expect(m.isMetaPlatform(null)).toBe(false)
  })

  it('finds a campaign by name, ignoring case and spaces, and refuses a name used twice', () => {
    expect(m.findCampaign(t, ' dw_tof_vid ')?.id).toBe('1')
    expect(m.findCampaign(t, 'Twin')).toBeNull()
    expect(m.findCampaign(t, 'Deleted campaign')).toBeNull()
  })

  it('finds an ad set by Meta id first, else by name in its campaign', () => {
    expect(m.findAdset(t, 'anything', '20', 'renamed')?.name).toBe('RT_WEB')
    expect(m.findAdset(t, 'Evergreen', null, 'warm')?.id).toBe('31')
    expect(m.findAdset(t, 'Evergreen', '999', 'Nope')).toBeNull()
  })

  it('finds ads by name, inside one ad set or across the campaign', () => {
    expect(m.findAds(t, 'Evergreen', 'Winner v2').map((h: { ad: Obj }) => h.ad.id)).toEqual(['300', '310'])
    const warm = m.findAdset(t, 'Evergreen', '31', 'Warm')
    expect(m.findAds(t, 'Evergreen', 'winner v2', warm).map((h: { ad: Obj }) => h.ad.id)).toEqual(['310'])
    expect(m.findAds(t, 'DW_TOF_VID', 'UGC hook B')[0].adset.id).toBe('10')
    expect(m.findAds(t, 'Not a campaign', 'UGC hook B')).toEqual([])
  })
})
