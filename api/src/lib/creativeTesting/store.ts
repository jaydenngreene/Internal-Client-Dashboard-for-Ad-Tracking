import { parseProductUrl } from './productImages'
import { addDays, etToday } from '../metrics/etDate'
import { windowEndingYesterday } from '../metrics/windows'
import { CONVERSION_COLUMN, CONVERSION_WORD, ConversionEvent, QUALITY_MIN_LEADS, TestingProfile, testingProfile } from './businessType'
import { checkElements, checkElementVariety } from './elements'
import { db } from '../../db'
import { getClientTarget } from '../recommendations/targets'
import { runShopifyQL, shopifyAuth } from '../../jobs/shopifyAnalytics/run'
import { MonthlyPlan, monthlyPlan, resolveInputs, ResolvedInputs, TestMode } from './plan'
import {
  Audience, AUDIENCES, Format, FORMATS, Hook, HOOKS, isTestAdName, isValidName, iterationAdName, iterationAdsetName, testAdName, testAdsetName, weekCode,
} from './naming'
import { checkAgainstLog, checkInsideAdset, closestExisting, ConceptShape, differingDimensions, formatAllowed, Presentation, PRESENTATIONS } from './uniqueness'
import { judge, linkCtr, median, Decision } from './decisions'
import { adsetDailyBudget, iterationAdsWanted, MAX_ITERATION_ADS, MIN_ITERATION_ADS, MIN_SLOTS, normalMaxSlots } from './plan'
import { scoreAdsetsSafely } from './scoringStore'
import { checkIterations, DEFAULT_ITERATE_MIN_ROAS, IterableWinner, IterationAd, listIterationsDue } from './iterate'

// Creative testing data layer (2026-12-11): settings, plan math, angle bank,
// concept log with Meta results, and batch intake with every hard check run
// in code before anything is saved or sent to Slack.

export interface CreativeSettings {
  client_id: string
  enabled: boolean
  brand_code: string | null
  cold_test_budget: number | null
  cold_target_cpa: number | null
  rt_enabled: boolean
  rt_test_budget: number | null
  rt_target_cpa: number | null
  target_roas: number | null
  launch_weekday: number
  regulated: boolean
  comparison_approved: boolean
  exclude_purchasers: boolean
  countries: string[]
  min_age: number
  pixel_id: string | null
  page_id: string | null
  instagram_actor_id: string | null
  image_model: string
  test_mode: TestMode
  /** A SCALE ad's 14-day ROAS must reach max(this, target_roas) to be iterated (purchase-based clients). */
  iterate_min_roas: number
  /** Weekly plan switchover: when on, a batch builds only strategist-approved plan concepts. Off until approved. */
  plan_required: boolean
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v))

export async function getSettings(clientId: string): Promise<CreativeSettings> {
  const { rows } = await db.query<Record<string, unknown>>(`SELECT * FROM creative_settings WHERE client_id = $1`, [clientId])
  const r = rows[0] ?? {}
  return {
    client_id: clientId,
    enabled: Boolean(r.enabled),
    brand_code: (r.brand_code as string) ?? null,
    cold_test_budget: num(r.cold_test_budget),
    cold_target_cpa: num(r.cold_target_cpa),
    rt_enabled: Boolean(r.rt_enabled),
    rt_test_budget: num(r.rt_test_budget),
    rt_target_cpa: num(r.rt_target_cpa),
    target_roas: num(r.target_roas),
    launch_weekday: r.launch_weekday === undefined ? 1 : Number(r.launch_weekday),
    regulated: Boolean(r.regulated),
    comparison_approved: Boolean(r.comparison_approved),
    exclude_purchasers: Boolean(r.exclude_purchasers),
    countries: (r.countries as string[]) ?? ['US'],
    min_age: r.min_age === undefined ? 18 : Number(r.min_age),
    pixel_id: (r.pixel_id as string) ?? null,
    page_id: (r.page_id as string) ?? null,
    instagram_actor_id: (r.instagram_actor_id as string) ?? null,
    image_model: (r.image_model as string) ?? 'nano_banana_3',
    test_mode: r.test_mode === 'volume' ? 'volume' : 'standard',
    iterate_min_roas: num(r.iterate_min_roas) ?? DEFAULT_ITERATE_MIN_ROAS,
    plan_required: Boolean(r.plan_required),
  }
}

export interface PlanView {
  audience: 'COLD' | 'RT'
  inputs: ResolvedInputs
  plan: MonthlyPlan | null
  /** Ads on the iterate list for this audience group (each gets 2-3 new hooks). */
  iterateDue: number
}

// Step 1 for one audience group, from settings with Kado's fallbacks.
export async function getPlan(
  clientId: string,
  s: CreativeSettings,
  group: 'COLD' | 'RT',
  opts: { previewCpa?: number | null } = {}
): Promise<PlanView> {
  // COLD target (2026-12-16): for purchase clients, the rulebook target
  // (manual ROAS or CPA, else the last 30 settled days without tests, else
  // none), the same number every other Kado card uses; cold_target_cpa is not
  // read. The rulebook counts purchases only, so lead and booked-call clients
  // keep the 30-day CPA on their own conversion, then cold_target_cpa.
  // Retargeting keeps its own rt_target_cpa. previewCpa = the settings page's
  // "what if" CPA, never saved.
  const { profile } = await testingContext(clientId)
  const useRulebook = group === 'COLD' && profile.conversion === 'purchase'
  const target = useRulebook ? await getClientTarget(clientId) : null
  // Whitelisted column by business type, never user input.
  const conv = CONVERSION_COLUMN[profile.conversion]
  // ET windows ending yesterday (today's spend is still coming in): 30 days and 3 days.
  const w30 = windowEndingYesterday(30)
  const w3 = windowEndingYesterday(3)
  const { rows } = await db.query<{ spend30: string; spend3: string; conv30: string; first: string | null }>(
    `SELECT COALESCE(SUM(spend) FILTER (WHERE date >= $2::date), 0) AS spend30,
            COALESCE(SUM(spend) FILTER (WHERE date >= $3::date), 0) AS spend3,
            COALESCE(SUM(${conv}) FILTER (WHERE date >= $2::date), 0) AS conv30,
            MIN(date) FILTER (WHERE spend > 0)::text AS first
     FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND date <= $4::date`,
    [clientId, w30.from, w3.from, w30.to]
  )
  const r = rows[0]
  const spend30 = Number(r?.spend30 ?? 0)
  const conv30 = Number(r?.conv30 ?? 0)
  const preview = group === 'COLD' && opts.previewCpa ? opts.previewCpa : null
  const oldWay = group === 'COLD' && !useRulebook && !preview
  const inputs = resolveInputs({
    goalCpa: group === 'COLD' ? preview ?? (useRulebook ? target?.targetCpa ?? null : s.cold_target_cpa) : s.rt_target_cpa,
    actualCpa30d: oldWay && conv30 > 0 ? spend30 / conv30 : null,
    hasThirtyDaysOfData: oldWay && !!r?.first && r.first <= w30.from && conv30 > 0,
    testBudget: group === 'COLD' ? s.cold_test_budget : s.rt_test_budget,
    dailySpendRecent: group === 'COLD' ? Number(r?.spend3 ?? 0) / 3 : null,
    ...(preview ? { targetLabel: null } : useRulebook ? { targetLabel: target?.label ?? null } : {}),
  })
  if (!inputs.targetCpa || !inputs.testBudget) return { audience: group, inputs, plan: null, iterateDue: 0 }
  // Iterations are paid for first, in their own ad set (plan.ts monthlyPlan).
  const due = await listIterationsDue(
    clientId,
    { targetCpa: { COLD: group === 'COLD' ? inputs.targetCpa : null, RT: group === 'RT' ? inputs.targetCpa : null }, targetRoas: s.target_roas, iterateMinRoas: s.iterate_min_roas },
    group
  )
  const plan = monthlyPlan(inputs.testBudget, inputs.targetCpa, s.test_mode, iterationAdsWanted(due.length))
  return { audience: group, inputs, plan, iterateDue: due.length }
}

// ---------- Angle bank ----------

export const ANGLE_TYPES = ['pain', 'desire', 'objection', 'use_case', 'identity', 'comparison', 'social_proof', 'gifting', 'seasonal'] as const

export const ANGLE_SOURCES = ['own_winner', 'customer_voice', 'competitor', 'trend', 'strategist'] as const
export const EVIDENCE_KINDS = ['kado', 'review', 'competitor', 'trend', 'strategist'] as const

/** One piece of proof behind an angle. Review quotes name the reviewer as first name + last initial at most. */
export interface Evidence {
  kind: (typeof EVIDENCE_KINDS)[number]
  text: string
  url?: string
  product?: string
  date?: string
}

export interface AngleInput {
  name: string
  angle_type: (typeof ANGLE_TYPES)[number]
  core_message: string
  ica_segment?: string | null
  notes?: string | null
  /** Where the angle came from. Optional, so today's calls keep working. */
  source?: (typeof ANGLE_SOURCES)[number]
  evidence?: Evidence[]
  /** 'proposed' = research suggests it; no batch can use it until a strategist accepts it. */
  status?: 'proposed'
  proposed_by?: string
}

export function validateEvidence(e: Evidence[] | undefined, where: string): string | null {
  if (e === undefined) return null
  if (!Array.isArray(e) || e.length > 20) return `${where}: evidence must be a list of at most 20`
  for (const x of e) {
    if (!x || !EVIDENCE_KINDS.includes(x.kind)) return `${where}: evidence kind must be one of: ${EVIDENCE_KINDS.join(', ')}`
    if (typeof x.text !== 'string' || !x.text.trim() || x.text.length > 1000) return `${where}: evidence text required, 1000 characters at most`
    if (x.url !== undefined && !/^https?:\/\//.test(String(x.url))) return `${where}: evidence url must be a web link`
    if (x.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(x.date))) return `${where}: evidence date must be YYYY-MM-DD`
  }
  return null
}

export function validateAngle(a: AngleInput): string | null {
  if (!a || typeof a.name !== 'string' || !a.name.trim()) return 'angle name required'
  if (!ANGLE_TYPES.includes(a.angle_type)) return `angle_type must be one of: ${ANGLE_TYPES.join(', ')}`
  if (typeof a.core_message !== 'string' || !a.core_message.trim()) return `angle "${a.name}" needs a one sentence core_message`
  if (a.source !== undefined && !ANGLE_SOURCES.includes(a.source)) return `angle "${a.name}": source must be one of: ${ANGLE_SOURCES.join(', ')}`
  if (a.status !== undefined && a.status !== 'proposed') return `angle "${a.name}": status can only be "proposed" (or left out)`
  if (a.status === 'proposed' && !a.evidence?.length) return `angle "${a.name}": a proposed angle needs evidence`
  return validateEvidence(a.evidence, `angle "${a.name}"`)
}

// New angles enter as untested, or as proposed when research suggests them.
// Existing ones keep their status and source; only the wording and notes can
// change here, and new evidence is added. Status changes come from results
// and from a strategist accepting a proposed angle.
export async function upsertAngles(clientId: string, angles: AngleInput[]): Promise<void> {
  for (const a of angles) {
    await db.query(
      `INSERT INTO creative_angles (client_id, name, angle_type, core_message, ica_segment, notes, status, source, evidence, proposed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
       ON CONFLICT (client_id, name) DO UPDATE SET
         angle_type = EXCLUDED.angle_type, core_message = EXCLUDED.core_message,
         ica_segment = EXCLUDED.ica_segment, notes = COALESCE(EXCLUDED.notes, creative_angles.notes),
         source = COALESCE(creative_angles.source, EXCLUDED.source),
         evidence = creative_angles.evidence || EXCLUDED.evidence`,
      [
        clientId, a.name.trim(), a.angle_type, a.core_message.trim(), a.ica_segment ?? null, a.notes ?? null,
        a.status === 'proposed' ? 'proposed' : 'untested', a.source ?? null, JSON.stringify(a.evidence ?? []), a.proposed_by ?? null,
      ]
    )
  }
}

/** Adds proof to an angle. Returns false if the angle isn't this client's. */
export async function addAngleEvidence(clientId: string, angleId: string, evidence: Evidence[]): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE creative_angles SET evidence = evidence || $3::jsonb WHERE id = $1 AND client_id = $2`,
    [angleId, clientId, JSON.stringify(evidence)]
  )
  return (rowCount ?? 0) > 0
}

export async function listAngles(clientId: string) {
  const { rows } = await db.query(
    `SELECT a.id, a.name, a.angle_type, a.core_message, a.ica_segment, a.status, a.first_tested_week, a.retired_at::text AS retired_at, a.notes,
            a.source, a.evidence,
            COUNT(c.id) FILTER (WHERE c.meta_ad_id IS NOT NULL) AS ads_made,
            COUNT(c.id) FILTER (WHERE c.result = 'winner') AS winners,
            COUNT(DISTINCT s.launch_date) FILTER (WHERE s.status IN ('live', 'manual_done', 'ended')) AS weeks_run,
            (MAX(c.launch_date) FILTER (WHERE c.result = 'winner'))::text AS last_winner_date
     FROM creative_angles a
     LEFT JOIN creative_concepts c ON c.angle_id = a.id
     LEFT JOIN creative_adsets s ON s.angle_id = a.id AND s.kind = 'test'
     WHERE a.client_id = $1
     GROUP BY a.id ORDER BY a.status, a.name`,
    [clientId]
  )
  return rows.map((r) => {
    const made = Number(r.ads_made)
    const winners = Number(r.winners)
    return { ...r, ads_made: made, winners, weeks_run: Number(r.weeks_run), win_rate: made ? Math.round((winners / made) * 1000) / 10 : null }
  })
}

// ---------- Concept log with results ----------

export interface ConceptRow {
  concept_id: string
  audience: Audience
  angle: string | null
  format: Format
  hook_type: Hook
  presentation: Presentation
  scene: string | null
  offer_framing: string
  products: { handle: string }[]
  meta_ad_id: string | null
  result: 'winner' | 'watch' | 'killed' | 'unread' | 'rejected_by_meta' | null
  watch_since: string | null
  launch_date?: string | null
  elements?: string[]
  graduated_at?: string | null
  id?: string
  [k: string]: unknown
}

// Results come from Meta's own numbers on the ad (what Ads Manager shows),
// matched by Meta ad id, or by ad name for an ad the media buyer uploaded by
// hand under the same name.
/** The client's business type rules for testing, and its lead quality tag. */
export async function testingContext(clientId: string): Promise<{ profile: TestingProfile; qualityTag: string | null }> {
  const { rows } = await db.query<{ niche: string | null; conversion_event: ConversionEvent | null; quality_tag: string | null }>(
    `SELECT c.niche, s.conversion_event, NULLIF(TRIM(s.quality_tag), '') AS quality_tag
     FROM clients c LEFT JOIN creative_settings s ON s.client_id = c.id WHERE c.id = $1`,
    [clientId]
  )
  const profile = testingProfile(rows[0]?.niche, rows[0]?.conversion_event)
  return { profile, qualityTag: profile.checksLeadQuality ? rows[0]?.quality_tag ?? null : null }
}

/**
 * Leads traced to each Meta ad (the lead's last ad click before it opted in,
 * through the visitor's sessions) and how many got the quality tag in
 * GoHighLevel (sent through Kado's tag webhook). Last 90 days.
 */
export async function leadQualityByAd(clientId: string, tag: string): Promise<Map<string, { leads: number; good: number }>> {
  const { rows } = await db.query<{ ad_id: string; leads: string; good: string }>(
    `WITH traced AS (
       SELECT DISTINCT ON (l.email) l.email, s.utm_content AS ad_id
       FROM leads l
       JOIN identities i ON i.client_id = l.client_id AND i.email = l.email
       JOIN sessions s ON s.visitor_id = i.visitor_id AND s.utm_content IS NOT NULL
         AND s.started_at <= l.created_at AND s.started_at >= l.created_at - INTERVAL '30 days'
       WHERE l.client_id = $1 AND l.created_at >= NOW() - INTERVAL '90 days'
       ORDER BY l.email, s.started_at DESC
     )
     SELECT t.ad_id, COUNT(*) AS leads,
            COUNT(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM lead_tags lt JOIN tags g ON g.id = lt.tag_id
              WHERE lt.client_id = $1 AND lt.email = t.email AND LOWER(g.name) = LOWER($2))) AS good
     FROM traced t GROUP BY t.ad_id`,
    [clientId, tag]
  )
  return new Map(rows.map((r) => [r.ad_id, { leads: Number(r.leads), good: Number(r.good) }]))
}

export async function listConcepts(clientId: string) {
  const { profile, qualityTag } = await testingContext(clientId)
  // Whitelisted column: purchases, leads or booked calls, by business type.
  const conv = CONVERSION_COLUMN[profile.conversion]
  const quality = qualityTag ? await leadQualityByAd(clientId, qualityTag) : null
  const { rows } = await db.query<ConceptRow & Record<string, unknown>>(
    `SELECT c.*, c.watch_since::text AS watch_since, c.launch_date::text AS launch_date, a.name AS angle, s.name AS adset_name, s.status AS adset_status,
            COALESCE(r.spend, 0) AS spend, COALESCE(r.impressions, 0) AS impressions, COALESCE(r.link_clicks, 0) AS link_clicks,
            COALESCE(r.add_to_carts, 0) AS add_to_carts, COALESCE(r.purchases, 0) AS purchases, COALESCE(r.revenue, 0) AS revenue,
            COALESCE(r.recent_spend, 0) AS recent_spend, COALESCE(r.recent_purchases, 0) AS recent_purchases, COALESCE(r.recent_revenue, 0) AS recent_revenue
     FROM creative_concepts c
     LEFT JOIN creative_angles a ON a.id = c.angle_id
     LEFT JOIN creative_adsets s ON s.id = c.adset_id
     LEFT JOIN LATERAL (
       SELECT SUM(spend) AS spend, SUM(impressions) AS impressions, SUM(link_clicks) AS link_clicks,
              SUM(add_to_carts) AS add_to_carts, SUM(${conv}) AS purchases, SUM(platform_purchase_value) AS revenue,
              SUM(spend) FILTER (WHERE ac.date >= $2::date) AS recent_spend,
              SUM(${conv}) FILTER (WHERE ac.date >= $2::date) AS recent_purchases,
              SUM(platform_purchase_value) FILTER (WHERE ac.date >= $2::date) AS recent_revenue
       FROM ad_costs ac
       WHERE ac.client_id = c.client_id AND ac.platform = 'facebook_ads'
         AND (ac.ad_id = c.meta_ad_id OR (c.meta_ad_id IS NULL AND LOWER(ac.ad_name) = LOWER(c.concept_id)))
     ) r ON TRUE
     WHERE c.client_id = $1
     ORDER BY c.created_at DESC`,
    [clientId, addDays(etToday(), -3)]
  )
  return rows.map((r) => {
    const spend = Number(r.spend)
    const purchases = Number(r.purchases)
    const clicks = Number(r.link_clicks)
    return {
      ...r,
      spend,
      impressions: Number(r.impressions),
      link_clicks: clicks,
      add_to_carts: Number(r.add_to_carts),
      purchases,
      revenue: Number(r.revenue),
      recent: { spend: Number(r.recent_spend), purchases: Number(r.recent_purchases), revenue: Number(r.recent_revenue) },
      quality: quality && r.meta_ad_id ? quality.get(String(r.meta_ad_id)) ?? null : null,
      link_ctr: linkCtr({ linkClicks: clicks, impressions: Number(r.impressions) }),
      cpc: clicks > 0 ? Math.round((spend / clicks) * 100) / 100 : null,
      cpm: Number(r.impressions) > 0 ? Math.round((spend / Number(r.impressions)) * 100000) / 100 : null,
      cpa: purchases > 0 ? Math.round((spend / purchases) * 100) / 100 : null,
    }
  })
}

/** Step 6 verdict for every launched concept that has no final result yet. */
export function judgeAll(
  concepts: Awaited<ReturnType<typeof listConcepts>>,
  bars: Record<'COLD' | 'RT', { targetCpa: number | null; targetRoas: number | null; mode?: TestMode }>,
  today: string,
  ctx?: { profile: TestingProfile; qualityTag: string | null }
): (Awaited<ReturnType<typeof listConcepts>>[number] & { decision: Decision | null })[] {
  // Account-wide share of traced leads that got the quality tag (the bar an ad is compared with).
  const q = concepts.reduce((a, c) => (c.quality ? { leads: a.leads + c.quality.leads, good: a.good + c.quality.good } : a), { leads: 0, good: 0 })
  const qualityRate = ctx?.qualityTag && q.leads >= QUALITY_MIN_LEADS * 2 ? q.good / q.leads : null
  const extra = ctx
    ? { minDaysBeforeKill: ctx.profile.minDaysBeforeKill, words: CONVERSION_WORD[ctx.profile.conversion], qualityRate, qualityTag: ctx.qualityTag }
    : {}
  const byGroup = (a: string) => (a === 'COLD' ? 'COLD' : 'RT') as 'COLD' | 'RT'
  const medians: Record<string, number | null> = {}
  for (const g of ['COLD', 'RT'] as const) {
    const cpa = bars[g].targetCpa
    medians[g] = cpa
      ? median(concepts.filter((c) => byGroup(c.audience) === g && c.spend >= cpa && c.link_ctr !== null).map((c) => c.link_ctr as number))
      : null
  }
  return concepts.map((c) => {
    const g = byGroup(c.audience)
    const bar = bars[g]
    const live = c.meta_ad_id || c.spend > 0
    if (!live || !bar.targetCpa || c.result === 'killed' || c.result === 'winner' || c.result === 'unread' || c.result === 'rejected_by_meta') return { ...c, decision: null }
    return {
      ...c,
      decision: judge(
        {
          spend: c.spend, purchases: c.purchases, revenue: c.revenue, impressions: c.impressions, linkClicks: c.link_clicks,
          addToCarts: c.add_to_carts, watchSince: c.watch_since ?? null, launchDate: c.launch_date ?? null, recent: c.recent, quality: c.quality,
        },
        { targetCpa: bar.targetCpa, targetRoas: bar.targetRoas, medianLinkCtr: medians[g], today, mode: bar.mode, ...extra }
      ),
    }
  })
}

// ---------- Top sellers (Shopify, through Kado's app) ----------

export async function topSellers(clientId: string, days: 14 | 30, limit = 10) {
  const auth = await shopifyAuth(clientId)
  if (!auth) return null
  const rows = await runShopifyQL(
    auth.domain,
    auth.token,
    `FROM sales SHOW net_items_sold, gross_sales GROUP BY product_title SINCE -${days}d UNTIL today ORDER BY net_items_sold DESC LIMIT ${limit}`
  )
  return (rows ?? [])
    .map((r) => ({ title: String(r.product_title ?? ''), units: Number(r.net_items_sold ?? 0), grossSales: Number(r.gross_sales ?? 0) }))
    .filter((r) => r.title && r.units > 0)
}

// ---------- Batch intake ----------

export interface BatchAdInput {
  format: Format
  hook: Hook
  ica_segment?: string
  awareness: 'unaware' | 'problem_aware' | 'solution_aware' | 'product_aware' | 'most_aware'
  concept: string
  on_image_headline: string
  primary_text: string
  ad_headline: string
  ad_description: string
  presentation: Presentation
  background_hex?: string | null
  scene?: string | null
  offer_framing?: string
  products: { handle: string; title: string; url: string }[]
  landing_url: string
  compliance: 'pass' | 'revised' | 'needs_client_approval'
  compliance_note?: string | null
  /** Volume mode: the concept_id of an unread ad being relaunched (once). */
  relaunch_of?: string | null
  /** Every other line of text on the ad (tagline, domain, "Shop Now", "Black owned", catalog claim), exactly as written. */
  on_image_extra?: string[]
  /** Which design elements this ad carries (elements.ts): the variables being tested. */
  elements?: string[]
  /** Winner iteration: the winner's concept_id. Same image, new hooks (iterate.ts). */
  iterates_concept_id?: string | null
}
export interface BatchAdsetInput {
  slot: number
  angle: string
  ads: BatchAdInput[]
}
export interface BatchInput {
  launch_date: string
  audience: Audience
  /** Unique concepts, one ad set per angle slot. */
  adsets: BatchAdsetInput[]
  /**
   * This week's iterations (2-3 new hooks on each ad from the iterate list,
   * same image). Kado puts them in their own ad set, T_<week>_<audience>_ITER,
   * apart from the angle slots. Each needs iterates_concept_id.
   */
  iterations?: BatchAdInput[]
}

const HEX_RE = /^#[0-9A-Fa-f]{6}$/
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length

export interface CheckedAd extends BatchAdInput {
  concept_id: string
  closest: { conceptId: string; differs: string[] } | null
  /** Iterations: the source ad's angle (the ad set itself has none). */
  angle_id?: string | null
}
export interface CheckedAdset {
  name: string
  /** Angle slot 1 to 6; null for the iteration ad set. */
  slot: number | null
  is_iteration: boolean
  angle: string
  angle_id: string | null
  daily_budget: number | null
  ads: CheckedAd[]
}
export interface BatchCheck {
  ok: boolean
  errors: string[]
  warnings: string[]
  adsets: CheckedAdset[]
  plan: PlanView
}

const dateWeekday = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay()

/**
 * Products as {handle, title, url}, whatever shape they came in: a product
 * link, or just a name when the ad shows one product and lands on its page.
 * The image step matches photos to these handles, so a bad one is refused
 * here, before any image is made (2026-12-12: a plain name got saved and
 * blocked the ad's own product photo).
 */
export function readProducts(input: unknown, landingUrl: string): { products: BatchAdInput['products']; bad: string[] } {
  const list = Array.isArray(input) ? input : []
  const landing = parseProductUrl(String(landingUrl ?? ''))
  const bad: string[] = []
  const products = list.flatMap((raw) => {
    const p = (typeof raw === 'string' ? (parseProductUrl(raw) ? { url: raw } : { title: raw }) : raw ?? {}) as { handle?: string; title?: string; url?: string }
    const handle = p.handle?.trim() || parseProductUrl(p.url ?? '')?.handle || (list.length === 1 ? landing?.handle : undefined)
    if (!handle) { bad.push(p.title || JSON.stringify(raw)); return [] }
    return [{ handle, title: p.title?.trim() || handle, url: p.url || (landing ? `${landing.origin}/products/${handle}` : landingUrl) }]
  })
  return { products, bad }
}

/** Checks on one ad's own fields, the same for weekly tests, iterations and new versions of a winner. */
export function checkAdFields(
  ad: BatchAdInput, at: string, s: Pick<CreativeSettings, 'regulated' | 'comparison_approved'>
): { errors: string[]; warnings: string[]; unusable: boolean } {
  const errors: string[] = []
  const warnings: string[] = []
  if (!(ad?.format in FORMATS)) { errors.push(`${at}: unknown format "${ad?.format}".`); return { errors, warnings, unusable: true } }
  if (!(ad.hook in HOOKS)) { errors.push(`${at}: unknown hook "${ad.hook}".`); return { errors, warnings, unusable: true } }
  if (!PRESENTATIONS.includes(ad.presentation)) errors.push(`${at}: presentation must be one of ${PRESENTATIONS.join(', ')}.`)
  const blocked = formatAllowed(ad.format, { regulated: s.regulated, comparisonApproved: s.comparison_approved })
  if (blocked) errors.push(`${at}: ${blocked}`)
  for (const f of ['concept', 'on_image_headline', 'primary_text', 'ad_headline', 'ad_description', 'landing_url'] as const) {
    if (typeof ad[f] !== 'string' || !ad[f].trim()) errors.push(`${at}: ${f} required.`)
  }
  if (typeof ad.on_image_headline === 'string' && words(ad.on_image_headline) > 8) errors.push(`${at}: on-image headline is ${words(ad.on_image_headline)} words; 8 at most.`)
  if (typeof ad.primary_text === 'string' && ad.primary_text.split('\n').filter((l) => l.trim()).length > 3) warnings.push(`${at}: primary text runs past 3 lines before "See more".`)
  if (!ad.scene && !(ad.background_hex && HEX_RE.test(ad.background_hex))) errors.push(`${at}: a solid background needs background_hex like #0B1D4F (or set a scene).`)
  if (!/^https:\/\//.test(ad.landing_url ?? '')) errors.push(`${at}: landing_url must be an https link.`)
  if (!Array.isArray(ad.products) || ad.products.length === 0) errors.push(`${at}: products required (the real product shown).`)
  else {
    const r = readProducts(ad.products, ad.landing_url)
    for (const b of r.bad) errors.push(`${at}: product "${b}" needs its handle and link: {"handle","title","url"}.`)
    ad.products = r.products
  }
  if (!['pass', 'revised', 'needs_client_approval'].includes(ad.compliance)) errors.push(`${at}: compliance must be pass, revised or needs_client_approval.`)
  if (ad.compliance === 'revised' && !ad.compliance_note) errors.push(`${at}: say what changed in compliance_note.`)
  if (ad.compliance === 'needs_client_approval') warnings.push(`${at}: needs client approval before launch.`)
  const extra = Array.isArray(ad.on_image_extra) ? ad.on_image_extra.map((l) => String(l).trim()).filter(Boolean) : []
  if (ad.on_image_extra !== undefined && !Array.isArray(ad.on_image_extra)) errors.push(`${at}: on_image_extra must be a list of lines.`)
  if (extra.length > 4) errors.push(`${at}: ${extra.length} extra lines on the image; 4 at most besides the headline.`)
  for (const l of extra) if (words(l) > 8) errors.push(`${at}: on-image line "${l}" is ${words(l)} words; 8 at most.`)
  for (const e of checkElements(ad.elements, extra, ad.landing_url ?? '')) errors.push(`${at}: ${e}.`)
  return { errors, warnings, unusable: false }
}

/** Runs every hard check from the spec. Saves nothing. */
export async function checkBatch(clientId: string, b: BatchInput): Promise<BatchCheck> {
  const errors: string[] = []
  const warnings: string[] = []
  const s = await getSettings(clientId)
  const group = b?.audience === 'COLD' ? 'COLD' : 'RT'
  const plan = await getPlan(clientId, s, group)
  const out: CheckedAdset[] = []
  const fail = (e: string) => ({ ok: false, errors: [e], warnings, adsets: out, plan })

  if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.launch_date ?? '')) return fail('launch_date must be YYYY-MM-DD')
  if (!AUDIENCES.includes(b.audience)) return fail(`audience must be one of: ${AUDIENCES.join(', ')}`)
  if (b.audience !== 'COLD' && !s.rt_enabled) return fail('Retargeting testing is off for this client (COLD only).')
  if (b.adsets !== undefined && !Array.isArray(b.adsets)) return fail('adsets must be a list')
  if (b.iterations !== undefined && b.iterations !== null && !Array.isArray(b.iterations)) return fail('iterations must be a list of ads')
  const adsetsIn = Array.isArray(b.adsets) ? b.adsets : []
  const iterIn = Array.isArray(b.iterations) ? b.iterations : []
  if (adsetsIn.length === 0 && iterIn.length === 0) return fail('adsets required (and/or iterations)')
  if (dateWeekday(b.launch_date) !== s.launch_weekday) errors.push(`launch_date ${b.launch_date} is not this client's launch weekday (${s.launch_weekday}, 0 = Sunday).`)
  if (!plan.plan) return fail(`No plan: ${plan.inputs.notes.join(' ')}`)
  const targetCpa = plan.inputs.targetCpa!
  // Unique slots are sized after this week's iterations are paid for. A batch
  // that carries no iterations gets the whole test budget for unique slots.
  const p = iterIn.length || plan.plan.iterations.ads === 0 ? plan.plan : monthlyPlan(plan.inputs.testBudget!, targetCpa, s.test_mode)
  if (!iterIn.length && plan.plan.iterations.ads > 0) {
    warnings.push(`${plan.iterateDue} ad(s) are on the iterate list but this batch has no iterations. Add 2-3 new hooks on each in iterations.`)
  }
  const weekly = p.weekly ?? p.tooLow!.biweekly
  if (!p.weekly) {
    // Too low for weekly testing (Step 1): 2 angles x 3 ads every two weeks,
    // enforced here so no one has to remember the cadence. A redo shares its
    // batch's launch date, so the same date never counts as too soon.
    warnings.push(`Budget is too low for weekly testing, so this client tests 2 angles x 3 ads every two weeks. Weekly needs a test budget of $${p.tooLow!.budgetFor2x3Weekly}/month.`)
    const { rows: recent } = await db.query<{ launch_date: string }>(
      `SELECT DISTINCT launch_date::text AS launch_date FROM creative_adsets
       WHERE client_id = $1 AND kind = 'test' AND status <> 'rejected' AND audience = $2 AND variation_request_id IS NULL
         AND launch_date <> $3::date AND ABS(launch_date - $3::date) < 14`,
      [clientId, b.audience, b.launch_date]
    )
    if (recent.length) errors.push(`This client tests every two weeks, and a batch already launches ${recent[0].launch_date}. The next batch can launch 14 days after it.`)
  }

  const totalAds = adsetsIn.reduce((n, a) => n + (a?.ads?.length ?? 0), 0)
  const capacity = Math.max(p.weeklyCapacity, weekly.total)
  if (totalAds > capacity) errors.push(`${totalAds} unique ads is over this week's capacity of ${capacity}. ${p.angleRule.reason}`)
  // Slots come from the budget and target CPA only (plan.ts angleRule).
  const maxSlots = Math.max(MIN_SLOTS, normalMaxSlots(capacity))
  if (adsetsIn.length > maxSlots) errors.push(`${adsetsIn.length} angle slots is over the maximum of ${maxSlots}. ${p.angleRule.reason}`)

  // Iterations: their own ad set, paid for before the unique slots (plan.ts).
  if (iterIn.length) {
    const it = plan.plan.iterations
    if (it.waiting) errors.push(`Iterations can't run this week. ${it.reason}`)
    else if (it.ads > 0 && iterIn.length > it.ads) errors.push(`${iterIn.length} iteration ads is over this week's ${it.ads}. ${it.reason}`)
    if (iterIn.length > MAX_ITERATION_ADS) errors.push(`${iterIn.length} iteration ads; the iteration ad set takes ${MAX_ITERATION_ADS} at most.`)
    if (iterIn.length < MIN_ITERATION_ADS) errors.push(`1 iteration ad; the iteration ad set takes ${MIN_ITERATION_ADS} to ${MAX_ITERATION_ADS} (2-3 new hooks on each ad).`)
  }

  const { rows: angleRows } = await db.query<{ id: string; name: string; status: string; retired_at: string | null }>(
    `SELECT id, name, status, retired_at::text FROM creative_angles WHERE client_id = $1`,
    [clientId]
  )
  const angleByName = new Map(angleRows.map((a) => [a.name.trim().toLowerCase(), a]))

  // The log every new ad is checked against: everything made or approved,
  // plus the earlier ads of this same batch.
  const { rows: logRows } = await db.query<{ concept_id: string; audience: Audience; angle: string | null; format: Format; hook_type: Hook; presentation: Presentation; scene: string | null; offer_framing: string; products: { handle: string }[]; iterates_concept_id: string | null }>(
    `SELECT c.concept_id, c.audience, a.name AS angle, c.format, c.hook_type, c.presentation, c.scene, c.offer_framing, c.products, c.iterates_concept_id
     FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id
     LEFT JOIN creative_adsets s ON s.id = c.adset_id
     WHERE c.client_id = $1 AND COALESCE(s.status, 'live') <> 'rejected'`,
    [clientId]
  )
  const log: ConceptShape[] = logRows.map((r) => ({
    conceptId: r.concept_id, audience: r.audience, angle: r.angle ?? '', format: r.format, hook: r.hook_type,
    presentation: r.presentation, scene: r.scene, offer: r.offer_framing, products: (r.products ?? []).map((x) => x.handle),
    family: (r.iterates_concept_id ?? r.concept_id).toLowerCase(),
  }))
  const existingIds = new Set(log.map((l) => l.conceptId.toLowerCase()))
  const slots = new Set<number>()

  // Unread ads (volume mode) that can still be relaunched: once, in a later batch.
  const { rows: unreadRows } = await db.query<{ concept_id: string; launch_date: string }>(
    `SELECT c.concept_id, c.launch_date::text AS launch_date FROM creative_concepts c
     WHERE c.client_id = $1 AND c.result = 'unread'
       AND NOT EXISTS (SELECT 1 FROM creative_concepts r WHERE r.client_id = c.client_id AND lower(r.relaunch_of) = lower(c.concept_id))`,
    [clientId]
  )
  const relaunchable = new Map(unreadRows.map((r) => [r.concept_id.toLowerCase(), r]))
  const relaunchedHere = new Set<string>()
  // Iterations: same image, new hooks, only on ads from the iterate list (iterate.ts).
  const iterationAds: IterationAd[] = []
  const sources = new Map<string, IterableWinner & Record<string, unknown>>()
  if (iterIn.length) {
    const due = await listIterationsDue(
      clientId,
      { targetCpa: { COLD: group === 'COLD' ? targetCpa : null, RT: group === 'RT' ? targetCpa : null }, targetRoas: s.target_roas, iterateMinRoas: s.iterate_min_roas },
      group
    )
    for (const d of due) sources.set(String(d.concept_id).toLowerCase(), d)
  }

  // Angle slots first, then the week's iteration ad set.
  interface Group { where: string; iteration: boolean; slot: number | null; angleName: string; angleId: string | null; ads: BatchAdInput[] }
  const groups: Group[] = []
  for (const set of adsetsIn) {
    const where = `Slot A${set?.slot}`
    if (!Number.isInteger(set?.slot) || set.slot < 1 || set.slot > 6 || slots.has(set.slot)) { errors.push(`${where}: slot must be a unique number from 1 to 6.`); continue }
    slots.add(set.slot)
    const angle = angleByName.get(String(set.angle ?? '').trim().toLowerCase())
    if (!angle) errors.push(`${where}: angle "${set.angle}" is not in the angle bank. Add it first.`)
    else if (angle.status === 'retired') errors.push(`${where}: angle "${angle.name}" is retired. A retired angle can come back after 90 days only as a revisit.`)
    else if (angle.status === 'proposed') errors.push(`${where}: angle "${angle.name}" is only proposed. A creative strategist has to accept it before it can be tested.`)
    const n = set.ads?.length ?? 0
    if (n < 3 || n > 5) errors.push(`${where}: ${n} ads; an ad set takes 3 to 5.`)
    groups.push({ where, iteration: false, slot: set.slot, angleName: angle?.name ?? String(set.angle ?? ''), angleId: angle?.id ?? null, ads: Array.isArray(set.ads) ? set.ads : [] })
  }
  if (iterIn.length) groups.push({ where: 'Iterations', iteration: true, slot: null, angleName: '', angleId: null, ads: iterIn })

  for (const set of groups) {
    const where = set.where
    // Iteration ads: I<k> numbers each source ad, nn the hooks on it.
    const sourceIndex = new Map<string, { k: number; n: number }>()
    const shapes: ConceptShape[] = []
    const checked: CheckedAd[] = []
    const elementSets: string[][] = []
    ;set.ads.forEach((ad, i) => {
      const at = set.iteration ? `Iteration ${i + 1}` : `${where} ad ${i + 1}`
      const f = checkAdFields(ad, at, s)
      errors.push(...f.errors)
      warnings.push(...f.warnings)
      if (f.unusable) return
      elementSets.push(Array.isArray(ad.elements) ? ad.elements.map(String) : [])

      const iterKey = typeof ad.iterates_concept_id === 'string' ? ad.iterates_concept_id.trim().toLowerCase() : ''
      if (ad.iterates_concept_id !== undefined && ad.iterates_concept_id !== null && typeof ad.iterates_concept_id !== 'string') {
        errors.push(`${at}: iterates_concept_id must be the source ad's concept_id.`)
      }
      if (!set.iteration && iterKey) errors.push(`${at}: iterations go in the batch's iterations list (their own ad set), not in an angle slot.`)
      if (set.iteration && !iterKey) errors.push(`${at}: iterates_concept_id required (the concept_id of the ad from the iterate list).`)
      let conceptId: string
      let angleName = set.angleName
      let angleId = set.angleId
      if (set.iteration) {
        const idx = sourceIndex.get(iterKey) ?? { k: sourceIndex.size + 1, n: 0 }
        idx.n++
        sourceIndex.set(iterKey, idx)
        conceptId = iterationAdName({ launchDate: b.launch_date, audience: b.audience, source: idx.k, n: idx.n, format: ad.format, hook: ad.hook })
        const src = sources.get(iterKey)
        angleName = src?.angle ?? ''
        angleId = (src?.angle_id as string | null | undefined) ?? null
      } else {
        conceptId = testAdName({ launchDate: b.launch_date, audience: b.audience, slot: set.slot!, n: i + 1, format: ad.format, hook: ad.hook })
      }
      if (!isValidName(conceptId) || !isTestAdName(conceptId)) errors.push(`${at}: built an invalid name ${conceptId}.`)
      if (existingIds.has(conceptId.toLowerCase())) errors.push(`${at}: ${conceptId} already exists in the log.`)
      const shape: ConceptShape = {
        conceptId, audience: b.audience, angle: angleName, format: ad.format, hook: ad.hook,
        presentation: ad.presentation, scene: ad.scene ?? null, offer: ad.offer_framing ?? 'none', products: (ad.products ?? []).map((x) => x.handle),
      }
      // A relaunch is the same ad again, so it's only compared with everything else.
      let compareTo = log
      if (ad.relaunch_of) {
        const key = String(ad.relaunch_of).toLowerCase()
        const orig = relaunchable.get(key)
        if (s.test_mode !== 'volume') errors.push(`${at}: relaunching an unread ad is only for volume mode.`)
        else if (!orig) errors.push(`${at}: ${ad.relaunch_of} is not an unread ad that can be relaunched (only unread ads, and only once).`)
        else if (orig.launch_date >= b.launch_date) errors.push(`${at}: a relaunch has to go in a later batch than ${orig.launch_date}.`)
        else if (relaunchedHere.has(key)) errors.push(`${at}: ${ad.relaunch_of} is relaunched twice in this batch.`)
        relaunchedHere.add(key)
        compareTo = log.filter((l) => l.conceptId.toLowerCase() !== key)
      }
      if (set.iteration && typeof ad.iterates_concept_id === 'string' && iterKey) {
        // An iteration is the source ad's image with new hooks, so it's only
        // compared with ads outside the source's family.
        const key = iterKey
        shape.family = key
        // A winner that was itself an iteration: its own family shares the image too.
        const parent = log.find((l) => l.conceptId.toLowerCase() === key)?.family ?? key
        compareTo = compareTo.filter((l) => l.conceptId.toLowerCase() !== key && l.family !== key && l.family !== parent)
        iterationAds.push({
          at, iterates_concept_id: ad.iterates_concept_id.trim(), audience: b.audience, presentation: ad.presentation, scene: ad.scene ?? null,
          on_image_headline: String(ad.on_image_headline ?? ''), primary_text: String(ad.primary_text ?? ''), relaunch_of: ad.relaunch_of ?? null,
        })
      }
      const clash = checkAgainstLog(shape, compareTo)
      if (clash) errors.push(`${at}: ${clash}`)
      const closest = closestExisting(shape, compareTo)
      if (closest && closest.differs.length < 2) errors.push(`${at}: closest existing ad ${closest.conceptId} differs only on ${closest.differs.join(', ') || 'nothing'}. Write a new concept.`)
      shapes.push(shape)
      log.push(shape)
      checked.push({ ...ad, concept_id: conceptId, closest, angle_id: set.iteration ? angleId : null })
    })
    for (const e of checkInsideAdset(shapes)) errors.push(`${where}: ${e}`)
    const sameElements = checkElementVariety(elementSets)
    if (sameElements && !set.iteration) warnings.push(`${where}: ${sameElements}.`)

    out.push(
      set.iteration
        ? {
            name: iterationAdsetName({ launchDate: b.launch_date, audience: b.audience }),
            slot: null,
            is_iteration: true,
            angle: 'Iterations',
            angle_id: null,
            // Same per-ad math as any test ad: 2x target CPA each over the week.
            daily_budget: adsetDailyBudget(checked.length, targetCpa),
            ads: checked,
          }
        : {
            name: testAdsetName({ launchDate: b.launch_date, audience: b.audience, slot: set.slot!, angle: set.angleName }),
            slot: set.slot,
            is_iteration: false,
            angle: set.angleName,
            angle_id: set.angleId,
            // Volume mode splits the unique test budget evenly; standard gives each ad ~2x CPA over the week.
            daily_budget: p.mode === 'volume' ? p.adsetDailyBudget : adsetDailyBudget(checked.length, targetCpa),
            ads: checked,
          }
    )
  }
  if (iterationAds.length) {
    const it = checkIterations(iterationAds, sources)
    errors.push(...it.errors)
    warnings.push(...it.warnings)
  }
  return { ok: errors.length === 0, errors, warnings, adsets: out, plan }
}

/** Saves a checked batch: ad sets pending approval, one concept log row per ad. */
export async function saveBatch(clientId: string, b: BatchInput, checked: BatchCheck): Promise<{ adsetIds: string[] }> {
  if (!checked.ok) throw new Error('batch has errors')
  const ids: string[] = []
  for (const set of checked.adsets) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO creative_adsets (client_id, kind, name, audience, slot, angle_id, launch_date, daily_budget, is_iteration)
       VALUES ($1, 'test', $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [clientId, set.name, b.audience, set.slot, set.angle_id, b.launch_date, set.daily_budget, set.is_iteration]
    )
    ids.push(rows[0].id)
    if (set.angle_id) await db.query(
      `UPDATE creative_angles SET status = 'testing', first_tested_week = COALESCE(first_tested_week, $3)
       WHERE id = $1 AND client_id = $2 AND status = 'untested'`,
      [set.angle_id, clientId, weekCode(b.launch_date)]
    )
    for (const ad of set.ads) {
      await db.query(
        `INSERT INTO creative_concepts (client_id, concept_id, adset_id, launch_date, audience, angle_id, ica_segment, awareness, concept,
           format, hook_type, on_image_headline, primary_text, ad_headline, ad_description, presentation, background_hex, scene,
           offer_framing, products, landing_url, closest_concept_id, closest_differs, compliance, compliance_note, relaunch_of, on_image_extra, elements,
           iterates_concept_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,
           (SELECT w.concept_id FROM creative_concepts w WHERE w.client_id = $1 AND lower(w.concept_id) = lower($29) AND w.result = 'winner'))`,
        [
          clientId, ad.concept_id, rows[0].id, b.launch_date, b.audience, ad.angle_id ?? set.angle_id, ad.ica_segment ?? null, ad.awareness, ad.concept.trim(),
          ad.format, ad.hook, ad.on_image_headline.trim(), ad.primary_text.trim(), ad.ad_headline.trim(), ad.ad_description.trim(),
          ad.presentation, ad.background_hex ?? null, ad.scene ?? null, ad.offer_framing ?? 'none', JSON.stringify(ad.products),
          ad.landing_url, ad.closest?.conceptId ?? null, ad.closest?.differs ?? null, ad.compliance, ad.compliance_note ?? null,
          ad.relaunch_of ?? null,
          (ad.on_image_extra ?? []).map((l) => String(l).trim()).filter(Boolean),
          [...new Set((ad.elements ?? []).map(String))],
          typeof ad.iterates_concept_id === 'string' ? ad.iterates_concept_id.trim() : null,
        ]
      )
    }
  }
  // Pre-launch score on every new ad (advice only: a failure never stops the batch).
  await scoreAdsetsSafely(clientId, ids)
  return { adsetIds: ids }
}

// ---------- Rejected ad sets are redone, never scrapped (Jayden, 2026-12-11) ----------

export const REDO_FLAG_AFTER = 2 // flag the slot to the team after this many rejected rounds

/**
 * A team member rejected an ad set in Slack. It stays in the log as rejected
 * (renamed with _X<round> so the slot's names are free for the redo) and the
 * slot is owed a redo before launch.
 */
export async function rejectAdset(clientId: string, adsetId: string, note: string | null, by: string | null): Promise<void> {
  const { rows } = await db.query<{ name: string; redo_round: number; status: string }>(
    `SELECT name, redo_round, status FROM creative_adsets WHERE id = $1 AND client_id = $2`,
    [adsetId, clientId]
  )
  const set = rows[0]
  if (!set) throw new Error('ad set not found')
  if (set.status !== 'pending_approval') throw new Error(`ad set is ${set.status}, not waiting for approval`)
  const suffix = `_X${Number(set.redo_round) + 1}`
  // Only from pending_approval, in one statement, so two clicks can't both reject.
  const res = await db.query(
    `UPDATE creative_adsets SET status = 'rejected', name = name || $3, reject_note = $4, decided_by = $5, decided_at = NOW()
     WHERE id = $1 AND client_id = $2 AND status = 'pending_approval'`,
    [adsetId, clientId, suffix, note, by]
  )
  if (!res.rowCount) throw new Error('ad set was already decided')
  await db.query(`UPDATE creative_concepts SET concept_id = concept_id || $3 WHERE adset_id = $1 AND client_id = $2`, [adsetId, clientId, suffix])
}

/** Rejected ad sets that don't have a redo yet: the agent must redo each one. */
export async function listRedosOwed(clientId: string) {
  const { rows } = await db.query(
    `SELECT s.id, s.name, s.audience, s.slot, s.is_iteration, a.name AS angle, s.launch_date::text AS launch_date, s.reject_note, s.redo_round,
            COALESCE(json_agg(json_build_object(
              'concept_id', c.concept_id, 'format', c.format, 'hook_type', c.hook_type, 'presentation', c.presentation,
              'scene', c.scene, 'offer_framing', c.offer_framing, 'on_image_headline', c.on_image_headline, 'concept', c.concept,
              'iterates_concept_id', c.iterates_concept_id
            )) FILTER (WHERE c.id IS NOT NULL), '[]') AS rejected_ads
     FROM creative_adsets s
     LEFT JOIN creative_angles a ON a.id = s.angle_id
     LEFT JOIN creative_concepts c ON c.adset_id = s.id
     WHERE s.client_id = $1 AND s.status = 'rejected' AND s.variation_request_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM creative_adsets r WHERE r.redo_of = s.id)
     GROUP BY s.id, a.name ORDER BY s.launch_date, s.slot`,
    [clientId]
  )
  return rows.map((r) => ({ ...r, flag_to_team: Number(r.redo_round) + 1 >= REDO_FLAG_AFTER }))
}

export interface RedoInput {
  /** Defaults to the rejected ad set's angle. Change it only if the note says the angle was the problem. */
  angle?: string
  ads: BatchAdInput[]
}

/**
 * Checks a redo: the same slot, launch date and audience, the same number of
 * ads, every batch check, and each new ad must differ on 2+ of format, hook,
 * visual world and offer from every ad the team rejected. A rejected
 * iteration ad set is redone as iterations (same images): each new hook must
 * differ from the rejected ones on the same source ad.
 */
export async function checkRedo(clientId: string, rejectedId: string, r: RedoInput): Promise<BatchCheck & { batch: BatchInput | null }> {
  const owed = (await listRedosOwed(clientId)).find((x) => x.id === rejectedId)
  if (!owed) {
    return { ok: false, errors: ['That ad set is not waiting for a redo (not rejected, or already redone).'], warnings: [], adsets: [], plan: null as unknown as PlanView, batch: null }
  }
  const rejected = owed.rejected_ads as { concept_id: string; format: Format; hook_type: Hook; presentation: Presentation; scene: string | null; offer_framing: string; on_image_headline: string; iterates_concept_id: string | null }[]
  const ads = Array.isArray(r?.ads) ? r.ads : []
  const batch: BatchInput = owed.is_iteration
    ? { launch_date: owed.launch_date, audience: owed.audience, adsets: [], iterations: ads }
    : { launch_date: owed.launch_date, audience: owed.audience, adsets: [{ slot: owed.slot, angle: r?.angle ?? owed.angle, ads }] }
  const checked = await checkBatch(clientId, batch)
  if (ads.length !== rejected.length) {
    checked.errors.push(`The redo needs ${rejected.length} ads, the same as the rejected ad set, so weekly volume stays on plan.`)
  }
  if (owed.is_iteration) {
    const clean = (t: string | null | undefined) => String(t ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    ads.forEach((ad, i) => {
      const src = String(ad?.iterates_concept_id ?? '').trim().toLowerCase()
      const old = rejected.find((o) => String(o.iterates_concept_id ?? '').toLowerCase() === src && clean(o.on_image_headline) === clean(ad?.on_image_headline))
      if (old) checked.errors.push(`Iteration ${i + 1} reuses the rejected hook "${old.on_image_headline}". The team rejected it${owed.reject_note ? `: "${owed.reject_note}"` : ''}. Write a new hook.`)
    })
    if (owed.flag_to_team) checked.warnings.push(`This iteration ad set has been rejected ${Number(owed.redo_round) + 1} times. Flag it to the team in the post.`)
    return { ...checked, ok: checked.errors.length === 0, batch }
  }
  const shapes = ads.map((ad, i) => ({ ad, i }))
  for (const { ad, i } of shapes) {
    for (const old of rejected) {
      const diff = differingDimensions(
        { conceptId: 'new', audience: owed.audience, angle: '', format: ad.format, hook: ad.hook, presentation: ad.presentation, scene: ad.scene ?? null, offer: ad.offer_framing ?? 'none', products: [] },
        { conceptId: old.concept_id, audience: owed.audience, angle: '', format: old.format, hook: old.hook_type, presentation: old.presentation, scene: old.scene, offer: old.offer_framing, products: [] }
      )
      if (diff.length < 2) {
        checked.errors.push(`Redo ad ${i + 1} is too close to rejected ad ${old.concept_id} (differs only on ${diff.join(', ') || 'nothing'}). The team rejected it${owed.reject_note ? `: "${owed.reject_note}"` : ''}.`)
      }
    }
  }
  if (owed.flag_to_team) checked.warnings.push(`This slot has been rejected ${Number(owed.redo_round) + 1} times. Flag it to the team in the post.`)
  return { ...checked, ok: checked.errors.length === 0, batch }
}

export async function saveRedo(clientId: string, rejectedId: string, checked: BatchCheck & { batch: BatchInput | null }): Promise<{ adsetId: string }> {
  if (!checked.ok || !checked.batch) throw new Error('redo has errors')
  const { adsetIds } = await saveBatch(clientId, checked.batch, checked)
  await db.query(
    `UPDATE creative_adsets SET redo_of = $2, redo_round = (SELECT redo_round + 1 FROM creative_adsets WHERE id = $2)
     WHERE id = $1 AND client_id = $3`,
    [adsetIds[0], rejectedId, clientId]
  )
  return { adsetId: adsetIds[0] }
}
