import { readFileSync, readdirSync, statSync } from 'fs'
import { join, relative, sep } from 'path'
import { describe, expect, it } from 'vitest'

// Grep guards (2026-12-14): every Kado date is an ET day.
const ROOT = join(__dirname, '..', '..')

// Phase 2 owns these (they work through the performance.ts ET shims until
// they move to lib/metrics; see the Phase 2 handoff). routes/clients.ts only
// stores the column on create and lists it in Settings.
const ALLOW = [/^lib\/creativeTesting\//, /^routes\/creativeAgent\.ts$/, /^routes\/clients\.ts$/]

function sourceLines(): Array<{ file: string; line: number; text: string }> {
  const out: Array<{ file: string; line: number; text: string }> = []
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      if (statSync(p).isDirectory()) {
        if (f !== '__tests__' && f !== '__fixtures__') walk(p)
      } else if (p.endsWith('.ts')) {
        const file = relative(ROOT, p).split(sep).join('/')
        if (ALLOW.some((re) => re.test(file))) continue
        readFileSync(p, 'utf8').split('\n').forEach((text, i) => out.push({ file, line: i + 1, text }))
      }
    }
  }
  walk(ROOT)
  return out
}

describe('ET grep guards', () => {
  const lines = sourceLines()

  it('nothing reads clients.timezone', () => {
    const bad = lines.filter(
      ({ text }) =>
        !/^\s*(\/\/|\*)/.test(text) &&
        (/\b(c|clients)\.timezone\b/.test(text) || /SELECT[^`]*\btimezone\b(?! *=)/.test(text.replace(/'America\/New_York' AS timezone/g, '')) || /todayIn\([^)]*timezone/.test(text))
    )
    expect(bad.map((b) => `${b.file}:${b.line}`)).toEqual([])
  })

  it('no UTC "today" (new Date().toISOString().slice(0, 10))', () => {
    // lib/clientSetup.ts is left for fix/now (pre-launch hunk); see the PR notes.
    const bad = lines.filter(({ file, text }) => /new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(text) && file !== 'lib/clientSetup.ts')
    expect(bad.map((b) => `${b.file}:${b.line}`)).toEqual([])
  })
})

describe('revenue grep guard', () => {
  it('purchase revenue is summed through revenueSql (METRICS_REVENUE_BASIS)', () => {
    const lines = sourceLines()
    const bad = lines.filter(
      ({ file, text }) =>
        /SUM\((p\.)?revenue\)|AVG\((p\.)?revenue\)/.test(text) &&
        !file.startsWith('lib/metrics/') &&
        // Email/SMS stats (email_campaign_stats.revenue), not purchases.
        !/SUM\(orders\)|ORDER BY SUM\(revenue\)/.test(text) &&
        // The since-GCG agency card stays on gross.
        !(file === 'routes/reports.ts' && /COUNT\(p\.id\) AS orders/.test(text))
    )
    expect(bad.map((b) => `${b.file}:${b.line}`)).toEqual([])
  })
})

describe('whole purchases grep guard', () => {
  it('no fractional purchase or sale counts in Slack text', () => {
    const bad = sourceLines().filter(({ text }) => /toFixed\([1-9]\)\}\s*(sales?|purchases?|orders?)\b/.test(text))
    expect(bad.map((b) => `${b.file}:${b.line}`)).toEqual([])
  })
})

describe('health shows the revenue basis guard', () => {
  it('/health and /agents/health spread revenueBasisStatus()', () => {
    const lines = sourceLines()
    for (const file of ['index.ts', 'routes/agents.ts']) {
      expect(lines.some((l) => l.file === file && /dbTimezoneOk: tz\.ok, \.\.\.revenueBasisStatus\(\)/.test(l.text))).toBe(true)
    }
  })
  it('no COALESCE of net_sales with revenue anywhere', () => {
    const bad = sourceLines().filter(({ text }) => /COALESCE\([a-z.]*net_sales,\s*[a-z.]*revenue\)/.test(text))
    expect(bad.map((b) => `${b.file}:${b.line}`)).toEqual([])
  })
})
