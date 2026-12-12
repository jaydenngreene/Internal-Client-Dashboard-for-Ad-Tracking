import { EntityPerf, revenueOf, roasOf, cpaOf, salesOf } from './performance'
import type { BudgetVerdict } from './rules'
import type { ClientTarget } from './targets'

// The "why" on a budget raise (2026-12-12, Jayden): every number someone would
// check before adding money, not just ROAS. One line per metric; Slack and the
// dashboard both show the line breaks.

export interface RaiseEvidence {
  name: string
  long: EntityPerf // 14 days
  recent: EntityPerf // 7 days
  last3: EntityPerf | null
  /** This entity's ads: 7-day spend and ROAS, 3-day ROAS. */
  ads: { name: string; spend: number; roas7: number | null; roas3: number | null; spend3: number }[]
  /** Its ads with an open tired-creative flag. */
  tired: string[]
}

const x = (n: number | null) => (n === null ? 'n/a' : `${n.toFixed(2)}x`)
const usd = (n: number | null) => (n === null ? 'no sales' : `$${n.toFixed(2)}`)
const per = (a: number, b: number) => (b > 0 ? a / b : null)

export function raiseReason(e: RaiseEvidence, v: BudgetVerdict, target: ClientTarget, currentDaily: number | null): string {
  const pct = Math.round(v.step * 100)
  const r3 = e.last3 && e.last3.spend > 0 ? roasOf(e.last3) : null
  const lead =
    v.pace === 'slow'
      ? `It beat target over 14 and 7 days, but the last 3 days slowed to ${x(r3)}, so go up by ${pct}% only.`
      : v.pace === 'unknown'
        ? `It beat target over 14 and 7 days with steady cost per purchase. The last 3 days have too little spend to judge. Raise it ${pct}%.`
        : `It beat target over 14, 7 and 3 days with steady cost per purchase. Raise it ${pct}%.`
  const l3 = (f: (p: EntityPerf) => string) => (e.last3 && e.last3.spend > 0 ? ` · 3 days ${f(e.last3)}` : '')
  const row = (f: (p: EntityPerf) => string) => `14 days ${f(e.long)} · 7 days ${f(e.recent)}${l3(f)}`

  // The 7 days before the last 7: what's left of the 14.
  const before = { spend: e.long.spend - e.recent.spend, impressions: e.long.impressions - e.recent.impressions, clicks: e.long.clicks - e.recent.clicks }
  const ctr = per(e.recent.clicks * 100, e.recent.impressions), ctrWas = per(before.clicks * 100, before.impressions)
  const cpm = per(e.recent.spend * 1000, e.recent.impressions), cpmWas = per(before.spend * 1000, before.impressions)
  const aov = per(revenueOf(e.recent), salesOf(e.recent))

  const top = [...e.ads].sort((a, b) => b.spend - a.spend)[0]
  const total = e.ads.reduce((n, a) => n + a.spend, 0)
  const lines = [
    `${e.name}: ${lead}${currentDaily !== null ? ` Current budget $${currentDaily.toFixed(2)}/day.` : ''}`,
    `• ROAS: ${row((p) => x(roasOf(p)))} (target ${x(target.targetRoas)})`,
    `• Cost per purchase: ${row((p) => usd(cpaOf(p)))}${target.targetCpa !== null ? ` (target ${usd(target.targetCpa)})` : ''}`,
    `• Purchases: ${row((p) => salesOf(p).toFixed(1))}${aov !== null ? ` · average order $${aov.toFixed(0)}` : ''}`,
    `• Spend: ${row((p) => `$${p.spend.toFixed(0)}`)}`,
  ]
  if (ctr !== null && cpm !== null) {
    lines.push(
      `• CTR (all clicks, 7 days): ${ctr.toFixed(2)}%${ctrWas !== null ? `, was ${ctrWas.toFixed(2)}% the 7 days before` : ''} · ` +
        `CPM: $${cpm.toFixed(2)}${cpmWas !== null ? `, was $${cpmWas.toFixed(2)}` : ''}`
    )
  }
  lines.push(`• Fatigue: ${e.tired.length ? `flagged on ${e.tired.join(', ')}. Get new versions ready before adding more` : 'no ads flagged'}`)
  if (top && total > 0 && e.ads.length > 1) {
    lines.push(
      `• Most of the spend: ${top.name} (${Math.round((top.spend / total) * 100)}%), ${x(top.roas7)} over 7 days` +
        `${top.spend3 > 0 ? `, ${x(top.roas3)} over 3` : ''}`
    )
  }
  return lines.join('\n')
}
