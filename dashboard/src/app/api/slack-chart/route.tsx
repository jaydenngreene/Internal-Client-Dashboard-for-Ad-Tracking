import { ImageResponse } from 'next/og'

// PNG charts for the Slack updates (2026-12-08). The API builds the chart
// spec (api/src/lib/slackCharts.ts) and puts it in the URL as
// ?d=<base64url JSON>; Slack fetches this once when the message is posted.
// next/og bundles its own font, so text renders anywhere. Public on purpose
// (Slack can't send auth), and it only draws the numbers it's given.

type Bars = { k: 'bars'; t: string; s?: string; l: string[]; series: { n: string; c: string; v: number[] }[] }
type HBars = { k: 'hbars'; t: string; s?: string; rows: { n: string; v: number; sub: string }[]; c: string; nc: string }
type Spec = Bars | HBars

const W = 1200
const H = 630
const INK = '#111827'
const MUTED = '#6B7280'
const GRID = '#E5E7EB'

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const color = (v: unknown, fallback: string) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : fallback)

function parse(d: string | null): Spec | null {
  if (!d || d.length > 3000) return null
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(Buffer.from(d, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (raw.k === 'bars' && Array.isArray(raw.l) && Array.isArray(raw.series)) {
    const l = raw.l.slice(0, 14).map((x) => str(x, 16))
    const series = raw.series.slice(0, 4).map((x) => {
      const o = (x ?? {}) as Record<string, unknown>
      const v = Array.isArray(o.v) ? o.v.slice(0, l.length).map(num) : []
      return { n: str(o.n, 20), c: color(o.c, '#1E3A8A'), v: l.map((_, i) => v[i] ?? 0) }
    })
    return l.length && series.length ? { k: 'bars', t: str(raw.t, 60), s: str(raw.s, 60), l, series } : null
  }
  if (raw.k === 'hbars' && Array.isArray(raw.rows)) {
    const rows = raw.rows.slice(0, 8).map((x) => {
      const o = (x ?? {}) as Record<string, unknown>
      return { n: str(o.n, 40), v: num(o.v), sub: str(o.sub, 60) }
    })
    return rows.length ? { k: 'hbars', t: str(raw.t, 60), s: str(raw.s, 60), rows, c: color(raw.c, '#059669'), nc: color(raw.nc, '#DC2626') } : null
  }
  return null
}

function compact(v: number): string {
  const a = Math.abs(v)
  const sign = v < 0 ? '-' : ''
  if (a >= 10000) return `${sign}$${Math.round(a / 1000)}k`
  if (a >= 1000) return `${sign}$${(a / 1000).toFixed(1)}k`
  return `${sign}$${Math.round(a)}`
}

/** Round-number axis from min to max (min <= 0 <= max). */
function niceAxis(min: number, max: number): { lo: number; hi: number; ticks: number[] } {
  const span = max - min || 1
  const raw = span / 4
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag
  const lo = Math.floor(min / step) * step
  const hi = Math.ceil(max / step) * step || step
  const ticks: number[] = []
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v))
  return { lo, hi, ticks }
}

function Header({ t, s, legend }: { t: string; s?: string; legend?: { n: string; c: string }[] }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 18 }}>
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        <div style={{ fontSize: 34, fontWeight: 700, color: INK }}>{t}</div>
        {s ? <div style={{ fontSize: 20, color: MUTED, marginTop: 4 }}>{s}</div> : null}
      </div>
      {legend && legend.length > 1 ? (
        <div style={{ display: 'flex', gap: 22, marginTop: 10 }}>
          {legend.map((x) => (
            <div key={x.n} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 20, color: INK }}>
              <div style={{ width: 18, height: 18, borderRadius: 4, background: x.c }} />
              {x.n}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function BarsChart({ spec }: { spec: Bars }) {
  const all = spec.series.flatMap((x) => x.v)
  const { lo, hi, ticks } = niceAxis(Math.min(0, ...all), Math.max(0, ...all))
  const plotH = 400
  const axisW = 90
  const plotW = W - 80 - axisW
  const y = (v: number) => plotH - ((v - lo) / (hi - lo)) * plotH
  const zeroY = y(0)
  const groupW = plotW / spec.l.length
  const barGap = 4
  const barW = Math.max(6, Math.min(60, (groupW * 0.78) / spec.series.length - barGap))
  const showValues = spec.l.length * spec.series.length <= 12

  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', background: '#FFFFFF', padding: '32px 40px' }}>
      <Header t={spec.t} s={spec.s} legend={spec.series.map((x) => ({ n: x.n, c: x.c }))} />
      <div style={{ display: 'flex', position: 'relative', width: axisW + plotW, height: plotH + 40 }}>
        {ticks.map((v) => (
          <div key={`g${v}`} style={{ display: 'flex', position: 'absolute', left: 0, top: y(v) - 12, width: axisW + plotW, alignItems: 'center' }}>
            <div style={{ display: 'flex', width: axisW - 12, justifyContent: 'flex-end', fontSize: 18, color: MUTED }}>{compact(v)}</div>
            <div style={{ display: 'flex', marginLeft: 12, width: plotW, height: v === 0 ? 2 : 1, background: v === 0 ? '#9CA3AF' : GRID }} />
          </div>
        ))}
        {spec.l.map((label, gi) => {
          const groupLeft = axisW + gi * groupW
          const barsW = spec.series.length * (barW + barGap) - barGap
          const start = groupLeft + (groupW - barsW) / 2
          return (
            <div key={`l${gi}`} style={{ display: 'flex' }}>
              {spec.series.map((x, si) => {
                const v = x.v[gi]
                const top = v >= 0 ? y(v) : zeroY
                const height = Math.max(v === 0 ? 0 : 2, Math.abs(y(v) - zeroY))
                const left = start + si * (barW + barGap)
                return (
                  <div key={`b${gi}-${si}`} style={{ display: 'flex' }}>
                    <div style={{ display: 'flex', position: 'absolute', left, top, width: barW, height, background: x.c, borderRadius: 3 }} />
                    {showValues ? (
                      <div
                        style={{
                          display: 'flex',
                          position: 'absolute',
                          left: left - 20,
                          width: barW + 40,
                          justifyContent: 'center',
                          top: v >= 0 ? top - 26 : top + height + 4,
                          fontSize: 17,
                          fontWeight: 700,
                          color: INK,
                        }}
                      >
                        {compact(v)}
                      </div>
                    ) : null}
                  </div>
                )
              })}
              <div
                style={{
                  display: 'flex',
                  position: 'absolute',
                  left: groupLeft,
                  width: groupW,
                  top: plotH + 10,
                  justifyContent: 'center',
                  fontSize: 19,
                  color: INK,
                }}
              >
                {label}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function HBarsChart({ spec }: { spec: HBars }) {
  const vals = spec.rows.map((r) => r.v)
  const min = Math.min(0, ...vals)
  const max = Math.max(0, ...vals)
  const nameW = 380
  const valueW = 120
  const barArea = W - 80 - nameW - valueW
  const span = max - min || 1
  const zeroX = ((0 - min) / span) * barArea
  const rowH = Math.min(70, 460 / spec.rows.length)

  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', background: '#FFFFFF', padding: '32px 40px' }}>
      <Header t={spec.t} s={spec.s} />
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {spec.rows.map((r, i) => {
          const w = Math.max(4, (Math.abs(r.v) / span) * barArea)
          const left = r.v >= 0 ? zeroX : zeroX - w
          return (
            <div key={`r${i}`} style={{ display: 'flex', alignItems: 'center', height: rowH, borderBottom: `1px solid ${GRID}` }}>
              <div style={{ display: 'flex', flexDirection: 'column', width: nameW, paddingRight: 16 }}>
                <div style={{ fontSize: 21, fontWeight: 700, color: INK }}>{r.n.length > 30 ? `${r.n.slice(0, 29)}…` : r.n}</div>
                <div style={{ fontSize: 16, color: MUTED, marginTop: 2 }}>{r.sub}</div>
              </div>
              <div style={{ display: 'flex', position: 'relative', width: barArea, height: rowH * 0.5 }}>
                <div style={{ display: 'flex', position: 'absolute', left, top: 0, width: w, height: '100%', background: r.v >= 0 ? spec.c : spec.nc, borderRadius: 4 }} />
              </div>
              <div style={{ display: 'flex', width: valueW, justifyContent: 'flex-end', fontSize: 22, fontWeight: 700, color: r.v >= 0 ? spec.c : spec.nc }}>
                {compact(r.v)}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export async function GET(request: Request) {
  const spec = parse(new URL(request.url).searchParams.get('d'))
  if (!spec) return new Response('Bad chart', { status: 400 })
  return new ImageResponse(spec.k === 'bars' ? <BarsChart spec={spec} /> : <HBarsChart spec={spec} />, {
    width: W,
    height: H,
    headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
  })
}
