import { db } from '../../db'
import { windowEndingYesterday } from '../metrics/windows'
import { Audience } from './naming'
import { CONVERSION_COLUMN, CONVERSION_WORD, ConversionEvent, QUALITY_MIN_LEADS } from './businessType'
import { lowLeadQuality, median } from './decisions'
import { leadQualityByAd, testingContext } from './store'
import { money } from './plan'

// Iterations (2026-12-11, Jayden). Proven ads get 2-3 new hooks on the same
// static image (same scene, same product, same format): a new on-image
// headline and new primary text. Two kinds of ads qualify:
//   - test winners from the last 14 days, and
//   - graduated ads in SCALE that are proven over the last 14 days: spend of
//     3x+ target CPA, on target CPA, conversion rate and link CTR at or above
//     the client's median, ROAS >= max(iterate_min_roas, target ROAS) for
//     purchase-based clients, and lead quality not flagged for lead and
//     booked-call clients.
// Each ad is iterated at most once per 21 days. Iterations run in the TEST
// campaign in their own ad set (T_<week>_<audience>_ITER), not in the unique
// angle slots, and are judged like any test ad. Each one names its source in
// iterates_concept_id. Testing stays static images only.

/** Test winners from the last this-many days show up for the agent. */
export const ITERATE_WINDOW_DAYS = 14
/** An ad is iterated at most once in this many days. */
export const ITERATE_COOLDOWN_DAYS = 21
/** SCALE ads are judged on their last this-many days. */
export const SCALE_LOOKBACK_DAYS = 14
/** A SCALE ad needs at least this many times target CPA of spend in the lookback. */
export const SCALE_MIN_SPEND_X_CPA = 3
export const DEFAULT_ITERATE_MIN_ROAS = 3.5
export const MIN_ITERATIONS_PER_WINNER = 2
export const MAX_ITERATIONS_PER_WINNER = 3
export const ITERATE_INSTRUCTION = 'Make 2-3 new hooks on this same image'
export const ITERATE_HOW =
  "Keep the image: same scene, same product, same format and presentation. Change only the on-image headline (the hook) and the primary text, new for each. Submit them in the batch's iterations list (their own ad set, not an angle slot), with iterates_concept_id set to this concept_id."

export interface IterableWinner {
  concept_id: string
  audience: Audience
  angle: string | null
  angle_id?: string | null
  presentation: string
  scene: string | null
  on_image_headline: string
  primary_text: string
}

export interface IterationAd {
  /** Where the ad is in the batch, for error messages ("Iteration 2"). */
  at: string
  iterates_concept_id: string
  audience: Audience
  presentation: string
  scene: string | null
  on_image_headline: string
  primary_text: string
  relaunch_of?: string | null
}

const norm = (s: string | null | undefined) => String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/**
 * Every rule an iteration has to follow. sources: this client's iterate list
 * by lower-case concept id. Returns errors and warnings; saves nothing.
 */
export function checkIterations(ads: IterationAd[], sources: Map<string, IterableWinner>): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  const bySource = new Map<string, IterationAd[]>()
  for (const ad of ads) {
    const key = String(ad.iterates_concept_id ?? '').trim().toLowerCase()
    const w = sources.get(key)
    if (!key || !w) {
      errors.push(
        `${ad.at}: ${ad.iterates_concept_id || 'iterates_concept_id'} is not on this client's iterate list. Only ads on the list (a test winner from the last ${ITERATE_WINDOW_DAYS} days, or a proven SCALE ad) can be iterated, and each one once per ${ITERATE_COOLDOWN_DAYS} days.`
      )
      continue
    }
    if (ad.relaunch_of) errors.push(`${ad.at}: an ad is either a relaunch or an iteration, not both.`)
    if (ad.audience !== w.audience) errors.push(`${ad.at}: iterations of ${w.concept_id} run in its audience (${w.audience}), not ${ad.audience}.`)
    if (ad.presentation !== w.presentation || norm(ad.scene) !== norm(w.scene)) {
      errors.push(`${ad.at}: an iteration keeps ${w.concept_id}'s image (presentation ${w.presentation}, ${w.scene ? `scene "${w.scene}"` : 'solid background'}). Only the hooks change.`)
    }
    if (norm(ad.on_image_headline) === norm(w.on_image_headline)) errors.push(`${ad.at}: the on-image headline is the same as ${w.concept_id}'s. Write a new hook.`)
    if (norm(ad.primary_text) === norm(w.primary_text)) warnings.push(`${ad.at}: primary text is the same as ${w.concept_id}'s. A new hook usually means new primary text too.`)
    const list = bySource.get(key) ?? []
    for (const other of list) {
      if (norm(other.on_image_headline) === norm(ad.on_image_headline)) errors.push(`${ad.at}: same on-image headline as ${other.at}. Each iteration needs its own hook.`)
    }
    list.push(ad)
    bySource.set(key, list)
  }
  for (const [key, list] of bySource) {
    const id = sources.get(key)!.concept_id
    if (list.length > MAX_ITERATIONS_PER_WINNER) errors.push(`${list.length} iterations of ${id}; ${MAX_ITERATIONS_PER_WINNER} at most in one batch.`)
    else if (list.length < MIN_ITERATIONS_PER_WINNER) warnings.push(`Only 1 iteration of ${id}. The plan is 2-3 new hooks on each ad.`)
  }
  return { errors, warnings }
}

// ---------- SCALE ads: proven over the last 14 days ----------

export interface ScaleStats {
  spend: number
  conversions: number
  revenue: number
  linkClicks: number
  impressions: number
  /** Leads traced to the SCALE ad and how many got the quality tag (lead and booked-call clients). */
  quality?: { leads: number; good: number } | null
}

export interface ScaleBar {
  targetCpa: number
  /** Purchases: also needs ROAS >= minRoas. Leads and booked calls: no ROAS check. */
  conversion: ConversionEvent
  /** max(iterate_min_roas, target ROAS). */
  minRoas: number
  /** The client's median conversion rate (conversions / link clicks, %) and link CTR (%) over its ads. */
  medianConvRate: number | null
  medianLinkCtr: number | null
  qualityRate?: number | null
  qualityTag?: string | null
}

const pct = (n: number) => `${n.toFixed(2)}%`

/** Whether a SCALE ad is proven enough to iterate, with the numbers either way. */
export function scaleQualifies(s: ScaleStats, bar: ScaleBar): { ok: boolean; reason: string } {
  const [one, many] = CONVERSION_WORD[bar.conversion]
  const no = (why: string) => ({ ok: false, reason: why })
  const minSpend = SCALE_MIN_SPEND_X_CPA * bar.targetCpa
  if (s.spend < minSpend) return no(`Spent ${money(s.spend)} in ${SCALE_LOOKBACK_DAYS} days, under ${SCALE_MIN_SPEND_X_CPA}x target CPA (${money(minSpend)}).`)
  if (s.conversions <= 0) return no(`0 ${many} on ${money(s.spend)} in ${SCALE_LOOKBACK_DAYS} days.`)
  const cpa = s.spend / s.conversions
  if (cpa > bar.targetCpa) return no(`CPA ${money(cpa)} is over the ${money(bar.targetCpa)} target.`)
  const convRate = s.linkClicks > 0 ? (s.conversions / s.linkClicks) * 100 : null
  if (convRate === null) return no('No link clicks to read a conversion rate.')
  if (bar.medianConvRate !== null && convRate < bar.medianConvRate) return no(`Conversion rate ${pct(convRate)} is under the client's median ${pct(bar.medianConvRate)}.`)
  const ctr = s.impressions > 0 ? (s.linkClicks / s.impressions) * 100 : null
  if (ctr === null) return no('No impressions to read a link CTR.')
  if (bar.medianLinkCtr !== null && ctr < bar.medianLinkCtr) return no(`Link CTR ${pct(ctr)} is under the client's median ${pct(bar.medianLinkCtr)}.`)
  let tail: string
  if (bar.conversion === 'purchase') {
    const roas = s.spend > 0 ? s.revenue / s.spend : 0
    if (roas < bar.minRoas) return no(`Meta ROAS ${roas.toFixed(2)} is under ${bar.minRoas.toFixed(2)}.`)
    tail = `, Meta ROAS ${roas.toFixed(2)} (needs ${bar.minRoas.toFixed(2)})`
  } else {
    const low = lowLeadQuality(s.quality, bar.qualityRate, bar.qualityTag)
    if (low) return no(`Lead quality is low. ${low}`)
    tail = s.quality && s.quality.leads ? `, lead quality OK (${s.quality.good} of ${s.quality.leads} traced leads tagged)` : ''
  }
  return {
    ok: true,
    reason:
      `Proven in SCALE over the last ${SCALE_LOOKBACK_DAYS} days: ${money(s.spend)} spent (needs ${money(minSpend)}), ` +
      `${s.conversions} ${s.conversions === 1 ? one : many} at ${money(cpa)} CPA (target ${money(bar.targetCpa)}), ` +
      `conversion rate ${pct(convRate)}${bar.medianConvRate !== null ? ` (median ${pct(bar.medianConvRate)})` : ''}, ` +
      `link CTR ${pct(ctr)}${bar.medianLinkCtr !== null ? ` (median ${pct(bar.medianLinkCtr)})` : ''}${tail}.`,
  }
}

// ---------- the iterate list ----------

export interface IterateTargets {
  /** Target CPA per audience group (the plan's). Without one, that group's SCALE ads aren't checked. */
  targetCpa: Record<'COLD' | 'RT', number | null>
  targetRoas: number | null
  iterateMinRoas: number | null
}

const groupOf = (a: string): 'COLD' | 'RT' => (a === 'COLD' ? 'COLD' : 'RT')

const SOURCE_FIELDS = `c.concept_id, c.audience, a.name AS angle, c.angle_id, c.format, c.hook_type, c.presentation, c.scene, c.background_hex,
  c.on_image_headline, c.on_image_extra, c.primary_text, c.ad_headline, c.ad_description, c.image_url, c.image_url_916,
  c.product_image_urls, c.products, c.landing_url, c.result_reason, c.result_at, c.graduated_at`

const NOT_RECENTLY_ITERATED = `NOT EXISTS (
  SELECT 1 FROM creative_concepts i LEFT JOIN creative_adsets s ON s.id = i.adset_id
  WHERE i.client_id = c.client_id AND lower(i.iterates_concept_id) = lower(c.concept_id) AND COALESCE(s.status, 'live') <> 'rejected'
    AND i.created_at >= NOW() - make_interval(days => ${ITERATE_COOLDOWN_DAYS}))`

/**
 * What the agent iterates next: test winners from the last 14 days, and SCALE
 * ads proven over the last 14 days, none iterated in the last 21 days (a
 * rejected ad set doesn't count). Each entry says why it qualified.
 */
export async function listIterationsDue(clientId: string, t: IterateTargets, group?: 'COLD' | 'RT') {
  const { profile, qualityTag } = await testingContext(clientId)
  const conv = CONVERSION_COLUMN[profile.conversion]
  const { rows: winners } = await db.query(
    `SELECT ${SOURCE_FIELDS}
     FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id
     WHERE c.client_id = $1 AND c.result = 'winner' AND c.result_at >= NOW() - make_interval(days => $2::int) AND ${NOT_RECENTLY_ITERATED}
     ORDER BY c.result_at DESC`,
    [clientId, ITERATE_WINDOW_DAYS]
  )
  const out: Record<string, unknown>[] = winners
    .filter((r) => !group || groupOf(r.audience) === group)
    .map((r) => ({ ...r, qualified: 'test_winner', reason: `Test winner: ${r.result_reason ?? 'judged a winner'}` }))
  const seen = new Set(out.map((r) => String(r.concept_id).toLowerCase()))

  const groups = (['COLD', 'RT'] as const).filter((g) => (!group || g === group) && t.targetCpa[g])
  if (groups.length) {
    // The last SCALE_LOOKBACK_DAYS ET days, ending yesterday.
    const scaleWindow = windowEndingYesterday(SCALE_LOOKBACK_DAYS)
    const { rows: scale } = await db.query(
      `SELECT ${SOURCE_FIELDS}, c.scale_ad_id, r.spend, r.conversions, r.revenue, r.link_clicks, r.impressions
       FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id
       JOIN LATERAL (
         SELECT COALESCE(SUM(ac.spend), 0) AS spend, COALESCE(SUM(ac.${conv}), 0) AS conversions, COALESCE(SUM(ac.platform_purchase_value), 0) AS revenue,
                COALESCE(SUM(ac.link_clicks), 0) AS link_clicks, COALESCE(SUM(ac.impressions), 0) AS impressions
         FROM ad_costs ac
         WHERE ac.client_id = c.client_id AND ac.platform = 'facebook_ads' AND ac.ad_id = c.scale_ad_id
           AND ac.date BETWEEN $2::date AND $3::date
       ) r ON TRUE
       WHERE c.client_id = $1 AND c.result = 'winner' AND c.graduated_at IS NOT NULL AND c.scale_ad_id IS NOT NULL AND ${NOT_RECENTLY_ITERATED}
       ORDER BY r.spend DESC`,
      [clientId, scaleWindow.from, scaleWindow.to]
    )
    const candidates = scale.filter((r) => groups.includes(groupOf(r.audience)) && !seen.has(String(r.concept_id).toLowerCase()))
    if (candidates.length) {
      // The client's medians over its Meta ads in the same 14 days (ads with 1x+ target CPA of spend).
      const { rows: ads } = await db.query<{ spend: string; conversions: string; link_clicks: string; impressions: string }>(
        `SELECT SUM(spend) AS spend, COALESCE(SUM(${conv}), 0) AS conversions, COALESCE(SUM(link_clicks), 0) AS link_clicks, COALESCE(SUM(impressions), 0) AS impressions
         FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND ad_id IS NOT NULL
           AND date BETWEEN $2::date AND $3::date
         GROUP BY ad_id`,
        [clientId, scaleWindow.from, scaleWindow.to]
      )
      const quality = profile.checksLeadQuality && qualityTag ? await leadQualityByAd(clientId, qualityTag) : null
      let qualityRate: number | null = null
      if (quality) {
        const q = [...quality.values()].reduce((a, v) => ({ leads: a.leads + v.leads, good: a.good + v.good }), { leads: 0, good: 0 })
        qualityRate = q.leads >= QUALITY_MIN_LEADS * 2 ? q.good / q.leads : null
      }
      const minRoas = Math.max(t.iterateMinRoas ?? DEFAULT_ITERATE_MIN_ROAS, t.targetRoas ?? 0)
      for (const r of candidates) {
        const cpa = t.targetCpa[groupOf(r.audience)]!
        const pool = ads.filter((a) => Number(a.spend) >= cpa)
        const bar: ScaleBar = {
          targetCpa: cpa,
          conversion: profile.conversion,
          minRoas,
          medianConvRate: median(pool.filter((a) => Number(a.link_clicks) > 0).map((a) => (Number(a.conversions) / Number(a.link_clicks)) * 100)),
          medianLinkCtr: median(pool.filter((a) => Number(a.impressions) > 0).map((a) => (Number(a.link_clicks) / Number(a.impressions)) * 100)),
          qualityRate,
          qualityTag,
        }
        const stats: ScaleStats = {
          spend: Number(r.spend), conversions: Number(r.conversions), revenue: Number(r.revenue),
          linkClicks: Number(r.link_clicks), impressions: Number(r.impressions), quality: quality?.get(String(r.scale_ad_id)) ?? null,
        }
        const q = scaleQualifies(stats, bar)
        if (!q.ok) continue
        const source: Record<string, unknown> = { ...r }
        for (const k of ['spend', 'conversions', 'revenue', 'link_clicks', 'impressions', 'scale_ad_id']) delete source[k]
        out.push({ ...source, qualified: 'scale_proven', reason: q.reason })
      }
    }
  }
  type Entry = IterableWinner & Record<string, unknown> & { qualified: 'test_winner' | 'scale_proven'; reason: string; instruction: string; how: string }
  return out.map((r) => ({ ...r, instruction: ITERATE_INSTRUCTION, how: ITERATE_HOW }) as unknown as Entry)
}
