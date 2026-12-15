import { afterEach, describe, expect, it, vi } from 'vitest'
import { APP_TIMEZONE, assertDbTimezone, db, lastDbTimezoneCheck } from './index'

describe('assertDbTimezone', () => {
  afterEach(() => vi.restoreAllMocks())
  it('is hardcoded to New York', () => {
    expect(APP_TIMEZONE).toBe('America/New_York')
  })
  it('passes when the session is ET', async () => {
    vi.spyOn(db, 'query').mockResolvedValueOnce({ rows: [{ TimeZone: 'America/New_York' }] } as never)
    expect(await assertDbTimezone()).toEqual({ ok: true, dbTimezone: 'America/New_York', expected: 'America/New_York' })
    expect(lastDbTimezoneCheck()?.ok).toBe(true)
  })
  it('flags a UTC session (the pooler dropped the SET)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(db, 'query').mockResolvedValueOnce({ rows: [{ TimeZone: 'UTC' }] } as never)
    expect((await assertDbTimezone()).ok).toBe(false)
  })
  it('never throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(db, 'query').mockRejectedValueOnce(new Error('down'))
    expect(await assertDbTimezone()).toMatchObject({ ok: false, error: 'down' })
  })
})
