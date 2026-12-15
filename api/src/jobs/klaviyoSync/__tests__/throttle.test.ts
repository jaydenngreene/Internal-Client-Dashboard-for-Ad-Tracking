import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchAggregate, KLAVIYO_MAX_TRIES, klaviyoRequest, resetKlaviyoPacing, retryAfterMs } from '../daily'

const KEY = 'pk_secret_test_key'
type Reply = { status: number; body?: unknown; headers?: Record<string, string> }
const reply = (r: Reply) =>
  new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}), { status: r.status, headers: r.headers })

function mockFetch(replies: Reply[]) {
  const calls: number[] = []
  const fn = vi.fn(async () => {
    calls.push(Date.now())
    return reply(replies.shift() ?? { status: 200, body: { data: [] } })
  })
  vi.stubGlobal('fetch', fn)
  return { fn, calls }
}

const AGG_OK = { data: { attributes: { dates: ['2026-12-01T00:00:00-05:00'], data: [{ dimensions: ['m1'], measurements: { count: [3] } }] } } }

describe('Klaviyo throttling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'))
    vi.spyOn(Math, 'random').mockReturnValue(0)
    resetKlaviyoPacing()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('a 429 then success (the real NBB error detail: available in 1 second)', async () => {
    const { fn, calls } = mockFetch([
      { status: 429, body: { errors: [{ detail: 'Request was throttled. Expected available in 1 second.' }] } },
      { status: 200, body: AGG_OK },
    ])
    const p = fetchAggregate(KEY, 'met', 'count', '$message', '2026-12-01', '2026-12-01')
    await vi.runAllTimersAsync()
    const r = await p
    expect(r.groups).toEqual([{ messageId: 'm1', values: [3] }])
    expect(fn).toHaveBeenCalledTimes(2)
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(1000)
  })

  it('Retry-After is honored', async () => {
    const { calls } = mockFetch([{ status: 429, headers: { 'Retry-After': '7' }, body: 'throttled' }, { status: 200, body: { ok: 1 } }])
    const p = klaviyoRequest(KEY, 'https://a.klaviyo.com/api/metrics/')
    await vi.runAllTimersAsync()
    await p
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(7000)
    expect(calls[1] - calls[0]).toBeLessThan(8000)
  })

  it('5xx gets the same back-off (1 s, 2 s, ...)', async () => {
    const { calls } = mockFetch([{ status: 503, body: 'down' }, { status: 502, body: 'down' }, { status: 200, body: { ok: 1 } }])
    const p = klaviyoRequest(KEY, 'https://a.klaviyo.com/api/metrics/')
    await vi.runAllTimersAsync()
    await p
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(1000)
    expect(calls[2] - calls[1]).toBeGreaterThanOrEqual(2000)
  })

  it('gives up after the max tries with a clear error, and never shows the key', async () => {
    const { fn } = mockFetch(Array.from({ length: 10 }, () => ({ status: 429, body: 'Request was throttled.' })))
    const p = klaviyoRequest(KEY, 'https://a.klaviyo.com/api/metric-aggregates/', { method: 'POST', body: '{}' }, 'aggregate')
    const caught = p.catch((e: Error) => e)
    await vi.runAllTimersAsync()
    const err = await caught
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe(`Klaviyo metric-aggregates failed (429) after ${KLAVIYO_MAX_TRIES} tries: Request was throttled.`)
    expect((err as Error).message).not.toContain(KEY)
    expect(fn).toHaveBeenCalledTimes(KLAVIYO_MAX_TRIES)
  })

  it('a 400 is not retried', async () => {
    const { fn } = mockFetch([{ status: 400, body: 'bad filter' }])
    const p = klaviyoRequest(KEY, 'https://a.klaviyo.com/api/metrics/').catch((e: Error) => e)
    await vi.runAllTimersAsync()
    expect(((await p) as Error).message).toBe('Klaviyo GET failed (400): bad filter')
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('paces metric-aggregates under 60/min (>= 1.1 s apart)', async () => {
    const { calls } = mockFetch([{ status: 200, body: AGG_OK }, { status: 200, body: AGG_OK }, { status: 200, body: AGG_OK }])
    const p = (async () => {
      for (let i = 0; i < 3; i++) await fetchAggregate(KEY, 'met', 'count', '$message', '2026-12-01', '2026-12-01')
    })()
    await vi.runAllTimersAsync()
    await p
    expect(calls[1] - calls[0]).toBeGreaterThanOrEqual(1100)
    expect(calls[2] - calls[1]).toBeGreaterThanOrEqual(1100)
  })

  it('reads the wait from Retry-After or the error detail', () => {
    const h = (v: Record<string, string>) => new Headers(v)
    expect(retryAfterMs(h({ 'retry-after': '3' }), '')).toBe(3000)
    expect(retryAfterMs(h({}), 'Expected available in 12 seconds.')).toBe(12000)
    expect(retryAfterMs(h({}), 'nothing')).toBeNull()
  })
})
