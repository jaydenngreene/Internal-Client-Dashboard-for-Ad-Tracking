// Chart images for the Slack updates (2026-12-08).
//
// Slack incoming webhooks can't upload files, but an image block can point at
// any public PNG. The dashboard (Vercel) renders the PNG at
// /api/slack-chart?d=<base64url JSON> with next/og, which ships its own fonts,
// so nothing here depends on fonts being installed on Railway. The chart data
// travels in the URL: only numbers and short labels, never customer details.
// Slack fetches the image once when the message is posted and keeps its own
// copy.

export interface BarSeries {
  n: string // legend name
  c: string // hex color
  v: number[] // one value per label
}

export type ChartSpec =
  | { k: 'bars'; t: string; s?: string; l: string[]; series: BarSeries[] } // grouped vertical bars
  | { k: 'hbars'; t: string; s?: string; rows: { n: string; v: number; sub: string }[]; c: string; nc: string } // horizontal bars

export interface SlackImage {
  url: string
  alt: string
}

// Slack rejects image_url longer than 3000 characters.
const MAX_URL = 2900

export const COLORS = {
  revenue: '#1E3A8A',
  profit: '#059669',
  spend: '#F59E0B',
  loss: '#DC2626',
}

export function chartImage(spec: ChartSpec, alt: string): SlackImage | null {
  const base = (process.env.DASHBOARD_URL ?? '').trim().replace(/\/+$/, '')
  if (!/^https:\/\//.test(base)) return null // Slack needs a public https URL
  const round = (v: number) => Math.round(v)
  const clean: ChartSpec =
    spec.k === 'bars'
      ? { ...spec, series: spec.series.map((x) => ({ ...x, v: x.v.map(round) })) }
      : { ...spec, rows: spec.rows.map((r) => ({ ...r, n: r.n.slice(0, 40), v: round(r.v) })) }
  const d = Buffer.from(JSON.stringify(clean), 'utf8').toString('base64url')
  const url = `${base}/api/slack-chart?d=${d}`
  return url.length <= MAX_URL ? { url, alt } : null
}

/** "Nov 30" */
export function shortLabel(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))
}

/** "Mon 30" */
export function dayLabel(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`)
  return `${new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(d)} ${d.getUTCDate()}`
}

/** Splits mrkdwn text into section blocks (Slack caps a section at 3000 chars) and appends image blocks. */
export function slackBlocks(text: string, images: SlackImage[]): unknown[] {
  const sections: string[] = []
  let cur = ''
  for (const line of text.split('\n')) {
    if (cur && cur.length + line.length + 1 > 2900) {
      sections.push(cur)
      cur = line
    } else cur = cur ? `${cur}\n${line}` : line
  }
  if (cur.trim()) sections.push(cur)
  return [
    ...sections.map((t) => ({ type: 'section', text: { type: 'mrkdwn', text: t } })),
    ...images.map((i) => ({ type: 'image', image_url: i.url, alt_text: i.alt })),
  ]
}
