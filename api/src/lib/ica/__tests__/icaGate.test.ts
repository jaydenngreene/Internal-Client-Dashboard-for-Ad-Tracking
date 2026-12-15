import { describe, it, expect, vi, beforeEach } from 'vitest'

// ICA follow-up questions wait for a team click (2026-12-14): when due they
// become a client message draft (questions_pending_approval), never a direct post.
const query = vi.fn()
vi.mock('../../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))
const createClientDraft = vi.fn()
vi.mock('../../clientDrafts', () => ({ createClientDraft: (...a: unknown[]) => createClientDraft(...a) }))
vi.mock('../../slackUpdates', () => ({ getSlackConfig: vi.fn(async () => ({ teamUrl: 'slack-channel:C_GCG', clientUrl: 'slack-channel:C_CLIENT' })) }))
const slackSend = vi.fn(async (_u: string, _b: unknown) => new Response('ok'))
const postColored = vi.fn(async (_u: string, _m: unknown) => {})
vi.mock('../../slackPost', async (orig) => ({
  ...(await orig<typeof import('../../slackPost')>()),
  slackSend: (u: string, b: unknown) => slackSend(u, b),
  postColored: (u: string, m: unknown) => postColored(u, m),
}))

import { icaQuestionsDropped, icaQuestionsSent, sendDueIcaQuestions } from '../pipeline'

const run = { id: 'run1', client_id: 'c1', client_name: 'Acme', status: 'questions_pending_approval', intake: { understood: [], questions: ['Who buys?', 'Why?'] } }

beforeEach(() => {
  query.mockReset()
  createClientDraft.mockReset()
  slackSend.mockClear()
  postColored.mockClear()
})

describe('ICA questions gate', () => {
  it('due questions become a draft; nothing is posted to the client channel', async () => {
    query.mockImplementation(async (q: unknown) => {
      const sql = String(q)
      if (sql.includes("SET status = 'questions_pending_approval'")) return { rows: [{ id: 'run1' }] }
      if (sql.includes('FROM ica_runs r JOIN clients')) return { rows: [run] }
      return { rows: [] }
    })
    createClientDraft.mockResolvedValue('card')
    await sendDueIcaQuestions()
    expect(createClientDraft).toHaveBeenCalledWith('c1', { kind: 'ica_questions', dedupeKey: 'run1', text: 'Who buys?\nWhy?', payload: { icaRunId: 'run1' } })
    expect(slackSend).not.toHaveBeenCalled()
    expect(postColored.mock.calls.every((c) => c[0] === 'slack-channel:C_GCG')).toBe(true)
  })

  it('a webhook-only team channel gets the questions and answer button itself (team side)', async () => {
    query.mockImplementation(async (q: unknown) => {
      const sql = String(q)
      if (sql.includes("SET status = 'questions_pending_approval'")) return { rows: [{ id: 'run1' }] }
      if (sql.includes('FROM ica_runs r JOIN clients')) return { rows: [run] }
      return { rows: [] }
    })
    createClientDraft.mockResolvedValue('manual')
    await sendDueIcaQuestions()
    expect(slackSend).toHaveBeenCalledTimes(1)
    expect(slackSend.mock.calls[0][0]).toBe('slack-channel:C_GCG')
    expect(query.mock.calls.some((c) => String(c[0]).includes("status = 'awaiting_answers'"))).toBe(true)
  })

  it('sent: saves the edited questions and waits for answers; dropped: writes the ICA without them', async () => {
    query.mockResolvedValue({ rows: [{ client_id: 'c1' }] })
    await icaQuestionsSent('run1', ['Edited?'])
    const sent = query.mock.calls.find((c) => String(c[0]).includes("status = 'awaiting_answers'"))!
    expect(sent[1]).toEqual(['run1', '["Edited?"]'])
    query.mockReset()
    query.mockResolvedValueOnce({ rows: [] })
    await icaQuestionsDropped('run1', 'expired')
    expect(postColored).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body: expect.stringMatching(/expired/) }))
  })
})
