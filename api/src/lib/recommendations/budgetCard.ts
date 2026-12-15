import { EntityPerf, revenueOf, roasOf, cpaOf, salesOf } from './performance'

import type { ClientTarget } from './targets'

// The "why" on every card: raise, cut, shift, pause and tired ad. One short
// line saying what Kado saw, then the numbers (2026-12-12, Jayden: the team
// knows media buying, so no definitions or explanations of what a metric means).
// Plain text with line breaks: Slack and the dashboard both show it as is.

export interface CardEvidence {
  name: string
  long: EntityPerf // 14 days
  recent: EntityPerf // 7 days
  last3: EntityPerf | null
  /** This entity's live ads: 7-day spend and ROAS, 3-day spend and ROAS. */
  ads: { name: string; spend: number; roas7: number | null; roas3: number | null; spend3: number }[]
  /** Its ads with an open tired-creative flag. */
  tired: string[]
  /** The card is about one ad, not an ad set or campaign. */
  isAd?: boolean
}

const x = (n: number | null) => (n === null ? 'n/a' : `${n.toFixed(2)}x`)
const usd = (n: number | null) => (n === null ? 'no sales' : `$${n.toFixed(2)}`)
const per = (a: number, b: number) => (b > 0 ? a / b : null)

/** The numbers in a few tight lines, always in the same order: 14 / 7 / 3 days. */
export function statLines(e: CardEvidence, target: ClientTarget): string[] {
  const has3 = !!e.last3 && e.last3.spend > 0
  const row = (f: (p: EntityPerf) => string) => [e.long, e.recent, ...(has3 ? [e.last3!] : [])].map(f).join(' / ')
  // The 7 days before the last 7: what's left of the 14.
  const was = { spend: e.long.spend - e.recent.spend, impressions: e.long.impressions - e.recent.impressions, clicks: e.long.clicks - e.recent.clicks }
  const ctr = per(e.recent.clicks * 100, e.recent.impressions), ctrWas = per(was.clicks * 100, was.impressions)
  const cpm = per(e.recent.spend * 1000, e.recent.impressions), cpmWas = per(was.spend * 1000, was.impressions)
  const aov = per(revenueOf(e.recent), salesOf(e.recent))
  const whole = (n: number | null) => (n === null ? 'no sales' : `$${n.toFixed(0)}`)

  const lines = [
    `• ROAS (14 / 7${has3 ? ' / 3' : ''} days): ${row((p) => x(roasOf(p)))}${target.targetRoas !== null ? ` · target ${x(target.targetRoas)}` : ''}`,
    `• Cost per purchase: ${row((p) => whole(cpaOf(p)))}${target.targetCpa !== null ? ` · target ${whole(target.targetCpa)}` : ''}`,
    `• Purchases: ${row((p) => salesOf(p).toFixed(0))} · Spend: ${row((p) => `$${p.spend.toFixed(0)}`)}${aov !== null ? ` · AOV $${aov.toFixed(0)}` : ''}`,
  ]
  const reach: string[] = []
  if (ctr !== null) reach.push(`CTR ${ctr.toFixed(2)}%${ctrWas !== null ? ` (was ${ctrWas.toFixed(2)}%)` : ''}`)
  if (cpm !== null) reach.push(`CPM ${usd(cpm)}${cpmWas !== null ? ` (was ${usd(cpmWas)})` : ''}`)
  // Fatigue is only worth a mention when there is some.
  if (e.tired.length) reach.push(e.isAd ? 'fatigue flagged' : `fatigue flagged on ${e.tired.join(', ')}`)
  if (reach.length) lines.push(`• ${reach.join(' · ')}`)
  const top = [...e.ads].sort((a, b) => b.spend - a.spend)[0]
  const total = e.ads.reduce((n, a) => n + a.spend, 0)
  if (top && total > 0 && e.ads.length > 1) {
    lines.push(`• Top ad: ${top.name}, ${Math.round((top.spend / total) * 100)}% of spend, ${x(top.roas7)} over 7 days${top.spend3 > 0 ? `, ${x(top.roas3)} over 3` : ''}`)
  }
  return lines
}

type Trend = { recentShort: number | null; priorShort: number | null; recentLong: number | null; priorLong: number | null; triggered?: boolean }
const TREND: Record<string, { label: string; f: (n: number) => string }> = {
  roas: { label: 'ROAS', f: (n) => `${n.toFixed(2)}x` },
  cpa: { label: 'Cost per purchase', f: (n) => `$${n.toFixed(2)}` },
  ctr: { label: 'CTR', f: (n) => `${n.toFixed(2)}%` },
}

/** Tired ad: what got worse (the comparison that flagged it), then every metric. */
export function fatigueReason(
  name: string, metric: string | null, trend: Trend | null | undefined, declinePct: number,
  keepAt: number | null, e: CardEvidence | null, target: ClientTarget | null
): string {
  const t = TREND[metric ?? 'ctr'] ?? TREND.ctr
  const moved = metric === 'cpa' ? 'up' : 'down'
  const has = trend && trend.recentShort !== null && trend.priorShort !== null
  const weeks = trend && trend.recentLong !== null && trend.priorLong !== null
  const lead =
    `${t.label} ${moved} ${declinePct.toFixed(0)}%` +
    (has ? `: 3 days ${t.f(trend.recentShort!)} vs ${t.f(trend.priorShort!)} the 7 before` : ' vs before') +
    (weeks ? `, 7 days ${t.f(trend.recentLong!)} vs ${t.f(trend.priorLong!)} the 14 before` : '') +
    `.${keepAt !== null ? ` Still ${keepAt.toFixed(2)}x over 7 days, so keep it on.` : ''}`
  return [`${name}: ${lead}`, ...(e && target ? statLines(e, target) : [])].join('\n')
}

