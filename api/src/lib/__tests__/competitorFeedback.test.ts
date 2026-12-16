import { beforeEach, describe, expect, it, vi } from 'vitest'

const CLIENT = '7013f0f9-bb13-4cad-ae34-8ebfa0dce83f'
const REBUILD = '576afce7-a30a-4685-9339-8150338c4b3b'
const calls = { views: [] as any[], test: [] as any[], dismiss: [] as any[], posts: [] as any[] }

vi.mock('../slackChannels', () => ({ slackCall: vi.fn(async (method: string, params: any) => { calls.views.push({ method, params }); return { ok: true } }) }))
vi.mock('../creativeTesting/previewRedo', () => ({
  requestPreviewRedo: vi.fn(async (...a: unknown[]) => { calls.test.push(a); return { ok: true, requestId: '', summary: 'Redo asked' } }),
}))
vi.mock('../creativeTesting/competitorIdeas', async (orig) => ({
  ...(await orig<typeof import('../creativeTesting/competitorIdeas')>()),
  dismissRebuild: vi.fn(async (...a: unknown[]) => { calls.dismiss.push(a); return { ok: true, requestId: '', summary: 'Dismissed' } }),
}))

import { feedbackModal, handleFeedbackView, openFeedback } from '../creativeTesting/competitorFeedback'

const click = { clientId: CLIENT, rebuildId: REBUILD, daily: 18 }
const RESPONSE = 'https://hooks.slack.com/actions/T/1/abc'
const view = (verb: 'redo' | 'dismiss', note: string | null) => ({
  callback_id: `cmpview:${verb}`,
  private_metadata: JSON.stringify({ verb, ...click, responseUrl: RESPONSE }),
  state: { values: { note: { v: { value: note } } } },
})
const run = async (fn: () => Promise<void>) => { await fn() }

beforeEach(() => {
  calls.views = []; calls.test = []; calls.dismiss = []; calls.posts = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => { calls.posts.push({ url, body: JSON.parse(init.body) }); return new Response('ok') }))
})

describe('the forms', () => {
  it('Redo preview needs a note and says nothing is tested', () => {
    const m = feedbackModal('redo', click, RESPONSE) as any
    expect(m.callback_id).toBe('cmpview:redo')
    expect(m.blocks[0]).toMatchObject({ block_id: 'note', optional: false, label: { text: 'What should change or be added?' } })
    expect(m.submit.text).toBe('Redo preview')
    expect(m.blocks[1].elements[0].text).toContain('Nothing is tested until someone presses Test this')
    expect(JSON.parse(m.private_metadata)).toEqual({ verb: 'redo', ...click, responseUrl: RESPONSE })
  })
  it('Dismiss asks why, but the reason is optional', () => {
    const m = feedbackModal('dismiss', click, RESPONSE) as any
    expect(m.blocks[0].optional).toBe(true)
    expect(m.submit.text).toBe('Dismiss')
  })
  it('keeps the hidden data small even when the message is huge', async () => {
    await openFeedback('redo', click, 'trig', RESPONSE, { blocks: [{ text: 'x'.repeat(10_000) }] })
    expect(calls.views[0].method).toBe('views.open')
    expect(calls.views[0].params.view.private_metadata.length).toBeLessThan(3000)
  })
})

describe('sending a form', () => {
  it('refuses Redo preview with an empty box, keeping the form open', () => {
    expect(handleFeedbackView(view('redo', '  '), 'U1', run)).toEqual({ response_action: 'errors', errors: { note: 'Say what should change in the preview.' } })
    expect(calls.test).toHaveLength(0)
  })
  it('asks for a new preview and swaps the buttons for what happened', async () => {
    const message = { text: 't', blocks: [{ block_id: `cmp:${REBUILD}` }, { block_id: `cmpact:${REBUILD}` }] }
    await openFeedback('redo', click, 'trig', RESPONSE, message)
    const jobs: Promise<void>[] = []
    expect(handleFeedbackView(view('redo', ' Green colorway '), 'U1', (fn) => jobs.push(fn()))).toBeUndefined()
    await Promise.all(jobs)
    expect(calls.test[0]).toEqual([CLIENT, REBUILD, 'U1', 'Green colorway'])
    expect(calls.posts[0].url).toBe(RESPONSE)
    expect(calls.posts[0].body.replace_original).toBe(true)
    expect(calls.posts[0].body.blocks[1]).toMatchObject({ block_id: `cmpdone:${REBUILD}`, elements: [{ text: 'Redo asked' }] })
  })
  it('dismisses with an empty reason', async () => {
    const jobs: Promise<void>[] = []
    handleFeedbackView(view('dismiss', null), 'U1', (fn) => jobs.push(fn()))
    await Promise.all(jobs)
    expect(calls.dismiss[0]).toEqual([CLIENT, REBUILD, 'U1', ''])
    // No remembered message: the result is posted as a new line instead.
    expect(calls.posts[0].body).toMatchObject({ replace_original: false, text: 'Dismissed' })
  })
  it('ignores forms that are not its own', () => {
    expect(handleFeedbackView({ private_metadata: '{"verb":"nuke"}' }, 'U1', run)).toBeUndefined()
    expect(handleFeedbackView({ private_metadata: 'not json' }, 'U1', run)).toBeUndefined()
  })
})
