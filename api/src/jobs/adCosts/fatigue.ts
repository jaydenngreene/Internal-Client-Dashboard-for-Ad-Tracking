import { db } from '../../db'
import { addDays, EtDate, etYesterday } from '../../lib/metrics/etDate'

// Daily fatigue inputs per Meta ad (2026-12-14, fix/data-time; table
// ad_fatigue_daily, migration 129).
//
// Method. Frequency and reach are not additive, so the 7-day numbers are
// Meta's own: one insights request at level=ad with `time_ranges`, one range
// per day D = {since: D-6, until: D}. Meta returns each ad's unique reach and
// frequency for each range (row date_stop = D). Ranges go 10 per request.
// The day's own impressions, reach, link clicks and spend come from a second
// request with time_increment=1 (30 days per request).
//
// Days are the ad account's days. For an ET account that is the ET day; a
// non-ET account (meta_account_info) keeps its own day and account_timezone
// says which.
//
// Meta keeps insights for 37 months (error 3018 says so). Unique metrics
// (reach, frequency) are documented as shorter for some queries; every
// connected account's first delivery is inside 13 months, so it doesn't bind
// today.

const GRAPH_VERSION = process.env.FB_GRAPH_API_VERSION ?? 'v21.0'
export const RANGES_PER_CALL = 10
export const DAILY_CHUNK_DAYS = 30
export const MAX_LOOKBACK_MONTHS = 37

export interface FatigueRow {
  adId: string
  adsetId: string | null
  campaignId: string | null
  campaignName: string | null
  etDate: EtDate
  impressions: number
  reach: number
  linkClicks: number
  spend: number
  linkCtr: number | null
  impressions7d: number | null
  reach7d: number | null
  frequency7d: number | null
  linkClicks7d: number | null
  linkCtr7d: number | null
  accountTimezone: string | null
}

// ------------------------------------------------------------------ pure math

/** Every day from..to inclusive (ET date strings). */
export function dayList(from: EtDate, to: EtDate): EtDate[] {
  const out: EtDate[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d)
  return out
}

/** The trailing 7-day window ending on each day: since = D-6, until = D. */
export function trailingRanges(days: EtDate[]): Array<{ since: EtDate; until: EtDate }> {
  return days.map((d) => ({ since: addDays(d, -6), until: d }))
}

export function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n))
  return out
}

/** Link CTR in percent, 4 dp. null without impressions. */
export function linkCtr(clicks: number, impressions: number): number | null {
  return impressions > 0 ? Math.round((clicks / impressions) * 1e6) / 1e4 : null
}

/** Meta's frequency, else impressions / reach. */
export function frequencyOf(impressions: number, reach: number, metaFrequency?: string | number | null): number | null {
  const f = metaFrequency !== undefined && metaFrequency !== null && metaFrequency !== '' ? Number(metaFrequency) : NaN
  if (Number.isFinite(f)) return Math.round(f * 1e4) / 1e4
  return reach > 0 ? Math.round((impressions / reach) * 1e4) / 1e4 : null
}

/** Earliest start Meta allows for insights: 37 months before today, plus a day of margin. */
export function earliestInsightsDate(today: EtDate): EtDate {
  const [y, m, d] = today.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1 - MAX_LOOKBACK_MONTHS, d, 12))
  return addDays(t.toISOString().slice(0, 10), 1)
}

export interface MetaInsightRow {
  ad_id?: string
  adset_id?: string
  campaign_id?: string
  campaign_name?: string
  date_start?: string
  date_stop?: string
  impressions?: string
  reach?: string
  frequency?: string
  inline_link_clicks?: string
  spend?: string
}

const n = (v: string | undefined) => (v ? Number(v) || 0 : 0)

/**
 * Daily rows (time_increment=1, date_start = the day) + trailing rows
 * (time_ranges, date_stop = the window's last day) -> one row per ad per day.
 * An ad with 7-day delivery but none that day still gets a row (day numbers 0).
 */
export function mergeFatigueRows(daily: MetaInsightRow[], trailing: MetaInsightRow[], accountTimezone: string | null, keep?: (d: EtDate) => boolean): FatigueRow[] {
  const by = new Map<string, FatigueRow>()
  const blank = (r: MetaInsightRow, day: EtDate): FatigueRow => ({
    adId: r.ad_id!,
    adsetId: r.adset_id ?? null,
    campaignId: r.campaign_id ?? null,
    campaignName: r.campaign_name ?? null,
    etDate: day,
    impressions: 0,
    reach: 0,
    linkClicks: 0,
    spend: 0,
    linkCtr: null,
    impressions7d: null,
    reach7d: null,
    frequency7d: null,
    linkClicks7d: null,
    linkCtr7d: null,
    accountTimezone,
  })
  for (const r of daily) {
    if (!r.ad_id || !r.date_start) continue
    if (keep && !keep(r.date_start)) continue
    const row = blank(r, r.date_start)
    row.impressions = n(r.impressions)
    row.reach = n(r.reach)
    row.linkClicks = n(r.inline_link_clicks)
    row.spend = Math.round(n(r.spend) * 100) / 100
    row.linkCtr = linkCtr(row.linkClicks, row.impressions)
    by.set(`${r.ad_id}|${r.date_start}`, row)
  }
  for (const r of trailing) {
    if (!r.ad_id || !r.date_stop) continue
    if (keep && !keep(r.date_stop)) continue
    const key = `${r.ad_id}|${r.date_stop}`
    const row = by.get(key) ?? blank(r, r.date_stop)
    row.adsetId ??= r.adset_id ?? null
    row.campaignId ??= r.campaign_id ?? null
    row.campaignName ??= r.campaign_name ?? null
    row.impressions7d = n(r.impressions)
    row.reach7d = n(r.reach)
    row.frequency7d = frequencyOf(row.impressions7d, row.reach7d, r.frequency)
    row.linkClicks7d = n(r.inline_link_clicks)
    row.linkCtr7d = linkCtr(row.linkClicks7d, row.impressions7d)
    by.set(key, row)
  }
  return [...by.values()].sort((a, b) => (a.etDate === b.etDate ? a.adId.localeCompare(b.adId) : a.etDate < b.etDate ? -1 : 1))
}

// ------------------------------------------------------------------ Meta GETs

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const redact = (s: string) => s.replace(/access_token=[^&\s"]+/g, 'access_token=[REDACTED]')

/** Highest % used across Meta's usage headers (business use case + ad account). */
export function usagePct(headers: { get(name: string): string | null }): number {
  let max = 0
  for (const h of ['x-business-use-case-usage', 'x-ad-account-usage', 'x-app-usage']) {
    const raw = headers.get(h)
    if (!raw) continue
    try {
      const walk = (v: unknown): void => {
        if (Array.isArray(v)) v.forEach(walk)
        else if (v && typeof v === 'object') {
          for (const [k, x] of Object.entries(v)) {
            if (typeof x === 'number' && /call_count|total_cputime|total_time|acc_id_util_pct/.test(k)) max = Math.max(max, x)
            else walk(x)
          }
        }
      }
      walk(JSON.parse(raw))
    } catch {
      /* ignore */
    }
  }
  return max
}

/**
 * Paced GET: waits minDelayMs between calls, slows to 60 s when Meta's usage
 * headers pass 75%, and backs off on rate-limit errors (4, 17, 32, 613,
 * 80000-80014) up to 6 tries. GET only.
 */
export class MetaPacer {
  calls = 0
  private last = 0
  constructor(private minDelayMs = 1500, private fetchFn: typeof fetch = fetch, private wait: (ms: number) => Promise<void> = sleep) {}

  async get<T>(url: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const gap = this.minDelayMs - (Date.now() - this.last)
      if (gap > 0) await this.wait(gap)
      this.last = Date.now()
      this.calls++
      const res = await this.fetchFn(url, { method: 'GET' })
      const body = (await res.json()) as T & { error?: { message?: string; code?: number } }
      const code = body.error?.code
      const limited = code !== undefined && ([4, 17, 32, 613].includes(code) || (code >= 80000 && code <= 80014))
      if (limited && attempt < 5) {
        await this.wait(Math.min(300_000, 30_000 * 2 ** attempt))
        continue
      }
      if (body.error) throw new Error(redact(`Meta ${code ?? ''}: ${body.error.message ?? 'error'}`))
      if (usagePct(res.headers) >= 75) await this.wait(60_000)
      return body
    }
  }
}

async function allPages(pacer: MetaPacer, url: string): Promise<MetaInsightRow[]> {
  const out: MetaInsightRow[] = []
  let next: string | undefined = url
  while (next) {
    const body: { data?: MetaInsightRow[]; paging?: { next?: string } } = await pacer.get(next)
    out.push(...(body.data ?? []))
    next = body.paging?.next
  }
  return out
}

const actOf = (id: string) => (id.startsWith('act_') ? id : `act_${id}`)

export async function fetchFatigueRows(
  accessToken: string,
  adAccountId: string,
  from: EtDate,
  to: EtDate,
  opts: { pacer?: MetaPacer; accountTimezone?: string | null; onProgress?: (msg: string) => void } = {}
): Promise<FatigueRow[]> {
  const pacer = opts.pacer ?? new MetaPacer()
  const base = `https://graph.facebook.com/${GRAPH_VERSION}/${actOf(adAccountId)}/insights`
  const tok = `access_token=${encodeURIComponent(accessToken)}`
  const days = dayList(from, to)

  const daily: MetaInsightRow[] = []
  for (const part of chunk(days, DAILY_CHUNK_DAYS)) {
    const range = encodeURIComponent(JSON.stringify({ since: part[0], until: part[part.length - 1] }))
    daily.push(
      ...(await allPages(
        pacer,
        `${base}?level=ad&time_increment=1&time_range=${range}&fields=ad_id,adset_id,campaign_id,campaign_name,impressions,reach,inline_link_clicks,spend&limit=500&${tok}`
      ))
    )
    opts.onProgress?.(`daily ${part[0]}..${part[part.length - 1]}`)
  }

  const trailing: MetaInsightRow[] = []
  for (const part of chunk(trailingRanges(days), RANGES_PER_CALL)) {
    const ranges = encodeURIComponent(JSON.stringify(part))
    trailing.push(
      ...(await allPages(
        pacer,
        `${base}?level=ad&time_ranges=${ranges}&fields=ad_id,adset_id,campaign_id,campaign_name,impressions,reach,frequency,inline_link_clicks&limit=500&${tok}`
      ))
    )
    opts.onProgress?.(`7-day windows ending ${part[0].until}..${part[part.length - 1].until}`)
  }
  const inRange = (d: EtDate) => d >= from && d <= to
  return mergeFatigueRows(daily, trailing, opts.accountTimezone ?? null, inRange)
}

// ------------------------------------------------------------------ DB

const COLS = 17

/** Idempotent: one row per (client_id, ad_id, et_date); a re-run overwrites it. */
export async function upsertFatigueRows(clientId: string, rows: FatigueRow[]): Promise<number> {
  let written = 0
  for (const part of chunk(rows, 500)) {
    const values: unknown[] = []
    const tuples = part.map((r, i) => {
      values.push(
        clientId,
        r.adId,
        r.adsetId,
        r.campaignId,
        r.campaignName,
        r.etDate,
        r.impressions,
        r.reach,
        r.linkClicks,
        r.spend,
        r.linkCtr,
        r.impressions7d,
        r.reach7d,
        r.frequency7d,
        r.linkClicks7d,
        r.linkCtr7d,
        r.accountTimezone
      )
      const b = i * COLS
      return `(${Array.from({ length: COLS }, (_, k) => `$${b + k + 1}`).join(', ')})`
    })
    await db.query(
      `INSERT INTO ad_fatigue_daily (client_id, ad_id, adset_id, campaign_id, campaign_name, et_date, impressions, reach, link_clicks, spend,
                                     link_ctr, impressions_7d, reach_7d, frequency_7d, link_clicks_7d, link_ctr_7d, account_timezone)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (client_id, ad_id, et_date) DO UPDATE SET
         adset_id = EXCLUDED.adset_id, campaign_id = EXCLUDED.campaign_id, campaign_name = EXCLUDED.campaign_name,
         impressions = EXCLUDED.impressions, reach = EXCLUDED.reach, link_clicks = EXCLUDED.link_clicks, spend = EXCLUDED.spend,
         link_ctr = EXCLUDED.link_ctr, impressions_7d = EXCLUDED.impressions_7d, reach_7d = EXCLUDED.reach_7d,
         frequency_7d = EXCLUDED.frequency_7d, link_clicks_7d = EXCLUDED.link_clicks_7d, link_ctr_7d = EXCLUDED.link_ctr_7d,
         account_timezone = EXCLUDED.account_timezone, fetched_at = NOW()`,
      values
    )
    written += part.length
  }
  return written
}

export interface FatigueIntegration {
  client_id: string
  name: string
  config: { access_token?: string; ad_account_id?: string }
  timezone_name: string | null
}

export async function fatigueIntegrations(clientId: string | null = null): Promise<FatigueIntegration[]> {
  const sql = (tz: string) =>
    `SELECT ci.client_id, c.name, ci.config, ${tz} AS timezone_name
     FROM client_integrations ci JOIN clients c ON c.id = ci.client_id
     WHERE ci.platform = 'facebook_ads' AND NOT c.is_demo AND ($1::uuid IS NULL OR ci.client_id = $1)
     ORDER BY c.name`
  try {
    return (
      await db.query<FatigueIntegration>(
        sql(`(SELECT m.timezone_name FROM meta_account_info m WHERE m.client_id = ci.client_id ORDER BY m.checked_at DESC LIMIT 1)`),
        [clientId]
      )
    ).rows
  } catch (err) {
    // Before migration 125 there is no meta_account_info.
    if ((err as { code?: string }).code !== '42P01') throw err
    return (await db.query<FatigueIntegration>(sql('NULL::text'), [clientId])).rows
  }
}

/** First month with impressions (account level, monthly), as its 1st day; null = never delivered. GET only. */
export async function firstDeliveryDate(accessToken: string, adAccountId: string, earliest: EtDate, to: EtDate, pacer: MetaPacer): Promise<EtDate | null> {
  const range = encodeURIComponent(JSON.stringify({ since: earliest, until: to }))
  const rows = await allPages(
    pacer,
    `https://graph.facebook.com/${GRAPH_VERSION}/${actOf(adAccountId)}/insights?level=account&time_increment=monthly&time_range=${range}&fields=impressions&limit=100&access_token=${encodeURIComponent(accessToken)}`
  )
  const first = rows.filter((r) => n(r.impressions) > 0).map((r) => r.date_start!).sort()[0]
  return first ?? null
}

/** The ad account's own time zone (GET). */
export async function fetchAccountTimezone(accessToken: string, adAccountId: string, pacer: MetaPacer): Promise<string | null> {
  const body = await pacer.get<{ timezone_name?: string }>(
    `https://graph.facebook.com/${GRAPH_VERSION}/${actOf(adAccountId)}?fields=timezone_name&access_token=${encodeURIComponent(accessToken)}`
  )
  return body.timezone_name ?? null
}

/**
 * Nightly (ET_JOBS 4:20 AM, after the 4:00 ad cost sync and before the 4:45
 * rulebook): the last `days` ET days ending ET yesterday. Re-pulled each night
 * so Meta's late numbers settle.
 */
export async function runFatigueSync(days = 3): Promise<void> {
  const to = etYesterday()
  const from = addDays(to, -(days - 1))
  for (const i of await fatigueIntegrations()) {
    try {
      if (!i.config?.access_token || !i.config?.ad_account_id) continue
      const rows = await fetchFatigueRows(i.config.access_token, i.config.ad_account_id, from, to, { accountTimezone: i.timezone_name })
      const n = await upsertFatigueRows(i.client_id, rows)
      console.log(`[fatigue] ${i.name}: ${n} ad-day row(s), ${from}..${to}`)
    } catch (err) {
      console.error(`[fatigue] ${i.name} failed: ${redact((err as Error).message)}`)
    }
  }
}
