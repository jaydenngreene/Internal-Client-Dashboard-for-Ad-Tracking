import { ET_TZ, EtDate, addDays, etDayRangeUtc } from '../../lib/metrics/etDate'

// Klaviyo by ET day (2026-12-14, migration 128). One row per campaign
// message per ET day: sends, opens, clicks (Klaviyo events on that day) and
// attributed orders and revenue (Placed Order events Klaviyo credits to the
// message, on the order's day). Stored with basis = 'daily'. Reports sum
// these over a date range; the old rows (a trailing 30-day total stamped on
// the sync date, basis = 'window30') are never summed again.

export const KLAVIYO_REVISION = '2025-07-15'

export function klaviyoHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Klaviyo-API-Key ${apiKey}`, revision: KLAVIYO_REVISION, 'content-type': 'application/json', accept: 'application/json' }
}

export type Channel = 'email' | 'sms'

/** Which Klaviyo metric feeds which column, per channel. */
export const METRICS: Record<Channel, { recipients: string; opens: string | null; clicks: string }> = {
  email: { recipients: 'Received Email', opens: 'Opened Email', clicks: 'Clicked Email' },
  sms: { recipients: 'Received SMS', opens: null, clicks: 'Clicked SMS' },
}
export const PLACED_ORDER = 'Placed Order'

export interface MessageInfo {
  campaignId: string
  campaignName: string | null
  channel: Channel
}

/** One metric-aggregates response, grouped by message, by ET day. */
export interface AggregateResult {
  dates: string[] // ISO datetimes, one per day bucket
  groups: Array<{ messageId: string; values: number[] }>
}

export interface DailyRow {
  campaignId: string
  campaignName: string | null
  messageId: string
  channel: Channel
  date: EtDate
  recipients: number
  opens: number
  clicks: number
  revenue: number
  orders: number
}

/** The ET day a Klaviyo day bucket starts on ("2026-12-14T00:00:00-05:00" -> 2026-12-14). */
export function bucketDate(iso: string): EtDate {
  return iso.slice(0, 10)
}

/**
 * Pure: put each metric's per-day values onto message-day rows. Messages that
 * aren't campaign messages (flows) are skipped. Days with nothing are dropped.
 */
export function buildDailyRows(
  messages: Map<string, MessageInfo>,
  parts: { recipients?: AggregateResult; opens?: AggregateResult; clicks?: AggregateResult; orders?: AggregateResult; revenue?: AggregateResult }
): DailyRow[] {
  const rows = new Map<string, DailyRow>()
  const put = (agg: AggregateResult | undefined, field: 'recipients' | 'opens' | 'clicks' | 'orders' | 'revenue') => {
    if (!agg) return
    for (const g of agg.groups) {
      const info = messages.get(g.messageId)
      if (!info) continue
      g.values.forEach((v, i) => {
        if (!v) return
        const date = bucketDate(agg.dates[i])
        const key = `${g.messageId}::${date}`
        const row =
          rows.get(key) ??
          ({ campaignId: info.campaignId, campaignName: info.campaignName, messageId: g.messageId, channel: info.channel, date, recipients: 0, opens: 0, clicks: 0, revenue: 0, orders: 0 } as DailyRow)
        row[field] += field === 'revenue' ? Math.round(v * 100) / 100 : Math.round(v)
        rows.set(key, row)
      })
    }
  }
  put(parts.recipients, 'recipients')
  put(parts.opens, 'opens')
  put(parts.clicks, 'clicks')
  put(parts.orders, 'orders')
  put(parts.revenue, 'revenue')
  return [...rows.values()].sort((a, b) => (a.date === b.date ? a.messageId.localeCompare(b.messageId) : a.date < b.date ? -1 : 1))
}

// ---------------------------------------------------------------- Klaviyo API (GET + read-only aggregate queries)

// Klaviyo rate limits (2026-12-15): metric-aggregates is tier S, 3/s burst
// and 60/min steady; metrics and campaigns GETs are tier M, 10/s and 150/min
// (developers.klaviyo.com, "Rate limits and error handling"). Calls are spaced
// to fit the steady limit per endpoint. A 429 waits for Retry-After (or the
// "Expected available in N seconds" detail, else 1 s doubling, with jitter);
// a 5xx gets the same back-off. At most KLAVIYO_MAX_TRIES tries. The API key
// is only ever in the request header, never in a message.
export const KLAVIYO_MAX_TRIES = 6
export const KLAVIYO_MIN_GAP_MS: Record<'aggregate' | 'get', number> = { aggregate: 1100, get: 450 }
const lastCall: Record<'aggregate' | 'get', number> = { aggregate: 0, get: 0 }

/** Test hook: forget pacing state. */
export function resetKlaviyoPacing(): void {
  lastCall.aggregate = 0
  lastCall.get = 0
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Seconds to wait from a 429/5xx: Retry-After, else the error detail, else null. */
export function retryAfterMs(headers: { get(name: string): string | null }, body: string): number | null {
  const h = headers.get('retry-after')
  if (h !== null && h.trim() !== '') {
    const secs = Number(h)
    if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs * 1000)
    const at = Date.parse(h)
    if (Number.isFinite(at)) return Math.max(0, at - Date.now())
  }
  const m = body.match(/available in (\d+(?:\.\d+)?) seconds?/i)
  return m ? Math.ceil(Number(m[1]) * 1000) : null
}

export async function klaviyoRequest<T>(
  apiKey: string,
  url: string,
  init: { method?: 'GET' | 'POST'; body?: string } = {},
  kind: 'aggregate' | 'get' = 'get'
): Promise<T> {
  const label = kind === 'aggregate' ? 'metric-aggregates' : 'GET'
  let lastStatus = 0
  let lastBody = ''
  for (let attempt = 1; attempt <= KLAVIYO_MAX_TRIES; attempt++) {
    const gap = KLAVIYO_MIN_GAP_MS[kind] - (Date.now() - lastCall[kind])
    if (gap > 0) await sleep(gap)
    lastCall[kind] = Date.now()
    const res = await fetch(url, { method: init.method ?? 'GET', headers: klaviyoHeaders(apiKey), body: init.body })
    if (res.ok) return (await res.json()) as T
    lastStatus = res.status
    lastBody = (await res.text()).slice(0, 300)
    const retryable = res.status === 429 || res.status >= 500
    if (!retryable || attempt === KLAVIYO_MAX_TRIES) break
    const wait = retryAfterMs(res.headers, lastBody) ?? 1000 * 2 ** (attempt - 1)
    await sleep(wait + Math.floor(Math.random() * 250))
  }
  const tries = lastStatus === 429 || lastStatus >= 500 ? ` after ${KLAVIYO_MAX_TRIES} tries` : ''
  throw new Error(`Klaviyo ${label} failed (${lastStatus})${tries}: ${lastBody}`)
}

async function kGet<T>(apiKey: string, url: string): Promise<T> {
  return klaviyoRequest<T>(apiKey, url, { method: 'GET' }, 'get')
}

export async function fetchMetricIds(apiKey: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  let url: string | null = 'https://a.klaviyo.com/api/metrics/'
  for (let page = 0; url && page < 20; page++) {
    const body: { data: Array<{ id: string; attributes: { name: string } }>; links?: { next?: string | null } } = await kGet(apiKey, url)
    for (const m of body.data) if (!out.has(m.attributes.name)) out.set(m.attributes.name, m.id)
    url = body.links?.next ?? null
  }
  return out
}

/** Campaign message id -> its campaign, for both channels. */
export async function fetchCampaignMessages(apiKey: string): Promise<Map<string, MessageInfo>> {
  const out = new Map<string, MessageInfo>()
  for (const channel of ['email', 'sms'] as Channel[]) {
    let url: string | null =
      `https://a.klaviyo.com/api/campaigns/?filter=${encodeURIComponent(`equals(messages.channel,'${channel}')`)}`
    for (let page = 0; url && page < 50; page++) {
      const body: {
        data: Array<{ id: string; attributes: { name?: string }; relationships?: { 'campaign-messages'?: { data?: Array<{ id: string }> } } }>
        links?: { next?: string | null }
      } = await kGet(apiKey, url)
      for (const c of body.data) {
        for (const m of c.relationships?.['campaign-messages']?.data ?? []) {
          out.set(m.id, { campaignId: c.id, campaignName: c.attributes.name ?? null, channel })
        }
      }
      url = body.links?.next ?? null
    }
  }
  return out
}

/** Klaviyo metric aggregates (a read-only POST query), by message, per ET day. */
export async function fetchAggregate(
  apiKey: string,
  metricId: string,
  measurement: 'count' | 'sum_value' | 'unique',
  by: '$message' | '$attributed_message',
  from: EtDate,
  to: EtDate
): Promise<AggregateResult> {
  const { start, end } = etDayRangeUtc(from, to)
  const body = await klaviyoRequest<{
    data: { attributes: { dates: string[]; data: Array<{ dimensions: string[]; measurements: Record<string, number[]> }> } }
  }>(apiKey, 'https://a.klaviyo.com/api/metric-aggregates/', {
    method: 'POST',
    body: JSON.stringify({
      data: {
        type: 'metric-aggregate',
        attributes: {
          metric_id: metricId,
          measurements: [measurement],
          interval: 'day',
          by: [by],
          timezone: ET_TZ,
          filter: [`greater-or-equal(datetime,${start.toISOString()})`, `less-than(datetime,${end.toISOString()})`],
          page_size: 500,
        },
      },
    }),
  }, 'aggregate')
  return {
    dates: body.data.attributes.dates,
    groups: body.data.attributes.data
      .filter((d) => d.dimensions[0])
      .map((d) => ({ messageId: d.dimensions[0], values: d.measurements[measurement] ?? [] })),
  }
}

/**
 * Klaviyo's $message / $attributed_message dimension carries the CAMPAIGN id
 * for campaign sends (flow sends carry the flow message id, which we skip).
 * Checked on a live account 2026-12-15: 0 of 58 groups matched a campaign
 * message id, 33 matched a campaign id. So look a group up by either.
 */
export function withCampaignIds(messages: Map<string, MessageInfo>): Map<string, MessageInfo> {
  const out = new Map(messages)
  for (const info of messages.values()) if (!out.has(info.campaignId)) out.set(info.campaignId, info)
  return out
}

/** Everything for one account and date range, as daily rows (no writes). */
export async function fetchDailyRows(apiKey: string, from: EtDate, to: EtDate): Promise<DailyRow[]> {
  // One after the other so the pacing holds.
  const metricIds = await fetchMetricIds(apiKey)
  const messages = withCampaignIds(await fetchCampaignMessages(apiKey))
  const id = (name: string | null) => (name ? metricIds.get(name) : undefined)
  const rows: DailyRow[] = []
  // Klaviyo caps one aggregate query's range; chunk by 60 days.
  for (let chunkFrom = from; chunkFrom <= to; chunkFrom = addDays(chunkFrom, 60)) {
    const chunkTo = addDays(chunkFrom, 59) < to ? addDays(chunkFrom, 59) : to
    const parts: Parameters<typeof buildDailyRows>[1] = {}
    const placed = id(PLACED_ORDER)
    for (const channel of ['email', 'sms'] as Channel[]) {
      const m = METRICS[channel]
      const sub: Parameters<typeof buildDailyRows>[1] = {}
      const rec = id(m.recipients)
      const op = id(m.opens)
      const cl = id(m.clicks)
      if (rec) sub.recipients = await fetchAggregate(apiKey, rec, 'count', '$message', chunkFrom, chunkTo)
      if (op) sub.opens = await fetchAggregate(apiKey, op, 'unique', '$message', chunkFrom, chunkTo)
      if (cl) sub.clicks = await fetchAggregate(apiKey, cl, 'unique', '$message', chunkFrom, chunkTo)
      rows.push(...buildDailyRows(new Map([...messages].filter(([, v]) => v.channel === channel)), sub))
    }
    if (placed) {
      parts.orders = await fetchAggregate(apiKey, placed, 'count', '$attributed_message', chunkFrom, chunkTo)
      parts.revenue = await fetchAggregate(apiKey, placed, 'sum_value', '$attributed_message', chunkFrom, chunkTo)
      // Merge order rows into the engagement rows of the same message-day.
      for (const r of buildDailyRows(messages, parts)) {
        const hit = rows.find((x) => x.messageId === r.messageId && x.date === r.date)
        if (hit) {
          hit.orders += r.orders
          hit.revenue += r.revenue
        } else rows.push(r)
      }
    }
  }
  return rows
}
