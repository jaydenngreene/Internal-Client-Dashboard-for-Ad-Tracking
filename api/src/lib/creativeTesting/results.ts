import { slackSend } from '../slackPost'
import { checkFunding, fundingText, testTargetCpa } from './funding'
import { etToday } from '../metrics/etDate'
import { db } from '../../db'
import { SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { nextAngleStatus, TEST_DAYS } from './decisions'
import { BuildContext, buildContext, cleanLandingUrl, MetaError, metaGraph, verifyAd } from './metaBuilder'
import { namePart, scaleCampaignName } from './naming'
import { getPlan, getSettings, judgeAll, listConcepts, testingContext } from './store'
import { CONVERSION_WORD } from './businessType'
import { postLateSales, type LateSale } from '../ctrev'
import { getDecisionSourceState } from '../rulebook/store'
import { getDailyAdRows } from '../metrics/adStats'
import { addDays } from '../metrics/etDate'
import { SOURCE_SHORT, type DecisionSource } from '../rulebook/source'
import { scaleBidFor, winnerAdsetCap, type ScaleBid } from './scaleBidding'

// Creative test results (2026-12-11). Every morning Kado judges each launched
// test ad (decisions.ts, on the one rulebook since 2026-12-14: Kado tracked
// numbers decide unless tracking is broken, Meta's beside them) and records it:
//   watch  -> result 'watch', watch_since today (3 more days)
//   kill / early kill -> result 'killed', and the ad is paused in Meta
//   unread (volume mode, under 2x CPA after its week) -> 'unread', paused
//   winner -> 'winner', and a green post in the team channel with a
//             Graduate button (admins and media buyers only)
// A test ad set whose ads are all finished is paused and marked ended. Angle
// statuses (untested/testing/proven/retired) follow from the finished weeks.
//
// Graduate: the winner's own creative (same post, so likes and comments carry
// over) goes into its own WIN_ ad set in the SCALE_ campaign (CBO), and
// the test ad is paused. Kado only pauses or adds ads inside the TEST_ and
// SCALE_ campaigns it made; it never touches the client's other campaigns.

export const GRAD_PREFIX = 'ctg'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export async function pauseInMeta(ctx: BuildContext | null, id: string | null): Promise<boolean> {
  if (!ctx || !id) return false
  try {
    await metaGraph('POST', id, ctx.token, { status: 'PAUSED' })
    return true
  } catch (e) {
    console.error('[creative] pause failed', id, (e as Error).message)
    return false
  }
}

export interface JudgeSummary {
  clientId: string
  watch: string[]
  killed: string[]
  unread: string[]
  winners: string[]
  ended: string[]
  /** Killed ads brought back by the late-conversion re-check. */
  revived: string[]
  angles: { name: string; from: string; to: string }[]
  errors: string[]
}

/** Judge one client's live test ads and record the results. */
export async function judgeClient(clientId: string, todayOverride?: string): Promise<JudgeSummary> {
  const out: JudgeSummary = { clientId, watch: [], killed: [], unread: [], winners: [], ended: [], revived: [], angles: [], errors: [] }
  const today = todayOverride ?? etToday()
  const s = await getSettings(clientId)
  const cold = await getPlan(clientId, s, 'COLD')
  const rt = s.rt_enabled ? await getPlan(clientId, s, 'RT') : null
  const tctx = await testingContext(clientId)
  // Late-conversion re-check (2026-12-11): ads Kado killed at least 18 hours
  // ago get judged again with the conversions that came in since. Sales and
  // leads are often credited to the ad a day or more after the click. A kill
  // that no longer holds is undone. Each ad is re-checked until its business
  // type's window (24h ecom, 48h leads and booked calls) has passed.
  const { rows: rc } = await db.query<{ id: string; hours: string }>(
    `SELECT id, EXTRACT(EPOCH FROM NOW() - result_at) / 3600 AS hours FROM creative_concepts
     WHERE client_id = $1 AND result = 'killed' AND result_by = 'kado' AND rechecked_at IS NULL AND revived_at IS NULL
       AND result_at <= NOW() - INTERVAL '18 hours'`,
    [clientId]
  )
  const recheck = new Map(rc.map((r) => [r.id, Number(r.hours)]))
  // Decision source (one rulebook): Kado tracked purchases come through the
  // rulebook adapter, never creativeTesting/store.ts. While tracking is
  // broken the store's Meta numbers decide as before.
  const source: DecisionSource = (await getDecisionSourceState(clientId).catch(() => null))?.source ?? 'kado'
  const listed = await listConcepts(clientId)
  const kado = source === 'kado' ? await kadoTestNumbers(clientId, listed, today).catch(() => null) : null
  const metaNums = new Map<string, { purchases: number; revenue: number }>()
  const concepts = listed.map((c) => {
    const id = (c as { id?: unknown }).id as string
    const k = kado && c.meta_ad_id ? kado.get(c.meta_ad_id) : undefined
    metaNums.set(id, { purchases: c.purchases, revenue: c.revenue })
    const sourced = k ? { ...c, purchases: k.purchases, revenue: k.revenue } : c
    return recheck.has(id) ? { ...sourced, result: null } : sourced
  })
  const sourceNote = (id: string, decidedOnKado: boolean) => {
    const m = metaNums.get(id)
    return decidedOnKado && m ? ` Decided on ${SOURCE_SHORT.kado} tracked. ${SOURCE_SHORT.meta}: ${m.purchases} purchase(s), $${m.revenue.toFixed(2)}.` : ''
  }
  const judged = judgeAll(
    concepts,
    {
      COLD: { targetCpa: cold.inputs.targetCpa, targetRoas: s.target_roas, mode: s.test_mode },
      // Versions of a retargeting ad can run while weekly retargeting tests are off: same bar as the rest.
      RT: { targetCpa: (rt ?? cold).inputs.targetCpa, targetRoas: s.target_roas, mode: s.test_mode },
    },
    today,
    tctx
  )
  const { rows: pr } = await db.query<{ auto_pause_kills: boolean | null }>(`SELECT auto_pause_kills FROM creative_settings WHERE client_id = $1`, [clientId])
  const autoPause = pr[0]?.auto_pause_kills !== false
  let ctx: BuildContext | null = null
  const meta = async () => {
    if (!ctx) ctx = await buildContext(clientId)
    return ctx
  }

  const lateSales: LateSale[] = []
  for (const c of judged) {
    const d = c.decision
    if (!d || d.verdict === 'pending') continue
    const id = (c as { id?: unknown }).id as string
    if (recheck.has(id)) {
      // A late sale on a killed ad: an FYI with a Turn back on button. Kado
      // never turns it back on by itself (one rulebook, 2026-12-14).
      if (d.verdict === 'winner' || d.verdict === 'watch') {
        lateSales.push({ uuid: id, conceptId: c.concept_id, verdict: d.verdict, reason: `${d.reason}${sourceNote(id, !!kado)}` })
        await db.query(`UPDATE creative_concepts SET rechecked_at = NOW() WHERE id = $1`, [id])
      } else if ((recheck.get(id) ?? 0) >= tctx.profile.recheckHours) {
        await db.query(`UPDATE creative_concepts SET rechecked_at = NOW() WHERE id = $1`, [id])
      }
      continue
    }
    if (d.verdict === 'watch') {
      if (c.result === 'watch') continue
      await db.query(
        `UPDATE creative_concepts SET result = 'watch', result_reason = $2, watch_since = $3, result_at = NOW(), result_by = 'kado' WHERE id = $1 AND result IS NULL`,
        [id, `${d.reason}${sourceNote(id, !!kado)}`, today]
      )
      out.watch.push(c.concept_id)
      continue
    }
    const result = d.verdict === 'winner' ? 'winner' : d.verdict === 'unread' ? 'unread' : 'killed'
    const { rowCount } = await db.query(
      `UPDATE creative_concepts SET result = $2, result_reason = $3, result_at = NOW(), result_by = 'kado'
       WHERE id = $1 AND (result IS NULL OR result = 'watch')`,
      [id, result, `${d.verdict === 'early_kill' ? 'Early kill. ' : ''}${d.reason}${sourceNote(id, !!kado)}`]
    )
    if (!rowCount) continue
    if (result === 'winner') { out.winners.push(c.concept_id); continue }
    ;(result === 'unread' ? out.unread : out.killed).push(c.concept_id)
    // Only ads Kado built itself, in its TEST_ campaign.
    if (autoPause && c.meta_ad_id) {
      try {
        if (await pauseInMeta(await meta(), c.meta_ad_id)) await db.query(`UPDATE creative_concepts SET paused_at = NOW() WHERE id = $1`, [id])
      } catch (e) {
        out.errors.push(`${c.concept_id}: couldn't pause (${(e as Error).message})`)
      }
    }
  }

  // Ad sets whose every ad is finished (killed, unread or graduated) end.
  const { rows: done } = await db.query<{ id: string; name: string; meta_adset_id: string | null }>(
    `SELECT s.id, s.name, s.meta_adset_id FROM creative_adsets s
     WHERE s.client_id = $1 AND s.kind = 'test' AND s.status IN ('live', 'manual_done')
       AND s.launch_date <= $2::date - $3::int
       AND NOT EXISTS (
         SELECT 1 FROM creative_concepts c WHERE c.adset_id = s.id
           AND NOT (COALESCE(c.result IN ('killed', 'unread', 'rejected_by_meta'), FALSE) OR c.graduated_at IS NOT NULL)
       )`,
    [clientId, today, TEST_DAYS]
  )
  for (const a of done) {
    if (autoPause && a.meta_adset_id) {
      try { await pauseInMeta(await meta(), a.meta_adset_id) } catch (e) { out.errors.push(`${a.name}: couldn't pause (${(e as Error).message})`) }
    }
    await db.query(`UPDATE creative_adsets SET status = 'ended' WHERE id = $1`, [a.id])
    out.ended.push(a.name)
  }

  if (lateSales.length) {
    await postLateSales(clientId, lateSales, CONVERSION_WORD[tctx.profile.conversion][1]).catch((e) => out.errors.push(`late sale post: ${(e as Error).message}`))
  }
  out.angles = await updateAngleStatuses(clientId, today)
  if (out.winners.length) await postWinners(clientId).catch((e) => out.errors.push(`winner post: ${(e as Error).message}`))
  return out
}

/**
 * Weekly batches per angle, oldest first, once every ad in the batch has a
 * final result or its week is over. Iteration ad sets don't count: they test
 * new hooks on a proven image, not the angle.
 */
export async function updateAngleStatuses(clientId: string, today: string): Promise<JudgeSummary['angles']> {
  const { rows } = await db.query<{ angle_id: string; name: string; status: string; launch_date: string; winners: string; read: string; open: string }>(
    `SELECT a.id AS angle_id, a.name, a.status, c.launch_date::text AS launch_date,
            COUNT(*) FILTER (WHERE c.result = 'winner') AS winners,
            COUNT(*) FILTER (WHERE c.result IN ('winner', 'killed', 'watch')) AS read,
            COUNT(*) FILTER (WHERE c.result IS NULL OR c.result = 'watch') AS open
     FROM creative_angles a
     JOIN creative_concepts c ON c.angle_id = a.id
     JOIN creative_adsets s ON s.id = c.adset_id AND s.kind = 'test' AND NOT s.is_iteration AND s.status IN ('live', 'manual_done', 'ended')
     WHERE a.client_id = $1 AND a.status IN ('testing', 'proven') AND c.launch_date <= $2::date - $3::int
     GROUP BY a.id, a.name, a.status, c.launch_date
     ORDER BY a.id, c.launch_date`,
    [clientId, today, TEST_DAYS]
  )
  const byAngle = new Map<string, { name: string; status: string; weeks: { winners: number; read: boolean }[] }>()
  for (const r of rows) {
    // A week still being decided (an ad on watch, or not yet judged) doesn't count yet.
    if (Number(r.open) > 0 && Number(r.winners) === 0) continue
    const a = byAngle.get(r.angle_id) ?? { name: r.name, status: r.status, weeks: [] }
    a.weeks.push({ winners: Number(r.winners), read: Number(r.read) > 0 })
    byAngle.set(r.angle_id, a)
  }
  const changed: JudgeSummary['angles'] = []
  for (const [id, a] of byAngle) {
    const next = nextAngleStatus(a.status as 'testing' | 'proven', a.weeks)
    if (next === a.status) continue
    await db.query(
      `UPDATE creative_angles SET status = $2, retired_at = CASE WHEN $2 = 'retired' THEN NOW() ELSE retired_at END WHERE id = $1`,
      [id, next]
    )
    changed.push({ name: a.name, from: a.status, to: next })
  }
  return changed
}

// ---------- winner posts and Graduate ----------

interface WinnerRow {
  id: string
  client_id: string
  concept_id: string
  client_name: string
  on_image_headline: string
  image_url: string | null
  result_reason: string | null
  home_adset?: string | null
  adset_name: string | null
  daily_budget: string | null
}

export function winnerBlocks(w: WinnerRow): unknown[] {
  const blocks: unknown[] = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `:trophy: *Winner: \`${esc(w.concept_id)}\`* (${esc(w.client_name)})\n"${esc(w.on_image_headline)}" · ${esc(w.adset_name ?? '')}\n${esc(w.result_reason ?? '')}`,
      },
    },
  ]
  if (w.image_url && /^https:\/\//.test(w.image_url)) blocks.push({ type: 'image', image_url: w.image_url, alt_text: w.concept_id })
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: w.home_adset
      ? `Graduate adds this ad (same post) to \`${esc(w.home_adset)}\`, where the original runs, and pauses the test ad.`
      : "Graduate moves this ad (same post, so its likes and comments come along) into its own WIN_ ad set in the SCALE_ campaign, with a minimum spend for its first week, and pauses the test ad." }],
  })
  blocks.push({
    type: 'actions',
    block_id: `${GRAD_PREFIX}_decide:${w.id}`,
    elements: [{ type: 'button', style: 'primary', action_id: `${GRAD_PREFIX}:graduate:${w.id}`, value: w.id, text: { type: 'plain_text', text: 'Graduate' } }],
  })
  return blocks
}

async function loadWinner(conceptUuid: string): Promise<WinnerRow | null> {
  const { rows } = await db.query<WinnerRow>(
    `SELECT c.id, c.client_id, c.concept_id, cl.name AS client_name, c.on_image_headline, c.image_url, c.result_reason,
            s.name AS adset_name, s.daily_budget,
            (SELECT r.source->>'adset_name' FROM ad_variation_requests r WHERE r.id = s.variation_request_id) AS home_adset
     FROM creative_concepts c JOIN clients cl ON cl.id = c.client_id LEFT JOIN creative_adsets s ON s.id = c.adset_id
     WHERE c.id = $1`,
    [conceptUuid]
  )
  return rows[0] ?? null
}

/** One green post per new winner, in the team channel. */
export async function postWinners(clientId: string): Promise<number> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) return 0
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM creative_concepts WHERE client_id = $1 AND result = 'winner' AND graduated_at IS NULL AND winner_posted_at IS NULL`,
    [clientId]
  )
  let n = 0
  for (const r of rows) {
    const w = await loadWinner(r.id)
    if (!w) continue
    const fallback = `Winner: ${w.concept_id}`
    const res = await slackSend(cfg.teamUrl, {
        text: fallback, unfurl_links: false, unfurl_media: false, blocks: winnerBlocks(w),
        attachments: [{ color: SLACK_COLORS.win, fallback, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'Creative test winner · graduate to scale' }] }] }],
      })
    if (res.ok) {
      await db.query(`UPDATE creative_concepts SET winner_posted_at = NOW() WHERE id = $1`, [r.id])
      n++
    }
  }
  return n
}

export function decodeGraduate(actionId: string): string | null {
  const [prefix, kind, id] = actionId.split(':')
  return prefix === GRAD_PREFIX && kind === 'graduate' && UUID_RE.test(id ?? '') ? id : null
}

export type GraduateResult = { ok: true; summary: string } | { ok: false; message: string }

/** CBO campaign SCALE_COLD_<brand>, made once. */
export async function ensureScaleCampaign(clientId: string, ctx: BuildContext, startBudget: number): Promise<string> {
  const { rows } = await db.query<{ scale_cold_campaign_id: string | null; brand_code: string | null; name: string; scale_daily_budget: string | null }>(
    `SELECT s.scale_cold_campaign_id, s.brand_code, s.scale_daily_budget, c.name FROM creative_settings s JOIN clients c ON c.id = s.client_id WHERE s.client_id = $1`,
    [clientId]
  )
  const r = rows[0]
  if (r.scale_cold_campaign_id) {
    const c = await metaGraph('GET', r.scale_cold_campaign_id, ctx.token, { fields: 'id,effective_status' }).catch(() => null)
    if (c && !['DELETED', 'ARCHIVED'].includes(c.effective_status)) return r.scale_cold_campaign_id
  }
  const budget = r.scale_daily_budget ? Number(r.scale_daily_budget) : startBudget
  // A new SCALE campaign is new daily spend: never make it underfunded (2026-12-16).
  const fund = await checkFunding({ clientId, ads: 1, targetCpa: await testTargetCpa(clientId, 'COLD'), adsetDaily: budget })
  if (!fund.ok) throw new MetaError(`there is no SCALE campaign yet and a new one isn't funded. ${fundingText(fund)}`, null, false)
  // Lowest cost, or cost cap when the client is set to it (scaleBidding.ts).
  const bid = await scaleBidFor(clientId)
  const made = await metaGraph('POST', `${ctx.account}/campaigns`, ctx.token, scaleCampaignParams(scaleCampaignName('COLD', r.brand_code || r.name), budget, ctx.metaEvent, bid))
  await db.query(`UPDATE creative_settings SET scale_cold_campaign_id = $2, scale_cold_bid_strategy = $3 WHERE client_id = $1`, [clientId, made.id, bid.strategy])
  return String(made.id)
}

export function scaleCampaignParams(name: string, dailyBudget: number, metaEvent: BuildContext['metaEvent'] = 'PURCHASE', bid: ScaleBid = { strategy: 'lowest_cost' }): Record<string, unknown> {
  return {
    name,
    objective: metaEvent === 'PURCHASE' ? 'OUTCOME_SALES' : 'OUTCOME_LEADS',
    buying_type: 'AUCTION',
    special_ad_categories: [],
    // CBO: Meta splits the campaign budget across the WIN_ ad sets.
    daily_budget: Math.round(dailyBudget * 100),
    // Cost cap: the cap itself goes on each WIN_ ad set (bid_amount), as Meta wants for CBO.
    bid_strategy: bid.strategy === 'cost_cap' ? 'COST_CAP' : 'LOWEST_COST_WITHOUT_CAP',
    status: 'ACTIVE',
  }
}

export function winnerAdsetParams(ctx: BuildContext, name: string, campaignId: string, costCap: number | null = null): Record<string, unknown> {
  return {
    name,
    campaign_id: campaignId,
    ...(costCap ? { bid_amount: Math.round(costCap * 100) } : {}),
    billing_event: 'IMPRESSIONS',
    optimization_goal: 'OFFSITE_CONVERSIONS',
    promoted_object: { pixel_id: ctx.pixelId, custom_event_type: ctx.metaEvent },
    targeting: { geo_locations: { countries: ctx.countries }, age_min: ctx.minAge, targeting_automation: { advantage_audience: 1 } },
    attribution_spec: [
      { event_type: 'CLICK_THROUGH', window_days: 7 },
      { event_type: 'VIEW_THROUGH', window_days: 1 },
    ],
    status: 'ACTIVE',
  }
}

/** Share of the SCALE campaign budget a new winner's ad set gets as its minimum daily spend, for its first week. */
export const NEW_WINNER_MIN_SHARE = 0.2
/** All new winners' minimums together stay under this share of the campaign budget. */
export const MIN_SHARE_TOTAL_CAP = 0.6
export const MIN_SPEND_DAYS = 7

/** Pure: the minimum daily spend (dollars) for a new winner's ad set, or null when there's no room. */
export function newWinnerMinSpend(campaignDaily: number | null, activeMinimums: number): number | null {
  if (!campaignDaily || campaignDaily <= 0) return null
  const want = Math.round(campaignDaily * NEW_WINNER_MIN_SHARE * 100) / 100
  const room = Math.round((campaignDaily * MIN_SHARE_TOTAL_CAP - activeMinimums) * 100) / 100
  const min = Math.min(want, room)
  return min >= 1 ? min : null
}

/** One ad set per winner (2026-12-23): WIN_COLD_261223_<ad>, unique per client. */
export function winnerAdsetLabel(audience: string, date: string, label: string): string {
  const [y, m, d] = date.split('-')
  const part = namePart(label).slice(0, 80).replace(/_+$/, '') || 'Winner'
  return `WIN_${audience}_${y.slice(2)}${m}${d}_${part}`
}

export interface WinnerAdset {
  id: string
  metaAdsetId: string
  name: string
  minSpend: number | null
}

/**
 * A new WIN_ ad set for one winner in the SCALE campaign (CBO), with the
 * cost cap when the campaign is on one, and a minimum daily spend for its
 * first 7 days so it gets a real test next to the proven ad sets. Kado's
 * SCALE check (scaleCheck.ts) takes the minimum off on day 7.
 */
export async function createWinnerAdset(clientId: string, ctx: BuildContext, campaignId: string, label: string, audience: string, today: string): Promise<WinnerAdset> {
  const base = winnerAdsetLabel(audience, today, label)
  let name = base
  for (let i = 2; ; i++) {
    const { rowCount } = await db.query(
      `INSERT INTO creative_adsets (client_id, kind, name, audience, launch_date, status, meta_campaign_id)
       VALUES ($1, 'winner', $2, $3, $4, 'building', $5) ON CONFLICT (client_id, name) DO NOTHING`,
      [clientId, name, audience, today, campaignId]
    )
    if (rowCount) break
    if (i > 20) throw new Error('too many winner ad sets with this name today')
    name = `${base}_${i}`
  }
  const { rows: ar } = await db.query<{ id: string }>(`SELECT id FROM creative_adsets WHERE client_id = $1 AND name = $2`, [clientId, name])
  const id = ar[0].id
  // The minimum comes from the campaign budget (Meta's own number).
  const camp = await metaGraph('GET', campaignId, ctx.token, { fields: 'daily_budget' }).catch(() => null)
  const daily = camp?.daily_budget ? Number(camp.daily_budget) / 100 : null
  const { rows: mr } = await db.query<{ total: string | null }>(
    `SELECT SUM(min_spend) AS total FROM creative_adsets
     WHERE client_id = $1 AND kind = 'winner' AND status = 'live' AND meta_campaign_id = $2 AND min_spend IS NOT NULL AND min_spend_removed_at IS NULL`,
    [clientId, campaignId]
  )
  const minSpend = newWinnerMinSpend(daily, Number(mr[0]?.total ?? 0))
  const params = winnerAdsetParams(ctx, name, campaignId, await winnerAdsetCap(clientId))
  let made: Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    made = await metaGraph('POST', `${ctx.account}/adsets`, ctx.token, minSpend ? { ...params, daily_min_spend_target: Math.round(minSpend * 100) } : params)
  } catch (e) {
    await db.query(`DELETE FROM creative_adsets WHERE id = $1 AND meta_adset_id IS NULL`, [id])
    throw e
  }
  await db.query(
    `UPDATE creative_adsets SET meta_adset_id = $2, status = 'live', built_at = NOW(), daily_budget = NULL,
       min_spend = $3, min_spend_until = CASE WHEN $3::numeric IS NULL THEN NULL ELSE $4::date + $5::int END
     WHERE id = $1`,
    [id, String(made.id), minSpend, today, MIN_SPEND_DAYS]
  )
  return { id, metaAdsetId: String(made.id), name, minSpend }
}

/** A winner ad set whose ad couldn't be made: pause it and mark it ended, so nothing empty is left live. */
export async function abandonWinnerAdset(ctx: BuildContext, a: WinnerAdset): Promise<void> {
  await pauseInMeta(ctx, a.metaAdsetId)
  await db.query(`UPDATE creative_adsets SET status = 'ended' WHERE id = $1`, [a.id])
}

/** Move a winner into SCALE (same creative and post) and pause the test ad. */
export async function graduate(conceptUuid: string, slackUserId: string): Promise<GraduateResult> {
  const claim = await db.query<{ client_id: string; concept_id: string; meta_creative_id: string | null; meta_ad_id: string | null; landing_url: string; audience: string; daily_budget: string | null }>(
    `UPDATE creative_concepts c SET graduated_at = NOW(), result_by = $2
     FROM creative_adsets s
     WHERE c.id = $1 AND s.id = c.adset_id AND c.result = 'winner' AND c.graduated_at IS NULL
     RETURNING c.client_id, c.concept_id, c.meta_creative_id, c.meta_ad_id, c.landing_url, c.audience, s.daily_budget`,
    [conceptUuid, `slack:${slackUserId}`]
  )
  if (!claim.rowCount) return { ok: false, message: 'This ad was already graduated, or it is not a winner.' }
  const w = claim.rows[0]
  // A new version of a retargeting or catalog ad goes back to the ad set its original runs in.
  const { rows: home } = await db.query<{ adset_id: string | null; adset_name: string | null; kind: string | null }>(
    `SELECT r.source->>'adset_id' AS adset_id, r.source->>'adset_name' AS adset_name, r.source->>'kind' AS kind
     FROM creative_concepts c JOIN creative_adsets s ON s.id = c.adset_id JOIN ad_variation_requests r ON r.id = s.variation_request_id WHERE c.id = $1`,
    [conceptUuid]
  )
  const original = home[0]?.adset_id ? { id: home[0].adset_id, name: home[0].adset_name ?? home[0].adset_id } : null
  const undo = () => db.query(`UPDATE creative_concepts SET graduated_at = NULL WHERE id = $1 AND scale_ad_id IS NULL`, [conceptUuid])
  if (!w.meta_creative_id) {
    await undo()
    return { ok: false, message: `${w.concept_id} was uploaded by hand, so Kado doesn't have its creative. Duplicate it into the SCALE campaign in Meta (use existing post).` }
  }
  try {
    const ctx = await buildContext(w.client_id)
    const today = etToday()
    if (original) {
      const ad = await metaGraph('POST', `${ctx.account}/ads`, ctx.token, {
        name: w.concept_id, adset_id: original.id, creative: { creative_id: w.meta_creative_id }, status: 'ACTIVE',
      })
      const problems = await verifyAd(ctx, String(ad.id), home[0].kind === 'catalog' ? null : cleanLandingUrl(w.landing_url))
      if (problems.length) {
        await pauseInMeta(ctx, String(ad.id))
        throw new MetaError(`Made the ad but paused it because tracking is wrong: ${problems.join('; ')}`, null, false)
      }
      await db.query(`UPDATE creative_concepts SET scale_ad_id = $2, graduated_to = $3 WHERE id = $1`, [conceptUuid, ad.id, original.name])
      if (await pauseInMeta(ctx, w.meta_ad_id)) await db.query(`UPDATE creative_concepts SET paused_at = NOW() WHERE id = $1`, [conceptUuid])
      return { ok: true, summary: `:mortar_board: *Graduated* by <@${slackUserId}> into \`${esc(original.name)}\`, next to the original. Same post, tracking checked. Test ad paused.` }
    }
    const campaignId = await ensureScaleCampaign(w.client_id, ctx, Number(w.daily_budget ?? 0) || 20)
    // Its own WIN_ ad set (one winner each), with a minimum spend for its first week.
    const set = await createWinnerAdset(w.client_id, ctx, campaignId, w.concept_id, w.audience, today)
    const adsetName = set.name

    // Same creative id = same post, so engagement carries over.
    const ad = await metaGraph('POST', `${ctx.account}/ads`, ctx.token, {
      name: w.concept_id, adset_id: set.metaAdsetId, creative: { creative_id: w.meta_creative_id }, status: 'ACTIVE',
    }).catch(async (e) => {
      await abandonWinnerAdset(ctx, set).catch(() => undefined)
      throw e
    })
    const problems = await verifyAd(ctx, String(ad.id), cleanLandingUrl(w.landing_url))
    if (problems.length) {
      await pauseInMeta(ctx, String(ad.id))
      throw new MetaError(`Made the SCALE ad but paused it because tracking is wrong: ${problems.join('; ')}`, null, false)
    }
    await db.query(`UPDATE creative_concepts SET scale_ad_id = $2, graduated_to = $3 WHERE id = $1`, [conceptUuid, ad.id, adsetName])
    if (await pauseInMeta(ctx, w.meta_ad_id)) await db.query(`UPDATE creative_concepts SET paused_at = NOW() WHERE id = $1`, [conceptUuid])
    return {
      ok: true,
      summary: `:mortar_board: *Graduated* by <@${slackUserId}> into its own ad set \`${adsetName}\` (SCALE campaign)${set.minSpend ? `, with a $${set.minSpend.toFixed(2)}/day minimum for its first ${MIN_SPEND_DAYS} days` : ''}. Same post, tracking checked. Test ad paused.`,
    }
  } catch (e) {
    await undo()
    return { ok: false, message: `Kado couldn't graduate ${w.concept_id}: ${(e as Error).message}. Try again, or duplicate it into SCALE by hand (use existing post).` }
  }
}

/** The winner post after Graduate: the button becomes one line saying what happened. */
export function graduatedMessage(message: { text?: string; blocks?: { block_id?: string }[]; attachments?: unknown[] }, summary: string): Record<string, unknown> {
  const blocks = (message.blocks ?? []).filter((b) => !String(b.block_id ?? '').startsWith(`${GRAD_PREFIX}_`))
  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: summary } } as never)
  return { replace_original: true, text: message.text ?? '', blocks, ...(message.attachments ? { attachments: message.attachments } : {}) }
}

/** Tell the team which killed ads came back, and why. */
/** Kado tracked purchases per TEST ad since its launch, through the rulebook adapter. */
async function kadoTestNumbers(
  clientId: string,
  concepts: { meta_ad_id: string | null; launch_date?: string | null }[],
  today: string
): Promise<Map<string, { purchases: number; revenue: number }>> {
  const launched = concepts.filter((c) => c.meta_ad_id && c.launch_date).map((c) => c.launch_date as string).sort()
  const out = new Map<string, { purchases: number; revenue: number }>()
  if (!launched.length) return out
  const rows = await getDailyAdRows(clientId, launched[0], addDays(today, -1))
  const since = new Map(concepts.filter((c) => c.meta_ad_id).map((c) => [c.meta_ad_id as string, c.launch_date ?? null]))
  for (const r of rows) {
    if (!r.adId || !since.has(r.adId)) continue
    const from = since.get(r.adId)
    if (from && r.date < from) continue
    const x = out.get(r.adId) ?? { purchases: 0, revenue: 0 }
    x.purchases += r.kadoPurchases
    x.revenue += r.kadoRevenue
    out.set(r.adId, x)
  }
  // Ads with no Kado-tracked purchase still decide on Kado (0), not Meta.
  for (const id of since.keys()) if (!out.has(id)) out.set(id, { purchases: 0, revenue: 0 })
  return out
}

/** Scheduler: every enabled client. */
export async function judgeAllClients(): Promise<JudgeSummary[]> {
  const { rows } = await db.query<{ client_id: string }>(`SELECT client_id FROM creative_settings WHERE enabled`)
  const out: JudgeSummary[] = []
  for (const r of rows) {
    try {
      out.push(await judgeClient(r.client_id))
    } catch (e) {
      console.error('[creative] judging failed', r.client_id, e)
    }
  }
  return out
}

