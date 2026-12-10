import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

vi.mock('../../db', () => ({ db: { query: vi.fn() } }))
vi.mock('../../lib/briefTodos', async (orig) => ({
  ...(await orig<typeof import('../../lib/briefTodos')>()),
  setTodoStatus: vi.fn(),
}))

import { decodeAction, replaceTodoBlock, slackInteractionRoutes, verifySlackSignature } from '../slackInteractions'
import { setTodoStatus } from '../../lib/briefTodos'

const SECRET = 'test-signing-secret'
const ID = '11111111-2222-4333-8444-555555555555'
const now = () => Math.floor(Date.now() / 1000)

function sign(body: string, ts = String(now())) {
  return { ts, sig: `v0=${crypto.createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex')}` }
}

function message() {
  return {
    text: 'title',
    attachments: [
      { color: '#7DD3FC', fallback: 'f', blocks: [{ type: 'section', block_id: 'head' }, { type: 'section', block_id: `todo:${ID}` }] },
    ],
  }
}

describe('verifySlackSignature', () => {
  it('accepts a correct signature and rejects wrong, missing or old ones', () => {
    const { ts, sig } = sign('payload=x')
    expect(verifySlackSignature(SECRET, ts, 'payload=x', sig)).toBe(true)
    expect(verifySlackSignature(SECRET, ts, 'payload=y', sig)).toBe(false)
    expect(verifySlackSignature('other', ts, 'payload=x', sig)).toBe(false)
    expect(verifySlackSignature(SECRET, ts, 'payload=x', '')).toBe(false)
    const old = sign('payload=x', String(now() - 600))
    expect(verifySlackSignature(SECRET, old.ts, 'payload=x', old.sig)).toBe(false)
  })
})

describe('decodeAction', () => {
  it('maps checkbox and undo clicks to a status', () => {
    expect(decodeAction({ action_id: `todo:${ID}`, selected_options: [{ value: `done:${ID}` }] })).toEqual({ id: ID, status: 'done' })
    expect(decodeAction({ action_id: `todo:${ID}`, selected_options: [{ value: `dismiss:${ID}` }] })).toEqual({ id: ID, status: 'dismissed' })
    expect(decodeAction({ action_id: `undo:${ID}` })).toEqual({ id: ID, status: 'open' })
    expect(decodeAction({ action_id: `todo:${ID}`, selected_options: [] })).toBeNull()
    expect(decodeAction({ action_id: 'todo:not-a-uuid', selected_options: [{ value: 'done:x' }] })).toBeNull()
  })
})

describe('replaceTodoBlock', () => {
  it('swaps only that to-do inside the colored bar', () => {
    const out = replaceTodoBlock(message(), ID, { type: 'section', block_id: `todo:${ID}`, text: 'new' }) as {
      attachments: { color: string; blocks: { block_id?: string; text?: string }[] }[]
    }
    expect(out.attachments[0].color).toBe('#7DD3FC')
    expect(out.attachments[0].blocks[0].block_id).toBe('head')
    expect(out.attachments[0].blocks[1].text).toBe('new')
    expect(replaceTodoBlock(message(), '99999999-2222-4333-8444-555555555555', {})).toBeNull()
  })

  it('open layout: swaps the top-level block and keeps the color tag', () => {
    const msg = {
      text: 'title',
      blocks: [{ type: 'section', block_id: 'head' }, { type: 'section', block_id: `todo:${ID}` }],
      attachments: [{ color: '#7DD3FC', fallback: 'f', blocks: [{ block_id: 'tag' }] }],
    }
    const out = replaceTodoBlock(msg, ID, { type: 'section', block_id: `todo:${ID}`, text: 'new' }) as {
      blocks: { text?: string }[]
      attachments: { color: string }[]
    }
    expect(out.blocks[1].text).toBe('new')
    expect(out.attachments[0].color).toBe('#7DD3FC')
  })
})

describe('POST /slack/interactions', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.KADO_SLACK_SIGNING_SECRET = SECRET
    fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    delete process.env.KADO_SLACK_SIGNING_SECRET
    vi.unstubAllGlobals()
  })

  async function send(payload: unknown, opts: { badSig?: boolean } = {}) {
    const app = Fastify()
    await app.register(slackInteractionRoutes)
    await app.ready()
    const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`
    const { ts, sig } = sign(body)
    return app.inject({
      method: 'POST',
      url: '/slack/interactions',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-request-timestamp': ts, 'x-slack-signature': opts.badSig ? 'v0=bad' : sig },
      payload: body,
    })
  }

  const click = {
    type: 'block_actions',
    user: { id: 'U123' },
    response_url: 'https://hooks.slack.com/actions/T/1/abc',
    actions: [{ action_id: `todo:${ID}`, selected_options: [{ value: `done:${ID}` }] }],
    message: message(),
  }

  it('rejects a bad signature without touching anything', async () => {
    const res = await send(click, { badSig: true })
    expect(res.statusCode).toBe(401)
    expect(setTodoStatus).not.toHaveBeenCalled()
  })

  it('marks the to-do done and updates the message for everyone', async () => {
    vi.mocked(setTodoStatus).mockResolvedValue({ id: ID, who: 'Media buyer', text: 'Review VSU_UGC', first_brief_date: '2026-12-08', priority: 'medium', latest_brief_date: '2026-12-09' })
    const res = await send(click)
    expect(res.statusCode).toBe(200)
    expect(setTodoStatus).toHaveBeenCalledWith(ID, 'done', 'U123')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const sent = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body)
    const block = sent.attachments[0].blocks[1]
    expect(block.text.text).toContain('~')
    expect(block.text.text).toContain('Done by <@U123>')
    expect(block.accessory.action_id).toBe(`undo:${ID}`)
  })

  it('never sends the update anywhere but hooks.slack.com', async () => {
    vi.mocked(setTodoStatus).mockResolvedValue({ id: ID, who: 'a', text: 'b', first_brief_date: '2026-12-08', priority: 'medium', latest_brief_date: '2026-12-09' })
    await send({ ...click, response_url: 'https://evil.example.com/x' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
