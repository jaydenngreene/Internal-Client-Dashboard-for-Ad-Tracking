import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Draft } from '../store'

// Client message approval gate (2026-12-14). The store is replaced by an
// in-memory one with the same claim semantics as the SQL (pending -> sending
// only once), so double clicks and races are tested for real.

const rows = new Map<string, Draft>()
let seq = 0
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`

vi.mock('../store', async (orig) => {
  const real = await orig<typeof import('../store')>()
  const upd = (id: string, when: (d: Draft) => boolean, patch: Partial<Draft>) => {
    const d = rows.get(id)
    if (!d || !when(d)) return null
    Object.assign(d, patch)
    return { ...d }
  }
  return {
    ...real,
    insertDraft: vi.fn(async (i: { clientId: string; kind: Draft['kind']; dedupeKey: string; text: string; payload?: Draft['payload'] }) => {
      const hit = [...rows.values()].find((d) => d.client_id === i.clientId && d.kind === i.kind && d.dedupe_key === i.dedupeKey)
      if (hit) return { draft: { ...hit }, created: false }
      const d: Draft = {
        id: uuid(), client_id: i.clientId, kind: i.kind, dedupe_key: i.dedupeKey, text: i.text, original_text: i.text, payload: i.payload ?? {},
        status: 'pending', team_channel: null, team_ts: null, edits: [], decided_by: null, decided_at: null, sent_at: null, reminded_at: null, error: null,
        created_at: new Date(),
      }
      rows.set(d.id, d)
      return { draft: { ...d }, created: true }
    }),
    getDraft: vi.fn(async (id: string) => (rows.get(id) ? { ...rows.get(id)! } : null)),
    setCard: vi.fn(async (id: string, status: Draft['status'], ch: string | null, ts: string | null, error: string | null = null) => {
      upd(id, () => true, { status, team_channel: ch, team_ts: ts, error })
    }),
    claimForSend: vi.fn(async (id: string, by: string) => upd(id, (d) => d.status === 'pending', { status: 'sending', decided_by: by, decided_at: new Date() })),
    markSent: vi.fn(async (id: string) => upd(id, (d) => d.status === 'sending', { status: 'sent', sent_at: new Date() })),
    releaseClaim: vi.fn(async (id: string, error: string) => {
      upd(id, (d) => d.status === 'sending', { status: 'pending', decided_by: null, decided_at: null, error })
    }),
    skipDraft: vi.fn(async (id: string, by: string) => upd(id, (d) => d.status === 'pending', { status: 'skipped', decided_by: by, decided_at: new Date() })),
    recordEdit: vi.fn(async (id: string, text: string, by: string) => {
      const d = rows.get(id)
      if (!d || d.status !== 'pending') return null
      d.text = text
      d.edits = [...d.edits, { by, at: new Date().toISOString(), text }]
      return { ...d }
    }),
    listPending: vi.fn(async () => [...rows.values()].filter((d) => d.status === 'pending').map((d) => ({ ...d }))),
    markReminded: vi.fn(async (id: string) => !!upd(id, (d) => d.status === 'pending' && !d.reminded_at, { reminded_at: new Date() })),
    markExpired: vi.fn(async (id: string) => upd(id, (d) => d.status === 'pending', { status: 'expired' })),
    claimForAutoSend: vi.fn(async (id: string, text: string, payload: Draft['payload']) =>
      upd(id, (d) => d.status !== 'sent' && d.status !== 'sending', { status: 'sending', text, payload, decided_by: real.AUTO_SENDER, decided_at: new Date(), error: null })
    ),
    failAutoSend: vi.fn(async (id: string, error: string) => {
      upd(id, (d) => d.status === 'sending', { status: 'manual', error })
    }),
  }
})

vi.mock('../../../db', () => ({ db: { query: vi.fn(async () => ({ rows: [{ name: 'Acme' }] })) } }))
const cfg = { teamUrl: 'slack-channel:C_GCG' as string | null, clientUrl: 'slack-channel:C_CLIENT' as string | null }
vi.mock('../../slackUpdates', () => ({ getSlackConfig: vi.fn(async () => ({ ...cfg })) }))
const slackCall = vi.fn(async (method: string, _p: Record<string, unknown>) => (method === 'chat.postMessage' ? { channel: 'C_GCG', ts: '111.222' } : {}))
vi.mock('../../slackChannels', () => ({
  slackCall: (m: string, p: Record<string, unknown>) => slackCall(m, p),
  clientMention: vi.fn(async () => '<@UCLIENT>'),
}))
const postSlack = vi.fn(async (_url: string, _text: string, _images?: unknown[]) => {})
const slackSend = vi.fn(async (_url: string, _body: unknown) => new Response('ok', { status: 200 }))
vi.mock('../../slackPost', async (orig) => ({
  ...(await orig<typeof import('../../slackPost')>()),
  postSlack: (u: string, t: string, i?: unknown[]) => postSlack(u, t, i),
  slackSend: (u: string, b: unknown) => slackSend(u, b),
}))
const kadoUserFor = vi.fn()
vi.mock('../../videoAds/gate', () => ({ kadoUserFor: (...a: unknown[]) => kadoUserFor(...a) }))
const icaSent = vi.fn(async () => {})
const icaDropped = vi.fn(async () => {})
vi.mock('../../ica/pipeline', () => ({
  icaQuestionBlocks: (runId: string, qs: string[]) => [{ type: 'section', text: { type: 'mrkdwn', text: `Thanks! ${qs.join('|')}` } }, { type: 'actions', block_id: `ica:${runId}` }],
  icaQuestionsSent: (...a: unknown[]) => icaSent(...(a as [])),
  icaQuestionsDropped: (...a: unknown[]) => icaDropped(...(a as [])),
}))

import { approveDraft, createClientDraft, draftApprover, saveEdit, sendClientDraftNow, skipDraft } from '../index'
import { handleClientDraftPayload, isClientDraftPayload } from '../interactions'
import { runDraftSweep } from '../sweep'
import { sweepAction } from '../store'
import { decodeDraftAction, pendingCard } from '../blocks'
import { questionLines } from '../send'

const mediaBuyer = { ok: true, kadoUserId: 'k1' }
const clientPosts = () => postSlack.mock.calls.filter((c) => c[0] === 'slack-channel:C_CLIENT').length + slackSend.mock.calls.filter((c) => c[0] === 'slack-channel:C_CLIENT').length

beforeEach(() => {
  rows.clear()
  cfg.teamUrl = 'slack-channel:C_GCG'
  cfg.clientUrl = 'slack-channel:C_CLIENT'
  slackCall.mockClear()
  postSlack.mockClear()
  slackSend.mockClear()
  kadoUserFor.mockReset().mockResolvedValue(mediaBuyer)
  icaSent.mockClear()
  icaDropped.mockClear()
  delete process.env.KADO_CREATIVE_APPROVERS
})

async function newDraft(kind: Draft['kind'] = 'goal_hit', text = 'We hit the goal!') {
  expect(await createClientDraft('c1', { kind, dedupeKey: 'k', text })).toBe('card')
  return [...rows.values()][rows.size - 1]
}

describe('createClientDraft', () => {
  it('posts an approval card in the gcg- channel, never in the client channel', async () => {
    const d = await newDraft()
    const card = slackCall.mock.calls.find((c) => c[0] === 'chat.postMessage')!
    expect(card[1].channel).toBe('C_GCG')
    expect(JSON.stringify(card[1].blocks)).toContain(`cdraft:approve:${d.id}`)
    expect(d.team_ts).toBe('111.222')
    expect(clientPosts()).toBe(0)
  })

  it('is idempotent: the same kind + key never makes a second draft or card', async () => {
    await newDraft()
    expect(await createClientDraft('c1', { kind: 'goal_hit', dedupeKey: 'k', text: 'again' })).toBe('exists')
    expect(rows.size).toBe(1)
    expect(slackCall.mock.calls.filter((c) => c[0] === 'chat.postMessage')).toHaveLength(1)
  })

  it('webhook team channel or no client channel: a copy-and-share draft, no buttons', async () => {
    cfg.teamUrl = 'https://hooks.slack.com/team'
    expect(await createClientDraft('c1', { kind: 'record_day', dedupeKey: 'a', text: 'Record!' })).toBe('manual')
    expect(postSlack.mock.calls[0][0]).toBe('https://hooks.slack.com/team')
    expect(postSlack.mock.calls[0][1]).toMatch(/Copy it and share it/)
    cfg.teamUrl = 'slack-channel:C_GCG'
    cfg.clientUrl = null
    expect(await createClientDraft('c1', { kind: 'record_day', dedupeKey: 'b', text: 'Record!' })).toBe('manual')
    expect(clientPosts()).toBe(0)
  })
})

describe('approve', () => {
  it('sends once, even with two clicks at the same time', async () => {
    const d = await newDraft()
    const [a, b] = await Promise.all([approveDraft(d.id, 'U1'), approveDraft(d.id, 'U2')])
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1)
    expect(clientPosts()).toBe(1)
    expect(postSlack.mock.calls.find((c) => c[0] === 'slack-channel:C_CLIENT')![1]).toBe('<@UCLIENT> We hit the goal!')
    expect(rows.get(d.id)!.status).toBe('sent')
    const update = slackCall.mock.calls.find((c) => c[0] === 'chat.update')!
    expect(update[1]).toMatchObject({ channel: 'C_GCG', ts: '111.222' })
    expect(JSON.stringify(update[1].blocks)).toMatch(/Sent to the client\* by <@U\d>.* ET/)
    expect(JSON.stringify(update[1].blocks)).not.toContain('cdraft:approve')
  })

  it('refuses people below media buyer on the client, and Slack guests even on the fallback list', async () => {
    const d = await newDraft()
    kadoUserFor.mockResolvedValue({ ok: false, message: 'You need edit access on this client in Kado (media buyer, account lead or admin) to make ads.' })
    const r = await approveDraft(d.id, 'UVIEWER')
    expect(r.ok).toBe(false)
    expect(clientPosts()).toBe(0)
    expect(rows.get(d.id)!.status).toBe('pending')

    process.env.KADO_CREATIVE_APPROVERS = 'UGUEST,UJAY'
    kadoUserFor.mockResolvedValue({ ok: false, message: 'Guests in this Slack can not make ads.' })
    expect((await draftApprover('UGUEST', 'c1')).ok).toBe(false)
    // The fallback list works for a non-guest with no Kado match.
    kadoUserFor.mockResolvedValue({ ok: false, message: 'No Kado login uses jay@x.com.' })
    expect(await draftApprover('UJAY', 'c1')).toEqual({ ok: true, kadoUserId: null })
    expect((await draftApprover('USOMEONE', 'c1')).ok).toBe(false)
  })

  it('a failed send goes back to pending so Approve can be pressed again', async () => {
    const d = await newDraft()
    postSlack.mockRejectedValueOnce(new Error('Slack webhook failed (500)'))
    const r = await approveDraft(d.id, 'U1')
    expect(r.ok).toBe(false)
    expect(rows.get(d.id)!.status).toBe('pending')
    expect((await approveDraft(d.id, 'U1')).ok).toBe(true)
    expect(rows.get(d.id)!.status).toBe('sent')
  })

  it('skip: never sent, card says who skipped', async () => {
    const d = await newDraft()
    expect((await skipDraft(d.id, 'U1')).ok).toBe(true)
    expect(rows.get(d.id)!.status).toBe('skipped')
    expect((await approveDraft(d.id, 'U1')).ok).toBe(false)
    expect(clientPosts()).toBe(0)
  })
})

describe('edit', () => {
  it('keeps every version, redraws the card, and sends the edited text', async () => {
    const d = await newDraft()
    expect((await saveEdit(d.id, 'Edited once', 'U1')).ok).toBe(true)
    expect((await saveEdit(d.id, 'Edited twice', 'U2')).ok).toBe(true)
    expect(rows.get(d.id)!.edits.map((e) => [e.by, e.text])).toEqual([['U1', 'Edited once'], ['U2', 'Edited twice']])
    expect(rows.get(d.id)!.original_text).toBe('We hit the goal!')
    expect(JSON.stringify(slackCall.mock.calls.filter((c) => c[0] === 'chat.update').at(-1)![1].blocks)).toContain('Edited by <@U2>')
    expect((await saveEdit(d.id, '   ', 'U1')).ok).toBe(false)
    await approveDraft(d.id, 'U1')
    expect(postSlack.mock.calls.find((c) => c[0] === 'slack-channel:C_CLIENT')![1]).toBe('<@UCLIENT> Edited twice')
    expect((await saveEdit(d.id, 'too late', 'U1')).ok).toBe(false)
  })
})

describe('reminder at 24h, expiry at 48h', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('sweepAction boundaries', () => {
    const created = new Date('2026-12-14T15:00:00Z')
    const at = (h: number) => new Date(created.getTime() + h * 3_600_000)
    const d = { status: 'pending' as const, created_at: created, reminded_at: null }
    expect(sweepAction(d, at(23.9))).toBeNull()
    expect(sweepAction(d, at(24))).toBe('remind')
    expect(sweepAction({ ...d, reminded_at: at(24) }, at(30))).toBeNull()
    expect(sweepAction({ ...d, reminded_at: at(24) }, at(48))).toBe('expire')
    expect(sweepAction(d, at(50))).toBe('expire')
    expect(sweepAction({ ...d, status: 'sent' as never }, at(50))).toBeNull()
  })

  it('reminds once, then expires without sending', async () => {
    vi.setSystemTime(new Date('2026-12-14T15:00:00Z'))
    const d = await newDraft()
    vi.setSystemTime(new Date('2026-12-15T15:00:00Z'))
    expect(await runDraftSweep()).toEqual({ reminded: 1, expired: 0 })
    const reminder = slackCall.mock.calls.find((c) => c[0] === 'chat.postMessage' && c[1].thread_ts)!
    expect(reminder[1]).toMatchObject({ channel: 'C_GCG', thread_ts: '111.222' })
    expect(String(reminder[1].text)).toMatch(/ET/)
    expect(await runDraftSweep()).toEqual({ reminded: 0, expired: 0 })
    vi.setSystemTime(new Date('2026-12-16T15:00:00Z'))
    expect(await runDraftSweep()).toEqual({ reminded: 0, expired: 1 })
    expect(rows.get(d.id)!.status).toBe('expired')
    expect(clientPosts()).toBe(0)
    expect((await approveDraft(d.id, 'U1')).ok).toBe(false)
  })
})

describe('ICA questions', () => {
  it('approve sends the (edited) questions with the answer button and moves the run on', async () => {
    expect(await createClientDraft('c1', { kind: 'ica_questions', dedupeKey: 'run1', text: 'Who buys?\nWhy?', payload: { icaRunId: 'run1' } })).toBe('card')
    const d = [...rows.values()][0]
    await saveEdit(d.id, '1. Who buys most?\n2) Why now?\n\n- Where?', 'U1')
    expect((await approveDraft(d.id, 'U1')).ok).toBe(true)
    const sent = slackSend.mock.calls.find((c) => c[0] === 'slack-channel:C_CLIENT')!
    expect(JSON.stringify(sent[1])).toContain('<@UCLIENT>')
    expect(JSON.stringify(sent[1])).toContain('ica:run1')
    expect(icaSent).toHaveBeenCalledWith('run1', ['Who buys most?', 'Why now?', 'Where?'])
  })

  it('skip lets the ICA carry on without the answers', async () => {
    await createClientDraft('c1', { kind: 'ica_questions', dedupeKey: 'run2', text: 'Q?', payload: { icaRunId: 'run2' } })
    const d = [...rows.values()][0]
    await skipDraft(d.id, 'U1')
    expect(icaDropped).toHaveBeenCalledWith('run2', 'skipped')
  })

  it('questionLines drops numbering and blanks, max 10', () => {
    expect(questionLines('*1.* A\n2. B\n\n• C')).toEqual(['A', 'B', 'C'])
    expect(questionLines(Array.from({ length: 12 }, (_, i) => `Q${i}`).join('\n'))).toHaveLength(10)
  })
})

describe('Slack dispatch', () => {
  it('recognizes cdraft: clicks and the edit form only', () => {
    expect(isClientDraftPayload({ type: 'block_actions', actions: [{ action_id: 'cdraft:approve:x' }] })).toBe(true)
    expect(isClientDraftPayload({ type: 'block_actions', actions: [{ action_id: 'rec:off:x' }] })).toBe(false)
    expect(isClientDraftPayload({ type: 'view_submission', view: { callback_id: 'cdraft_edit:abc' } })).toBe(true)
    expect(decodeDraftAction('cdraft:skip:00000000-0000-4000-8000-000000000001')).toEqual({ verb: 'skip', id: '00000000-0000-4000-8000-000000000001' })
    expect(decodeDraftAction('cdraft:send:whatever')).toBeNull()
  })

  it('an Approve click answers Slack at once and sends in the background', async () => {
    const d = await newDraft()
    const jobs: (() => Promise<void>)[] = []
    const body = await handleClientDraftPayload({ type: 'block_actions', user: { id: 'U1' }, actions: [{ action_id: `cdraft:approve:${d.id}` }] }, (fn) => jobs.push(fn))
    expect(body).toBeUndefined()
    expect(clientPosts()).toBe(0)
    await jobs[0]()
    expect(clientPosts()).toBe(1)
  })

  it('an edit form refused keeps the form open with the reason', async () => {
    const d = await newDraft()
    kadoUserFor.mockResolvedValue({ ok: false, message: 'nope' })
    const body = await handleClientDraftPayload({ type: 'view_submission', user: { id: 'UX' }, view: { callback_id: `cdraft_edit:${d.id}`, state: { values: { text: { v: { value: 'x' } } } } } })
    expect(body).toMatchObject({ response_action: 'errors' })
  })

  it('the card has the three buttons and the ET expiry', () => {
    const card = pendingCard({ ...([...rows.values()][0] ?? ({} as Draft)), id: 'abc', kind: 'weekly_summary', text: 'Hi', edits: [], created_at: new Date('2026-12-14T13:00:00Z'), payload: {} } as Draft, 'Acme')
    const s = JSON.stringify(card.blocks)
    expect(s).toContain('Approve & send')
    expect(s).toContain('"Edit"')
    expect(s).toContain('"Skip"')
    expect(s).toMatch(/expires Wed, Dec 16, 8:00 AM ET/)
  })
})

// The weekly update goes straight to the client (2026-12-21), still once per week.
describe('sendClientDraftNow (weekly update, no click)', () => {
  const weekly = (text = 'BlackB4U: weekly update') => ({ kind: 'weekly_summary' as const, dedupeKey: '2026-12-14', text, payload: { images: [{ url: 'https://x/chart.png', alt: 'chart' }] } })

  it('posts in the client channel with the @mention and the chart, and marks it sent automatically', async () => {
    expect(await sendClientDraftNow('c1', weekly())).toBe('sent')
    const post = postSlack.mock.calls.find((c) => c[0] === 'slack-channel:C_CLIENT')!
    expect(post[1]).toBe('<@UCLIENT> BlackB4U: weekly update')
    expect(post[2]).toEqual([{ url: 'https://x/chart.png', alt: 'chart' }])
    const d = [...rows.values()][0]
    expect(d.status).toBe('sent')
    expect(d.decided_by).toBe('kado-auto')
    expect(slackCall.mock.calls.filter((c) => c[0] === 'chat.postMessage')).toHaveLength(0) // no Approve card
  })

  it('never sends the same week twice (reruns and restarts)', async () => {
    expect(await sendClientDraftNow('c1', weekly())).toBe('sent')
    expect(await sendClientDraftNow('c1', weekly('again'))).toBe('exists')
    expect(clientPosts()).toBe(1)
  })

  it("a copy-and-share draft from before is sent with today's text, once", async () => {
    cfg.teamUrl = 'https://hooks.slack.com/team'
    expect(await createClientDraft('c1', weekly('old summary'))).toBe('manual')
    postSlack.mockClear()
    expect(await sendClientDraftNow('c1', weekly('new weekly update'))).toBe('sent')
    expect(postSlack.mock.calls.find((c) => c[0] === 'slack-channel:C_CLIENT')![1]).toBe('<@UCLIENT> new weekly update')
    expect(rows.size).toBe(1)
  })

  it('an Approve card from before is redrawn as sent automatically', async () => {
    await createClientDraft('c1', weekly())
    expect(await sendClientDraftNow('c1', weekly())).toBe('sent')
    const update = slackCall.mock.calls.find((c) => c[0] === 'chat.update')!
    expect(JSON.stringify(update[1].blocks)).toMatch(/Sent to the client\* automatically/)
  })

  it('Slack refuses: nothing marked sent, the team gets a copy with the reason, and the next run sends it', async () => {
    postSlack.mockImplementationOnce(async () => {
      throw new Error('channel_not_found')
    })
    expect(await sendClientDraftNow('c1', weekly())).toBe('failed')
    const d = [...rows.values()][0]
    expect(d.status).toBe('manual')
    expect(d.error).toBe('channel_not_found')
    const team = postSlack.mock.calls.find((c) => c[0] === 'slack-channel:C_GCG')!
    expect(team[1]).toMatch(/couldn't post this in the client channel \(channel_not_found\)/)
    expect(await sendClientDraftNow('c1', weekly())).toBe('sent')
  })

  it('no client channel: the usual copy-and-share draft, nothing sent', async () => {
    cfg.clientUrl = null
    expect(await sendClientDraftNow('c1', weekly())).toBe('manual')
    expect(clientPosts()).toBe(0)
  })
})
