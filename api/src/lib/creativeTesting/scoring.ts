import { addDays, formatEtDate } from '../metrics/etDate'

// Pre-launch creative score (2026-12-23, Jayden). Scores a concept BEFORE it
// launches, from this client's own finished tests. Plain math, no AI. It only
// advises: nothing is ever blocked on it.
//
// How it works, in plain words:
// 1. Base rate: the share of this client's finished tests (winner or killed;
//    watch and unread are left out) that won.
// 2. Each feature of the concept (its angle, angle type, format, hook, and
//    each design element) gets its own win rate here, smoothed toward the
//    base rate as if it had PRIOR_TESTS extra tests at the base rate:
//    (wins + prior x base) / (tests + prior). A feature with few tests stays
//    close to average; one with many tests shows its real rate.
// 3. The concept's expected win rate is the average of its features' smoothed
//    rates (all its elements together count as one feature).
// 4. The score compares that with the base rate on the odds scale and squeezes
//    it to 0 to 100: 50 = average for this account, double the odds of
//    winning = about 74, half the odds = about 26.
//
// Kado's tests only: the media buyer's own test ads (own_test_ads) carry no
// angle, format or hook tags, so they are left out, base rate included, so
// the base and the features come from the same ads.

export const SCORING = {
  /** Smoothing: each feature acts as if it had this many extra tests at the account's win rate. */
  PRIOR_TESTS: 5,
  /** Fewer finished tests than this in the account: confidence is always low. */
  MIN_HISTORY: 15,
  /** High confidence needs at least this many finished tests in the account... */
  HIGH_HISTORY: 40,
  /** ...and this many of the main features (angle, angle type, format, hook) backed. */
  HIGH_BACKED: 3,
  /** Medium confidence: this many main features backed. */
  MEDIUM_BACKED: 2,
  /** A feature is "backed" with at least this many finished tests. */
  BACKED_TESTS: 5,
  /** A feature needs this many finished tests to be used as a reason. */
  REASON_MIN_TESTS: 3,
  /** Reasons returned (the recent kill flag counts as one). */
  MAX_REASONS: 3,
  /** How steeply the score moves with the odds ratio. 1.5: double the odds = about 74. */
  STEEPNESS: 1.5,
  /** Same angle killed within this many days: flagged. */
  RECENT_KILL_DAYS: 90,
  /** Rates are kept inside this band before the odds math, so 0% and 100% stay finite. */
  RATE_FLOOR: 0.01,
  RATE_CEIL: 0.99,
  /** Score bands for the "How good is the score?" check. */
  BANDS: [
    { label: '0 to 39', min: 0, max: 39 },
    { label: '40 to 59', min: 40, max: 59 },
    { label: '60 to 100', min: 60, max: 100 },
  ],
} as const

export type FeatureKind = 'angle' | 'angle_type' | 'format' | 'hook' | 'element'
export type Confidence = 'low' | 'medium' | 'high'

/** What the score looks at on a concept. */
export interface ConceptFeatures {
  angle_id: string | null
  angle: string | null
  angle_type: string | null
  format: string | null
  hook_type: string | null
  elements: string[]
}

/** One finished test (winner or killed) from this client. */
export interface FinishedTest extends ConceptFeatures {
  concept_id: string
  result: 'winner' | 'killed'
  /** ET day the result was set (or the launch day if that's missing). */
  finished_on: string | null
}

export interface FeatureStat {
  kind: FeatureKind
  key: string
  label: string
  wins: number
  tests: number
  /** wins / tests, or null with no tests. */
  rate: number | null
  smoothed: number
}

export interface Reason {
  kind: FeatureKind | 'history' | 'recent_kill' | 'none'
  text: string
  wins?: number
  tests?: number
}

export interface RecentKill {
  count: number
  last_on: string
}

export interface ScoreResult {
  score: number
  confidence: Confidence
  confidence_note: string | null
  expected_rate: number
  base_rate: number
  finished_tests: number
  reasons: Reason[]
  recent_kill: RecentKill | null
}

const KIND_WEIGHT: Record<FeatureKind, number> = { angle: 1, angle_type: 1, format: 1, hook: 1, element: 1 }
const MAIN_KINDS: FeatureKind[] = ['angle', 'angle_type', 'format', 'hook']

export const isFinished = (result: string | null | undefined): result is 'winner' | 'killed' => result === 'winner' || result === 'killed'

/** (wins + prior x base) / (tests + prior). */
export function smoothedRate(wins: number, tests: number, base: number, prior: number = SCORING.PRIOR_TESTS): number {
  if (tests + prior <= 0) return base
  return (wins + prior * base) / (tests + prior)
}

const clampRate = (r: number) => Math.min(SCORING.RATE_CEIL, Math.max(SCORING.RATE_FLOOR, r))
const logit = (r: number) => Math.log(clampRate(r) / (1 - clampRate(r)))

/** 0 to 100, 50 = the base rate. Odds ratio r^steepness, then r / (1 + r). */
export function scoreFromRates(expected: number, base: number, steepness: number = SCORING.STEEPNESS): number {
  const lift = logit(expected) - logit(base)
  return Math.round(100 / (1 + Math.exp(-steepness * lift)))
}

const words = (s: string) => s.replace(/_/g, ' ').trim()
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s)

/** "Pain angles", "Review ads", "Question hooks", "Ads with price", "This angle". */
export function featureLabel(kind: FeatureKind, value: string): string {
  if (kind === 'angle') return 'This angle'
  if (kind === 'angle_type') return `${cap(words(value))} angles`
  if (kind === 'format') return `${cap(words(value))} ads`
  if (kind === 'hook') return `${cap(words(value))} hooks`
  return `Ads with ${words(value)}`
}

/** Every feature a concept carries, as kind + key. */
export function conceptFeatureKeys(c: ConceptFeatures): { kind: FeatureKind; key: string; value: string }[] {
  const out: { kind: FeatureKind; key: string; value: string }[] = []
  const angleKey = c.angle_id ?? c.angle
  if (angleKey) out.push({ kind: 'angle', key: `angle:${angleKey}`, value: c.angle ?? angleKey })
  if (c.angle_type) out.push({ kind: 'angle_type', key: `angle_type:${c.angle_type}`, value: c.angle_type })
  if (c.format) out.push({ kind: 'format', key: `format:${c.format}`, value: c.format })
  if (c.hook_type) out.push({ kind: 'hook', key: `hook:${c.hook_type}`, value: c.hook_type })
  for (const e of new Set(c.elements ?? [])) out.push({ kind: 'element', key: `element:${e}`, value: e })
  return out
}

export interface History {
  finished: number
  wins: number
  base: number
  features: Map<string, FeatureStat>
}

/** Base rate and every feature's counts from the client's finished tests. */
export function buildHistory(tests: FinishedTest[]): History {
  const finished = tests.length
  const wins = tests.filter((t) => t.result === 'winner').length
  const base = finished ? wins / finished : 0
  const counts = new Map<string, { kind: FeatureKind; label: string; wins: number; tests: number }>()
  for (const t of tests) {
    for (const f of conceptFeatureKeys(t)) {
      const row = counts.get(f.key) ?? { kind: f.kind, label: f.kind === 'angle' ? f.value : featureLabel(f.kind, f.value), wins: 0, tests: 0 }
      row.tests++
      if (t.result === 'winner') row.wins++
      counts.set(f.key, row)
    }
  }
  const features = new Map<string, FeatureStat>()
  for (const [key, r] of counts) {
    features.set(key, { kind: r.kind, key, label: r.label, wins: r.wins, tests: r.tests, rate: r.tests ? r.wins / r.tests : null, smoothed: smoothedRate(r.wins, r.tests, base) })
  }
  return { finished, wins, base, features }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** "2 of 10", or "under 1 of 10" when the account has won something but less than 5%. */
export function perTen(base: number): string {
  const n = Math.round(base * 10)
  if (n === 0 && base > 0) return 'under 1 of 10'
  return `${n} of 10`
}

/** One reason line for a feature, e.g. "Pain angles won 4 of 9 tests here (account average 2 of 10)". */
export function reasonText(kind: FeatureKind, value: string, wins: number, tests: number, base: number): string {
  const label = featureLabel(kind, value)
  if (wins === 0) return `${label}: 0 winners in ${plural(tests, 'try', 'tries')}${kind === 'angle' ? '' : ' here'}`
  return `${label} won ${wins} of ${plural(tests, 'test', 'tests')} here (account average ${perTen(base)})`
}

export function recentKillText(k: RecentKill): string {
  return `This angle was killed ${k.count === 1 ? 'once' : `${k.count} times`} in the last ${SCORING.RECENT_KILL_DAYS} days (last on ${formatEtDate(k.last_on)})`
}

/** The same angle killed within RECENT_KILL_DAYS of today (ET). */
export function recentKill(c: ConceptFeatures, tests: FinishedTest[], today: string): RecentKill | null {
  const key = c.angle_id ?? c.angle
  if (!key) return null
  const since = addDays(today, -SCORING.RECENT_KILL_DAYS)
  const kills = tests.filter((t) => t.result === 'killed' && (t.angle_id ?? t.angle) === key && t.finished_on && t.finished_on >= since && t.finished_on <= today)
  if (!kills.length) return null
  const last = kills.map((t) => t.finished_on as string).sort().at(-1) as string
  return { count: kills.length, last_on: last }
}

/**
 * The score for one concept. `tests` must be the client's finished tests
 * (winner or killed), never including the concept itself.
 */
export function scoreConcept(c: ConceptFeatures, tests: FinishedTest[], today: string): ScoreResult {
  const h = buildHistory(tests)
  const feats = conceptFeatureKeys(c)

  // Expected rate: the average of the features' smoothed rates, elements together as one.
  const byKind = new Map<FeatureKind, number[]>()
  for (const f of feats) {
    const s = h.features.get(f.key)?.smoothed ?? h.base
    byKind.set(f.kind, [...(byKind.get(f.kind) ?? []), s])
  }
  let sum = 0
  let weight = 0
  for (const [kind, rates] of byKind) {
    sum += KIND_WEIGHT[kind] * (rates.reduce((a, b) => a + b, 0) / rates.length)
    weight += KIND_WEIGHT[kind]
  }
  const expected = weight ? sum / weight : h.base
  const score = h.finished ? scoreFromRates(expected, h.base) : 50

  // Confidence from how many finished tests back it up.
  const backed = feats.filter((f) => MAIN_KINDS.includes(f.kind) && (h.features.get(f.key)?.tests ?? 0) >= SCORING.BACKED_TESTS).length
  let confidence: Confidence = 'low'
  let note: string | null = null
  if (h.finished < SCORING.MIN_HISTORY) note = 'Not enough history yet'
  else if (h.finished >= SCORING.HIGH_HISTORY && backed >= SCORING.HIGH_BACKED) confidence = 'high'
  else if (backed >= SCORING.MEDIUM_BACKED) confidence = 'medium'
  else note = 'Few finished tests share its angle, format or hook'

  // Reasons: the recent kill first, then the features that move the score most.
  const reasons: Reason[] = []
  const kill = recentKill(c, tests, today)
  if (h.finished < SCORING.MIN_HISTORY) {
    reasons.push({ kind: 'history', text: `Not enough history yet (${plural(h.finished, 'finished test', 'finished tests')}, ${SCORING.MIN_HISTORY} needed)` })
  }
  if (kill) reasons.push({ kind: 'recent_kill', text: recentKillText(kill) })
  const ranked = feats
    .map((f) => ({ f, stat: h.features.get(f.key) }))
    .filter((x): x is { f: (typeof feats)[number]; stat: FeatureStat } => !!x.stat && x.stat.tests >= SCORING.REASON_MIN_TESTS)
    .map((x) => ({ ...x, impact: KIND_WEIGHT[x.f.kind] * Math.abs(logit(x.stat.smoothed) - logit(h.base)) * (x.f.kind === 'element' ? 1 / (byKind.get('element')?.length ?? 1) : 1) }))
    .sort((a, b) => b.impact - a.impact || b.stat.tests - a.stat.tests)
  for (const x of ranked) {
    if (reasons.length >= SCORING.MAX_REASONS) break
    reasons.push({ kind: x.f.kind, text: reasonText(x.f.kind, x.f.value, x.stat.wins, x.stat.tests, h.base), wins: x.stat.wins, tests: x.stat.tests })
  }
  if (!reasons.length) reasons.push({ kind: 'none', text: 'Nothing in this concept has enough finished tests yet, so it scores as average' })

  return {
    score,
    confidence,
    confidence_note: note,
    expected_rate: Math.round(expected * 1000) / 1000,
    base_rate: Math.round(h.base * 1000) / 1000,
    finished_tests: h.finished,
    reasons: reasons.slice(0, SCORING.MAX_REASONS),
    recent_kill: kill,
  }
}

/** Short form for Slack: "Pain angles won 4 of 9 here". */
export function shortReason(text: string): string {
  return text.replace(/ \([^)]*\)$/, '').replace(/ tests? here$/, ' here')
}

/** The line on each ad in the approval post: "Score 68 (medium): Pain angles won 4 of 9 here". */
export function slackScoreLine(s: { score: number | null; confidence: string | null; reasons: Reason[] | null } | null | undefined): string | null {
  if (!s || s.score === null || s.score === undefined) return null
  const top = s.reasons?.find((r) => r.kind !== 'history') ?? s.reasons?.[0]
  const why = top ? `: ${shortReason(top.text)}` : ''
  const kill = s.reasons?.some((r) => r.kind === 'recent_kill') && top?.kind !== 'recent_kill' ? ' (angle killed recently)' : ''
  return `Score ${s.score} (${s.confidence ?? 'low'})${why}${kill}`
}

/** Feature leaderboard for the dashboard: best smoothed rate first, within each kind. */
export function leaderboard(tests: FinishedTest[]): { base_rate: number; finished_tests: number; features: FeatureStat[] } {
  const h = buildHistory(tests)
  const order: FeatureKind[] = ['angle', 'angle_type', 'format', 'hook', 'element']
  const features = [...h.features.values()]
    .map((f) => ({ ...f, rate: f.rate === null ? null : Math.round(f.rate * 1000) / 1000, smoothed: Math.round(f.smoothed * 1000) / 1000 }))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.smoothed - a.smoothed || b.tests - a.tests)
  return { base_rate: Math.round(h.base * 1000) / 1000, finished_tests: h.finished, features }
}

export interface BandRow {
  label: string
  min: number
  max: number
  tests: number
  winners: number
  rate: number | null
}

/** "How good is the score?": of the concepts scored and then finished, the winner rate in each score band. */
export function scoreBands(rows: { score: number | null; result: string | null }[]): BandRow[] {
  return SCORING.BANDS.map((b) => {
    const inBand = rows.filter((r) => r.score !== null && isFinished(r.result) && r.score >= b.min && r.score <= b.max)
    const winners = inBand.filter((r) => r.result === 'winner').length
    return { label: b.label, min: b.min, max: b.max, tests: inBand.length, winners, rate: inBand.length ? Math.round((winners / inBand.length) * 1000) / 1000 : null }
  })
}
