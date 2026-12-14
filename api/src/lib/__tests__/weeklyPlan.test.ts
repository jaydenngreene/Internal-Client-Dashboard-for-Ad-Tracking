import { describe, it, expect } from 'vitest'
import { checkPlan, decodeWP, maxConcepts, planBlocks, PlanContext, PlanInput, PlanItemRow, readAngle, readEdit, readReject } from '../creativeTesting/weeklyPlan'

const A1 = '11111111-1111-4111-8111-111111111111'
const A2 = '22222222-2222-4222-8222-222222222222'
const S1 = '33333333-3333-4333-8333-333333333333'
const ctx = (over: Partial<PlanContext> = {}): PlanContext => ({
  slots: 2,
  today: '2026-12-14',
  angles: [
    { id: A1, name: 'Homecoming fit', status: 'proven', source: null, unused_strategist: false },
    { id: A2, name: 'Locs friendly', status: 'proposed', source: 'customer_voice', unused_strategist: false },
  ],
  ...over,
})
const concept = (rank: number, angle = 'Homecoming fit') => ({
  rank, angle, concept: `Concept ${rank}`, why_it_could_win: 'Our top angle, 3 of 5 winners.', evidence: [{ kind: 'kado' as const, text: '3 of 5 ads won in Nov' }],
})
const plan = (over: Partial<PlanInput> = {}): PlanInput => ({ week_of: '2026-12-21', concepts: [concept(1), concept(2, 'Locs friendly'), concept(3)], ...over })

describe('weekly plan checks', () => {
  it('passes a good plan', () => {
    expect(checkPlan(plan(), ctx())).toEqual([])
  })
  it('sizes the plan from the slots', () => {
    expect(maxConcepts(2)).toBe(3)
    expect(maxConcepts(4)).toBe(6)
    expect(maxConcepts(1)).toBe(2)
    expect(maxConcepts(9)).toBe(10)
    expect(checkPlan(plan({ concepts: [concept(1)] }), ctx())).toContain('1 concepts; this week has 2 slots, so send 2 to 3.')
  })
  it('wants a future Monday', () => {
    expect(checkPlan(plan({ week_of: '2026-12-22' }), ctx())).toContain('week_of 2026-12-22 is not a Monday.')
    expect(checkPlan(plan({ week_of: '2026-12-07' }), ctx())).toContain('week_of 2026-12-07 is in the past.')
  })
  it('checks ranks, angles, evidence and dashes', () => {
    const errs = checkPlan(plan({ concepts: [concept(1), { ...concept(1, 'Nope'), evidence: [], why_it_could_win: 'Big — win' }] }), ctx())
    expect(errs).toContain('Concept 2: rank must be a unique number from 1 to 2.')
    expect(errs.some((e) => e.includes('angle "Nope" is not in the angle bank'))).toBe(true)
    expect(errs).toContain('Concept 2: at least one piece of evidence required.')
    expect(errs.some((e) => e.includes('why_it_could_win has a dash'))).toBe(true)
  })
  it('makes the plan use strategist angles or say why not', () => {
    const c = ctx({ angles: [...ctx().angles, { id: S1, name: 'Gift for grads', status: 'untested', source: 'strategist', unused_strategist: true }] })
    expect(checkPlan(plan(), c)).toContain(`Strategist angle "Gift for grads" isn't in the plan. Use it, or add it to skipped_strategist_angles with the reason.`)
    expect(checkPlan(plan({ skipped_strategist_angles: [{ id: S1, why: 'Grad season is in May' }] }), c)).toEqual([])
    expect(checkPlan(plan({ concepts: [concept(1), concept(2, 'Gift for grads')] }), c)).toEqual([])
  })
  it('checks inspiration links', () => {
    expect(checkPlan(plan({ inspiration: [{ brand: 'X', ad_library_url: 'https://example.com/x' }] }), ctx())[0]).toMatch(/ad_library_url must be/)
  })
})

const row = (rank: number, over: Partial<PlanItemRow> = {}): PlanItemRow => ({
  id: `0000000${rank}-0000-4000-8000-000000000000`, client_id: A1, week_of: '2026-12-21', rank, angle_id: A1, angle: 'Homecoming fit', angle_source: null, angle_status: 'proven',
  concept: `Concept ${rank}`, format: null, hook: null, on_image_headline: null, primary_text_idea: null, products: [], evidence: [{ kind: 'kado', text: 'x' }],
  why_it_could_win: 'why', status: 'proposed', strategist_edit: null, reject_reason: null, decided_by: null, ...over,
})

describe('plan post', () => {
  it('gives slot concepts Approve, Edit, Reject and a swap menu of the extras', () => {
    const blocks = planBlocks('NBB', '2026-12-21', [row(1), row(2), row(3)], 2) as any[]
    const actions = blocks.filter((b) => b.type === 'actions')
    expect(actions[0].elements.map((e: any) => e.action_id)).toEqual([
      `wp:approve:${row(1).id}:2`, `wp:edit:${row(1).id}:2`, `wp:reject:${row(1).id}:2`, `wp:swap:${row(1).id}:2`,
    ])
    expect(actions[0].elements[3].options.map((o: any) => o.value)).toEqual([row(3).id])
    expect(actions[2].elements.some((e: any) => e.action_id.startsWith('wp:swap'))).toBe(false)
    expect(actions.at(-1).elements.map((e: any) => e.action_id)).toEqual([`wp:all:${A1}:2026-12-21:2`, `wp:angle:${A1}:2026-12-21:2`])
  })
  it('shows decisions instead of buttons', () => {
    const blocks = planBlocks('NBB', '2026-12-21', [row(1, { status: 'rejected', decided_by: 'U1', reject_reason: 'Too close to last week' }), row(2, { status: 'approved', decided_by: 'U1' })], 2) as any[]
    const ctxs = blocks.filter((b) => b.type === 'context').map((b) => b.elements[0].text)
    expect(ctxs).toContain(':x: Rejected by <@U1>: _Too close to last week_')
    expect(ctxs).toContain(':white_check_mark: Approved by <@U1>')
    expect(blocks.at(-1).elements.map((e: any) => e.action_id)).toEqual([`wp:angle:${A1}:2026-12-21:2`])
  })
})

describe('plan buttons and forms', () => {
  it('decodes only its own actions', () => {
    const id = row(1).id
    expect(decodeWP(`wp:approve:${id}:3`)).toEqual({ kind: 'approve', itemId: id, slots: 3 })
    expect(decodeWP(`wp:swap:${id}:3`, row(3).id)).toEqual({ kind: 'swap', itemId: id, withId: row(3).id, slots: 3 })
    expect(decodeWP(`wp:swap:${id}:3`, null)).toBeNull()
    expect(decodeWP(`wp:all:${A1}:2026-12-21:4`)).toEqual({ kind: 'all', clientId: A1, week: '2026-12-21', slots: 4 })
    expect(decodeWP(`wp:approve:not-a-uuid:3`)).toBeNull()
    expect(decodeWP(`cmp:test:${A1}`)).toBeNull()
  })
  it('reads the forms', () => {
    const v = (x: Record<string, string>) => Object.fromEntries(Object.entries(x).map(([k, val]) => [k, { v: { value: val } }]))
    expect(readEdit(v({ concept: 'New', headline: 'H', primary: '', products: 'a, b' }))).toEqual({ edit: { concept: 'New', on_image_headline: 'H', primary_text_idea: '', products: ['a', 'b'] } })
    expect(readEdit(v({ concept: '' }))).toEqual({ errors: { concept: 'Concept required.' } })
    expect(readEdit(v({ concept: 'A – B' }))).toEqual({ errors: { concept: 'No em or en dashes. Use a comma, colon or period.' } })
    expect(readReject(v({ reason: 'no' }))).toHaveProperty('errors')
    expect(readReject(v({ reason: 'Too similar to week 50' }))).toEqual({ reason: 'Too similar to week 50' })
    expect(readAngle({ ...v({ name: 'Grad gift', core: 'The gift they wear on campus', why: 'May' }), type: { v: { selected_option: { value: 'gifting' } } } } as any))
      .toEqual({ angle: { name: 'Grad gift', angle_type: 'gifting', core_message: 'The gift they wear on campus', why: 'May' } })
    expect(readAngle(v({ name: '' }))).toHaveProperty('errors')
  })
})
