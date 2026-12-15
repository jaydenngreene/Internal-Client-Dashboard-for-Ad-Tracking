import { describe, expect, it, vi, beforeEach } from 'vitest'
vi.mock('../../../db', () => ({ db: { query: vi.fn() } }))
import { db } from '../../../db'
import {
  dayList,
  earliestInsightsDate,
  fetchFatigueRows,
  frequencyOf,
  linkCtr,
  MetaPacer,
  mergeFatigueRows,
  trailingRanges,
  upsertFatigueRows,
  usagePct,
} from '../fatigue'
import { backfillFatigue, toCsv } from '../../../lib/backfills/fatigue'
import { etDateOf } from '../../../lib/metrics/etDate'

const q = db.query as unknown as ReturnType<typeof vi.fn>
const noWait = () => Promise.resolve()

describe('ET day boundaries', () => {
  it('11:59 PM ET and 12:00 AM ET are different days, across DST', () => {
    expect(etDateOf(new Date('2027-03-15T03:59:00Z'))).toBe('2027-03-14') // 11:59 PM EDT
    expect(etDateOf(new Date('2027-03-15T04:00:00Z'))).toBe('2027-03-15')
    expect(etDateOf(new Date('2026-12-15T04:59:00Z'))).toBe('2026-12-14') // 11:59 PM EST
    expect(etDateOf(new Date('2026-12-15T05:00:00Z'))).toBe('2026-12-15')
  })
  it('day lists cross DST and month ends without gaps or repeats', () => {
    expect(dayList('2027-03-13', '2027-03-15')).toEqual(['2027-03-13', '2027-03-14', '2027-03-15'])
    expect(dayList('2026-11-06', '2026-11-08')).toEqual(['2026-11-06', '2026-11-07', '2026-11-08'])
    expect(dayList('2026-12-30', '2027-01-01')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01'])
  })
  it('Meta lookback: 37 months before today, plus a day', () => {
    expect(earliestInsightsDate('2026-12-14')).toBe('2023-11-15')
  })
})

describe('trailing 7-day windows', () => {
  it('since = D-6, until = D (7 days inclusive)', () => {
    expect(trailingRanges(['2026-12-07'])).toEqual([{ since: '2026-12-01', until: '2026-12-07' }])
    expect(trailingRanges(['2027-03-16'])).toEqual([{ since: '2027-03-10', until: '2027-03-16' }])
  })
  it('frequency is Meta\'s 7-day number, not a sum of days', () => {
    const daily = [
      { ad_id: 'a', date_start: '2026-12-06', impressions: '100', reach: '80', inline_link_clicks: '2', spend: '5' },
      { ad_id: 'a', date_start: '2026-12-07', impressions: '100', reach: '80', inline_link_clicks: '3', spend: '5' },
    ]
    const trailing = [{ ad_id: 'a', adset_id: 's', campaign_name: 'C', date_stop: '2026-12-07', impressions: '200', reach: '100', frequency: '2', inline_link_clicks: '5' }]
    const rows = mergeFatigueRows(daily, trailing, 'America/New_York')
    const d7 = rows.find((r) => r.etDate === '2026-12-07')!
    expect(d7).toMatchObject({ impressions: 100, reach: 80, linkClicks: 3, linkCtr: 3, impressions7d: 200, reach7d: 100, frequency7d: 2, linkClicks7d: 5, linkCtr7d: 2.5, adsetId: 's' })
    // A naive sum of daily reach (160) would give 1.25, not Meta's 2.
    expect(rows.find((r) => r.etDate === '2026-12-06')!.frequency7d).toBeNull()
  })
  it('an ad with 7-day delivery but none that day still gets a row', () => {
    const rows = mergeFatigueRows([], [{ ad_id: 'b', date_stop: '2026-12-07', impressions: '50', reach: '25', inline_link_clicks: '1' }], null)
    expect(rows).toEqual([expect.objectContaining({ adId: 'b', impressions: 0, frequency7d: 2, impressions7d: 50 })])
  })
  it('helpers', () => {
    expect(linkCtr(1, 0)).toBeNull()
    expect(linkCtr(3, 200)).toBe(1.5)
    expect(frequencyOf(300, 100, null)).toBe(3)
    expect(frequencyOf(300, 100, '2.5')).toBe(2.5)
    expect(frequencyOf(0, 0)).toBeNull()
  })
})

describe('Meta calls', () => {
  it('one time_ranges call per 10 days, rows keyed by date_stop, GET only', async () => {
    const urls: string[] = []
    const fetchFn = vi.fn(async (url: string, init?: { method?: string }) => {
      expect(init?.method).toBe('GET')
      urls.push(url)
      const u = new URL(url)
      if (u.searchParams.get('time_ranges')) {
        const rs = JSON.parse(u.searchParams.get('time_ranges')!) as Array<{ until: string }>
        return { json: async () => ({ data: rs.map((r) => ({ ad_id: 'a', date_stop: r.until, impressions: '70', reach: '35', frequency: '2', inline_link_clicks: '7' })) }), headers: new Headers() }
      }
      return { json: async () => ({ data: [] }), headers: new Headers() }
    }) as unknown as typeof fetch
    const rows = await fetchFatigueRows('tok', '123', '2026-12-01', '2026-12-12', { pacer: new MetaPacer(0, fetchFn, noWait) })
    expect(urls.filter((x) => x.includes('time_ranges'))).toHaveLength(2)
    expect(urls.filter((x) => x.includes('time_increment=1'))).toHaveLength(1)
    expect(rows).toHaveLength(12)
    expect(rows[0]).toMatchObject({ etDate: '2026-12-01', frequency7d: 2, linkCtr7d: 10 })
  })
  it('backs off on a rate-limit error, then succeeds', async () => {
    let n = 0
    const waits: number[] = []
    const fetchFn = vi.fn(async () => ({
      json: async () => (n++ === 0 ? { error: { code: 17, message: 'User request limit reached' } } : { data: [] }),
      headers: new Headers(),
    })) as unknown as typeof fetch
    const p = new MetaPacer(0, fetchFn, async (ms) => void waits.push(ms))
    await p.get('https://graph.facebook.com/x')
    expect(p.calls).toBe(2)
    expect(waits.some((w) => w >= 30_000)).toBe(true)
  })
  it('reads usage headers', () => {
    const h = new Headers({ 'x-business-use-case-usage': JSON.stringify({ '1': [{ call_count: 80, total_time: 10 }] }) })
    expect(usagePct(h)).toBe(80)
  })
})

describe('upsert', () => {
  beforeEach(() => q.mockReset())
  it('is idempotent: one row per (client, ad, day), a re-run updates it', async () => {
    q.mockResolvedValue({ rows: [] })
    const rows = mergeFatigueRows([{ ad_id: 'a', date_start: '2026-12-07', impressions: '10', reach: '5', inline_link_clicks: '1', spend: '1' }], [], null)
    await upsertFatigueRows('c', rows)
    await upsertFatigueRows('c', rows)
    expect(q).toHaveBeenCalledTimes(2)
    const sql = q.mock.calls[0][0] as string
    expect(sql).toMatch(/ON CONFLICT \(client_id, ad_id, et_date\) DO UPDATE/)
    expect(q.mock.calls[0][1]).toEqual(q.mock.calls[1][1])
  })
})

describe('backfill dry run', () => {
  beforeEach(() => q.mockReset())
  it('writes nothing to the DB', async () => {
    q.mockResolvedValue({ rows: [{ client_id: 'c', name: 'Client', config: { access_token: 't', ad_account_id: '1' }, timezone_name: null }] })
    const fetchFn = vi.fn(async (url: string) => {
      const u = new URL(url)
      if (u.pathname.endsWith('/act_1')) return { json: async () => ({ timezone_name: 'America/New_York' }), headers: new Headers() }
      if (u.searchParams.get('time_increment') === 'monthly') return { json: async () => ({ data: [{ date_start: '2026-12-01', impressions: '5' }] }), headers: new Headers() }
      return { json: async () => ({ data: [] }), headers: new Headers() }
    }) as unknown as typeof fetch
    const res = await backfillFatigue({ write: false, clientId: null, pacer: new MetaPacer(0, fetchFn, noWait) })
    expect(res[0]).toMatchObject({ client: 'Client', firstDelivery: '2026-12-01', from: '2026-12-01', written: 0 })
    for (const [sql] of q.mock.calls) expect(sql).not.toMatch(/INSERT|UPDATE|DELETE/i)
  })
  it('CSV has the agreed columns and quotes names', () => {
    const rows = mergeFatigueRows([{ ad_id: 'a', campaign_name: 'Sale, Winter', date_start: '2026-12-07', impressions: '10', reach: '5', inline_link_clicks: '1', spend: '1.5' }], [], null)
    expect(toCsv(rows)).toBe('ad_id,adset_id,campaign_name,et_date,frequency7d,reach7d,impressions7d,link_ctr_day,link_ctr_7d,spend\na,,"Sale, Winter",2026-12-07,,,,10,,1.5\n')
  })
})
