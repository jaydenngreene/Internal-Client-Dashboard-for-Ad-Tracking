import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { db } from '../../../db'
import { getMetaTimezone, metaTimezoneNote } from '../metaTimezone'

describe('non-Eastern Meta ad accounts', () => {
  it('no note when every account is ET or unknown', () => {
    expect(metaTimezoneNote(['America/New_York', null])).toEqual({ zones: [], note: null })
    expect(metaTimezoneNote([])).toEqual({ zones: [], note: null })
  })
  it('names the zone', () => {
    expect(metaTimezoneNote(['America/Los_Angeles']).note).toBe('Meta days are Pacific time, orders are Eastern.')
    expect(metaTimezoneNote(['America/Chicago', 'America/New_York']).zones).toEqual(['America/Chicago'])
    expect(metaTimezoneNote(['Asia/Tokyo']).note).toBe('Meta days are Asia/Tokyo time, orders are Eastern.')
  })
  it('reads meta_account_info and never throws', async () => {
    const q = db.query as unknown as ReturnType<typeof vi.fn>
    q.mockResolvedValueOnce({ rows: [{ timezone_name: 'America/Los_Angeles' }] })
    expect((await getMetaTimezone('c')).note).toContain('Pacific')
    q.mockRejectedValueOnce(new Error('no table'))
    expect(await getMetaTimezone('c')).toEqual({ zones: [], note: null })
  })
})
