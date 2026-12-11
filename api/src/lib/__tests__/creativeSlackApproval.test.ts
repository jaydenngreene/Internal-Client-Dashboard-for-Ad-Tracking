import { describe, it, expect } from 'vitest'
import { approvalBlocks, ApprovalAdset, inApproverList as canDecide, decidedMessage, decodeDecision, homeUrl, launchChoices } from '../creativeTesting/slackApproval'

const ID = '11111111-2222-3333-4444-555555555555'
const ad = (n: number) => ({
  concept_id: `T_26W51_COLD_A1_0${n}_Meme_POV`, format: 'meme', hook_type: 'pov', on_image_headline: 'Wear the yard',
  primary_text: 'Line one\nLine two', ad_headline: 'Your school, your hat', ad_description: 'Ships fast',
  landing_url: 'https://shop.example.com/products/famu', products: [{ handle: 'famu', title: 'FAMU Bucket' }],
  compliance: 'pass', compliance_note: null, image_url: n === 1 ? 'https://cdn.example.com/a.png' : null, image_url_916: null,
})
const set: ApprovalAdset = {
  id: ID, client_id: 'c', client_name: 'Client', name: 'T_26W51_COLD_A1_School_Pride', angle: 'School Pride', audience: 'COLD',
  launch_date: '2026-12-14', daily_budget: 12.43, redo_round: 0, status: 'pending_approval', ads: [ad(1), ad(2), ad(3), ad(4), ad(5)],
}

describe('creative approvals in Slack', () => {
  it('launch day choices stay in the planned week (names carry the week)', () => {
    expect(launchChoices('2026-12-14')).toEqual(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'])
    expect(launchChoices('2026-12-17')).toEqual(['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'])
  })
  it('home page from the landing url', () => {
    expect(homeUrl('https://shop.example.com/products/famu?x=1')).toBe('https://shop.example.com/')
    expect(homeUrl('nope')).toBeNull()
  })
  it('the post fits Slack (under 50 blocks) and has the picks, reason box and buttons', () => {
    const b = approvalBlocks(set) as { type: string; block_id?: string; elements?: { action_id: string }[] }[]
    expect(b.length).toBeLessThanOrEqual(50)
    expect(b.filter((x) => x.type === 'image')).toHaveLength(1)
    const ids = b.flatMap((x) => x.elements?.map((e) => e.action_id) ?? [])
    expect(ids).toEqual(expect.arrayContaining([`cta:pick_budget:${ID}`, `cta:pick_day:${ID}`, `cta:pick_land:${ID}`, `cta:approve:${ID}`, `cta:reject:${ID}`]))
    expect(b.some((x) => x.type === 'input')).toBe(true)
  })
  it('reads the picks sent with Approve', () => {
    const state = {
      [`cta_picks:${ID}`]: {
        [`cta:pick_budget:${ID}`]: { selected_option: { value: 'b:1.2' } },
        [`cta:pick_day:${ID}`]: { selected_option: { value: 'd:2026-12-15' } },
        [`cta:pick_land:${ID}`]: { selected_option: { value: 'l:home' } },
      },
      [`cta_note:${ID}`]: { [`cta:note:${ID}`]: { value: '  ' } },
    }
    expect(decodeDecision(`cta:approve:${ID}`, state)).toEqual({ kind: 'approve', adsetId: ID, budgetMultiplier: 1.2, launchDate: '2026-12-15', landing: 'home', note: '' })
  })
  it('never takes a budget change over 20%', () => {
    const state = { x: { [`cta:pick_budget:${ID}`]: { selected_option: { value: 'b:3' } } } }
    expect(decodeDecision(`cta:approve:${ID}`, state)!.budgetMultiplier).toBe(1)
  })
  it('reads the reason sent with Reject; dropdown changes do nothing', () => {
    const state = { y: { [`cta:note:${ID}`]: { value: ' too samey ' } } }
    expect(decodeDecision(`cta:reject:${ID}`, state)!.note).toBe('too samey')
    expect(decodeDecision(`cta:pick_budget:${ID}`, state)).toBeNull()
    expect(decodeDecision('cta:approve:not-a-uuid', state)).toBeNull()
  })
  it('approvers list', () => {
    expect(canDecide('U1', '')).toBe(false)
    expect(canDecide('U1', 'U1, U2')).toBe(true)
    expect(canDecide('U3', 'U1,U2')).toBe(false)
  })
  it('after a decision the ads stay and the controls become one line', () => {
    const blocks = approvalBlocks(set) as { block_id?: string }[]
    const out = decidedMessage({ text: 't', blocks }, 'Approved') as { blocks: { block_id?: string }[] }
    expect(out.blocks.some((b) => String(b.block_id ?? '').startsWith('cta_'))).toBe(false)
    expect(out.blocks.length).toBe(blocks.length - 3 + 1)
  })
})
