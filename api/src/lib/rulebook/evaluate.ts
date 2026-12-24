import { isTestCampaign, type RuleSettings } from './defaults'
import { addDays, type EtDate } from '../metrics/etDate'
import type { DailyAdRow } from '../metrics/adStats'
import type { LearningInfo } from '../metrics/learning'
import type { DecisionSource } from './source'
import type { RulebookTarget } from './target'
import type { BudgetChange, EntityWindows, Level, RuleContext, RuleEntity, Verdict, WindowStats } from './types'
import { judgeAd } from './rules/ad'
import { judgeBudget } from './rules/budget'
import { judgeFatigue } from './rules/fatigue'
import { judgePair } from './rules/pair'
import { judgeStarved } from './rules/starved'
import { judgeRaise, judgeWinner } from './rules/winner'
import { verdict } from './rules/common'
import { adContext } from './adBreakEven'
import type { AdBreakEven } from '../costs/math'

// The one evaluation (step 3, 2026-12-14). Pure: daily ad rows, Meta's live
// state and the budget history in, verdicts out. The rulebook_evaluate job
// (jobs/rulebookEvaluate) feeds it today's numbers once each morning; the
// backtest (scripts/rulebookBacktest.ts) feeds it each past day.
//
// Levels: every live ad outside TEST_ campaigns gets the ad rules (turn off,
// watch, hold, winner, fatigue, starved). The budget rules (cut, pause,
// rollback, raise, paired shift) run on whatever owns the budget: the
// campaign when it has its own (Advantage+ campaign budget), else each ad set.
// TEST_ campaigns are judged by creativeTesting (judgeTestAd), never here.

export interface EvalMeta {
  /** null when Meta couldn't be read: live is then "had spend yesterday". */
  liveAds: Set<string> | null
  liveAdsets: Set<string> | null
  /** By ad set id. */
  learning: Map<string, LearningInfo>
  /** Campaign id to its own daily budget; null when the ad sets hold the budget. Missing = unknown. */
  campaignBudgets: Map<string, number | null>
  /** Meta's 7-day frequency per ad set (meta_delivery_status). */
  adsetFrequency?: Map<string, number>
  /** Meta's 7-day frequency per ad on the fresh 7-day window (lib/metrics getAdDecisionStats). */
  adFrequency?: Map<string, number>
}

export interface BuildInput {
  today: EtDate
  settings: Pick<RuleSettings, 'settledLagDays'>
  rows: DailyAdRow[]
  meta: EvalMeta
  /** By budget object id (campaign or ad set). */
  budgetChanges: Map<string, BudgetChange[]>
  /** First ET day with spend per ad / ad set / campaign id, when known from further back than rows. */
  firstSpend?: Map<string, EtDate>
  /** Campaigns the client marked as its own tests (creativeTesting/ownTests.ts): left out like TEST_ ones. */
  ownTestCampaignIds?: Set<string>
}

export interface Entities {
  ads: RuleEntity[]
  adsets: RuleEntity[]
  campaigns: RuleEntity[]
  /** Which level owns each campaign's budget. */
  budgetLevel: Map<string, 'campaign' | 'adset'>
}

interface Span {
  from: EtDate
  to: EtDate
}

export function windowSpans(today: EtDate, lag: number): Record<keyof EntityWindows, Span> {
  const y = addDays(today, -1)
  const settledEnd = addDays(today, -lag)
  return {
    settled7: { from: addDays(settledEnd, -6), to: settledEnd },
    settled14: { from: addDays(settledEnd, -13), to: settledEnd },
    fresh7: { from: addDays(y, -6), to: y },
    fresh14: { from: addDays(y, -13), to: y },
    fresh3: { from: addDays(y, -2), to: y },
    prior7: { from: addDays(y, -13), to: addDays(y, -7) },
  }
}

const emptyStats = (): WindowStats => ({
  spend: 0,
  kadoPurchases: 0,
  kadoRevenue: 0,
  metaPurchases: 0,
  metaRevenue: 0,
  impressions: 0,
  linkClicks: 0,
  addToCarts: 0,
  frequency7d: null,
})

interface Acc {
  level: Level
  id: string
  name: string
  campaignId: string | null
  campaignName: string | null
  adsetId: string | null
  windows: Record<keyof EntityWindows, WindowStats & { freqImp: number; freqSum: number; freqEnd: number | null }>
  firstSpend: EtDate | null
  lastSpend: EtDate | null
}

const etDateOf = (d: Date): EtDate => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d)

/** Pure: daily rows to ads, ad sets and campaigns with every rule window. */
export function buildEntities(i: BuildInput): Entities {
  const spans = windowSpans(i.today, i.settings.settledLagDays)
  const keys = Object.keys(spans) as Array<keyof EntityWindows>
  const accs = new Map<string, Acc>()
  const names = { campaign: new Map<string, string>(), adset: new Map<string, string>() }
  const adsetCampaign = new Map<string, string>()
  for (const r of i.rows) {
    if (r.campaignId && r.campaignName) names.campaign.set(r.campaignId, r.campaignName)
    if (r.adsetId && r.adsetName) names.adset.set(r.adsetId, r.adsetName)
    if (r.adsetId && r.campaignId) adsetCampaign.set(r.adsetId, r.campaignId)
  }
  const get = (level: Level, id: string, r: DailyAdRow): Acc => {
    const k = `${level}:${id}`
    let a = accs.get(k)
    if (!a) {
      const campaignId = r.campaignId ?? (r.adsetId ? adsetCampaign.get(r.adsetId) ?? null : null)
      a = {
        level,
        id,
        name: id,
        campaignId,
        campaignName: campaignId ? names.campaign.get(campaignId) ?? null : null,
        adsetId: level === 'campaign' ? null : r.adsetId,
        windows: Object.fromEntries(keys.map((w) => [w, { ...emptyStats(), freqImp: 0, freqSum: 0, freqEnd: null }])) as Acc['windows'],
        firstSpend: null,
        lastSpend: null,
      }
      accs.set(k, a)
    }
    const name = level === 'ad' ? r.adName : level === 'adset' ? (r.adsetId ? names.adset.get(r.adsetId) : null) : (a.campaignId ? names.campaign.get(a.campaignId) : null)
    if (name) a.name = name
    if (!a.campaignName && a.campaignId) a.campaignName = names.campaign.get(a.campaignId) ?? null
    return a
  }

  for (const r of i.rows) {
    if (r.platform !== 'facebook_ads') continue
    const campaignId = r.campaignId ?? (r.adsetId ? adsetCampaign.get(r.adsetId) ?? null : null)
    const campaignName = campaignId ? names.campaign.get(campaignId) ?? r.campaignName : r.campaignName
    if (isTestCampaign(campaignName) || (campaignId && i.ownTestCampaignIds?.has(campaignId))) continue
    const targets: Acc[] = []
    if (r.adId) targets.push(get('ad', r.adId, r))
    if (r.adsetId) targets.push(get('adset', r.adsetId, r))
    if (campaignId) targets.push(get('campaign', campaignId, { ...r, campaignId }))
    for (const a of targets) {
      if (r.spend > 0) {
        if (!a.firstSpend || r.date < a.firstSpend) a.firstSpend = r.date
        if (!a.lastSpend || r.date > a.lastSpend) a.lastSpend = r.date
      }
      for (const w of keys) {
        const s = spans[w]
        if (r.date < s.from || r.date > s.to) continue
        const x = a.windows[w]
        x.spend += r.spend
        x.kadoPurchases += r.kadoPurchases
        x.kadoRevenue += r.kadoRevenue
        x.metaPurchases += r.metaPurchases
        x.metaRevenue += r.metaRevenue
        x.impressions += r.impressions
        x.linkClicks += r.linkClicks
        x.addToCarts += r.addToCarts
        // Meta's real 7-day frequency on the window's last day (ad_fatigue_daily).
        if (a.level === 'ad' && r.date === s.to && r.frequency7d != null) x.freqEnd = r.frequency7d
        if (r.frequency !== null && r.impressions > 0) {
          x.freqImp += r.impressions
          x.freqSum += r.frequency * r.impressions
        }
      }
    }
  }

  const yesterday = addDays(i.today, -1)
  const learningOf = (adsetId: string | null) => (adsetId ? i.meta.learning.get(adsetId) ?? null : null)
  const editOf = (l: LearningInfo | null, changes: BudgetChange[]): EtDate | null => {
    const dates: EtDate[] = []
    if (l?.lastSignificantEdit) dates.push(etDateOf(l.lastSignificantEdit))
    for (const c of changes) dates.push(etDateOf(new Date(c.at)))
    return dates.length ? dates.sort().at(-1)! : null
  }

  const out: Entities = { ads: [], adsets: [], campaigns: [], budgetLevel: new Map() }
  const adsetsByCampaign = new Map<string, string[]>()
  for (const a of accs.values()) {
    if (a.level === 'adset' && a.campaignId) adsetsByCampaign.set(a.campaignId, [...(adsetsByCampaign.get(a.campaignId) ?? []), a.id])
  }
  for (const a of accs.values()) {
    const l = a.level === 'campaign' ? null : learningOf(a.adsetId ?? (a.level === 'adset' ? a.id : null))
    const ownChanges = i.budgetChanges.get(a.id) ?? []
    const freqFromMeta = a.level !== 'campaign' && a.adsetId ? i.meta.adsetFrequency?.get(a.adsetId) : a.level === 'adset' ? i.meta.adsetFrequency?.get(a.id) : undefined
    const windows = Object.fromEntries(
      keys.map((w) => {
        const { freqImp, freqSum, freqEnd, ...rest } = a.windows[w]
        const weekly = w === 'fresh7' || w === 'settled7' || w === 'prior7'
        // Ads: Meta's 7-day frequency from getAdDecisionStats (fresh window),
        // else ad_fatigue_daily on the window's last day. Ad sets: Meta's
        // 7-day frequency where Kado has it (today only). Else the
        // impression-weighted daily frequency, a lower bound.
        const adFreq = a.level === 'ad' ? (w === 'fresh7' ? i.meta.adFrequency?.get(a.id) : undefined) ?? freqEnd ?? undefined : undefined
        const freq = !weekly ? null
          : adFreq !== undefined ? adFreq
          : w === 'fresh7' && freqFromMeta !== undefined ? freqFromMeta
          : freqImp > 0 ? freqSum / freqImp : null
        return [w, { ...rest, frequency7d: freq }]
      })
    ) as unknown as EntityWindows
    let live: boolean
    if (a.level === 'ad') live = i.meta.liveAds ? i.meta.liveAds.has(a.id) : a.lastSpend === yesterday
    else if (a.level === 'adset') live = i.meta.liveAdsets ? i.meta.liveAdsets.has(a.id) : a.lastSpend === yesterday
    else {
      const sets = adsetsByCampaign.get(a.id) ?? []
      live = i.meta.liveAdsets ? sets.some((s) => i.meta.liveAdsets!.has(s)) : a.lastSpend === yesterday
    }
    let dailyBudget: number | null = null
    if (a.level === 'adset') dailyBudget = l?.dailyBudget ?? null
    if (a.level === 'campaign') dailyBudget = i.meta.campaignBudgets.get(a.id) ?? null
    let learning = l?.state === 'learning'
    if (a.level === 'campaign') {
      const sets = (adsetsByCampaign.get(a.id) ?? []).map((s) => i.meta.learning.get(s)).filter((x): x is LearningInfo => !!x)
      learning = sets.length > 0 && sets.every((s) => s.state === 'learning')
    }
    const e: RuleEntity = {
      level: a.level,
      id: a.id,
      name: a.name,
      campaignId: a.campaignId,
      campaignName: a.campaignName,
      adsetId: a.level === 'adset' ? a.id : a.adsetId,
      adsetName: (() => {
        const sid = a.level === 'adset' ? a.id : a.adsetId
        return sid ? names.adset.get(sid) ?? null : null
      })(),
      live,
      learning,
      warm: l?.warm ?? false,
      firstSpendDate: [i.firstSpend?.get(a.id), a.firstSpend].filter((d): d is EtDate => !!d).sort()[0] ?? null,
      lastSignificantEdit: editOf(l, a.level === 'ad' ? [] : ownChanges),
      dailyBudget,
      budgetChanges: ownChanges,
      windows,
    }
    if (a.level === 'ad') out.ads.push(e)
    else if (a.level === 'adset') out.adsets.push(e)
    else {
      out.campaigns.push(e)
      out.budgetLevel.set(a.id, i.meta.campaignBudgets.get(a.id) != null ? 'campaign' : 'adset')
    }
  }
  return out
}

export interface StoredVerdict extends Verdict {
  campaignId: string | null
  campaignName: string | null
  adsetId: string | null
  adsetName?: string | null
  /** The entity's daily budget when the verdict was made (budget owners only). */
  dailyBudget?: number | null
}

const withPlace = (v: Verdict, e: RuleEntity): StoredVerdict => ({ ...v, campaignId: e.campaignId, campaignName: e.campaignName, adsetId: e.adsetId, adsetName: e.adsetName ?? null, dailyBudget: e.dailyBudget })

export const NEGATIVE_ACTIONS = new Set(['turn_off', 'cut', 'pause', 'rollback'])

/** Pure: run every rule on every live entity. */
export function judgeEntities(ents: Entities, ctx: RuleContext, adBreakEven?: Map<string, AdBreakEven> | null): StoredVerdict[] {
  const out: StoredVerdict[] = []
  if (ctx.target.cpa === null && ctx.target.roas === null) {
    out.push({
      ...verdict('no_target', 'no_target', { level: 'campaign', id: '_account', name: 'Account' }, ctx, []),
      campaignId: null,
      campaignName: null,
      adsetId: null,
    })
    return out
  }

  const adsetSpend7 = new Map(ents.adsets.map((s) => [s.id, s.windows.fresh7.spend]))
  for (const ad of ents.ads) {
    if (!ad.live) continue
    // Per-ad break-even (fix/costs): ad rules only; budget rules below keep the client's.
    const actx = adContext(ctx, ad.id, adBreakEven)
    for (const v of [judgeAd(ad, actx), judgeWinner(ad, actx), judgeFatigue(ad, actx), judgeStarved(ad, ad.adsetId ? adsetSpend7.get(ad.adsetId) ?? 0 : 0, actx)]) {
      if (v) out.push(withPlace(v, ad))
    }
  }

  const owners: RuleEntity[] = []
  for (const c of ents.campaigns) {
    if (!c.live) continue
    if (ents.budgetLevel.get(c.id) === 'campaign') owners.push(c)
  }
  for (const s of ents.adsets) {
    if (!s.live) continue
    if (s.campaignId && ents.budgetLevel.get(s.campaignId) === 'campaign') continue
    owners.push(s)
  }

  const budgetDone = new Set<string>()
  for (const e of owners) {
    const b = judgeBudget(e, ctx)
    if (b) {
      out.push(withPlace(b, e))
      if (b.action !== 'learning') budgetDone.add(e.id)
      if (NEGATIVE_ACTIONS.has(b.action) || ['hold', 'learning', 'wait', 'cooldown'].includes(b.action)) continue
    }
    const r = judgeRaise(e, ctx)
    if (r) {
      out.push(withPlace(r, e))
      budgetDone.add(e.id)
    }
    const w = e.level !== 'ad' ? judgeWinner(e, ctx) : null
    if (w) out.push(withPlace(w, e))
  }

  // Paired shifts between ad sets in one campaign that holds no budget of its
  // own, only where neither side already has a budget verdict.
  const byCampaign = new Map<string, RuleEntity[]>()
  for (const e of owners) if (e.level === 'adset' && e.campaignId && !budgetDone.has(e.id)) byCampaign.set(e.campaignId, [...(byCampaign.get(e.campaignId) ?? []), e])
  for (const sets of byCampaign.values()) {
    const used = new Set<string>()
    for (const a of sets) {
      if (used.has(a.id)) continue
      for (const b of sets) {
        if (used.has(b.id) || b.id === a.id) continue
        const p = judgePair(a, b, ctx)
        if (p) {
          out.push(withPlace(p, a))
          used.add(a.id)
          used.add(b.id)
          break
        }
      }
    }
  }
  return out
}

export interface EvaluationInput extends BuildInput {
  now: Date
  fullSettings: RuleSettings
  target: RulebookTarget
  source: DecisionSource
  ecommerce: boolean
  /** Per-ad break-evens (fix/costs). Unset = every ad uses the client's, with no extra fact. */
  adBreakEven?: Map<string, AdBreakEven> | null
}

/** Pure: build and judge in one go. */
export function evaluateDay(i: EvaluationInput): { entities: Entities; verdicts: StoredVerdict[]; ctx: RuleContext } {
  const entities = buildEntities(i)
  const ctx: RuleContext = { today: i.today, now: i.now, settings: i.fullSettings, target: i.target, source: i.source, ecommerce: i.ecommerce }
  return { entities, verdicts: judgeEntities(entities, ctx, i.adBreakEven), ctx }
}

