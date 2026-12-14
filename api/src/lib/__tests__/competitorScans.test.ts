import { beforeEach, describe, expect, it, vi } from 'vitest'

const writes: { sql: string; params: unknown[] }[] = []
vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      writes.push({ sql, params })
      if (sql.includes('FROM clients')) return { rows: [{ '?column?': 1 }] }
      if (sql.startsWith('INSERT')) return { rows: [{ id: 'scan-1' }] }
      return { rows: [] }
    }),
  },
}))

import { checkScan, MAX_SCAN_ITEMS, saveScan } from '../creativeTesting/competitorScans'

const CLIENT = '7013f0f9-bb13-4cad-ae34-8ebfa0dce83f'
const scan = (o: Record<string, unknown> = {}) => ({ run_id: 'run-7f3a91', kind: 'keyword', query: 'Black history shirt', items: [{ adArchiveID: '1', pageName: 'X' }], ...o })

beforeEach(() => void (writes.length = 0))

describe('competitor scans', () => {
  it('takes a scan as Apify returned it', () => {
    expect(checkScan(scan())).toEqual([])
    expect(checkScan(scan({ items: [] }))).toEqual([])
  })
  it('lists every problem', () => {
    expect(checkScan({ kind: 'ads', items: 'x' })).toEqual([
      'run_id required: one id you use for this whole run (80 characters at most).',
      'kind must be keyword or page.',
      'query required: the keyword, or the page id / Ad Library URL that was pulled.',
      'items required: the Apify results as a list (an empty list is fine).',
    ])
    expect(checkScan(scan({ items: Array.from({ length: MAX_SCAN_ITEMS + 1 }, () => ({})) }))).toEqual([`At most ${MAX_SCAN_ITEMS} items per scan.`])
    expect(checkScan(scan({ items: [1] }))).toEqual(['Every item must be one Apify result object.'])
  })
  it('saves the items and prunes scans older than 13 months', async () => {
    expect(await saveScan(CLIENT, scan())).toEqual({ ok: true, id: 'scan-1', items: 1 })
    const ins = writes.find((w) => w.sql.startsWith('INSERT'))!
    expect(ins.params.slice(0, 5)).toEqual([CLIENT, 'run-7f3a91', 'keyword', 'Black history shirt', 1])
    expect(JSON.parse(ins.params[5] as string)).toEqual([{ adArchiveID: '1', pageName: 'X' }])
    expect(writes.some((w) => w.sql.startsWith('DELETE FROM competitor_scans') && w.params[1] === 13)).toBe(true)
  })
})
