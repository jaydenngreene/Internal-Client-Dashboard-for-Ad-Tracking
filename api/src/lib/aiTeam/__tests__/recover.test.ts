import { describe, expect, it, vi } from 'vitest'
import { recoverInterrupted, RecoverDeps, RECOVER_WINDOW_MS } from '../recover'

function deps(over: Partial<RecoverDeps> = {}): RecoverDeps & { handled: Array<{ agent: string; ev: unknown }> } {
  const handled: Array<{ agent: string; ev: unknown }> = []
  return {
    handled,
    orphanedClaims: vi.fn(async () => [{ agent: 'ava', channel: 'D123', ts: '100.1' }]),
    releaseClaim: vi.fn(async () => true),
    messageAt: vi.fn(async (_a, _c, ts) => ({ ts, user: 'U1', text: 'build the welcome series' })),
    spentTodayUsd: vi.fn(async () => 0.5),
    handle: vi.fn(async (agent, ev) => {
      handled.push({ agent, ev })
    }),
    ...over,
  }
}

describe('restart recovery', () => {
  const start = new Date('2026-12-26T22:37:00Z')

  it('looks back 30 minutes before startup and re-handles a cut-off DM', async () => {
    const d = deps()
    expect(await recoverInterrupted(start, d, 3.3)).toBe(1)
    expect(d.orphanedClaims).toHaveBeenCalledWith(new Date(start.getTime() - RECOVER_WINDOW_MS), start)
    expect(d.releaseClaim).toHaveBeenCalledWith('ava', 'D123', '100.1')
    expect(d.handled[0]).toEqual({ agent: 'ava', ev: { type: 'message', channel: 'D123', channel_type: 'im', ts: '100.1', user: 'U1', text: 'build the welcome series' } })
  })

  it('keeps the thread for a thread reply in a channel', async () => {
    const d = deps({ orphanedClaims: async () => [{ agent: 'marcus', channel: 'C9', ts: '200.2' }], messageAt: async (_a, _c, ts) => ({ ts, thread_ts: '150.0', user: 'U1', text: 'hi' }) })
    await recoverInterrupted(start, d, 3.3)
    expect(d.handled[0].ev).toMatchObject({ channel_type: 'channel', thread_ts: '150.0' })
  })

  it('skips when another container already released the claim', async () => {
    const d = deps({ releaseClaim: async () => false })
    expect(await recoverInterrupted(start, d, 3.3)).toBe(0)
    expect(d.handled).toHaveLength(0)
  })

  it('skips messages Slack no longer has, and unknown agents', async () => {
    const d = deps({ orphanedClaims: async () => [{ agent: 'ghost', channel: 'D1', ts: '1' }, { agent: 'ava', channel: 'D1', ts: '2' }], messageAt: async () => null })
    expect(await recoverInterrupted(start, d, 3.3)).toBe(0)
    expect(d.releaseClaim).not.toHaveBeenCalled()
  })

  it('does nothing once the daily budget is spent, so the budget notice is not repeated', async () => {
    const d = deps({ spentTodayUsd: async () => 3.3 })
    expect(await recoverInterrupted(start, d, 3.3)).toBe(0)
    expect(d.releaseClaim).not.toHaveBeenCalled()
  })

  it('a failing re-handle does not stop the others', async () => {
    let n = 0
    const d = deps({
      orphanedClaims: async () => [{ agent: 'ava', channel: 'D1', ts: '1' }, { agent: 'ava', channel: 'D1', ts: '2' }],
      handle: async () => {
        if (n++ === 0) throw new Error('boom')
      },
    })
    expect(await recoverInterrupted(start, d, 3.3)).toBe(1)
  })
})
