import { EntityPerf, revenueOf, roasOf, cpaOf, salesOf } from './performance'
import { RULES, type BudgetVerdict, type PairVerdict } from './rules'
import type { ClientTarget } from './targets'

// The "why" on every card: raise, cut, shift, pause and tired ad (2026-12-12, Jayden).
// Every number someone would check before touching a budget, each followed by
// what it means, so a new media buyer learns to read the data from the card.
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
/** Change from a to b as a fraction, or null. */
const change = (a: number | null, b: number | null) => (a && b !== null ? b / a - 1 : null)
const pctOf = (n: number) => `${Math.round(Math.abs(n) * 100)}%`

function roasRead(e: CardEvidence, target: number): string {
  const windows: [string, EntityPerf | null][] = [['14 days', e.long], ['7 days', e.recent], ['3 days', e.last3]]
  const seen = windows.filter((w): w is [string, EntityPerf] => !!w[1] && w[1].spend > 0)
  const under = seen.filter(([, p]) => (roasOf(p) ?? 0) < target).map(([l]) => l)
  if (!under.length) return 'Above target every time'
  if (under.length === seen.length) return 'Under target every time'
  return `Under target over ${under.join(' and ')}, above it otherwise`
}

/** One line per metric: the numbers, then what they mean. */
export function statLines(e: CardEvidence, target: ClientTarget): string[] {
  const has3 = !!e.last3 && e.last3.spend > 0
  const row = (f: (p: EntityPerf) => string) => `14 days ${f(e.long)} · 7 days ${f(e.recent)}${has3 ? ` · 3 days ${f(e.last3!)}` : ''}`
  // The 7 days before the last 7: what's left of the 14.
  const was = { spend: e.long.spend - e.recent.spend, impressions: e.long.impressions - e.recent.impressions, clicks: e.long.clicks - e.recent.clicks }
  const ctr = per(e.recent.clicks * 100, e.recent.impressions), ctrWas = per(was.clicks * 100, was.impressions)
  const cpm = per(e.recent.spend * 1000, e.recent.impressions), cpmWas = per(was.spend * 1000, was.impressions)
  const aov = per(revenueOf(e.recent), salesOf(e.recent))
  const cpaMove = change(cpaOf(e.long), cpaOf(e.recent))
  const move3 = has3 ? change(cpaOf(e.recent), cpaOf(e.last3!)) : null
  const spike = has3 && (cpaOf(e.last3!) === null || (move3 !== null && move3 >= 0.25))
  const ctrMove = change(ctrWas, ctr), cpmMove = change(cpmWas, cpm)

  const lines = [
    `• ROAS (sales per $1 of ads): ${row((p) => x(roasOf(p)))}. Target ${x(target.targetRoas)}. ${target.targetRoas === null ? '' : `${roasRead(e, target.targetRoas)}.`}`.trim(),
    `• Cost per purchase (lower is better): ${row((p) => usd(cpaOf(p)))}.${target.targetCpa !== null ? ` Target ${usd(target.targetCpa)}.` : ''}` +
      (cpaMove === null ? '' : Math.abs(cpaMove) < 0.05 ? ` Holding steady${spike ? ', but the last 3 days cost a lot more' : ''}.` : cpaMove < 0 ? ` Sales got ${pctOf(cpaMove)} cheaper over the last 7 days${spike ? ', but the last 3 days cost a lot more' : ''}.` : ` Sales got ${pctOf(cpaMove)} more expensive over the last 7 days.`),
    `• Purchases: ${row((p) => salesOf(p).toFixed(1))}.${aov !== null ? ` Average order $${aov.toFixed(0)}.` : ''} ` +
      (salesOf(e.long) >= 10 ? 'Enough sales to trust the 14 days.' : 'Few sales, so a couple of orders can swing these numbers.'),
    `• Spend: ${row((p) => `$${p.spend.toFixed(0)}`)}.`,
  ]
  if (ctr !== null) {
    lines.push(
      `• CTR (how many people click): ${ctr.toFixed(2)}%${ctrWas !== null ? `, was ${ctrWas.toFixed(2)}% the week before` : ''}.` +
        (ctrMove === null ? '' : ctrMove <= -0.1 ? ' Fewer people are clicking, an early sign of a tired ad.' : ctrMove >= 0.1 ? ' More people are clicking.' : ' About the same, so the ads still get attention.')
    )
  }
  if (cpm !== null) {
    lines.push(
      `• CPM (cost to be seen 1,000 times): $${cpm.toFixed(2)}${cpmWas !== null ? `, was $${cpmWas.toFixed(2)}` : ''}.` +
        (cpmMove === null ? '' : cpmMove >= 0.1 ? ' Meta is charging more to show these ads.' : cpmMove <= -0.1 ? ' Cheaper to show than last week.' : ' About the same.')
    )
  }
  if (e.isAd) lines.push(`• Fatigue: ${e.tired.length ? 'this ad is flagged as tired' : 'not flagged as tired'}.`)
  else lines.push(`• Fatigue: ${e.tired.length ? `flagged on ${e.tired.join(', ')}. Get new versions ready` : 'no ads flagged as tired'}.`)
  const top = [...e.ads].sort((a, b) => b.spend - a.spend)[0]
  const total = e.ads.reduce((n, a) => n + a.spend, 0)
  if (top && total > 0 && e.ads.length > 1) {
    const share = top.spend / total
    lines.push(
      `• Biggest ad: ${top.name} gets ${Math.round(share * 100)}% of the spend, ${x(top.roas7)} over 7 days${top.spend3 > 0 ? ` and ${x(top.roas3)} over 3` : ''}.` +
        (share >= 0.6 ? ' This ad mostly decides how the whole budget does.' : '')
    )
  }
  return lines
}

const now = (daily: number | null) => (daily !== null ? ` Current budget $${daily.toFixed(2)}/day.` : '')

export function raiseReason(e: CardEvidence, v: BudgetVerdict, target: ClientTarget, currentDaily: number | null): string {
  const pct = Math.round(v.step * 100)
  const r3 = e.last3 && e.last3.spend > 0 ? roasOf(e.last3) : null
  const lead = v.early
    ? `Early winner. The last 7 days are well above target, but 14 days hasn't caught up yet, so go up by ${pct}% only. Bigger raises come once the 14 days prove it.`
    : v.pace === 'slow'
      ? `It beat target over 14 and 7 days, but the last 3 days slowed to ${x(r3)}, so go up by ${pct}% only.`
      : v.pace === 'unknown'
        ? `It beat target over 14 and 7 days with steady cost per purchase. The last 3 days have too little spend to judge. Raise it ${pct}%.`
        : `It beat target over 14, 7 and 3 days with steady cost per purchase. Raise it ${pct}%.`
  return [`${e.name}: ${lead}${now(currentDaily)}`, ...statLines(e, target)].join('\n')
}

/** Why the 2.50 hold rule doesn't save it. */
const keepRead = (recentRoas: number, target: ClientTarget) =>
  target.breakEvenRoas !== null && recentRoas >= RULES.keepRoas
    ? `It's over ${RULES.keepRoas.toFixed(2)}x, but that's still under this client's break-even of ${x(target.breakEvenRoas)}.`
    : `It's also under the ${RULES.keepRoas.toFixed(2)}x we leave alone.`

export function pauseReason(e: CardEvidence, v: { recentRoas: number }, target: ClientTarget): string {
  const expected = target.targetCpa !== null && target.targetCpa > 0 ? e.long.spend / target.targetCpa : null
  const lead =
    `It's well under target over both 14 and 7 days, so this isn't just one bad week. ` +
    (expected !== null ? `It spent $${e.long.spend.toFixed(0)} in 14 days. At target that brings about ${expected.toFixed(0)} sales, and it brought ${salesOf(e.long).toFixed(1)}. ` : '') +
    keepRead(v.recentRoas, target)
  return [`${e.name}: ${lead}`, ...statLines(e, target)].join('\n')
}

type Trend = { recentShort: number | null; priorShort: number | null; recentLong: number | null; priorLong: number | null; triggered?: boolean }
const TREND: Record<string, { label: string; f: (n: number) => string; means: string }> = {
  roas: { label: 'ROAS', f: (n) => `${n.toFixed(2)}x`, means: 'the same ad money brings back less than it used to' },
  cpa: { label: 'Cost per purchase', f: (n) => `$${n.toFixed(2)}`, means: 'each sale costs more than it used to' },
  ctr: { label: 'CTR', f: (n) => `${n.toFixed(2)}%`, means: 'people have likely seen it enough and are scrolling past' },
}

/** Tired ad: what got worse (the comparison that flagged it), what to do, then every metric. */
export function fatigueReason(
  name: string, metric: string | null, trend: Trend | null | undefined, declinePct: number,
  keepAt: number | null, e: CardEvidence | null, target: ClientTarget | null
): string {
  const t = TREND[metric ?? 'ctr'] ?? TREND.ctr
  const moved = metric === 'cpa' ? 'up' : 'down'
  const has = trend && trend.recentShort !== null && trend.priorShort !== null
  const weeks = trend && trend.recentLong !== null && trend.priorLong !== null
  const lead =
    `${t.label} is ${moved} ${declinePct.toFixed(0)}%${has ? `: ${t.f(trend.recentShort!)} over the last 3 days, was ${t.f(trend.priorShort!)} the 7 days before` : ' vs before'}. ` +
    (weeks ? `The last 7 days (${t.f(trend.recentLong!)}) are worse than the 14 before (${t.f(trend.priorLong!)}) too, so it's a trend and not one bad day. ` : '') +
    `That means ${t.means}. ` +
    (keepAt !== null
      ? `It's still at ${keepAt.toFixed(2)}x ROAS over 7 days, so keep it on and make new versions of it.`
      : 'Make new versions with a fresh hook or image, and turn this one off if it keeps sliding.')
  return [`${name}: ${lead}`, ...(e && target ? statLines(e, target) : [])].join('\n')
}

export function cutReason(e: CardEvidence, v: BudgetVerdict, target: ClientTarget, currentDaily: number | null): string {
  const lead =
    `It's well under target over both 14 and 7 days, so this isn't just one bad week. Cut it ${Math.round(v.step * 100)}% to lose less while it's fixed. ` +
    keepRead(v.recentRoas, target)
  return [`${e.name}: ${lead}${now(currentDaily)}`, ...statLines(e, target)].join('\n')
}

/** Ad set A is slipping while ad set B climbs on less spend. */
export function pairReason(a: CardEvidence, b: CardEvidence, v: PairVerdict, target: ClientTarget): string {
  return [
    `${a.name} is slipping while ${b.name} is climbing on less spend. Consider cutting ${a.name} ${Math.round(v.fromStep * 100)}% and raising ${b.name} ${Math.round(v.toStep * 100)}%. Each side can be done on its own.`,
    '',
    `${a.name} (slipping)`,
    ...statLines(a, target),
    '',
    `${b.name} (climbing)`,
    ...statLines(b, target),
  ].join('\n')
}
