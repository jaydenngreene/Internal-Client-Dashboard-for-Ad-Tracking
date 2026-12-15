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

async function kGet<T>(apiKey: string, url: string): Promise<T> {
  const res = await fetch(url, { headers: klaviyoHeaders(apiKey) })
  if (!res.ok) throw new Error(`Klaviyo GET failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
  return (await res.json()) as T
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
  const res = await fetch('https://a.klaviyo.com/api/metric-aggregates/', {
    method: 'POST',
    headers: klaviyoHeaders(apiKey),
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
  })
  if (!res.ok) throw new Error(`Klaviyo metric-aggregates failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
  const body = (await res.json()) as {
    data: { attributes: { dates: string[]; data: Array<{ dimensions: string[]; measurements: Record<string, number[]> }> } }
  }
  return {
    dates: body.data.attributes.dates,
    groups: body.data.attributes.data
      .filter((d) => d.dimensions[0])
      .map((d) => ({ messageId: d.dimensions[0], values: d.measurements[measurement] ?? [] })),
  }
}

/** Everything for one account and date range, as daily rows (no writes). */
export async function fetchDailyRows(apiKey: string, from: EtDate, to: EtDate): Promise<DailyRow[]> {
  const [metricIds, messages] = await Promise.all([fetchMetricIds(apiKey), fetchCampaignMessages(apiKey)])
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
