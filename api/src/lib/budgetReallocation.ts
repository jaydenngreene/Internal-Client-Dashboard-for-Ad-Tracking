import { handledBudgetIds } from './handled'
import { getLiveMeta, isOff } from './liveAds'
import { db } from '../db'
import { getCostContext, evaluateGate } from './recommendationGate'
import { getDailyBudgetBase } from './adBudget'
import {
  getWindowPerformance,
  getDaysLiveMaps,
  windowEndingYesterday,
  clientWindow,
  getClientTimezone,
  clientsWithSpend,
  EntityPerf,
  salesOf,
} from './recommendations/performance'
import { getClientTarget, ClientTarget, revenueBelowBaseline } from './recommendations/targets'
import { budgetVerdict, BudgetVerdict, RULES, holdForRevenueFloor, pairVerdict, PairVerdict } from './recommendations/rules'
import { cpaOf, roasOf } from './recommendations/performance'
import { raiseReason, RaiseEvidence } from './recommendations/raiseCard'

// Budget recommendations, rebuilt (2026-12-04). The old version only ever
// compared a client's single best and single worst campaign over 7 days of
// click-traced ROAS (winner >= 1.5x loser) and suggested moving 20% between
// them: no data gate, no sales minimum, no idea whether either campaign was
// actually profitable, no ad sets, and it failed outright on any ad-set-budget
// (ABO) campaign. Now:
//   - every campaign AND ad set is judged against the client's target
//     (targets.ts) on blended ROAS, 14-day and 7-day windows (rules.ts)
//   - scale-ups need real sales and a stable CPA (not already saturating)
//   - the recommendation lands on whichever object actually owns the daily
//     budget: the campaign (CBO) or its ad sets (ABO), looked up live
//   - increases/decreases are standalone and capped at 15-20% per step (big
//     jumps push Meta back into learning)
// Pending rows refresh each run and expire once they no longer apply.

interface Candidate {
  entity: EntityPerf
  recent: EntityPerf
  level: 'campaign' | 'adset'
  verdict: BudgetVerdict
}

function reasonFor(c: Candidate, target: ClientTarget, currentDaily: number | null, raise?: Omit<RaiseEvidence, 'name'>): string {
  const name = c.level === 'campaign' ? c.entity.campaignName ?? c.entity.campaignId : c.entity.adsetName ?? c.entity.adsetId
  const pct = Math.round(c.verdict.step * 100)
  const evidence =
    `Blended ROAS ${c.verdict.longRoas.toFixed(2)}x over ${RULES.longDays} days (${c.verdict.recentRoas.toFixed(2)}x last ${RULES.recentDays}) ` +
    `vs. ${target.label}; $${c.entity.spend.toFixed(2)} spent for ~${salesOf(c.entity).toFixed(1)} sales.`
  const budget = currentDaily !== null ? ` Current budget $${currentDaily.toFixed(2)}/day.` : ''
  const pace =
    revenueBelowBaseline(target) && target.revenuePace30d !== null && target.baselineMonthlyRevenue !== null
      ? ` Revenue is pacing $${Math.round(target.revenuePace30d).toLocaleString('en-US')}/mo vs. a $${Math.round(target.baselineMonthlyRevenue).toLocaleString('en-US')} baseline; scaling winners helps close that gap.`
      : ''
  if (c.verdict.action === 'increase' && raise) return raiseReason({ name: name ?? '', ...raise }, c.verdict, target, currentDaily) + (pace ? `\n•${pace}` : '')
  return c.verdict.action === 'increase'
    ? `${name} is beating target with steady CPA. Raise its daily budget ${pct}%. ${evidence}${budget}${pace}`
    : `${name} is below target on both windows. Cut its daily budget ${pct}%. ${evidence}${budget}`
}

const usd = (n: number | null) => (n === null ? 'no sales' : `$${n.toFixed(2)}`)

/** "Ad set A is slipping ... ad set B is climbing ... consider cutting A x% and raising B y%." */
export function pairReason(a: EntityPerf, b: EntityPerf, v: PairVerdict): string {
  const an = a.adsetName ?? a.adsetId, bn = b.adsetName ?? b.adsetId
  return (
    `${an} is slipping: ROAS ${v.a.longRoas.toFixed(2)}x over ${RULES.longDays} days but ${v.a.recentRoas.toFixed(2)}x the last ${RULES.recentDays}, ` +
    `CPA ${usd(v.a.longCpa)} to ${usd(v.a.recentCpa)}. ` +
    `${bn} is climbing: ROAS ${v.b.longRoas.toFixed(2)}x to ${v.b.recentRoas.toFixed(2)}x, CPA ${usd(v.b.longCpa)} to ${usd(v.b.recentCpa)}, ` +
    `on less spend ($${v.b.recentSpend.toFixed(2)} vs $${v.a.recentSpend.toFixed(2)} the last ${RULES.recentDays} days). ` +
    `Consider cutting ${an} ${Math.round(v.fromStep * 100)}% and raising ${bn} ${Math.round(v.toStep * 100)}%. Each side can be done on its own.`
  )
}

export async function detectReallocationOpportunities(): Promise<number> {
  // Broad UTC window just to find active clients; each client's real windows
  // are computed in its own timezone below.
  const active = windowEndingYesterday(RULES.recentDays + 1, 0)
  const clientIds = await clientsWithSpend(active.from, active.to)
  let created = 0

  for (const clientId of clientIds) {
    const tz = await getClientTimezone(clientId)
    const long = clientWindow(RULES.longDays, tz)
    const recent = clientWindow(RULES.recentDays, tz)
    const last3 = clientWindow(RULES.paceDays, tz)
    const [longPerf, recentPerf, last3Perf, target, costCtx, daysLive, integrations] = await Promise.all([
      getWindowPerformance(clientId, long.from, long.to),
      getWindowPerformance(clientId, recent.from, recent.to),
      getWindowPerformance(clientId, last3.from, last3.to),
      getClientTarget(clientId),
      getCostContext(clientId),
      getDaysLiveMaps(clientId),
      db.query<{ platform: string; config: Record<string, string> }>(
        `SELECT platform, config FROM client_integrations WHERE client_id = $1`,
        [clientId]
      ),
    ])
    if (target.targetRoas === null) continue
    const live = await getLiveMeta(clientId)
    const handled = await handledBudgetIds(clientId) // changed or answered this week: leave it alone
    const configByPlatform = new Map(integrations.rows.map((r) => [r.platform, r.config]))

    const judge = (e: EntityPerf, r: EntityPerf | undefined, l3: EntityPerf | undefined, days: number): BudgetVerdict | null => {
      if (!r || r.spend <= 0) return null
      const gate = evaluateGate(costCtx, 'campaign', days, e.spend, Math.round(e.tracedSales))
      if (!gate.passed) return null
      const v = budgetVerdict(e, r, target, gate.spendThreshold, l3)
      // Revenue floor: no cuts on anything still making money while revenue
      // is pacing below the brand's baseline (rules.ts).
      if (v?.action === 'decrease' && holdForRevenueFloor(v.longRoas, target)) return null
      return v
    }

    const candidates: Array<Candidate & { ownerId: string; parentName: string | null; currentDaily: number | null }> = []
    const pairs: Array<{ a: EntityPerf; b: EntityPerf; campaignName: string | null; aDaily: number; bDaily: number; v: PairVerdict }> = []

    for (const [cKey, camp] of longPerf.campaigns) {
      if (!camp.campaignId) continue
      if (isOff(live, 'campaigns', camp.platform, camp.campaignId)) continue // nothing running in it
      const campVerdict = judge(camp, recentPerf.campaigns.get(cKey), last3Perf.campaigns.get(cKey), daysLive.campaigns.get(cKey) ?? 0)
      const setVerdicts: Candidate[] = []
      const campSets: Array<{ set: EntityPerf; recent: EntityPerf; days: number }> = []
      for (const [sKey, set] of longPerf.adsets) {
        if (set.campaignId !== camp.campaignId || set.platform !== camp.platform || !set.adsetId) continue
        if (isOff(live, 'adsets', set.platform, set.adsetId)) continue
        const r = recentPerf.adsets.get(sKey)
        if (r && r.spend > 0) campSets.push({ set, recent: r, days: daysLive.adsets.get(sKey) ?? 0 })
        const v = judge(set, r, last3Perf.adsets.get(sKey), daysLive.adsets.get(sKey) ?? 0)
        if (v && r) setVerdicts.push({ entity: set, recent: r, level: 'adset', verdict: v })
      }
      if (!campVerdict && setVerdicts.length === 0 && campSets.length < 2) continue

      const config = configByPlatform.get(camp.platform)
      if (camp.platform !== 'facebook_ads' || !config?.access_token) {
        // Can't look up where the budget lives: campaign-level advice only.
        if (campVerdict) {
          candidates.push({ entity: camp, recent: recentPerf.campaigns.get(cKey)!, level: 'campaign', verdict: campVerdict, ownerId: camp.campaignId, parentName: null, currentDaily: null })
        }
        continue
      }

      try {
        const campBudget = await getDailyBudgetBase(clientId, config, camp.campaignId)
        if (campBudget.daily !== null) {
          // CBO: the campaign owns the budget.
          if (campVerdict) {
            candidates.push({ entity: camp, recent: recentPerf.campaigns.get(cKey)!, level: 'campaign', verdict: campVerdict, ownerId: camp.campaignId, parentName: null, currentDaily: campBudget.daily })
          }
        } else if (!campBudget.hasLifetimeBudget) {
          // ABO: each ad set owns its own budget.
          const budgets = new Map<string, number | null>()
          const budgetOf = async (id: string) => {
            if (!budgets.has(id)) budgets.set(id, (await getDailyBudgetBase(clientId, config, id)).daily)
            return budgets.get(id)!
          }
          for (const sv of setVerdicts) {
            const daily = await budgetOf(sv.entity.adsetId!)
            if (daily === null) continue // lifetime-budget ad set
            candidates.push({ ...sv, ownerId: sv.entity.adsetId!, parentName: camp.campaignName, currentDaily: daily })
          }
          // Slipping ad set A vs climbing ad set B in this campaign: the best pair only.
          let best: (typeof pairs)[number] | null = null
          for (const A of campSets) {
            const gate = evaluateGate(costCtx, 'campaign', A.days, A.set.spend, Math.round(A.set.tracedSales))
            if (!gate.passed) continue
            for (const B of campSets) {
              if (A === B) continue
              const v = pairVerdict(A.set, A.recent, B.set, B.recent, target, gate.spendThreshold, last3Perf.adsets.get(B.set.key))
              if (!v || (best && v.b.recentRoas / Math.max(v.a.recentRoas, 0.01) <= best.v.b.recentRoas / Math.max(best.v.a.recentRoas, 0.01))) continue
              const [aDaily, bDaily] = [await budgetOf(A.set.adsetId!), await budgetOf(B.set.adsetId!)]
              if (aDaily === null || bDaily === null) continue
              best = { a: A.set, b: B.set, campaignName: camp.campaignName, aDaily, bDaily, v }
            }
          }
          if (best) pairs.push(best)
        }
      } catch (err) {
        console.warn(`[budget-recs] budget lookup failed for campaign ${camp.campaignId}:`, err instanceof Error ? err.message : err)
      }
    }

    // Ads with an open tired-creative flag, for the raise cards.
    const { rows: tiredRows } = await db.query<{ ad_id: string }>(
      `SELECT ad_id FROM creative_fatigue_signals WHERE client_id = $1 AND status = 'active'`,
      [clientId]
    )
    const tired = new Set(tiredRows.map((t) => t.ad_id))
    const evidenceFor = (c: Candidate): Omit<RaiseEvidence, 'name'> => {
      const mine = [...recentPerf.ads.entries()].filter(([, a]) =>
        a.platform === c.entity.platform && a.spend > 0 && !isOff(live, 'ads', a.platform, a.adId) &&
        (c.level === 'adset' ? a.adsetId === c.entity.adsetId : a.campaignId === c.entity.campaignId)
      )
      return {
        long: c.entity,
        recent: c.recent,
        last3: (c.level === 'adset' ? last3Perf.adsets : last3Perf.campaigns).get(c.entity.key) ?? null,
        ads: mine.map(([k, a]) => {
          const l = last3Perf.ads.get(k)
          return { name: a.adName ?? a.adId ?? 'unnamed ad', spend: a.spend, roas7: roasOf(a), roas3: l ? roasOf(l) : null, spend3: l?.spend ?? 0 }
        }),
        tired: mine.filter(([, a]) => a.adId && tired.has(a.adId)).map(([, a]) => a.adName ?? a.adId!),
      }
    }

    const stillFlagged = new Set<string>()
    // An ad set in a pair gets its advice from the pair, not a second card.
    const paired = new Set(pairs.flatMap((pr) => [pr.a.adsetId, pr.b.adsetId]))
    for (const c of candidates) {
      if (c.level === 'adset' && paired.has(c.ownerId)) continue
      if (handled.has(c.ownerId)) continue
      const isIncrease = c.verdict.action === 'increase'
      const fromId = isIncrease ? null : c.ownerId
      const toId = isIncrease ? c.ownerId : null
      const name = c.level === 'campaign' ? c.entity.campaignName : c.entity.adsetName
      stillFlagged.add(`${c.entity.platform}::${c.verdict.action}::${c.ownerId}`)
      const delta = c.currentDaily !== null ? c.currentDaily * c.verdict.step : 0
      const suggested = c.currentDaily !== null ? c.currentDaily + (isIncrease ? delta : -delta) : null
      const roas = c.verdict.longRoas

      const { rows } = await db.query<{ inserted: boolean }>(
        `INSERT INTO budget_reallocation_suggestions
           (client_id, platform, kind, level, from_campaign_id, from_campaign_name, from_roas, from_parent_name, from_spend,
            to_campaign_id, to_campaign_name, to_roas, to_parent_name, to_spend,
            suggested_shift_amount, current_daily_budget, suggested_daily_budget, step_percent,
            target_roas, target_source, confidence, reasoning, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,NOW())
         ON CONFLICT (client_id, platform, kind, (COALESCE(from_campaign_id, '')), (COALESCE(to_campaign_id, ''))) WHERE status = 'pending'
         DO UPDATE SET
           level = EXCLUDED.level, from_roas = EXCLUDED.from_roas, to_roas = EXCLUDED.to_roas,
           from_spend = EXCLUDED.from_spend, to_spend = EXCLUDED.to_spend,
           suggested_shift_amount = EXCLUDED.suggested_shift_amount, current_daily_budget = EXCLUDED.current_daily_budget,
           suggested_daily_budget = EXCLUDED.suggested_daily_budget, step_percent = EXCLUDED.step_percent,
           target_roas = EXCLUDED.target_roas, target_source = EXCLUDED.target_source,
           confidence = EXCLUDED.confidence, reasoning = EXCLUDED.reasoning, updated_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [
          clientId,
          c.entity.platform,
          c.verdict.action,
          c.level,
          fromId,
          isIncrease ? null : name,
          isIncrease ? null : roas,
          isIncrease ? null : c.parentName,
          isIncrease ? null : c.entity.spend,
          toId,
          isIncrease ? name : null,
          isIncrease ? roas : null,
          isIncrease ? c.parentName : null,
          isIncrease ? c.entity.spend : null,
          Math.round(delta * 100) / 100,
          c.currentDaily,
          suggested === null ? null : Math.round(suggested * 100) / 100,
          c.verdict.step,
          target.targetRoas,
          target.source,
          c.verdict.confidence,
          reasonFor(c, target, c.currentDaily, isIncrease ? evidenceFor(c) : undefined),
        ]
      )
      if (rows[0]?.inserted) created++
    }

    for (const pr of pairs) {
      const fromId = pr.a.adsetId!, toId = pr.b.adsetId!
      // Half-answered pairs stay open (below) until the other side is answered.
      if (handled.has(fromId) || handled.has(toId)) continue
      stillFlagged.add(`${pr.a.platform}::pair::${fromId}>${toId}`)
      const { rows } = await db.query<{ inserted: boolean }>(
        `INSERT INTO budget_reallocation_suggestions
           (client_id, platform, kind, level, from_campaign_id, from_campaign_name, from_roas, from_parent_name, from_spend,
            to_campaign_id, to_campaign_name, to_roas, to_parent_name, to_spend, suggested_shift_amount,
            from_daily_budget, to_daily_budget, from_step_percent, step_percent,
            target_roas, target_source, confidence, reasoning, updated_at)
         VALUES ($1,$2,'pair','adset',$3,$4,$5,$6,$7,$8,$9,$10,$6,$11,0,$12,$13,$14,$15,$16,$17,$18,$19,NOW())
         ON CONFLICT (client_id, platform, kind, (COALESCE(from_campaign_id, '')), (COALESCE(to_campaign_id, ''))) WHERE status = 'pending'
         DO UPDATE SET
           from_roas = EXCLUDED.from_roas, to_roas = EXCLUDED.to_roas, from_spend = EXCLUDED.from_spend, to_spend = EXCLUDED.to_spend,
           from_daily_budget = EXCLUDED.from_daily_budget, to_daily_budget = EXCLUDED.to_daily_budget,
           from_step_percent = EXCLUDED.from_step_percent, step_percent = EXCLUDED.step_percent,
           target_roas = EXCLUDED.target_roas, target_source = EXCLUDED.target_source,
           confidence = EXCLUDED.confidence, reasoning = EXCLUDED.reasoning, updated_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [
          clientId, pr.a.platform, fromId, pr.a.adsetName ?? fromId, pr.v.a.recentRoas, pr.campaignName, pr.v.a.recentSpend,
          toId, pr.b.adsetName ?? toId, pr.v.b.recentRoas, pr.v.b.recentSpend,
          pr.aDaily, pr.bDaily, pr.v.fromStep, pr.v.toStep,
          target.targetRoas, target.source, pr.v.confidence, pairReason(pr.a, pr.b, pr.v),
        ]
      )
      if (rows[0]?.inserted) created++
    }

    // Expire pending rows (including legacy pairwise shifts) that no longer apply.
    const { rows: pending } = await db.query<{ id: string; platform: string; kind: string; from_campaign_id: string | null; to_campaign_id: string | null; from_decision: string | null; to_decision: string | null }>(
      `SELECT id, platform, kind, from_campaign_id, to_campaign_id, from_decision, to_decision FROM budget_reallocation_suggestions WHERE client_id = $1 AND status = 'pending'`,
      [clientId]
    )
    const stale = pending
      .filter((p) =>
        p.kind === 'shift' ||
        !(p.from_decision || p.to_decision) && !stillFlagged.has(
          p.kind === 'pair'
            ? `${p.platform}::pair::${p.from_campaign_id}>${p.to_campaign_id}`
            : `${p.platform}::${p.kind}::${p.kind === 'increase' ? p.to_campaign_id : p.from_campaign_id}`
        )
      )
      .map((p) => p.id)
    if (stale.length > 0) {
      await db.query(
        `UPDATE budget_reallocation_suggestions SET status = 'expired', resolved_at = NOW() WHERE id = ANY($1::uuid[]) AND status = 'pending'`,
        [stale]
      )
    }
  }

  await db.query(
    `UPDATE budget_reallocation_suggestions SET status = 'expired', resolved_at = NOW()
     WHERE status = 'pending' AND NOT (client_id = ANY($1::uuid[]))`,
    [clientIds]
  )
  return created
}
