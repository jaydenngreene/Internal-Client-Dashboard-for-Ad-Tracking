import { afterEach, describe, expect, it, vi } from 'vitest'
import { postColored, SLACK_COLORS } from '../slackPost'

type Body = { text?: string; attachments?: { color: string; fallback: string; blocks: { type: string }[] }[] }

function mockFetch(statuses: number[]) {
  const bodies: Body[] = []
  const fn = vi.fn(async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body))
    const status = statuses[bodies.length - 1] ?? 200
    return new Response(status === 200 ? 'ok' : 'invalid_blocks', { status })
  })
  vi.stubGlobal('fetch', fn)
  return bodies
}

afterEach(() => vi.unstubAllGlobals())

describe('postColored', () => {
  it('puts the title above the bar and the body + charts inside it', async () => {
    const bodies = mockFetch([200])
    await postColored('https://hooks/x', {
      color: SLACK_COLORS.weekly,
      title: '<!channel> *Weekly*',
      body: 'line 1\nline 2',
      images: [{ url: 'https://a/b.png', alt: 'chart' }],
    })
    expect(bodies).toHaveLength(1)
    expect(bodies[0].text).toBe('<!channel> *Weekly*')
    const a = bodies[0].attachments![0]
    expect(a.color).toBe(SLACK_COLORS.weekly)
    expect(a.blocks.map((b) => b.type)).toEqual(['section', 'image'])
    expect(a.fallback).toContain('line 1')
  })

  it('drops the charts, then the color, before giving up', async () => {
    const bodies = mockFetch([400, 400, 200])
    await postColored('https://hooks/x', { color: SLACK_COLORS.urgent, title: '*Alert*', body: 'broken', images: [{ url: 'https://a/b.png', alt: 'c' }] })
    expect(bodies).toHaveLength(3)
    expect(bodies[1].attachments![0].blocks.map((b) => b.type)).toEqual(['section'])
    expect(bodies[2]).toMatchObject({ text: '*Alert*\nbroken' })
    expect(bodies[2].attachments).toBeUndefined()
  })

  it('uses ready-made blocks first, then falls back to the plain body', async () => {
    const bodies = mockFetch([400, 200])
    const blocks = [{ type: 'section' }, { type: 'divider' }, { type: 'image' }]
    await postColored('https://hooks/x', { color: SLACK_COLORS.daily, title: '*Brief*', body: 'plain body', blocks })
    expect(bodies).toHaveLength(2)
    expect(bodies[0].attachments![0].blocks).toEqual(blocks)
    expect(bodies[1].attachments![0].blocks.map((b) => b.type)).toEqual(['section'])
    expect(bodies[1].attachments![0].color).toBe(SLACK_COLORS.daily)
  })

  it('open layout: blocks shown in full as the message, only the tag inside the bar', async () => {
    const bodies = mockFetch([200]) as (Body & { blocks?: { type: string }[] })[]
    const blocks = [{ type: 'section' }, { type: 'image' }]
    await postColored('https://hooks/x', { color: SLACK_COLORS.daily, title: '*Brief*', body: 'plain', blocks, openTag: 'Morning brief' })
    expect(bodies[0].blocks!.map((b) => b.type)).toEqual(['section', 'section', 'image'])
    const a = bodies[0].attachments![0]
    expect(a.color).toBe(SLACK_COLORS.daily)
    expect(a.blocks.map((b) => b.type)).toEqual(['context'])
  })

  it('throws when even plain text fails', async () => {
    mockFetch([500, 500])
    await expect(postColored('https://hooks/x', { color: SLACK_COLORS.win, body: 'x' })).rejects.toThrow('Slack webhook failed (500)')
  })
})
