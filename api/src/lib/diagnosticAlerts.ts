import { db } from '../db'
import { ROAS_LABEL } from './metrics/roas'
import { addDays, normPlatform, todayIn } from './recommendations/performance'
import { BusinessType, CONVERSION_WORD, ConversionEvent, TestingProfile, testingProfile } from './creativeTesting/businessType'
import { getSlackConfig } from './slackUpdates'
import { postColored, SLACK_COLORS } from './slackPost'

// Diagnostic alerts + warm campaign monitor (2026-12-11, Jayden). Checked
// daily at 8am client time with the other team alerts (jobs/slackUpdates),
// posted to the client's internal team channel only, and each issue fires at
// most once per week (pace_alerts dedupe, keyed on the Monday of the week).
// Every issue says what it means and what to do.
//
// Rules are pure functions over fixture-friendly rows so each one is tested
// on its own; loadDiagnosticData does the SQL.

export const DIAG = {
  // Creative fatigue: 7-day frequency at or over this on an ad set or campaign...
  fatigueFrequency: 3,
  // ...AND link CTR over the last 3 days at least 20% under the 7 days before.
  fatigueCtrDrop: 0.2,
  fatigueMinRecentImpressions: 1000,
  fatigueMinPriorImpressions: 2000,
  // CPM up 30%+ this week vs last week.
  cpmJump: 0.3,
  cpmAccountMinSpend: 300, // per week, both weeks
  cpmAccountMinImpressions: 5000,
  cpmCampaignMinSpend: 150,
  cpmCampaignMinImpressions: 3000,
  // Learning Limited for this many days or more.
  learningLimitedDays: 3,
  // Hook rate: 3-second plays / impressions under this, on 3,000+ impressions.
  hookRateMin: 0.25,
  hookMinImpressions: 3000,
  // Warm monitor.
  warmMinTotalSpend: 300, // 7-day Meta spend before the warm share is judged
  warmFrequency: 5,
  warmFrequencyMinSpend: 50,
  warmVsColdMinSpend: 100, // each side
  warmVsColdMinColdConversions: 3,
} as const

/** Warm share of Meta spend that's normal, by business type. Info products tolerate more warm. */
export const WARM_SHARE: Record<BusinessType, { min: number; max: number }> = {
  ecommerce: { min: 0.05, max: 0.3 },
  info_product: { min: 0.05, max: 0.45 },
  call: { min: 0.05, max: 0.3 },
  lead_gen: { min: 0.05, max: 0.3 },
  saas: { min: 0.05, max: 0.35 },
  other: { min: 0.05, max: 0.3 },
}

export type DiagRule = 'fatigue' | 'cpm_jump' | 'learning_limited' | 'weak_hook' | 'warm_share' | 'warm_frequency' | 'warm_vs_cold' | 'warm_not_locked'

export interface DiagIssue {
  rule: DiagRule
  /** Stable per issue; with the week it's the once-a-week dedupe key. */
  key: string
  title: string
  /** What Kado saw, with the numbers. */
  detail: string
  means: string
  todo: string
}

/** One ad on one day (ad_costs). */
export interface DayRow {
  date: string
  platform: string
  campaign_id: string | null
  campaign_name: string | null
  adset_id: string | null
  adset_name: string | null
  ad_id: string | null
  ad_name: string | null
  creative_type: string | null
  spend: number
  impressions: number
  link_clicks: number | null
  video_3s_views: number | null
  purchases: number
  purchase_value: number
  leads: number
  schedules: number
}

/** meta_delivery_status, fresh (checked in the last 2 days). */
export interface StatusRow {
  level: 'campaign' | 'adset'
  entity_id: string
  name: string | null
  campaign_id: string | null
  campaign_name: string | null
  effective_status: string | null
  learning_status: string | null
  /** Whole days since Kado first saw it Learning Limited (null = not limited). */
  limited_days: number | null
  uses_custom_audience: boolean | null
  frequency_7d: number | null
  impressions_7d: number | null
}

// ---------- helpers ----------

const money = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`
const pct = (v: number, digits = 0) => `${(v * 100).toFixed(digits)}%`
const isMeta = (r: { platform: string }) => normPlatform(r.platform) === 'facebook'
const inRange = (d: string, from: string, to: string) => d >= from && d <= to
const label = (name: string | null | undefined, id: string | null | undefined) => `"${name || id || 'unnamed'}"`
const platformName = (p: string) => {
  const n = normPlatform(p)
  return n === 'facebook' ? 'Meta' : n === 'google' ? 'Google' : n === 'tiktok' ? 'TikTok' : n.charAt(0).toUpperCase() + n.slice(1)
}

/** Kado's creative test campaigns (TEST_COLD_..., TEST_RT_...). */
export const isKadoTestCampaign = (name: string | null | undefined) => /^test_/i.test((name ?? '').trim())

/**
 * Warm / retargeting campaign by name: RETARGET anywhere, or RT / WARM as
 * their own word (RT_ATC, WARM_CONTENT_x, "Retargeting - 30d"). "RT" inside a
 * word (SPORT, START) doesn't count.
 */
export function isWarmName(name: string | null | undefined): boolean {
  const n = (name ?? '').toLowerCase()
  return /retarget/.test(n) || /(^|[^a-z0-9])(rt|warm)(?=[^a-z0-9]|$)/.test(n)
}

function conversionsOf(r: DayRow, ev: ConversionEvent): number {
  return ev === 'purchase' ? r.purchases : ev === 'lead' ? r.leads : r.schedules
}

interface Sum {
  spend: number
  impressions: number
  linkImpressions: number
  linkClicks: number
  videoImpressions: number
  views3s: number
  conversions: number
  value: number
}
const emptySum = (): Sum => ({ spend: 0, impressions: 0, linkImpressions: 0, linkClicks: 0, videoImpressions: 0, views3s: 0, conversions: 0, value: 0 })
function addRow(s: Sum, r: DayRow, ev: ConversionEvent): Sum {
  s.spend += r.spend
  s.impressions += r.impressions
  if (r.link_clicks !== null) {
    s.linkImpressions += r.impressions
    s.linkClicks += r.link_clicks
  }
  if (r.video_3s_views !== null) {
    s.videoImpressions += r.impressions
    s.views3s += r.video_3s_views
  }
  s.conversions += conversionsOf(r, ev)
  s.value += r.purchase_value
  return s
}
function sumBy(rows: DayRow[], key: (r: DayRow) => string | null, ev: ConversionEvent): Map<string, Sum> {
  const m = new Map<string, Sum>()
  for (const r of rows) {
    const k = key(r)
    if (k === null) continue
    m.set(k, addRow(m.get(k) ?? emptySum(), r, ev))
  }
  return m
}
const cpm = (s: Sum) => (s.impressions > 0 ? (s.spend / s.impressions) * 1000 : null)
const linkCtr = (s: Sum) => (s.linkImpressions > 0 ? s.linkClicks / s.linkImpressions : null)

/** Last 7 / prior 7 / last 3 / the 7 before that, all ending yesterday. */
export function windows(today: string) {
  const y = addDays(today, -1)
  return {
    last7: { from: addDays(y, -6), to: y },
    prior7: { from: addDays(y, -13), to: addDays(y, -7) },
    last3: { from: addDays(y, -2), to: y },
    before3: { from: addDays(y, -9), to: addDays(y, -3) },
  }
}

// ---------- rules ----------

/** Frequency 3+ over 7 days on an ad set or campaign AND link CTR falling. */
export function fatigueIssues(rows: DayRow[], status: StatusRow[], today: string, profile: TestingProfile): DiagIssue[] {
  const w = windows(today)
  const meta = rows.filter(isMeta)
  const ev = profile.conversion
  const recent = (lvl: 'adset' | 'campaign') =>
    sumBy(meta.filter((r) => inRange(r.date, w.last3.from, w.last3.to)), (r) => (lvl === 'adset' ? r.adset_id : r.campaign_id), ev)
  const before = (lvl: 'adset' | 'campaign') =>
    sumBy(meta.filter((r) => inRange(r.date, w.before3.from, w.before3.to)), (r) => (lvl === 'adset' ? r.adset_id : r.campaign_id), ev)
  const out: DiagIssue[] = []
  const flaggedCampaigns = new Set<string>()
  for (const lvl of ['adset', 'campaign'] as const) {
    const rec = recent(lvl)
    const pri = before(lvl)
    for (const s of status.filter((x) => x.level === lvl)) {
      if (s.frequency_7d === null || s.frequency_7d < DIAG.fatigueFrequency) continue
      if (lvl === 'campaign' && flaggedCampaigns.has(s.entity_id)) continue // its ad set already says it
      const r = rec.get(s.entity_id)
      const p = pri.get(s.entity_id)
      if (!r || !p || r.linkImpressions < DIAG.fatigueMinRecentImpressions || p.linkImpressions < DIAG.fatigueMinPriorImpressions) continue
      const rc = linkCtr(r)
      const pc = linkCtr(p)
      if (rc === null || pc === null || pc <= 0 || rc > pc * (1 - DIAG.fatigueCtrDrop)) continue
      if (lvl === 'adset' && s.campaign_id) flaggedCampaigns.add(s.campaign_id)
      const what = lvl === 'adset' ? 'Ad set' : 'Campaign'
      out.push({
        rule: 'fatigue',
        key: `${lvl}:${s.entity_id}`,
        title: `Creative fatigue: ${what.toLowerCase()} ${label(s.name, s.entity_id)}`,
        detail:
          `${what} ${label(s.name, s.entity_id)}${lvl === 'adset' && s.campaign_name ? ` in ${label(s.campaign_name, s.campaign_id)}` : ''}: ` +
          `people saw these ads ${s.frequency_7d.toFixed(1)} times each in the last 7 days, and link CTR fell from ${pct(pc, 2)} to ${pct(rc, 2)} ` +
          `(last 3 days vs the 7 days before, down ${pct(1 - rc / pc)}).`,
        means: 'The same people keep seeing the same ads and are clicking less. Costs usually climb next.',
        todo: `Refresh the creative: add new ads (new angles or hooks) to this ${what.toLowerCase()}, or widen the audience. Don't just raise the budget.`,
      })
    }
  }
  return out
}

/** CPM up 30%+ week over week, per platform account and per campaign. */
export function cpmJumpIssues(rows: DayRow[], today: string): DiagIssue[] {
  const w = windows(today)
  const ev: ConversionEvent = 'purchase'
  const last = rows.filter((r) => inRange(r.date, w.last7.from, w.last7.to))
  const prior = rows.filter((r) => inRange(r.date, w.prior7.from, w.prior7.to))
  const out: DiagIssue[] = []
  const jumped = (a: Sum | undefined, b: Sum | undefined, minSpend: number, minImpr: number) => {
    if (!a || !b || a.spend < minSpend || b.spend < minSpend || a.impressions < minImpr || b.impressions < minImpr) return null
    const now = cpm(a)
    const was = cpm(b)
    if (now === null || was === null || was <= 0 || now < was * (1 + DIAG.cpmJump)) return null
    return { now, was }
  }
  const means = 'You are paying more for every 1,000 people reached. Usually more competition in the auction (holidays, sales season), a narrower audience, or ads Meta rates as lower quality.'
  const todo =
    'Check whether cost per result rose with it. If it did, look at the audience size and frequency, test fresh creative, and check whether a seasonal spike is to blame before cutting budget.'
  const accLast = sumBy(last, (r) => normPlatform(r.platform), ev)
  const accPrior = sumBy(prior, (r) => normPlatform(r.platform), ev)
  const flagged = new Set<string>()
  for (const [p, a] of accLast) {
    const j = jumped(a, accPrior.get(p), DIAG.cpmAccountMinSpend, DIAG.cpmAccountMinImpressions)
    if (!j) continue
    flagged.add(p)
    out.push({
      rule: 'cpm_jump',
      key: `account:${p}`,
      title: `CPM up ${pct(j.now / j.was - 1)} on ${platformName(p)}`,
      detail: `${platformName(p)} account CPM went from ${money(j.was)} to ${money(j.now)} this week (last 7 days vs the 7 before, ${money(a.spend)} spend).`,
      means,
      todo,
    })
  }
  const campKey = (r: DayRow) => (r.campaign_id || r.campaign_name ? `${normPlatform(r.platform)}::${r.campaign_id || r.campaign_name}` : null)
  const cLast = sumBy(last, campKey, ev)
  const cPrior = sumBy(prior, campKey, ev)
  const names = new Map(last.map((r) => [campKey(r), r.campaign_name]))
  for (const [k, a] of cLast) {
    const p = k.split('::')[0]
    if (flagged.has(p)) continue // the account alert already covers it
    const j = jumped(a, cPrior.get(k), DIAG.cpmCampaignMinSpend, DIAG.cpmCampaignMinImpressions)
    if (!j) continue
    out.push({
      rule: 'cpm_jump',
      key: `campaign:${k}`,
      title: `CPM up ${pct(j.now / j.was - 1)} on campaign ${label(names.get(k), k.split('::')[1])}`,
      detail: `${platformName(p)} campaign ${label(names.get(k), k.split('::')[1])}: CPM went from ${money(j.was)} to ${money(j.now)} this week (last 7 days vs the 7 before, ${money(a.spend)} spend).`,
      means,
      todo,
    })
  }
  return out
}

/** Active Meta ad sets Learning Limited for 3+ days. */
export function learningLimitedIssues(status: StatusRow[], profile: TestingProfile): DiagIssue[] {
  const [, plural] = CONVERSION_WORD[profile.conversion]
  return status
    .filter((s) => s.level === 'adset' && s.effective_status === 'ACTIVE' && s.limited_days !== null && s.limited_days >= DIAG.learningLimitedDays)
    .filter((s) => !isKadoTestCampaign(s.campaign_name)) // Kado's own tests are small on purpose
    .map((s) => ({
      rule: 'learning_limited' as const,
      key: `adset:${s.entity_id}`,
      title: `Learning Limited: ad set ${label(s.name, s.entity_id)}`,
      detail: `Ad set ${label(s.name, s.entity_id)}${s.campaign_name ? ` in ${label(s.campaign_name, s.campaign_id)}` : ''} has been Learning Limited on Meta for ${s.limited_days} days.`,
      means: `Meta can't get enough ${plural} from this ad set (about 50 a week) to finish learning, so delivery stays unstable and usually costs more.`,
      todo: `Combine it with a similar ad set, raise its budget, or widen the audience so it gets more ${plural}: the morning brief has a card for it under Decide with buttons for each.`,
    }))
}

/** Video ads outside Kado's TEST_ campaigns with 3-second plays under 25% of impressions. */
export function hookRateIssues(rows: DayRow[], today: string): DiagIssue[] {
  const w = windows(today)
  const vids = rows.filter(
    (r) => isMeta(r) && r.creative_type === 'video' && r.ad_id && !isKadoTestCampaign(r.campaign_name) && inRange(r.date, w.last7.from, w.last7.to)
  )
  const sums = sumBy(vids, (r) => r.ad_id, 'purchase')
  const meta = new Map(vids.map((r) => [r.ad_id, r]))
  const out: DiagIssue[] = []
  for (const [adId, s] of sums) {
    if (s.videoImpressions < DIAG.hookMinImpressions) continue
    const rate = s.views3s / s.videoImpressions
    if (rate >= DIAG.hookRateMin) continue
    const r = meta.get(adId)!
    out.push({
      rule: 'weak_hook',
      key: `ad:${adId}`,
      title: `Weak hook: ${label(r.ad_name, adId)}`,
      detail: `Video ad ${label(r.ad_name, adId)}${r.campaign_name ? ` in ${label(r.campaign_name, r.campaign_id)}` : ''}: only ${pct(rate)} of people watched 3 seconds or more (${s.views3s.toLocaleString('en-US')} of ${s.videoImpressions.toLocaleString('en-US')} impressions, last 7 days). A healthy hook is 25% or more.`,
      means: 'Most people scroll past before the video gets going, so the rest of the ad never gets seen.',
      todo: 'Recut the first 3 seconds: open on the most striking moment, a bold line on screen, or movement in the first frame. Keep the body and test new openings against it.',
    })
  }
  return out
}

/** Warm monitor: spend share, warm frequency, warm vs cold efficiency. Meta only. */
export function warmIssues(rows: DayRow[], status: StatusRow[], today: string, profile: TestingProfile): DiagIssue[] {
  const w = windows(today)
  const meta = rows.filter((r) => isMeta(r) && inRange(r.date, w.last7.from, w.last7.to))
  // Warm is judged per ad set (2026-12-14): one that Meta has to keep inside
  // warm custom audiences (Advantage+ audience off). With Advantage+ audience
  // on, its audiences are only suggestions, so it counts as cold whatever it's
  // called. Ad sets Kado has no targeting for (paused, older spend) go by
  // their name or the campaign's.
  const known = new Map(
    status.filter((s) => s.level === 'adset' && s.uses_custom_audience !== null).map((s) => [s.entity_id, s.uses_custom_audience as boolean])
  )
  const adsetWarm = (adsetId: string | null, adsetName: string | null, campaignName: string | null) =>
    adsetId && known.has(adsetId) ? known.get(adsetId)! : isWarmName(adsetName) || isWarmName(campaignName)
  const ev = profile.conversion
  const [one, plural] = CONVERSION_WORD[ev]
  const warm = emptySum()
  const cold = emptySum()
  for (const r of meta) addRow(adsetWarm(r.adset_id, r.adset_name, r.campaign_name) ? warm : cold, r, ev)
  const total = warm.spend + cold.spend
  const activeAdsets = status.filter((s) => s.level === 'adset' && s.effective_status === 'ACTIVE')
  const activeWarm = activeAdsets.some((s) => adsetWarm(s.entity_id, s.name, s.campaign_name))
  // A campaign is warm when all its active ad sets are, or by name when Kado knows none.
  const isWarmCampaign = (campaignId: string, name: string | null) => {
    const sets = activeAdsets.filter((s) => s.campaign_id === campaignId)
    return sets.length ? sets.every((s) => adsetWarm(s.entity_id, s.name, s.campaign_name)) : isWarmName(name)
  }
  if (warm.spend <= 0 && !activeWarm) return [] // no warm campaigns: nothing to monitor
  const out: DiagIssue[] = []

  // 1. Share of spend.
  const band = WARM_SHARE[profile.type]
  if (total >= DIAG.warmMinTotalSpend) {
    const share = warm.spend / total
    if (share > band.max || share < band.min) {
      const high = share > band.max
      out.push({
        rule: 'warm_share',
        key: high ? 'high' : 'low',
        title: `Warm spend ${high ? 'too high' : 'too low'}: ${pct(share)} of Meta spend`,
        detail: `Warm (retargeting) campaigns got ${money(warm.spend)} of ${money(total)} Meta spend in the last 7 days (${pct(share)}). For a ${profile.label.toLowerCase()} account Kado expects ${pct(band.min)} to ${pct(band.max)}.`,
        means: high
          ? 'Too much budget is going to people who already know the brand. The warm pool only refills from cold traffic, so it shrinks and gets expensive.'
          : 'Warm audiences are barely being reached, so people who visited or engaged are not being followed up.',
        todo: high
          ? 'Move budget from warm to cold prospecting until warm is back in range.'
          : 'Give the warm campaigns a little more budget, or check that the warm audiences are big enough to spend.',
      })
    }
  }

  // 2. Warm frequency (per warm campaign).
  const spendByCampaign = sumBy(meta, (r) => r.campaign_id, ev)
  for (const s of status) {
    if (s.level !== 'campaign' || !isWarmCampaign(s.entity_id, s.name)) continue
    if (s.frequency_7d === null || s.frequency_7d < DIAG.warmFrequency) continue
    if ((spendByCampaign.get(s.entity_id)?.spend ?? 0) < DIAG.warmFrequencyMinSpend) continue
    out.push({
      rule: 'warm_frequency',
      key: `campaign:${s.entity_id}`,
      title: `Warm audience burning out: ${label(s.name, s.entity_id)}`,
      detail: `Warm campaign ${label(s.name, s.entity_id)}: people saw these ads ${s.frequency_7d.toFixed(1)} times each in the last 7 days.`,
      means: 'The warm audience is too small for this budget. The same people see the ads over and over, which gets annoying and expensive.',
      todo: 'Lower the warm budget, widen the audience (longer lookback, more sources like video viewers or engagers), or rotate in fresh creative.',
    })
  }

  // 3. Warm should beat cold.
  if (warm.spend >= DIAG.warmVsColdMinSpend && cold.spend >= DIAG.warmVsColdMinSpend && cold.conversions >= DIAG.warmVsColdMinColdConversions) {
    if (ev === 'purchase') {
      const wr = warm.value / warm.spend
      const cr = cold.value / cold.spend
      if (wr <= cr) {
        out.push({
          rule: 'warm_vs_cold',
          key: 'roas',
          title: 'Warm is not beating cold',
          detail: `Last 7 days: warm ${ROAS_LABEL.meta} ${wr.toFixed(2)}x vs cold ${cr.toFixed(2)}x (Meta-reported, ${money(warm.spend)} warm and ${money(cold.spend)} cold spend).`,
          means: 'People who already know the brand should buy more cheaply than strangers. When they don\'t, the warm offer or creative isn\'t giving them a reason to come back, or the audience is overlapping with cold.',
          todo: 'Give warm a different job than cold: an offer, reviews, answers to objections. Exclude recent buyers, and check warm frequency.',
        })
      }
    } else {
      const coldCpa = cold.spend / cold.conversions
      const warmCpa = warm.conversions > 0 ? warm.spend / warm.conversions : Infinity
      if (warmCpa >= coldCpa && warm.spend >= coldCpa) {
        out.push({
          rule: 'warm_vs_cold',
          key: 'cpa',
          title: 'Warm is not beating cold',
          detail:
            `Last 7 days on Meta: warm cost per ${one} ${Number.isFinite(warmCpa) ? money(warmCpa) : `n/a (no ${plural} from ${money(warm.spend)})`} ` +
            `vs cold ${money(coldCpa)} (Meta-reported, ${money(warm.spend)} warm and ${money(cold.spend)} cold spend).`,
          means: `People who already know the brand should turn into ${plural} more cheaply than strangers. When they don't, the warm message isn't giving them a reason to act, or the audience is overlapping with cold.`,
          todo: `Give warm a different job than cold: proof, answers to objections, a clear next step. Exclude people who already became ${plural}, and check warm frequency.`,
        })
      }
    }
  }
  return out
}

/**
 * Weekly heads-up (2026-12-14, Jayden): active ad sets named as retargeting
 * (or in a retargeting campaign) that Meta isn't keeping inside warm custom
 * audiences: Advantage+ audience or "Advantage custom audience" is on, or
 * there are no warm custom audiences. Kado counts these as cold.
 */
export function warmNotLockedIssues(status: StatusRow[]): DiagIssue[] {
  const sets = status.filter(
    (s) =>
      s.level === 'adset' &&
      s.effective_status === 'ACTIVE' &&
      s.uses_custom_audience === false &&
      !isKadoTestCampaign(s.campaign_name) &&
      (isWarmName(s.name) || isWarmName(s.campaign_name))
  )
  if (sets.length === 0) return []
  const names = sets.map((s) => label(s.name, s.entity_id)).join(', ')
  const one = sets.length === 1
  return [
    {
      rule: 'warm_not_locked',
      key: 'adsets',
      title: `${one ? 'Retargeting ad set' : 'Retargeting ad sets'} ${names} ${one ? "isn't" : "aren't"} fully warm`,
      detail: `${names} ${one ? 'is' : 'are'} named for retargeting, but Meta can show ${one ? 'it' : 'them'} to people outside the warm audiences (Advantage+ audience or Advantage custom audience is on), so Kado counts ${one ? 'it' : 'them'} as cold.`,
      means: 'With Advantage+ audience on, custom audiences are only suggestions and Meta expands past them.',
      todo:
        'To lock it to warm: in the ad set\'s Audience, click "Switch to original audience options", keep only the warm custom audiences, and leave "Advantage custom audience" unchecked (this restarts learning). Fine to ignore if you want Meta to expand.',
    },
  ]
}

export function evaluateDiagnostics(rows: DayRow[], status: StatusRow[], today: string, profile: TestingProfile): DiagIssue[] {
  return [
    ...fatigueIssues(rows, status, today, profile),
    ...cpmJumpIssues(rows, today),
    ...learningLimitedIssues(status, profile),
    ...hookRateIssues(rows, today),
    ...warmIssues(rows, status, today, profile),
    ...warmNotLockedIssues(status),
  ]
}

// ---------- message ----------

export function formatIssues(clientName: string, issues: DiagIssue[]): { title: string; body: string } {
  const title = `*${clientName}: ad account checks* (${issues.length} new this week)  _(team only)_`
  const body = issues
    .map((i) => `*${i.title}*\n${i.detail}\n_Do:_ ${i.todo}`)
    .join('\n\n')
  return { title, body }
}

// ---------- data + delivery ----------

export interface DiagClient {
  id: string
  name: string
}

export async function loadDiagnosticData(clientId: string, today: string): Promise<{ rows: DayRow[]; status: StatusRow[]; profile: TestingProfile; enabled: boolean }> {
  const { rows: c } = await db.query<{ niche: string | null; conversion_event: ConversionEvent | null; diagnostic_alerts: boolean | null }>(
    `SELECT c.niche, s.conversion_event, c.diagnostic_alerts
     FROM clients c LEFT JOIN creative_settings s ON s.client_id = c.id WHERE c.id = $1`,
    [clientId]
  )
  const profile = testingProfile(c[0]?.niche, c[0]?.conversion_event)
  const enabled = c[0]?.diagnostic_alerts !== false
  if (!enabled) return { rows: [], status: [], profile, enabled }
  const w = windows(today)
  const { rows: raw } = await db.query<Record<string, string | null>>(
    `SELECT date::text AS date, platform, campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name, creative_type,
            spend, impressions, link_clicks, video_3s_views,
            COALESCE(platform_purchases, 0) AS purchases, COALESCE(platform_purchase_value, 0) AS purchase_value,
            COALESCE(platform_leads, 0) AS leads, COALESCE(platform_schedules, 0) AS schedules
     FROM ad_costs WHERE client_id = $1 AND date BETWEEN $2 AND $3`,
    [clientId, w.prior7.from, w.last7.to]
  )
  const n = (v: string | null) => (v === null ? 0 : Number(v))
  const rows: DayRow[] = raw.map((r) => ({
    date: r.date!,
    platform: r.platform!,
    campaign_id: r.campaign_id,
    campaign_name: r.campaign_name,
    adset_id: r.adset_id,
    adset_name: r.adset_name,
    ad_id: r.ad_id,
    ad_name: r.ad_name,
    creative_type: r.creative_type,
    spend: n(r.spend),
    impressions: n(r.impressions),
    link_clicks: r.link_clicks === null ? null : Number(r.link_clicks),
    video_3s_views: r.video_3s_views === null ? null : Number(r.video_3s_views),
    purchases: n(r.purchases),
    purchase_value: n(r.purchase_value),
    leads: n(r.leads),
    schedules: n(r.schedules),
  }))
  const { rows: st } = await db.query<Record<string, string | boolean | null>>(
    `SELECT level, entity_id, name, campaign_id, campaign_name, effective_status, learning_status,
            (CURRENT_DATE - learning_limited_since) AS limited_days, uses_custom_audience, frequency_7d, impressions_7d
     FROM meta_delivery_status WHERE client_id = $1 AND checked_at > NOW() - INTERVAL '2 days'`,
    [clientId]
  )
  const status: StatusRow[] = st.map((s) => ({
    level: s.level as 'campaign' | 'adset',
    entity_id: String(s.entity_id),
    name: (s.name as string | null) ?? null,
    campaign_id: (s.campaign_id as string | null) ?? null,
    campaign_name: (s.campaign_name as string | null) ?? null,
    effective_status: (s.effective_status as string | null) ?? null,
    learning_status: (s.learning_status as string | null) ?? null,
    limited_days: s.limited_days === null ? null : Number(s.limited_days),
    uses_custom_audience: (s.uses_custom_audience as boolean | null) ?? null,
    frequency_7d: s.frequency_7d === null ? null : Number(s.frequency_7d),
    impressions_7d: s.impressions_7d === null ? null : Number(s.impressions_7d),
  }))
  return { rows, status, profile, enabled }
}

/** Was this issue already shown this week? With `mark`, it counts as shown from now on. */
export async function claimedThisWeek(clientId: string, i: DiagIssue, week: string, mark: boolean): Promise<boolean> {
  const kind = `diag:${i.rule}:${i.key}`
  if (mark) {
    const { rowCount } = await db.query(
      `INSERT INTO pace_alerts (client_id, kind, period_start, message) VALUES ($1, $2, $3, $4)
       ON CONFLICT (client_id, kind, period_start) DO NOTHING`,
      [clientId, kind, week, `${i.title}. ${i.detail}`]
    )
    return !rowCount
  }
  const { rows } = await db.query(`SELECT 1 FROM pace_alerts WHERE client_id = $1 AND kind = $2 AND period_start = $3`, [clientId, kind, week])
  return rows.length > 0
}

/** Monday of the week (once-per-week dedupe period). */
export function mondayOf(iso: string): string {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay()
  return addDays(iso, -((dow + 6) % 7))
}

/**
 * Runs the checks for one client and posts the issues that haven't fired yet
 * this week to the team channel, as one message. `claim` is the pace_alerts
 * insert-first dedupe from jobs/slackUpdates. Returns messages sent (0 or 1).
 */
export async function sendDiagnosticAlertsFor(
  client: DiagClient,
  claim: (clientId: string, kind: string, periodStart: string, message: string) => Promise<boolean>,
  release: (clientId: string, kind: string, periodStart: string) => Promise<void>
): Promise<number> {
  const cfg = await getSlackConfig(client.id)
  if (!cfg.teamUrl) return 0
  const today = todayIn()
  const data = await loadDiagnosticData(client.id, today)
  if (!data.enabled) return 0
  const week = mondayOf(today)
  const fresh: DiagIssue[] = []
  for (const i of evaluateDiagnostics(data.rows, data.status, today, data.profile)) {
    if (await claim(client.id, `diag:${i.rule}:${i.key}`, week, `${i.title}. ${i.detail}`)) fresh.push(i)
  }
  if (fresh.length === 0) return 0
  const m = formatIssues(client.name, fresh)
  try {
    await postColored(cfg.teamUrl, { color: SLACK_COLORS.urgent, title: m.title, body: m.body })
  } catch (err) {
    // Not posted: let tomorrow's run try again.
    for (const i of fresh) await release(client.id, `diag:${i.rule}:${i.key}`, week)
    throw err
  }
  return 1
}
