import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  earliestInsightsDate,
  fatigueIntegrations,
  FatigueRow,
  fetchAccountTimezone,
  fetchFatigueRows,
  firstDeliveryDate,
  MetaPacer,
  upsertFatigueRows,
} from '../../jobs/adCosts/fatigue'
import { addDays, etToday, etYesterday } from '../metrics/etDate'

// Fatigue backfill (2026-12-14): every real client's Meta ads, per ad per day,
// from the first month with delivery (at most 37 months back, Meta's limit)
// to ET yesterday. Dry run (the default) makes GET-only Meta calls and writes
// nothing to the DB; --csv <dir> saves the rows to <dir>/<client>.csv.

export const CSV_COLUMNS = ['ad_id', 'adset_id', 'campaign_name', 'et_date', 'frequency7d', 'reach7d', 'impressions7d', 'link_ctr_day', 'link_ctr_7d', 'spend'] as const

const cell = (v: string | number | null): string => {
  if (v === null || v === undefined) return ''
  const s = String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function toCsv(rows: FatigueRow[]): string {
  const lines = [CSV_COLUMNS.join(',')]
  for (const r of rows) {
    lines.push(
      [r.adId, r.adsetId, r.campaignName, r.etDate, r.frequency7d, r.reach7d, r.impressions7d, r.linkCtr, r.linkCtr7d, r.spend].map(cell).join(',')
    )
  }
  return lines.join('\n') + '\n'
}

export const fileSafe = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'client'

export interface FatigueBackfillSummary {
  client: string
  accountTimezone: string | null
  firstDelivery: string | null
  from: string | null
  to: string
  rows: number
  ads: number
  daysWithRows: number
  written: number
  metaCalls: number
  csv: string | null
  error?: string
}

export async function backfillFatigue(opts: {
  write: boolean
  clientId: string | null
  days?: number
  csvDir?: string | null
  pacer?: MetaPacer
  log?: (msg: string) => void
}): Promise<FatigueBackfillSummary[]> {
  const to = etYesterday()
  // Meta refuses a start beyond 37 months; the first 7-day window needs 6 more days.
  const earliest = addDays(earliestInsightsDate(etToday()), 6)
  const out: FatigueBackfillSummary[] = []
  for (const i of await fatigueIntegrations(opts.clientId)) {
    const pacer = opts.pacer ?? new MetaPacer()
    const s: FatigueBackfillSummary = { client: i.name, accountTimezone: i.timezone_name, firstDelivery: null, from: null, to, rows: 0, ads: 0, daysWithRows: 0, written: 0, metaCalls: 0, csv: null }
    try {
      const token = i.config?.access_token
      const account = i.config?.ad_account_id
      if (!token || !account) throw new Error('no Meta token or ad account')
      s.accountTimezone = (await fetchAccountTimezone(token, account, pacer)) ?? s.accountTimezone
      s.firstDelivery = await firstDeliveryDate(token, account, addDays(earliest, -6), to, pacer)
      if (s.firstDelivery) {
        let from = s.firstDelivery < earliest ? earliest : s.firstDelivery
        if (opts.days && opts.days > 0) {
          const byDays = addDays(to, -(opts.days - 1))
          if (byDays > from) from = byDays
        }
        s.from = from
        const rows = await fetchFatigueRows(token, account, from, to, { pacer, accountTimezone: s.accountTimezone, onProgress: (m) => opts.log?.(`${i.name}: ${m}`) })
        s.rows = rows.length
        s.ads = new Set(rows.map((r) => r.adId)).size
        s.daysWithRows = new Set(rows.map((r) => r.etDate)).size
        if (opts.write) s.written = await upsertFatigueRows(i.client_id, rows)
        if (opts.csvDir) {
          mkdirSync(opts.csvDir, { recursive: true })
          s.csv = join(opts.csvDir, `${fileSafe(i.name)}.csv`)
          writeFileSync(s.csv, toCsv(rows))
        }
      }
    } catch (err) {
      s.error = (err as Error).message.replace(/access_token=[^&\s"]+/g, 'access_token=[REDACTED]')
    }
    s.metaCalls = pacer.calls
    out.push(s)
  }
  return out
}
