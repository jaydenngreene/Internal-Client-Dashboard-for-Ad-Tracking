import { describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn().mockResolvedValue({ rows: [] }) } }))

import { isCarried, openTodoBlock, StoredTodo } from '../briefTodos'
import { validateBriefInput } from '../dailyBrief'

const todo = (over: Partial<StoredTodo>): StoredTodo => ({
  id: '00000000-0000-0000-0000-000000000001',
  who: 'Media buyer',
  text: 'Turn off Ad_A',
  first_brief_date: '2026-12-09',
  priority: 'medium',
  ...over,
})
const textOf = (b: unknown) => (b as { text: { text: string } }).text.text

describe('brief to-do priority', () => {
  it('carried-over high priority gets a red dot and its date', () => {
    const t = textOf(openTodoBlock(todo({ first_brief_date: '2026-12-07', priority: 'high' }), '2026-12-09'))
    expect(t.startsWith(':red_circle: ')).toBe(true)
    expect(t).toContain('open since Mon, Dec 7')
  })

  it('carried-over medium or low gets a yellow dot', () => {
    expect(textOf(openTodoBlock(todo({ first_brief_date: '2026-12-08', priority: 'low' }), '2026-12-09'))).toMatch(/^:large_yellow_circle: /)
  })

  it("today's high priority gets a red dot, medium nothing, no date", () => {
    expect(textOf(openTodoBlock(todo({ priority: 'high' }), '2026-12-09'))).toMatch(/^:red_circle: /)
    const plain = textOf(openTodoBlock(todo({}), '2026-12-09'))
    expect(plain.startsWith('*Media buyer*')).toBe(true)
    expect(plain).not.toContain('open since')
  })

  it('isCarried compares to the brief day', () => {
    expect(isCarried({ first_brief_date: '2026-12-08' }, '2026-12-09')).toBe(true)
    expect(isCarried({ first_brief_date: '2026-12-09' }, '2026-12-09')).toBe(false)
  })

  it('accepts up to 20 to-dos and only known priorities', () => {
    expect(validateBriefInput({ todo: Array.from({ length: 20 }, () => ({ who: 'a', text: 'b', priority: 'high' as const })) })).toBeNull()
    expect(validateBriefInput({ todo: Array.from({ length: 21 }, () => ({ who: 'a', text: 'b' })) })).not.toBeNull()
    expect(validateBriefInput({ todo: [{ who: 'a', text: 'b', priority: 'urgent' as never }] })).not.toBeNull()
  })
})
