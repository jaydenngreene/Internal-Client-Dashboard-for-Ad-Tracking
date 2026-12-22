import { db } from '../../db'
import { getSlackConfig } from '../slackUpdates'
import { slackSend, SLACK_COLORS } from '../slackPost'
import { addDays, EtDate, etYesterday } from '../metrics/etDate'
import { AdMetrics, AdSums, computeMetrics, creativeOverview, loadAdSums, RankedAd } from '../creativePerformance'
import type { DecisionSource } from '../rulebook/source'
import { AccountWinner, averageOf, KindAverage, loadCopy, toWinner, WinnerCopy } from './accountWinners'

// Weekly video creative report (2026-12-22, Jayden). For each client:
//   1. Proven winners: the Creative tab's top 5 videos, last 90 days and all
//      time. The agent picks which to make more of and says why.
//   2. Early signals: videos first spent on in the last 14 days with 1,000+
//      impressions and a hook or hold rate 25%+ above the client's 90-day
//      video average. Early read, not proven yet.
//   3. Fading winners: top videos still spending whose hook rate or CTR fell
//      20%+ (last 7 days vs the 3 weeks before), or whose 7-day frequency rose
//      25%+ in a week to 2.0 or more. Refresh them with a new hook.
// Kado picks every ad and every number; the agent only writes the reasons and
// ideas, and can only name ads from these lists. Team channel only. Read only:
// nothing here touches Meta.

export const EARLY_DAYS = 14
export const EARLY_MIN_IMPRESSIONS = 1000
/** Hold rate needs this many 3-second views to mean anything. */
export const EARLY_MIN_VIEWS3S = 100
export const EARLY_BEAT = 1.25
export const EARLY_MAX = 5
export const FADE_RECENT_DAYS = 7
export const FADE_BEFORE_DAYS = 21
export const FADE_MIN_RECENT_IMPRESSIONS = 1000
export const FADE_MIN_BEFORE_IMPRESSIONS = 2000
export const FADE_DROP = 0.2
export const FADE_FREQ_RISE = 0.25
export const FADE_FREQ_MIN = 2
export const MAX_MAKE_MORE = 5

const r4 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000)
const r2 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100)
const ratio = (v: number | null | undefined, a: number | null | undefined) => (v === null || v === undefined || a === null || a === undefined || a <= 0 ? null : v / a)

export interface VideoAverage extends KindAverage { avg_pct_watched: number | null }

export interface VideoWinner extends AccountWinner {
  avg_pct_watched: number | null
  /** Not in this list in the last posted report. null = no report posted yet. */
  new_since_last_report: boolean | null
}

export interface EarlySignal {
  ad_id: string
  ad_name: string | null
  campaign_name: string | null
  retargeting: boolean | null
  first_date: string
  days_running: number
  spend: number
  impressions: number
  purchases: number
  hook_rate: number | null
  hold_rate: number | null
  avg_pct_watched: number | null
  ctr: number | null
  atc_rate: number | null
  vs_average: { hook_rate: number | null; hold_rate: number | null; ctr: number | null; atc_rate: number | null }
  /** Which rates beat the average by 25%+ (the reason it's listed). */
  beats: ('hook_rate' | 'hold_rate')[]
  thumbnail_url: string | null
  copy: WinnerCopy
}

export interface FadeWindow { from: string; to: string; spend: number; impressions: number; hook_rate: number | null; ctr: number | null }
export interface FadingWinner {
  ad_id: string
  ad_name: string | null
  campaign_name: string | null
  in_lists: ('last_90' | 'all_time')[]
  recent: FadeWindow
  before: FadeWindow
  /** Meta's 7-day frequency on the last day, and 7 days earlier. */
  frequency_now: number | null
  frequency_week_ago: number | null
  /** Relative change: -0.25 = fell 25%. */
  change: { hook_rate: number | null; ctr: number | null; frequency: number | null }
  signs: ('hook_rate' | 'ctr' | 'frequency')[]
}

export interface VideoReportData {
  client_id: string
  client_name: string
  from: string
  to: string
  source: DecisionSource
  rule: string
  average: VideoAverage | null
  last_report: { report_date: string; posted_at: string } | null
  winners: { last_90: VideoWinner[]; all_time: VideoWinner[] }
  early_signals: EarlySignal[]
  fading: FadingWinner[]
  rules: { early: string; fading: string }
}

export const EARLY_RULE = `Videos first spent on in the last ${EARLY_DAYS} days with ${EARLY_MIN_IMPRESSIONS.toLocaleString('en-US')}+ impressions and a hook or hold rate ${Math.round((EARLY_BEAT - 1) * 100)}%+ above the client's 90-day video average. Early read, not proven yet.`
export const FADE_RULE = `Top videos still spending whose hook rate or CTR fell ${FADE_DROP * 100}%+ (last ${FADE_RECENT_DAYS} days vs the ${FADE_BEFORE_DAYS / 7} weeks before), or whose 7-day frequency rose ${FADE_FREQ_RISE * 100}%+ in a week to ${FADE_FREQ_MIN.toFixed(1)} or more.`

function videoAverage(m: AdMetrics | null): VideoAverage | null {
  const a = averageOf(m)
  return a ? { ...a, avg_pct_watched: r4(m?.video?.avgPctWatched) } : null
}

function toVideoWinner(ad: RankedAd, rank: number, copy: WinnerCopy | undefined, lastIds: Set<string> | null): VideoWinner {
  return { ...toWinner(ad, rank, copy), avg_pct_watched: r4(ad.metrics.video?.avgPctWatched), new_since_last_report: lastIds ? !lastIds.has(ad.adId) : null }
}

/** Videos new in the window whose hook or hold rate beats the client's average by 25%+. */
export function pickEarlySignals(
  recent: AdSums[], firstSpend: Map<string, string>, avg: AdMetrics | null, source: DecisionSource, from: EtDate, to: EtDate
): Omit<EarlySignal, 'copy'>[] {
  if (!avg?.video) return []
  const avgHook = avg.video.hookRate
  const avgHold = avg.video.holdRate
  const out: (Omit<EarlySignal, 'copy'> & { best: number })[] = []
  for (const s of recent) {
    if (s.kind !== 'video' || s.impressions < EARLY_MIN_IMPRESSIONS) continue
    const first = firstSpend.get(s.adId)
    if (!first || first < from) continue
    const m = computeMetrics(s, source)
    if (!m.video) continue
    const hookVs = ratio(m.video.hookRate, avgHook)
    const holdVs = s.views3s >= EARLY_MIN_VIEWS3S ? ratio(m.video.holdRate, avgHold) : null
    const beats: EarlySignal['beats'] = []
    if (hookVs !== null && hookVs >= EARLY_BEAT) beats.push('hook_rate')
    if (holdVs !== null && holdVs >= EARLY_BEAT) beats.push('hold_rate')
    if (!beats.length) continue
    out.push({
      ad_id: s.adId, ad_name: s.adName, campaign_name: s.campaignName, retargeting: s.warm,
      first_date: first, days_running: Math.round((Date.parse(to) - Date.parse(first)) / 86400000) + 1,
      spend: r2(s.spend) ?? 0, impressions: s.impressions, purchases: m.purchases,
      hook_rate: r4(m.video.hookRate), hold_rate: r4(m.video.holdRate), avg_pct_watched: r4(m.video.avgPctWatched),
      ctr: r4(m.ctr), atc_rate: r4(m.atcRate),
      vs_average: { hook_rate: r2(hookVs), hold_rate: r2(holdVs), ctr: r2(ratio(m.ctr, avg.ctr)), atc_rate: r2(ratio(m.atcRate, avg.atcRate)) },
      beats, thumbnail_url: s.thumbnailUrl,
      best: Math.max(hookVs ?? 0, holdVs ?? 0),
    })
  }
  return out.sort((a, b) => b.best - a.best || b.impressions - a.impressions).slice(0, EARLY_MAX).map(({ best: _b, ...e }) => e)
}

const windowOf = (s: AdSums | undefined, from: EtDate, to: EtDate): FadeWindow => ({
  from, to, spend: r2(s?.spend ?? 0) ?? 0, impressions: s?.impressions ?? 0,
  hook_rate: s && s.impressions > 0 && s.views3s > 0 ? r4(s.views3s / s.impressions) : null,
  ctr: s && s.impressions > 0 ? r4(s.linkClicks / s.impressions) : null,
})

/** Which top videos are wearing out. */
export function pickFading(
  winners: { adId: string; adName: string | null; campaignName: string | null; lists: ('last_90' | 'all_time')[] }[],
  recent: AdSums[], before: AdSums[], freqNow: Map<string, number>, freqWeekAgo: Map<string, number>,
  w: { recentFrom: EtDate; to: EtDate; beforeFrom: EtDate; beforeTo: EtDate }
): FadingWinner[] {
  const rBy = new Map(recent.map((s) => [s.adId, s]))
  const bBy = new Map(before.map((s) => [s.adId, s]))
  const out: FadingWinner[] = []
  for (const ad of winners) {
    const r = rBy.get(ad.adId)
    if (!r || r.spend <= 0) continue
    const rw = windowOf(r, w.recentFrom, w.to)
    const bw = windowOf(bBy.get(ad.adId), w.beforeFrom, w.beforeTo)
    const enough = rw.impressions >= FADE_MIN_RECENT_IMPRESSIONS && bw.impressions >= FADE_MIN_BEFORE_IMPRESSIONS
    const rel = (a: number | null, b: number | null) => (enough && a !== null && b !== null && b > 0 ? a / b - 1 : null)
    const hook = rel(rw.hook_rate, bw.hook_rate)
    const ctr = rel(rw.ctr, bw.ctr)
    const fNow = freqNow.get(ad.adId) ?? null
    const fAgo = freqWeekAgo.get(ad.adId) ?? null
    const freq = fNow !== null && fAgo !== null && fAgo > 0 ? fNow / fAgo - 1 : null
    const signs: FadingWinner['signs'] = []
    if (hook !== null && hook <= -FADE_DROP) signs.push('hook_rate')
    if (ctr !== null && ctr <= -FADE_DROP) signs.push('ctr')
    if (freq !== null && freq >= FADE_FREQ_RISE && fNow! >= FADE_FREQ_MIN) signs.push('frequency')
    if (!signs.length) continue
    out.push({
      ad_id: ad.adId, ad_name: ad.adName, campaign_name: ad.campaignName, in_lists: ad.lists, recent: rw, before: bw,
      frequency_now: r2(fNow), frequency_week_ago: r2(fAgo), change: { hook_rate: r2(hook), ctr: r2(ctr), frequency: r2(freq) }, signs,
    })
  }
  return out
}

async function lastReport(clientId: string): Promise<{ report_date: string; posted_at: string; last90: string[]; allTime: string[] } | null> {
  const { rows } = await db.query<{ report_date: string; posted_at: Date; last90_ids: string[]; all_time_ids: string[] }>(
    `SELECT report_date::text AS report_date, posted_at, last90_ids, all_time_ids FROM video_reports WHERE client_id = $1 ORDER BY report_date DESC LIMIT 1`,
    [clientId]
  )
  const r = rows[0]
  return r ? { report_date: r.report_date, posted_at: new Date(r.posted_at).toISOString(), last90: r.last90_ids ?? [], allTime: r.all_time_ids ?? [] } : null
}

async function firstSpendDates(clientId: string, adIds: string[]): Promise<Map<string, string>> {
  if (!adIds.length) return new Map()
  const { rows } = await db.query<{ ad_id: string; first: string | null }>(
    `SELECT ad_id, MIN(date) FILTER (WHERE spend > 0)::text AS first FROM ad_costs
      WHERE client_id = $1 AND platform = 'facebook_ads' AND ad_id = ANY($2::text[]) GROUP BY ad_id`,
    [clientId, adIds]
  )
  return new Map(rows.filter((r) => r.first).map((r) => [r.ad_id, r.first!]))
}

async function frequencyOn(clientId: string, adIds: string[], day: EtDate): Promise<Map<string, number>> {
  if (!adIds.length) return new Map()
  const { rows } = await db.query<{ ad_id: string; f: string | null }>(
    `SELECT ad_id, frequency_7d AS f FROM ad_fatigue_daily WHERE client_id = $1 AND ad_id = ANY($2::text[]) AND et_date = $3`,
    [clientId, adIds, day]
  )
  return new Map(rows.filter((r) => r.f !== null).map((r) => [r.ad_id, Number(r.f)]))
}

/** Everything the report needs, or null for an unknown client. */
export async function videoReportData(clientId: string, now: Date = new Date()): Promise<VideoReportData | null> {
  const { rows: c } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId])
  if (!c[0]) return null
  const [o, last] = await Promise.all([creativeOverview(clientId, now), lastReport(clientId)])
  const to = etYesterday(now)
  const base = { client_id: clientId, client_name: c[0].name, source: o.source, rule: o.rule, rules: { early: EARLY_RULE, fading: FADE_RULE } }
  if (!o.last90 || !o.allTime) {
    return { ...base, from: to, to, average: null, last_report: last && { report_date: last.report_date, posted_at: last.posted_at }, winners: { last_90: [], all_time: [] }, early_signals: [], fading: [] }
  }
  const avg = o.last90.average.video
  const earlyFrom = addDays(to, -(EARLY_DAYS - 1))
  const recentFrom = addDays(to, -(FADE_RECENT_DAYS - 1))
  const beforeTo = addDays(recentFrom, -1)
  const beforeFrom = addDays(beforeTo, -(FADE_BEFORE_DAYS - 1))
  const [early14, recent7, before21] = await Promise.all([
    loadAdSums(clientId, earlyFrom, to), loadAdSums(clientId, recentFrom, to), loadAdSums(clientId, beforeFrom, beforeTo),
  ])
  const firstSpend = await firstSpendDates(clientId, early14.filter((s) => s.kind === 'video').map((s) => s.adId))
  const early = pickEarlySignals(early14, firstSpend, avg, o.source, earlyFrom, to)

  const l90 = o.last90.video.ads
  const all = o.allTime.video.ads
  const top = new Map<string, { adId: string; adName: string | null; campaignName: string | null; lists: ('last_90' | 'all_time')[] }>()
  for (const [list, ads] of [['last_90', l90], ['all_time', all]] as const) {
    for (const a of ads) {
      const t = top.get(a.adId) ?? { adId: a.adId, adName: a.adName, campaignName: a.campaignName, lists: [] }
      t.lists.push(list)
      top.set(a.adId, t)
    }
  }
  const topIds = [...top.keys()]
  const [fNow, fAgo, copy] = await Promise.all([
    frequencyOn(clientId, topIds, to),
    frequencyOn(clientId, topIds, addDays(to, -7)),
    loadCopy(clientId, [...topIds, ...early.map((e) => e.ad_id)]),
  ])
  const fading = pickFading([...top.values()], recent7, before21, fNow, fAgo, { recentFrom, to, beforeFrom, beforeTo })
  const last90Ids = last ? new Set(last.last90) : null
  const allIds = last ? new Set(last.allTime) : null
  return {
    ...base,
    from: o.last90.from,
    to,
    average: videoAverage(avg),
    last_report: last && { report_date: last.report_date, posted_at: last.posted_at },
    winners: {
      last_90: l90.map((a, i) => toVideoWinner(a, i + 1, copy.get(a.adId), last90Ids)),
      all_time: all.map((a, i) => toVideoWinner(a, i + 1, copy.get(a.adId), allIds)),
    },
    early_signals: early.map((e) => ({ ...e, copy: copy.get(e.ad_id) ?? { primary_text: null, headline: null, description: null, landing_url: null, asset_url: null } })),
    fading,
  }
}

// ---------- the agent's report ----------

export interface ReportInput {
  report_date?: string
  summary?: string
  make_more?: { ad_id?: string; why?: string; ideas?: string[] }[]
  early?: { ad_id?: string; note?: string }[]
  fading?: { ad_id?: string; note?: string }[]
}

const DASHES = /[–—]/
function text(v: unknown, field: string, max: number, errors: string[], required = true): void {
  if (v === undefined || v === null || v === '') {
    if (required) errors.push(`${field}: required`)
    return
  }
  if (typeof v !== 'string') return void errors.push(`${field}: must be text`)
  if (!v.trim()) return void errors.push(`${field}: required`)
  if (v.length > max) errors.push(`${field}: at most ${max} characters`)
  if (DASHES.test(v)) errors.push(`${field}: no em or en dashes`)
}

/** Every problem with the agent's report; empty = good to post. */
export function checkReport(body: ReportInput, data: VideoReportData, today: EtDate): string[] {
  const errors: string[] = []
  if (!body || typeof body !== 'object') return ['Body must be a JSON object']
  if (body.report_date !== today) errors.push(`report_date: must be today's ET date, ${today}`)
  text(body.summary, 'summary', 400, errors, false)
  const winnerIds = new Set([...data.winners.last_90, ...data.winners.all_time].map((w) => w.ad_id))
  const mm = body.make_more ?? []
  if (!Array.isArray(mm)) errors.push('make_more: must be a list')
  else {
    if (winnerIds.size && !mm.length) errors.push('make_more: pick at least 1 of the proven winners')
    if (mm.length > MAX_MAKE_MORE) errors.push(`make_more: at most ${MAX_MAKE_MORE}`)
    const seen = new Set<string>()
    mm.forEach((m, i) => {
      const f = `make_more[${i}]`
      if (!m?.ad_id || !winnerIds.has(m.ad_id)) errors.push(`${f}.ad_id: must be a video in winners.last_90 or winners.all_time`)
      else if (seen.has(m.ad_id)) errors.push(`${f}.ad_id: listed twice`)
      else seen.add(m.ad_id)
      text(m?.why, `${f}.why`, 300, errors)
      if (!Array.isArray(m?.ideas) || m.ideas.length < 1 || m.ideas.length > 3) errors.push(`${f}.ideas: 1 to 3 ideas`)
      else m.ideas.forEach((idea, j) => text(idea, `${f}.ideas[${j}]`, 200, errors))
    })
  }
  const notes = (list: { ad_id?: string; note?: string }[] | undefined, name: 'early' | 'fading', ids: Set<string>) => {
    if (list === undefined) return
    if (!Array.isArray(list)) return void errors.push(`${name}: must be a list`)
    list.forEach((n, i) => {
      if (!n?.ad_id || !ids.has(n.ad_id)) errors.push(`${name}[${i}].ad_id: must be an ad in ${name === 'early' ? 'early_signals' : 'fading'}`)
      text(n?.note, `${name}[${i}].note`, 300, errors)
    })
  }
  notes(body.early, 'early', new Set(data.early_signals.map((e) => e.ad_id)))
  notes(body.fading, 'fading', new Set(data.fading.map((f) => f.ad_id)))
  return errors
}

// ---------- Slack ----------

const p1 = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`)
const x = (v: number | null | undefined) => (v === null || v === undefined ? '' : ` (${v.toFixed(2)}x avg)`)
const money = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const nameOf = (n: string | null, id: string) => esc(n ?? `Ad ${id}`)

function adLink(clientId: string, adId: string, name: string): string {
  const base = (process.env.DASHBOARD_URL ?? '').trim().replace(/\/+$/, '')
  return base ? `<${base}/clients/${clientId}/creative-performance/${adId}|${name}>` : name
}

function winnerLine(w: VideoWinner): string {
  return [
    `Hook ${p1(w.hook_rate)}${x(w.vs_average.hook_rate)}`,
    `Hold ${p1(w.hold_rate)}${x(w.vs_average.hold_rate)}`,
    `Watched ${p1(w.avg_pct_watched)}`,
    `CTR ${p1(w.ctr)}${x(w.vs_average.ctr)}`,
    `ATC ${p1(w.atc_rate)}${x(w.vs_average.atc_rate)}`,
    `ROAS ${w.roas === null ? 'n/a' : w.roas.toFixed(2)}`,
    `${money(w.spend)} spent`,
  ].join(' · ')
}

const section = (t: string) => ({ type: 'section', text: { type: 'mrkdwn', text: t.length > 2900 ? `${t.slice(0, 2897)}...` : t } })
const context = (t: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text: t }] })

export function reportBlocks(data: VideoReportData, body: ReportInput): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [
    { type: 'header', text: { type: 'plain_text', text: `Video creative report · ${data.client_name}`.slice(0, 150) } },
    context(`${body.report_date} · numbers through ${data.to} (ET) · purchases on ${data.source === 'meta' ? "Meta's" : "Kado's"} numbers`),
  ]
  if (body.summary?.trim()) blocks.push(section(esc(body.summary.trim())))

  // 1. Make more like these
  blocks.push({ type: 'divider' }, section('*Make more like these* (proven winners)'))
  const byId = new Map<string, { w: VideoWinner; tags: string[] }>()
  for (const [label, list] of [['last 90 days', data.winners.last_90], ['all time', data.winners.all_time]] as const) {
    for (const w of list) {
      const e = byId.get(w.ad_id) ?? { w, tags: [] }
      e.tags.push(`#${w.rank} ${label}${w.new_since_last_report ? ' (new)' : ''}`)
      byId.set(w.ad_id, e)
    }
  }
  if (!byId.size) blocks.push(context(`No video has enough data to rank yet. ${esc(data.rule)}`))
  for (const m of body.make_more ?? []) {
    const e = byId.get(m.ad_id!)
    if (!e) continue
    const ideas = (m.ideas ?? []).map((i) => `• ${esc(i.trim())}`).join('\n')
    blocks.push(section(`*${adLink(data.client_id, e.w.ad_id, nameOf(e.w.ad_name, e.w.ad_id))}* · ${e.tags.join(', ')}${e.w.retargeting ? ' · retargeting' : ''}\n${winnerLine(e.w)}\n*Why it wins:* ${esc(m.why!.trim())}\n${ideas}`))
  }
  const picked = new Set((body.make_more ?? []).map((m) => m.ad_id))
  const rest = [...byId.values()].filter((e) => !picked.has(e.w.ad_id))
  if (rest.length) blocks.push(context(`Also in the top 5: ${rest.map((e) => `${nameOf(e.w.ad_name, e.w.ad_id)} (${e.tags.join(', ')})`).join(' · ')}`))

  // 2. Early signals
  blocks.push({ type: 'divider' }, section('*Early signals* (early read, not proven yet)'))
  if (!data.early_signals.length) blocks.push(context(`None this week. ${esc(data.rules.early)}`))
  const earlyNotes = new Map((body.early ?? []).map((n) => [n.ad_id, n.note!.trim()]))
  for (const e of data.early_signals) {
    const note = earlyNotes.get(e.ad_id)
    blocks.push(section(
      `*${adLink(data.client_id, e.ad_id, nameOf(e.ad_name, e.ad_id))}* · ${e.days_running} day${e.days_running === 1 ? '' : 's'} running${e.retargeting ? ' · retargeting' : ''}\n` +
      `Hook ${p1(e.hook_rate)}${x(e.vs_average.hook_rate)} · Hold ${p1(e.hold_rate)}${x(e.vs_average.hold_rate)} · Watched ${p1(e.avg_pct_watched)} · CTR ${p1(e.ctr)}${x(e.vs_average.ctr)} · ATC ${p1(e.atc_rate)} · ` +
      `${e.impressions.toLocaleString('en-US')} impressions · ${money(e.spend)} spent · ${e.purchases} purchase${e.purchases === 1 ? '' : 's'}` +
      (note ? `\n${esc(note)}` : '')
    ))
  }

  // 3. Fading winners
  blocks.push({ type: 'divider' }, section('*Fading winners* (refresh with a new hook)'))
  if (!data.fading.length) blocks.push(context(`None of the top videos is fading. ${esc(data.rules.fading)}`))
  const fadeNotes = new Map((body.fading ?? []).map((n) => [n.ad_id, n.note!.trim()]))
  for (const f of data.fading) {
    const parts: string[] = []
    if (f.signs.includes('hook_rate')) parts.push(`Hook ${p1(f.before.hook_rate)} → ${p1(f.recent.hook_rate)}`)
    if (f.signs.includes('ctr')) parts.push(`CTR ${p1(f.before.ctr)} → ${p1(f.recent.ctr)}`)
    if (f.signs.includes('frequency')) parts.push(`Frequency ${f.frequency_week_ago?.toFixed(2)} → ${f.frequency_now?.toFixed(2)}`)
    const note = fadeNotes.get(f.ad_id)
    blocks.push(section(
      `*${adLink(data.client_id, f.ad_id, nameOf(f.ad_name, f.ad_id))}*\n${parts.join(' · ')} (last 7 days vs the 3 weeks before) · ${money(f.recent.spend)} spent last 7 days` +
      (note ? `\n${esc(note)}` : '')
    ))
  }
  return blocks.slice(0, 50)
}

export function reportMessage(data: VideoReportData, body: ReportInput) {
  return {
    unfurl_links: false,
    unfurl_media: false,
    text: `Video creative report · ${data.client_name} · ${body.report_date}`,
    blocks: reportBlocks(data, body),
    attachments: [{ color: SLACK_COLORS.creative, fallback: 'Video creative report', blocks: [context('Video creative report · weekly · every number from Kado')] }],
  }
}

/** Saves the report (one a day per client) and posts it to the team channel. */
export async function postVideoReport(data: VideoReportData, body: ReportInput): Promise<{ ok: true; id: string } | { ok: false; status: number; error: string }> {
  const { teamUrl } = await getSlackConfig(data.client_id)
  if (!teamUrl) return { ok: false, status: 409, error: 'No team Slack channel set for this client' }
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO video_reports (client_id, report_date, last90_ids, all_time_ids, body)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (client_id, report_date) DO NOTHING RETURNING id`,
    [data.client_id, body.report_date, data.winners.last_90.map((w) => w.ad_id), data.winners.all_time.map((w) => w.ad_id), JSON.stringify(body)]
  )
  if (!rows[0]) return { ok: false, status: 409, error: `A video report for ${body.report_date} is already posted.` }
  const res = await slackSend(teamUrl, reportMessage(data, body))
  if (!res.ok) {
    await db.query(`DELETE FROM video_reports WHERE id = $1`, [rows[0].id])
    return { ok: false, status: 502, error: `Slack post failed: ${(await res.text().catch(() => '')) || `HTTP ${res.status}`}` }
  }
  return { ok: true, id: rows[0].id }
}

