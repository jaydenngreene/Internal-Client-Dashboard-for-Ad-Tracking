import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const q = vi.hoisted(() => vi.fn())
const pause = vi.hoisted(() => vi.fn())
vi.mock('../../db', () => ({ db: { query: q } }))
vi.mock('../adPause', () => ({ pauseAd: pause }))
const verdicts = vi.hoisted(() => vi.fn())
vi.mock('../rulebook/store', () => ({ getTodaysVerdictsFor: verdicts }))

import { addTodos, openTodoBlocks, StoredTodo, turnedOffTodoBlock } from '../briefTodos'
import { closeOffTodos, todoSubjectAd } from '../handled'
import { asksTurnOff, namesIt, resolveOffTargets, turnOffTodo } from '../todoOff'
import { validateBriefInput } from '../dailyBrief'
import { decodeAction, replaceTodoBlock } from '../../routes/slackInteractions'

const ID = '11111111-2222-4333-8444-555555555555'
const A = { level: 'ad' as const, id: '10001', name: 'Cart_Ad_3' }
const todo: StoredTodo = { id: ID, who: 'Media buyer', text: 'Turn off Cart_Ad_3: $360 spent.', first_brief_date: '2026-12-10', priority: 'high', off_targets: [A] }

const turnOffVerdict = { action: 'turn_off', ruleName: 'Turn off: CPA 50%+ over target on 7 and 14 days', numbers: [] }
beforeEach(() => {
  q.mockReset(); pause.mockReset(); q.mockResolvedValue({ rows: [] })
  verdicts.mockReset(); verdicts.mockResolvedValue([turnOffVerdict])
})
afterEach(() => vi.restoreAllMocks())

describe('what the button turns off', () => {
  it('matches whole names only', () => {
    expect(namesIt('Turn off Cart_Ad_3: bad', 'Cart_Ad')).toBe(false)
    expect(namesIt('Turn off Cart_Ad_3: bad', 'Cart_Ad_3')).toBe(true)
    expect(namesIt('In Set, turn off A_1 and A_2.', 'A_2')).toBe(true)
  })
  it('refuses unknown ids, tests and ads the text does not name', async () => {
    const row = (over = {}) => ({ level: 'ad', id: '10001', name: 'Cart_Ad_3', campaign_name: 'Retargeting', ...over })
    q.mockResolvedValueOnce({ rows: [] })
    expect(await resolveOffTargets('c', ['10001'], todo.text)).toHaveProperty('error')
    q.mockResolvedValueOnce({ rows: [row({ campaign_name: 'TEST_COLD_X' })] })
    expect(await resolveOffTargets('c', ['10001'], todo.text)).toHaveProperty('error')
    q.mockResolvedValueOnce({ rows: [row({ name: 'Cart_Ad' })] })
    expect(await resolveOffTargets('c', ['10001'], todo.text)).toHaveProperty('error')
    q.mockResolvedValueOnce({ rows: [row()] })
    expect(await resolveOffTargets('c', ['10001'], todo.text)).toEqual({ targets: [A] })
  })
  it('takes 1 to 3 ids', () => {
    const t = (turnOff: unknown) => validateBriefInput({ todo: [{ who: 'a', text: 'b', turnOff: turnOff as string[] }] })
    expect(t(['10001'])).toBeNull()
    expect(t([])).not.toBeNull()
    expect(t(['10001', '10002', '10003', '10004'])).not.toBeNull()
    expect(t(['Cart_Ad'])).not.toBeNull()
  })
  it('knows a turn-off to-do', () => {
    expect(asksTurnOff('Turn off X')).toBe(true)
    expect(asksTurnOff("It's a losing ad. Turn it off.")).toBe(true)
    expect(asksTurnOff('Check the pixel')).toBe(false)
  })
})

describe('pressing Turn off', () => {
  const open = { client_id: 'c', status: 'open', resolved_by: null, off_targets: [A, { ...A, id: '10002', name: 'B' }], config: { access_token: 't' } }
  it('pauses every ad, then marks it done', async () => {
    q.mockResolvedValueOnce({ rows: [open] }).mockResolvedValueOnce({ rows: [todo] })
    expect(await turnOffTodo(ID, 'U1')).toEqual({ ok: true, todo })
    expect(pause.mock.calls.map((c) => c[2])).toEqual(['10001', '10002'])
    expect(q.mock.calls[1][1]).toEqual([ID, 'done', 'U1'])
  })
  it('stays open when Meta refuses one, and says which', async () => {
    q.mockResolvedValueOnce({ rows: [open] })
    pause.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('nope'))
    const r = await turnOffTodo(ID, 'U1')
    expect(r).toMatchObject({ ok: false })
    expect(JSON.stringify(r)).toContain("Cart_Ad_3 is off now. Couldn't turn off B: nope")
    expect(q).toHaveBeenCalledTimes(1)
  })
  it("refuses without today's turn off verdict, and says the rule that holds it", async () => {
    verdicts.mockResolvedValue([{ action: 'hold', ruleName: 'Hold: 7-day ROAS at or above break-even', numbers: [{ key: 'roas7day', label: '7-day ROAS', value: 2.7, unit: 'roas' }] }])
    q.mockResolvedValueOnce({ rows: [open] })
    const r = await turnOffTodo(ID, 'U1')
    expect(JSON.stringify(r)).toContain("today's verdict is Hold")
    expect(pause).not.toHaveBeenCalled()
    verdicts.mockResolvedValue([])
    q.mockResolvedValueOnce({ rows: [{ level: 'ad', id: '10001', name: 'Cart_Ad_3', campaign_name: 'Retargeting' }] })
    expect(JSON.stringify(await resolveOffTargets('c', ['10001'], todo.text))).toContain('no turn off verdict for it today')
  })
  it('changes nothing once it was decided', async () => {
    q.mockResolvedValueOnce({ rows: [{ ...open, status: 'dismissed' }] })
    expect(await turnOffTodo(ID, 'U1')).toMatchObject({ ok: false })
    expect(pause).not.toHaveBeenCalled()
  })
})

describe('in Slack', () => {
  const message = () => ({ text: 't', blocks: [{ block_id: 'x' }, ...(openTodoBlocks(todo, '2026-12-11') as { block_id?: string }[]), { block_id: 'y' }] })
  it('has Turn off with a confirm that names the ad, and Dismiss', () => {
    const s = JSON.stringify(openTodoBlocks(todo, '2026-12-11'))
    expect(s).toContain(`todooff:${ID}`)
    expect(s).toContain('turn *Cart_Ad_3* off?')
    expect(s).not.toContain('checkboxes')
    expect(JSON.stringify(openTodoBlocks({ ...todo, off_targets: null }, '2026-12-11'))).toContain('checkboxes')
    expect(decodeAction({ action_id: `tododis:${ID}` })).toEqual({ id: ID, status: 'dismissed' })
  })
  it('the buttons go away once pressed, and come back on Undo', () => {
    const off = replaceTodoBlock(message(), ID, turnedOffTodoBlock(todo, 'U1')) as { blocks: { block_id?: string }[] }
    expect(off.blocks.map((b) => b.block_id)).toEqual(['x', `todo:${ID}`, 'y'])
    expect(JSON.stringify(off)).not.toContain('Undo')
    const back = replaceTodoBlock({ text: 't', blocks: off.blocks }, ID, openTodoBlocks(todo, '2026-12-11')) as { blocks: { block_id?: string }[] }
    expect(back.blocks.map((b) => b.block_id)).toEqual(['x', `todo:${ID}`, `todoact:${ID}`, 'y'])
  })
})

describe('keeping the list clean', () => {
  it('closes itself once every ad is off in Meta', async () => {
    const two = { id: 't2', text: 'x', off_targets: [A, { ...A, id: '10002' }] }
    q.mockResolvedValueOnce({ rows: [{ id: 't1', text: 'x', off_targets: [A] }, two] }).mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rowCount: 1 })
    await closeOffTodos('c', { ads: new Set(['10002']), adsets: new Set(), campaigns: new Set() })
    expect(q.mock.calls[2][1]).toEqual([['t1']])
  })
  it('reads the ad from "Turn off X: ..."', () => {
    expect(todoSubjectAd('Turn off Cart_Ad_3: $5', ['Cart_Ad', 'Cart_Ad_3'])).toBe('Cart_Ad_3')
    expect(todoSubjectAd('Turn off A_1 and A_2: $5', ['A_1', 'A_2'])).toBeNull()
  })
  it('never adds a second button for an ad that already has one', async () => {
    q.mockResolvedValueOnce({ rows: [todo] })
    await addTodos('c', '2026-12-11', [{ who: 'Media buyer', text: 'Turn off Cart_Ad_3: new words', offTargets: [A] }])
    expect(q).toHaveBeenCalledTimes(1)
  })
})
