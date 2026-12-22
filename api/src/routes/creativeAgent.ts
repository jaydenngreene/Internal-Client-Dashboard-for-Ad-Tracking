import { listScanRuns, runScans, saveScan, ScanInput, SCAN_BODY_LIMIT } from '../lib/creativeTesting/competitorScans'
import { checkFunding, weeklyFundingLine } from '../lib/creativeTesting/funding'
import { FastifyInstance } from 'fastify'
import { db } from '../db'
import { etToday } from '../lib/metrics/etDate'
import {
  AngleInput, BatchAdInput, BatchInput, checkBatch, checkRedo, getPlan, getSettings, judgeAll, listAngles, listConcepts, testingContext, listRedosOwed, RedoInput,
  saveBatch, saveRedo, topSellers, upsertAngles, validateAngle, addAngleEvidence, Evidence, validateEvidence,
} from '../lib/creativeTesting/store'

import { checkPlan, maxConcepts, PlanInput, planContext, planExists, postPlan, savePlan, strategistMemory } from '../lib/creativeTesting/weeklyPlan'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
import { accountWinners } from '../lib/creativeTesting/accountWinners'
import { checkReport, postVideoReport, ReportInput, reportMessage, videoReportData } from '../lib/creativeTesting/videoReport'
import { listReviews, parseFilters } from '../lib/reviews/store'
import { FORMATS, HOOKS } from '../lib/creativeTesting/naming'
import { listIterationsDue } from '../lib/creativeTesting/iterate'
import { elementStats, ELEMENTS } from '../lib/creativeTesting/elements'
import { claimVariationRequest, failVariationRequest, listVariationRequests, saveVariations } from '../lib/creativeTesting/variations'
import { CompetitorPost, postCompetitorIdeas, postedAds, recordDropped, DroppedAd } from '../lib/creativeTesting/competitorIdeas'
import { claimPreviewRedo, failPreviewRedo, listPreviewRedos, savePreviewRedo } from '../lib/creativeTesting/previewRedo'
import { PRESENTATIONS } from '../lib/creativeTesting/uniqueness'
import { loadApprovalAdset, postApprovals } from '../lib/creativeTesting/slackApproval'
import { checkProductImages, compareAdText, isApprovedProductImage, parseProductUrl, pickProductImage, saveImageChecks } from '../lib/creativeTesting/productImages'
import { Box, checkCutout, compose, metadataProblems, Placement, removePlainBackground, STORY_MIN_PRODUCT_H } from '../lib/creativeTesting/composer'
import { checkImageSize } from '../lib/creativeTesting/imageChecks'
import { fitStory } from '../lib/creativeTesting/storyFit'
import sharp from 'sharp'

// Creative testing agent API (2026-12-11), under /api/v1/agents (same agent
// key, registered from agentRoutes). The creative strategist agent reads the
// plan, angle bank, concept log and results here, and submits each weekly
// batch. Kado runs every hard check in code: a batch with any error is never
// saved. Nothing here touches Meta; building happens only after the team
// approves an ad set in Slack.

export async function creativeAgentRoutes(app: FastifyInstance) {
  const clientExists = async (id: string) => {
    const { rows } = await db.query<{ id: string }>(`SELECT id FROM clients WHERE id = $1`, [id])
    return rows[0] ?? null
  }

  // Customer reviews from Judge.me (2026-12-16), published only, for quoting
  // as `review` evidence. connected: false means Judge.me isn't set up.
  app.get<{ Params: { id: string }; Querystring: Record<string, string | undefined> }>('/clients/:id/reviews', async (req, reply) => {
    if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
    const parsed = parseFilters(req.query ?? {})
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error })
    return reply.send(await listReviews(req.params.id, parsed.filters))
  })

  // Everything the agent needs before planning or reviewing.
  app.get<{ Params: { id: string } }>('/clients/:id/creative', async (req, reply) => {
    const client = await clientExists(req.params.id)
    if (!client) return reply.code(404).send({ error: 'Client not found' })
    const id = req.params.id
    const settings = await getSettings(id)
    const cold = await getPlan(id, settings, 'COLD')
    const rt = settings.rt_enabled ? await getPlan(id, settings, 'RT') : null
    const angles = await listAngles(id)
    const concepts = judgeAll(
      await listConcepts(id),
      {
        COLD: { targetCpa: cold.inputs.targetCpa, targetRoas: settings.target_roas, mode: settings.test_mode },
        RT: { targetCpa: rt?.inputs.targetCpa ?? null, targetRoas: settings.target_roas, mode: settings.test_mode },
      },
      etToday(),
      await testingContext(id)
    )
    const { rows: adsets } = await db.query(
      `SELECT s.id, s.kind, s.is_iteration, s.name, s.audience, s.slot, a.name AS angle, s.launch_date::text, s.daily_budget, s.status, s.meta_adset_id, s.reject_note, s.error
       FROM creative_adsets s LEFT JOIN creative_angles a ON a.id = s.angle_id
       WHERE s.client_id = $1 ORDER BY s.launch_date DESC, s.slot`,
      [id]
    )
    let sellers: { last14: unknown; last30: unknown; error?: string } = { last14: null, last30: null }
    try {
      sellers = { last14: await topSellers(id, 14), last30: await topSellers(id, 30) }
    } catch (err) {
      sellers.error = (err as Error).message
    }
    return reply.send({
      settings,
      plan: { cold, retargeting: rt },
      // Rejected ad sets the agent must redo before launch. Never skip one.
      redosOwed: await listRedosOwed(id),
      // Volume mode: unread ads not yet relaunched. Each gets one more week in
      // the next batch (same ad, relaunch_of) before it's done for good.
      relaunchDue: (
        await db.query<{ concept_id: string; launch_date: string }>(
          `SELECT c.concept_id, c.launch_date::text AS launch_date FROM creative_concepts c
           WHERE c.client_id = $1 AND c.result = 'unread'
             AND NOT EXISTS (SELECT 1 FROM creative_concepts r WHERE r.client_id = c.client_id AND lower(r.relaunch_of) = lower(c.concept_id))
           ORDER BY c.launch_date`,
          [id]
        )
      ).rows,
      // Ads to iterate: test winners from the last 14 days and SCALE ads proven
      // over the last 14 days, none iterated in the last 21 days, each with the
      // reason it qualified. Make 2-3 new hooks on each one's same image and
      // submit them in the batch's iterations list (their own ad set), with
      // iterates_concept_id set. plan.cold.plan.iterations says how many fit.
      iterate: await listIterationsDue(id, {
        targetCpa: { COLD: cold.inputs.targetCpa, RT: rt?.inputs.targetCpa ?? null },
        targetRoas: settings.target_roas,
        iterateMinRoas: settings.iterate_min_roas,
      }),
      angles,
      adsets,
      concepts,
      // Weekly plan memory (Phase 2): recent plan items, and the strategist's
      // confirmed why_notes, edits and rejection reasons, newest first. Read
      // these before drafting a plan; avoid what was rejected, lean into what
      // was confirmed.
      ...(await strategistMemory(id, etToday())),
      // Strategist angles no concept has used yet: each must be in the next
      // plan, or listed in skipped_strategist_angles with the reason.
      strategistAngles: (await planContext(id, 0, etToday())).angles.filter((a) => a.unused_strategist),
      planRequired: settings.plan_required,
      // The account's best-made ads, last 90 days (the Creative tab's top 5
      // video, static and catalog ads, test ads or not), with rates vs the
      // client's average and their copy. Start new concepts from these.
      accountWinners: await accountWinners(id).catch((err) => ({ error: (err as Error).message })),
      // With vs without each design element (domain, Black owned, catalog claim, CTA...), over ads with a final result.
      elementStats: elementStats(
        concepts
          .filter((c) => c.result === 'winner' || c.result === 'killed' || c.graduated_at)
          .map((c) => ({ elements: (c.elements as string[]) ?? [], spend: c.spend, purchases: c.purchases, winner: c.result === 'winner' }))
      ),
      topSellers: sellers,
      vocab: { formats: Object.keys(FORMATS), hooks: Object.keys(HOOKS), presentations: PRESENTATIONS, elements: ELEMENTS },
    })
  })

  // Weekly video creative report (2026-12-22): proven winners (top 5 videos,
  // last 90 days and all time), early signals and fading winners. Kado picks
  // the ads and every number; the agent writes why and what to make.
  app.get<{ Params: { id: string } }>('/clients/:id/video-report', async (req, reply) => {
    const data = await videoReportData(req.params.id)
    return data ? reply.send(data) : reply.code(404).send({ error: 'Client not found' })
  })

  // Post it to the team channel. ?dryRun=1 checks it and returns the Slack
  // message without posting or saving.
  app.post<{ Params: { id: string }; Querystring: { dryRun?: string }; Body: ReportInput }>('/clients/:id/video-report', async (req, reply) => {
    const data = await videoReportData(req.params.id)
    if (!data) return reply.code(404).send({ error: 'Client not found' })
    const errors = checkReport(req.body, data, etToday())
    if (errors.length) return reply.code(422).send({ errors })
    if (req.query.dryRun === '1') return reply.send({ ok: true, dryRun: true, message: reportMessage(data, req.body) })
    const posted = await postVideoReport(data, req.body)
    return posted.ok ? reply.send({ ok: true, id: posted.id }) : reply.code(posted.status).send({ errors: [posted.error] })
  })

  // Add or update angles in the bank. New angles start Untested.
  app.post<{ Params: { id: string }; Body: { angles?: AngleInput[] } }>('/clients/:id/creative/angles', async (req, reply) => {
    if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
    const angles = req.body?.angles
    if (!Array.isArray(angles) || angles.length === 0 || angles.length > 50) return reply.code(400).send({ error: 'angles: 1 to 50 required' })
    for (const a of angles) {
      const e = validateAngle(a)
      if (e) return reply.code(400).send({ error: e })
    }
    await upsertAngles(req.params.id, angles)
    return reply.send({ saved: angles.length, angles: await listAngles(req.params.id) })
  })

  // Weekly plan (Monday). ?dryRun=1 runs every check and posts nothing.
  // Concepts: the week's slots to 1.5x the slots, ranked, each with evidence
  // and why it could win. Kado posts it for a creative strategist to approve,
  // edit, reject or swap. Nothing is built from it until approved.
  app.post<{ Params: { id: string }; Querystring: { dryRun?: string }; Body: PlanInput }>('/clients/:id/creative/plan', async (req, reply) => {
    const client = await clientExists(req.params.id)
    if (!client) return reply.code(404).send({ error: 'Client not found' })
    const id = req.params.id
    const settings = await getSettings(id)
    const cold = await getPlan(id, settings, 'COLD')
    const slots = cold.plan?.weekly?.slots ?? cold.plan?.maxSlots ?? 0
    if (!slots) return reply.code(409).send({ errors: ['No test budget plan for this client yet (no slots this week).'] })
    const ctx = await planContext(id, slots, etToday())
    const errors = checkPlan(req.body, ctx)
    if (!errors.length && (await planExists(id, req.body.week_of))) errors.push(`A plan for week ${req.body.week_of} is already posted. Decide on it in Slack; it can't be posted twice.`)
    if (errors.length) return reply.code(422).send({ errors, slots, max: maxConcepts(slots) })
    // Can this week's slots be funded? Checked before posting; the plan posts either way with the answer on it.
    const perAdset = cold.plan?.adsetDailyBudget ?? null
    const fund = await checkFunding({
      clientId: id,
      ads: slots * (cold.plan?.weekly?.adsPerAdset ?? 1),
      targetCpa: cold.inputs.targetCpa,
      adsetDaily: perAdset === null ? null : Math.round(perAdset * slots * 100) / 100,
    })
    const funding = { funded: fund.ok, line: weeklyFundingLine(fund, slots, perAdset) }
    if (req.query.dryRun === '1') return reply.send({ ok: true, dryRun: true, slots, max: maxConcepts(slots), funding })
    const ids = await savePlan(id, req.body, ctx)
    const posted = await postPlan(id, req.body.week_of, slots, req.body.inspiration ?? [], funding.line)
    if (!posted.ok) return reply.code(502).send({ errors: [`Saved ${ids.length} plan items, but the Slack post failed: ${posted.error}`], ids })
    return reply.send({ ok: true, ids, slots, funding })
  })

  // Add proof to an angle already in the bank (a review quote, a Kado number,
  // a competitor ad, a trend). Reviewer names: first name + last initial at most.
  app.post<{ Params: { id: string; angleId: string }; Body: { evidence?: Evidence[] } }>('/clients/:id/creative/angles/:angleId/evidence', async (req, reply) => {
    if (!UUID_RE.test(req.params.angleId)) return reply.code(404).send({ error: 'Angle not found' })
    const ev = req.body?.evidence
    if (!Array.isArray(ev) || ev.length === 0) return reply.code(400).send({ error: 'evidence: 1 to 20 required' })
    const e = validateEvidence(ev, 'evidence')
    if (e) return reply.code(400).send({ error: e })
    if (!(await addAngleEvidence(req.params.id, req.params.angleId, ev))) return reply.code(404).send({ error: 'Angle not found' })
    return reply.send({ saved: ev.length })
  })

  // Submit a weekly batch. ?dryRun=1 runs every check and saves nothing.
  // Errors come back as a list (422) so the agent can rewrite the concepts.
  app.post<{ Params: { id: string }; Querystring: { dryRun?: string }; Body: BatchInput }>('/clients/:id/creative/batch', async (req, reply) => {
    if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
    const settings = await getSettings(req.params.id)
    if (!settings.enabled) return reply.code(409).send({ error: 'Creative testing is not turned on for this client in Kado.' })
    const checked = await checkBatch(req.params.id, req.body)
    if (!checked.ok) return reply.code(422).send(checked)
    if (req.query.dryRun === '1') return reply.send({ ...checked, saved: false })
    try {
      const saved = await saveBatch(req.params.id, req.body, checked)
      return reply.send({ ...checked, saved: true, adsetIds: saved.adsetIds })
    } catch (err) {
      // Most likely a name already taken (unique per client).
      return reply.code(409).send({ error: (err as Error).message })
    }
  })

  // New versions of a winning ad, asked for with the buttons in the brief
  // (lib/creativeTesting/variations.ts). Every client, whether or not weekly
  // creative testing is on: a person asked for each one.
  app.get('/creative/variation-requests', async (_req, reply) =>
    reply.send({
      requests: await listVariationRequests(),
      // Competitor previews the team asked to remake (Redo preview). Do these too.
      previewRedos: await listPreviewRedos(),
      vocab: { formats: Object.keys(FORMATS), hooks: Object.keys(HOOKS), presentations: PRESENTATIONS, elements: ELEMENTS },
    })
  )

  // Monthly competitor creative (first Monday; lib/creativeTesting/competitorIdeas.ts):
  // the competitor agent's picks, posted to the team channel with a "Test this"
  // button under each rebuild. ?dryRun=1 checks everything and posts nothing.
  // `checked` echoes the days running Kado counted from each start_date.
  app.post<{ Params: { id: string }; Querystring: { dryRun?: string }; Body: CompetitorPost }>(
    '/clients/:id/competitor-ideas',
    async (req, reply) => {
      const r = await postCompetitorIdeas(req.params.id, req.body, req.query.dryRun === '1')
      return r.ok
        ? reply.send({ posted: r.posted, rebuildIds: r.rebuildIds, checked: r.checked, dryRun: req.query.dryRun === '1' })
        : reply.code(r.status).send({ errors: r.errors })
    }
  )

  // Raw Apify Ad Library pulls, saved right after each pull so picks can be
  // re-checked later (lib/creativeTesting/competitorScans.ts). Up to 20 MB.
  app.post<{ Params: { id: string }; Body: ScanInput }>('/clients/:id/competitor-scans', { bodyLimit: SCAN_BODY_LIMIT }, async (req, reply) => {
    const r = await saveScan(req.params.id, req.body)
    return r.ok ? reply.send({ id: r.id, items: r.items }) : reply.code(r.status).send({ errors: r.errors })
  })
  app.get<{ Params: { id: string } }>('/clients/:id/competitor-scans', async (req, reply) => reply.send({ runs: await listScanRuns(req.params.id) }))
  app.get<{ Params: { id: string; runId: string } }>('/clients/:id/competitor-scans/:runId', async (req, reply) =>
    reply.send({ scans: await runScans(req.params.id, req.params.runId) })
  )

  // Every competitor ad already posted for the client: the agent skips these
  // (Kado refuses a repeat anyway).
  // Redo preview (lib/creativeTesting/previewRedo.ts): claim, then post the new
  // preview (Kado reposts it with the buttons) or say why it couldn't be made.
  app.post<{ Params: { id: string; rebuildId: string }; Body: { run?: string } }>('/clients/:id/competitor-ideas/rebuilds/:rebuildId/claim', async (req, reply) => {
    const r = await claimPreviewRedo(req.params.id, req.params.rebuildId, req.body?.run)
    return r.ok ? reply.send({ claimed: true }) : reply.code(r.status).send({ errors: r.errors })
  })
  app.post<{ Params: { id: string; rebuildId: string }; Body: Record<string, string> }>('/clients/:id/competitor-ideas/rebuilds/:rebuildId/preview', async (req, reply) => {
    const r = await savePreviewRedo(req.params.id, req.params.rebuildId, req.body ?? {})
    return r.ok ? reply.send({ posted: true }) : reply.code(r.status).send({ errors: r.errors })
  })
  app.post<{ Params: { id: string; rebuildId: string }; Body: { reason?: string; run?: string } }>('/clients/:id/competitor-ideas/rebuilds/:rebuildId/fail', async (req, reply) => {
    const r = await failPreviewRedo(req.params.id, req.params.rebuildId, req.body ?? {})
    return r.ok ? reply.send({ posted: true }) : reply.code(r.status).send({ errors: r.errors })
  })
  app.get<{ Params: { id: string } }>('/clients/:id/competitor-ideas/posted', async (req, reply) =>
    reply.send({ posted: await postedAds(req.params.id) })
  )
  // Competitor ads the agent made but didn't post (dropped, failed, NEEDS_HUMAN):
  // they count as used, so no later run makes them again.
  app.post<{ Params: { id: string }; Body: { ads?: Partial<DroppedAd>[] } }>('/clients/:id/competitor-ideas/dropped', async (req, reply) => {
    const r = await recordDropped(req.params.id, req.body?.ads)
    return r.ok ? reply.send({ recorded: r.recorded }) : reply.code(422).send({ errors: r.errors })
  })

  // One run per request: a second run (the nightly one, or an old one waking
  // up) is turned away while the first is working.
  app.post<{ Params: { id: string; requestId: string }; Body: { run?: string } }>(
    '/clients/:id/creative/variations/:requestId/claim',
    async (req, reply) => {
      const run = String(req.body?.run ?? '').trim()
      if (!run) return reply.code(400).send({ error: 'run required: one random id you use for this whole run' })
      return (await claimVariationRequest(req.params.id, req.params.requestId, run))
        ? reply.send({ claimed: true })
        : reply.code(409).send({ error: 'Another run is already working on this request, or it is closed. Leave it alone: no note, no fail.' })
    }
  )

  app.post<{ Params: { id: string; requestId: string }; Querystring: { dryRun?: string }; Body: { ads?: BatchAdInput[]; run?: string } }>(
    '/clients/:id/creative/variations/:requestId',
    async (req, reply) => {
      const r = await saveVariations(req.params.id, req.params.requestId, req.body?.ads ?? [], req.query.dryRun === '1', req.body?.run)
      return reply.code(r.ok ? 200 : 422).send(r)
    }
  )

  app.post<{ Params: { id: string; requestId: string }; Body: { reason?: string; run?: string } }>(
    '/clients/:id/creative/variations/:requestId/fail',
    async (req, reply) => {
      const reason = String(req.body?.reason ?? '').trim()
      if (!reason) return reply.code(400).send({ error: 'reason required' })
      const r = await failVariationRequest(req.params.id, req.params.requestId, reason, req.body?.run)
      return r ? reply.send({ closed: true, ...r }) : reply.code(404).send({ error: 'No open request with that id for this run' })
    }
  )

  // Redo a rejected ad set: same slot, launch date and number of ads, and
  // clearly different from what the team rejected. ?dryRun=1 saves nothing.
  app.post<{ Params: { id: string; adsetId: string }; Querystring: { dryRun?: string }; Body: RedoInput }>(
    '/clients/:id/creative/adsets/:adsetId/redo',
    async (req, reply) => {
      if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
      const checked = await checkRedo(req.params.id, req.params.adsetId, req.body)
      if (!checked.ok) return reply.code(422).send(checked)
      if (req.query.dryRun === '1') return reply.send({ ...checked, saved: false })
      try {
        const saved = await saveRedo(req.params.id, req.params.adsetId, checked)
        return reply.send({ ...checked, saved: true, adsetId: saved.adsetId })
      } catch (err) {
        return reply.code(409).send({ error: (err as Error).message })
      }
    }
  )

  // Post ad sets to the client's TEAM channel for Approve / Reject, once every
  // ad has its image. ?allowNoImages=1 is for testing the post only.
  app.post<{ Params: { id: string }; Querystring: { allowNoImages?: string }; Body: { adsetIds?: string[] } }>(
    '/clients/:id/creative/approvals',
    async (req, reply) => {
      if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
      const ids = Array.isArray(req.body?.adsetIds) ? req.body.adsetIds.filter((x) => typeof x === 'string') : []
      if (ids.length === 0 || ids.length > 6) return reply.code(400).send({ error: 'adsetIds: 1 to 6 ad set ids' })
      const problems: string[] = []
      for (const id of ids) {
        const a = await loadApprovalAdset(id)
        if (!a || a.client_id !== req.params.id) { problems.push(`${id}: not this client's ad set`); continue }
        if (a.status !== 'pending_approval') problems.push(`${a.name}: is ${a.status}, not waiting for approval`)
        if (req.query.allowNoImages !== '1') {
          // Catalog versions have no image: Meta fills in each person's products.
          for (const ad of a.version_kind === 'catalog' ? [] : a.ads) if (!ad.image_url || !ad.image_url_916) problems.push(`${ad.concept_id}: needs both images (4:5 and 9:16) before approval`)
        }
      }
      if (problems.length) return reply.code(422).send({ errors: problems })
      try {
        return reply.send(await postApprovals(req.params.id, ids))
      } catch (err) {
        return reply.code(502).send({ error: (err as Error).message })
      }
    }
  )

  // Step A: which of a product page's photos can go in an ad (front,
  // product only, no person), in page order, plus the one to use.
  app.get<{ Params: { id: string }; Querystring: { url?: string } }>('/clients/:id/creative/product-images', async (req, reply) => {
    if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
    if (!req.query.url || !parseProductUrl(req.query.url)) return reply.code(400).send({ error: 'url: a product page link (/products/<handle>)' })
    try {
      const r = await checkProductImages(req.query.url)
      // Photos nobody has looked at yet could be the better choice, so no pick until they're checked.
      return reply.send({ ...r, use: r.unchecked.length ? null : pickProductImage(r.checks)?.image_url ?? null })
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message })
    }
  })

  // What the agent saw in the page's photos: {url, checks: [{image_url, view, has_person, product_only, plain_background, note}]}.
  app.post<{ Params: { id: string }; Body: { url?: string; checks?: unknown } }>('/clients/:id/creative/product-images', async (req, reply) => {
    if (!(await clientExists(req.params.id))) return reply.code(404).send({ error: 'Client not found' })
    const url = req.body?.url
    if (!url || !parseProductUrl(url)) return reply.code(400).send({ error: 'url: a product page link (/products/<handle>)' })
    try {
      const saved = await saveImageChecks(url, req.body.checks)
      if (saved.errors.length) return reply.code(422).send(saved)
      const r = await checkProductImages(url)
      return reply.send({ ...r, use: r.unchecked.length ? null : pickProductImage(r.checks)?.image_url ?? null })
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message })
    }
  })

  // Step B: the finished 4:5 and 9:16 images for one ad. The agent sends
  // Higgsfield's scenes (no product, no words), the approved product photo(s)
  // and their background-removed cutouts. Kado checks everything, places the
  // real product, sets the headline in type, strips all metadata and stores
  // the images at public links on the concept.
  app.post<{
    Params: { id: string; conceptId: string }
    Body: {
      feed_scene_url?: string; story_scene_url?: string; product_image_urls?: string[]; cutout_urls?: string[]
      /** 'scene' (default): Nano Banana wrote the words. 'kado': Kado sets the headline in type. */
      text_mode?: 'scene' | 'kado'
      text_hex?: string; band_hex?: string | null
      /** Every word the head agent read on each finished scene, line by line, without being told the copy. */
      feed_words?: string[]; story_words?: string[]
      feed_product_box?: Box; story_product_box?: Box; feed_text_box?: Box; story_text_box?: Box
    }
  }>('/clients/:id/creative/concepts/:conceptId/images', async (req, reply) => {
    const b = req.body ?? {}
    const { rows } = await db.query<{ id: string; on_image_headline: string; on_image_extra: string[]; products: { handle: string }[]; status: string }>(
      `SELECT c.id, c.on_image_headline, c.on_image_extra, c.products, s.status FROM creative_concepts c JOIN creative_adsets s ON s.id = c.adset_id
       WHERE c.client_id = $1 AND lower(c.concept_id) = lower($2)`,
      [req.params.id, req.params.conceptId]
    )
    const concept = rows[0]
    if (!concept) return reply.code(404).send({ error: 'Concept not found for this client' })
    if (concept.status !== 'pending_approval') return reply.code(409).send({ error: `Its ad set is ${concept.status}; images can only change before approval.` })

    const errors: string[] = []
    const hex = /^#[0-9a-fA-F]{6}$/
    const textMode = b.text_mode === 'kado' ? 'kado' : 'scene'
    if (textMode === 'kado' && (!b.text_hex || !hex.test(b.text_hex))) errors.push('text_hex: headline color like #EFE8DC (needed when Kado sets the headline)')
    if (textMode === 'kado' && concept.on_image_extra?.length) errors.push(`text_mode "kado" only sets the headline, but this ad also has ${concept.on_image_extra.map((l) => `"${l}"`).join(', ')}: have Nano Banana write the ad instead`)
    if (textMode === 'scene' && (!b.feed_product_box || !b.story_product_box)) errors.push('feed_product_box and story_product_box: where the empty product space is in each generated ad (fractions x, y, w, h)')
    if (textMode === 'scene' && ![b.feed_words, b.story_words].every((w) => Array.isArray(w) && w.length && w.every((l) => typeof l === 'string'))) {
      errors.push('feed_words and story_words: every line of text the head agent reads on each image, exactly as written')
    }
    if (b.band_hex && !hex.test(b.band_hex)) errors.push('band_hex: like #0B1D4F, or leave it out')
    const sources = Array.isArray(b.product_image_urls) ? b.product_image_urls : []
    const cutUrls = Array.isArray(b.cutout_urls) ? b.cutout_urls : []
    if (!sources.length) errors.push('product_image_urls: the approved product photo(s)')
    if (cutUrls.length && cutUrls.length !== sources.length) errors.push('cutout_urls: leave it out (Kado cuts out plain background photos itself) or send one per product photo')
    if (sources.length > 4) errors.push('4 products at most in one image')
    const handles = new Set((concept.products ?? []).map((p) => p.handle))
    for (const u of sources) {
      if (!(await isApprovedProductImage(u))) errors.push(`${u}: not an approved product photo (check it with GET product-images first: front, product only, no person)`)
      const { rows: h } = await db.query<{ product_handle: string }>(`SELECT product_handle FROM product_image_checks WHERE image_url = $1`, [u])
      if (h[0] && !handles.has(h[0].product_handle)) errors.push(`${u}: is ${h[0].product_handle}, which isn't one of this ad's products`)
    }
    for (const u of [b.feed_scene_url, b.story_scene_url, ...cutUrls.filter(Boolean)]) if (!u || !/^https:\/\//.test(u)) errors.push(`${u ?? 'missing url'}: needs an https link`)
    if (errors.length) return reply.code(422).send({ errors })

    const get = async (u: string) => {
      const r = await fetch(u)
      if (!r.ok) throw new Error(`Couldn't download ${u} (${r.status})`)
      const buf = Buffer.from(await r.arrayBuffer())
      if (buf.length > 30 * 1024 * 1024) throw new Error(`${u} is over 30 MB`)
      return buf
    }
    try {
      const [feedScene, storyScene] = [await get(b.feed_scene_url!), await get(b.story_scene_url!)]
      // Kado cuts the product out of the approved photo itself; a cutout sent in
      // (Higgsfield remove_background) is only for photos without a plain backdrop.
      const cutouts = [] as Buffer[]
      for (const [k, u] of sources.entries()) {
        if (cutUrls[k]) cutouts.push(await get(cutUrls[k]))
        else {
          try { cutouts.push(await removePlainBackground(await get(u))) } catch (e) { errors.push(`product photo ${k + 1}: ${(e as Error).message}`) }
        }
      }
      if (textMode === 'scene') {
        // The approved words only. Feed: the headline plus the extra lines
        // approved with the copy. Story (2026-12-13, Jayden): the headline, so
        // the product gets the room, and (2026-12-14) at most one of the
        // approved extra lines under the product ("Black owned", "50+
        // designs"). Meta adds its own Shop Now button there; no button or domain.
        const extras = concept.on_image_extra ?? []
        const feedExpected = [concept.on_image_headline, ...extras]
        for (const problem of compareAdText(feedExpected, b.feed_words!)) errors.push(`feed ad text: ${problem}. Regenerate it.`)
        const storyTries = [[concept.on_image_headline], ...extras.map((e) => [concept.on_image_headline, e])].map((o) => compareAdText(o, b.story_words!))
        const storyBest = storyTries.reduce((a, c) => (c.length < a.length ? c : a))
        for (const problem of storyBest) {
          errors.push(`story ad text: ${problem}. The story ad has the headline and at most one approved extra line under the product: no button or domain. Regenerate it.`)
        }
      }
      for (const [p, buf] of [['feed', feedScene], ['story', storyScene]] as const) {
        const m = await sharp(buf).metadata()
        const problem = checkImageSize(m.width ?? 0, m.height ?? 0, p)
        if (problem) errors.push(`${p} scene: ${problem}`)
      }
      for (const [i, c] of cutouts.entries()) {
        const problem = await checkCutout(c)
        if (problem) errors.push(`cutout ${i + 1}: ${problem}`)
      }
      if (errors.length) return reply.code(422).send({ errors })

      // Words and button a little outside the safe zone: moved by Kado, not regenerated.
      const fit = textMode === 'scene' ? await fitStory(storyScene) : null
      const storyBox = fit && b.story_product_box ? fit.mapBox(b.story_product_box) : b.story_product_box
      if (textMode === 'scene' && storyBox && storyBox.h < STORY_MIN_PRODUCT_H) {
        return reply.code(422).send({
          errors: [`story product space is ${Math.round(storyBox.h * 100)}% of the height; it needs at least ${Math.round(STORY_MIN_PRODUCT_H * 100)}%. Regenerate the story with a smaller headline right under the top 14% and the empty product space filling the rest down to 65%.`],
        })
      }

      const out: Record<Placement, string> = { feed: '', story: '' }
      for (const p of ['feed', 'story'] as const) {
        const img = await compose({
          placement: p, scene: p === 'feed' ? feedScene : fit?.scene ?? storyScene, cutouts,
          headline: textMode === 'kado' ? concept.on_image_headline : null, textHex: b.text_hex, bandHex: b.band_hex ?? null,
          productBox: p === 'feed' ? b.feed_product_box : storyBox, textBox: p === 'feed' ? b.feed_text_box : b.story_text_box,
        })
        const meta = await metadataProblems(img)
        if (meta.length) return reply.code(500).send({ error: `The ${p} image still had ${meta.join(', ')}; not saved.` })
        const { rows: saved } = await db.query<{ id: string }>(`INSERT INTO uploaded_images (content_type, data) VALUES ('image/jpeg', $1) RETURNING id`, [img])
        out[p] = `${process.env.API_URL ?? `${req.protocol}://${req.headers.host}`}/uploads/${saved[0].id}`
      }
      await db.query(
        `UPDATE creative_concepts SET image_url = $2, image_url_916 = $3, product_image_urls = $4 WHERE id = $1`,
        [concept.id, out.feed, out.story, sources]
      )
      return reply.send({ image_url: out.feed, image_url_916: out.story, metadata: 'none', story_moved_into_safe_zone: fit?.moved ?? false })
    } catch (err) {
      return reply.code(422).send({ errors: [(err as Error).message] })
    }
  })
}
