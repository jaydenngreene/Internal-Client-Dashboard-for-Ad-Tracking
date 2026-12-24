import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { todayIn } from '../lib/recommendations/performance'
import { getPlan, getSettings, judgeAll, listAngles, listConcepts, testingContext, listRedosOwed } from '../lib/creativeTesting/store'
import { elementStats } from '../lib/creativeTesting/elements'
import { checkUrlTags, STANDARD_URL_TAGS } from '../lib/creativeTesting/metaBuilder'
import { savedPixelId } from '../lib/metaPixel'
import { setTestingEnabled } from '../lib/creativeTesting/toggle'
import { testingProfile } from '../lib/creativeTesting/businessType'
import { DAYS_PER_MONTH } from '../lib/creativeTesting/plan'
import { DEFAULT_ITERATE_MIN_ROAS } from '../lib/creativeTesting/iterate'
import { costCapStatus, SCALE_BID_STRATEGIES } from '../lib/creativeTesting/scaleBidding'
import { listOwnTestCampaigns, recentCampaigns, setOwnTestCampaigns } from '../lib/creativeTesting/ownTests'
import { createWarmAudiences, warmAudienceStatus } from '../lib/creativeTesting/warmAudiences'
import { rescoreUnlaunched, scoringView } from '../lib/creativeTesting/scoringStore'
import { SCORING } from '../lib/creativeTesting/scoring'
import { adHealthFor } from '../lib/creativeTesting/rejectionMonitor'
import { atLeast } from '../lib/access'

const SCORING_DENIED = 'The Scoring tab is for media buyers, account leads and admins on this client.'

// Dashboard Creative Testing page (2026-12-11): the plan, every test ad set
// with its ads and results, the angle bank, design element results, and the
// client's creative testing settings. Approvals and Graduate stay in Slack.

const num = (v: unknown, min: number, max: number): number | null | 'bad' => {
  if (v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 100) / 100 : 'bad'
}

export async function creativeTestingRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>('/clients/:id/creative-testing', async (req, reply) => {
    const id = req.params.id
    const settings = await getSettings(id)
    const { rows: extra } = await db.query(
      `SELECT url_tags, scale_daily_budget::float AS scale_daily_budget, auto_pause_kills, test_cold_campaign_id, scale_cold_campaign_id, paused_at, conversion_event, quality_tag,
              scale_refresh_days, scale_bid_strategy, scale_cost_cap::float AS scale_cost_cap
       FROM creative_settings WHERE client_id = $1`,
      [id]
    )
    // What Kado uses when a field is left empty, so the page can show it.
    const pixel = await savedPixelId(id)
    const tc = await testingContext(id)
    const { rows: nr } = await db.query<{ niche: string | null }>(`SELECT niche FROM clients WHERE id = $1`, [id])
    const base = testingProfile(nr[0]?.niche)
    const defaults = {
      pixel_id: pixel?.pixelId ?? null,
      pixel_from: pixel ? (pixel.from === 'facebook_ads' ? 'Facebook Ads' : 'Facebook Conversions API') : null,
      url_tags: STANDARD_URL_TAGS,
      // The client's business type and what it means for testing.
      business: {
        type: base.type, label: base.label, default_conversion: base.conversion, conversion: tc.profile.conversion,
        min_days_before_kill: base.minDaysBeforeKill, recheck_hours: base.recheckHours, checks_lead_quality: base.checksLeadQuality,
      },
    }
    const cold = await getPlan(id, settings, 'COLD')
    const concepts = judgeAll(
      await listConcepts(id),
      {
        COLD: { targetCpa: cold.inputs.targetCpa, targetRoas: settings.target_roas, mode: settings.test_mode },
        RT: { targetCpa: null, targetRoas: settings.target_roas, mode: settings.test_mode },
      },
      todayIn(),
      await testingContext(id)
    )
    const { rows: adsets } = await db.query(
      `SELECT s.id, s.kind, s.is_iteration, s.name, s.audience, s.slot, a.name AS angle, s.launch_date::text AS launch_date, s.daily_budget::float AS daily_budget,
              s.status, s.reject_note, s.error, s.redo_round, s.decided_by
       FROM creative_adsets s LEFT JOIN creative_angles a ON a.id = s.angle_id
       WHERE s.client_id = $1 ORDER BY s.launch_date DESC, s.kind, s.slot`,
      [id]
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ads = (concepts as Record<string, any>[]).map((c) => ({
      id: c.id, concept_id: c.concept_id, adset_name: c.adset_name, angle: c.angle, format: c.format, hook_type: c.hook_type,
      on_image_headline: c.on_image_headline, on_image_extra: c.on_image_extra ?? [], elements: c.elements ?? [],
      image_url: c.image_url ?? null, image_url_916: c.image_url_916 ?? null, landing_url: c.landing_url,
      launch_date: c.launch_date, result: c.result, result_reason: c.result_reason ?? null, graduated_to: c.graduated_to ?? null,
      decision: c.decision, spend: c.spend, purchases: c.purchases, revenue: c.revenue, cpa: c.cpa, link_ctr: c.link_ctr, cpc: c.cpc, cpm: c.cpm,
      score: c.score === null || c.score === undefined ? null : Number(c.score), score_confidence: c.score_confidence ?? null,
      score_reasons: Array.isArray(c.score_reasons) ? c.score_reasons : [],
    }))
    return reply.send({
      settings: { ...settings, ...(extra[0] ?? { url_tags: null, scale_daily_budget: null, auto_pause_kills: true, scale_refresh_days: 21, scale_bid_strategy: 'lowest_cost', scale_cost_cap: null }) },
      defaults,
      costCap: await costCapStatus(id),
      plan: cold,
      adsets,
      ads,
      redosOwed: await listRedosOwed(id),
      angles: await listAngles(id),
      elementStats: elementStats(
        concepts
          .filter((c) => c.result === 'winner' || c.result === 'killed' || c.graduated_at)
          .map((c) => ({ elements: c.elements ?? [], spend: c.spend, purchases: c.purchases, winner: c.result === 'winner' }))
      ),
    })
  })

  // Live preview for the settings page: what a daily test budget (and CPA)
  // buys, in both modes, before saving. Same math as the real plan (getPlan).
  app.get<{ Params: { id: string }; Querystring: { daily?: string; cpa?: string } }>('/clients/:id/creative-testing/preview', async (req, reply) => {
    const id = req.params.id
    const s = await getSettings(id)
    const daily = req.query.daily ? num(req.query.daily, 0, 1e5) : null
    const cpa = req.query.cpa ? num(req.query.cpa, 0.5, 10000) : null
    if (daily === 'bad' || cpa === 'bad') return reply.code(400).send({ error: 'daily and cpa must be numbers' })
    const over = { ...s, cold_test_budget: daily === null ? null : Math.round(daily * DAYS_PER_MONTH * 100) / 100 }
    const standard = await getPlan(id, { ...over, test_mode: 'standard' }, 'COLD', { previewCpa: cpa })
    const volume = await getPlan(id, { ...over, test_mode: 'volume' }, 'COLD', { previewCpa: cpa })
    const { rows } = await db.query<{ d3: string }>(
      `SELECT COALESCE(SUM(spend) FILTER (WHERE date >= CURRENT_DATE - 3), 0) / 3 AS d3
       FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND date < CURRENT_DATE`,
      [id]
    )
    const testBudget = standard.inputs.testBudget
    return reply.send({
      metaDailySpend: Math.round(Number(rows[0]?.d3 ?? 0) * 100) / 100,
      testDaily: testBudget === null ? null : Math.round((testBudget / DAYS_PER_MONTH) * 100) / 100,
      testMonthly: testBudget,
      usingDefault: daily === null,
      targetCpa: standard.inputs.targetCpa,
      notes: standard.inputs.notes,
      standard: standard.plan,
      volume: volume.plan,
    })
  })

  // Your own test campaigns: the picked ones, the last 30 days' campaigns to pick from, and the ads judged so far.
  app.get<{ Params: { id: string } }>('/clients/:id/creative-testing/own-campaigns', async (req, reply) => {
    const id = req.params.id
    const [picked, recent, ads] = await Promise.all([
      listOwnTestCampaigns(id),
      recentCampaigns(id),
      db.query(
        `SELECT id, meta_campaign_id, meta_ad_id, ad_name, adset_name, first_spend::text AS first_spend, result, result_reason,
                watch_since::text AS watch_since, result_at, turned_off_at, graduated_at, graduated_to
         FROM own_test_ads WHERE client_id = $1 ORDER BY result_at DESC NULLS LAST LIMIT 200`,
        [id]
      ),
    ])
    return reply.send({ picked, recent, ads: ads.rows })
  })

  app.put<{ Params: { id: string }; Body: { campaign_ids?: unknown } }>('/clients/:id/creative-testing/own-campaigns', async (req, reply) => {
    const ids = req.body?.campaign_ids
    if (!Array.isArray(ids)) return reply.code(400).send({ error: 'campaign_ids: a list of Meta campaign ids' })
    const r = await setOwnTestCampaigns(req.params.id, ids.map(String), req.userId ?? null)
    if (!r.ok) return reply.code(422).send({ error: r.error })
    return reply.send({ ok: true, picked: await listOwnTestCampaigns(req.params.id) })
  })

  // Pre-launch creative score (lib/creativeTesting/scoring.ts): unlaunched ads
  // ranked by score, the feature leaderboard and how well past scores did.
  // Media buyers and up, GET included (Jayden, 2026-12-23): requireOwnership
  // checks the POST (MUTATION_POLICY), the GET checks here, like adUploads.ts.
  app.get<{ Params: { id: string } }>('/clients/:id/creative-testing/scoring', async (req, reply) => {
    if (!atLeast(req.clientRole ?? null, 'media_buyer')) return reply.code(403).send({ error: SCORING_DENIED })
    const view = await scoringView(req.params.id)
    return reply.send({ ...view, constants: SCORING })
  })

  // Score every ad that hasn't launched yet again, from today's history (media buyers and up).
  app.post<{ Params: { id: string } }>('/clients/:id/creative-testing/scoring', async (req, reply) => {
    const rescored = await rescoreUnlaunched(req.params.id)
    return reply.send({ ok: true, rescored, ...(await scoringView(req.params.id)), constants: SCORING })
  })

  // Warm audiences (lib/creativeTesting/warmAudiences.ts): GET reads Meta, POST makes the missing ones.
  app.get<{ Params: { id: string } }>('/clients/:id/creative-testing/warm-audiences', async (req, reply) => {
    try {
      return reply.send({ audiences: await warmAudienceStatus(req.params.id) })
    } catch (e) {
      return reply.code(422).send({ error: (e as Error).message })
    }
  })

  app.post<{ Params: { id: string } }>('/clients/:id/creative-testing/warm-audiences', async (req, reply) => {
    try {
      return reply.send({ audiences: await createWarmAudiences(req.params.id) })
    } catch (e) {
      return reply.code(422).send({ error: (e as Error).message })
    }
  })

  // Ad account health (rejectionMonitor.ts): what the 6:10 AM ET check stored. No Meta call here.
  // Media buyers and up, like the other creative-testing actions (access.ts); the GET checks it here.
  app.get<{ Params: { id: string } }>('/clients/:id/creative-testing/ad-health', async (req, reply) => {
    if (!atLeast(req.clientRole ?? null, 'media_buyer')) {
      return reply.code(403).send({ error: 'Only media buyers, account leads and admins can see ad account health.' })
    }
    return reply.send(await adHealthFor(req.params.id))
  })

  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>('/clients/:id/creative-testing/settings', async (req, reply) => {
    const b = req.body ?? {}
    const sets: Record<string, unknown> = {}
    const errors: string[] = []
    const toggleTo = 'enabled' in b ? Boolean(b.enabled) : null
    if ('auto_pause_kills' in b) sets.auto_pause_kills = Boolean(b.auto_pause_kills)
    if ('test_mode' in b) {
      if (b.test_mode === 'standard' || b.test_mode === 'volume') sets.test_mode = b.test_mode
      else errors.push('test_mode must be standard or volume')
    }
    for (const [k, min, max] of [['cold_test_budget', 0, 1e6], ['cold_target_cpa', 0.5, 10000], ['target_roas', 0.1, 50], ['scale_daily_budget', 5, 1e5], ['scale_cost_cap', 1, 10000]] as const) {
      if (!(k in b)) continue
      const v = num(b[k], min, max)
      if (v === 'bad') errors.push(`${k}: a number from ${min} to ${max}, or empty for Kado's default`)
      else sets[k] = v
    }
    for (const k of ['pixel_id', 'page_id', 'instagram_actor_id'] as const) {
      if (!(k in b)) continue
      const v = String(b[k] ?? '').trim()
      if (v && !/^\d{5,25}$/.test(v)) errors.push(`${k}: Meta ids are digits only`)
      else sets[k] = v || null
    }
    if ('brand_code' in b) {
      const v = String(b.brand_code ?? '').trim()
      if (v && !/^[A-Za-z0-9]{2,12}$/.test(v)) errors.push('brand_code: 2 to 12 letters or numbers (used in campaign names)')
      else sets.brand_code = v || null
    }
    if ('url_tags' in b) {
      const v = String(b.url_tags ?? '').trim()
      const problems = v ? checkUrlTags(v) : []
      if (problems.length) errors.push(`url_tags: ${problems.join('; ')}`)
      else sets.url_tags = v || null
    }
    if ('conversion_event' in b) {
      const v = String(b.conversion_event ?? '').trim()
      if (v && !['purchase', 'lead', 'schedule'].includes(v)) errors.push('conversion_event: purchase, lead or schedule (or empty for the business type default)')
      else sets.conversion_event = v || null
    }
    if ('scale_bid_strategy' in b) {
      if (SCALE_BID_STRATEGIES.includes(b.scale_bid_strategy as never)) sets.scale_bid_strategy = b.scale_bid_strategy
      else errors.push('scale_bid_strategy: lowest_cost or cost_cap')
    }
    if ('scale_refresh_days' in b) {
      // Days a graduated ad runs in SCALE before the refresh reminder (14 to 28).
      const v = b.scale_refresh_days === null || b.scale_refresh_days === '' ? 21 : Number(b.scale_refresh_days)
      if (!Number.isInteger(v) || v < 14 || v > 28) errors.push('scale_refresh_days: a whole number of days from 14 to 28')
      else sets.scale_refresh_days = v
    }
    if ('iterate_min_roas' in b) {
      // Least 14-day ROAS a SCALE ad needs to be iterated (with the target ROAS, the higher wins). Empty = 3.5.
      const v = b.iterate_min_roas === null || b.iterate_min_roas === '' ? DEFAULT_ITERATE_MIN_ROAS : num(b.iterate_min_roas, 0.5, 50)
      if (v === 'bad' || v === null) errors.push('iterate_min_roas: a number from 0.5 to 50, or empty for 3.5')
      else sets.iterate_min_roas = v
    }
    if ('quality_tag' in b) {
      const v = String(b.quality_tag ?? '').trim()
      if (v.length > 60) errors.push('quality_tag: at most 60 characters')
      else sets.quality_tag = v || null
    }
    if (errors.length) return reply.code(422).send({ error: errors.join('. '), errors })
    const keys = Object.keys(sets)
    if (!keys.length && toggleTo === null) return reply.code(400).send({ error: 'Nothing to change' })
    if (keys.length) await db.query(
      `INSERT INTO creative_settings (client_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')})
       ON CONFLICT (client_id) DO UPDATE SET ${keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ')}, updated_at = NOW()`,
      [req.params.id, ...keys.map((k) => sets[k])]
    )
    const toggle = toggleTo === null ? null : await setTestingEnabled(req.params.id, toggleTo)
    return reply.send({ ok: true, toggle })
  })
}
