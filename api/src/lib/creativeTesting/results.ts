import { db } from '../../db'
import { SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { todayIn } from '../recommendations/performance'
import { nextAngleStatus, TEST_DAYS } from './decisions'
import { BuildContext, buildContext, cleanLandingUrl, MetaError, metaGraph, verifyAd } from './metaBuilder'
import { scaleCampaignName, winnerAdsetName } from './naming'
import { getPlan, getSettings, judgeAll, listConcepts } from './store'

// Creative test results (2026-12-11). Every morning Kado judges each launched
// test ad on Meta's own numbers (decisions.ts) and records it:
//   watch  -> result 'watch', watch_since today (3 more days)
//   kill / early kill -> result 'killed', and the ad is paused in Meta
//   unread (volume mode, under 2x CPA after its week) -> 'unread', paused
//   winner -> 'winner', and a green post in the team channel with a
//             Graduate button (admins and media buyers only)
// A test ad set whose ads are all finished is paused and marked ended. Angle
// statuses (untested/testing/proven/retired) follow from the finished weeks.
//
// Graduate: the winner's own creative (same post, so likes and comments carry
// over) goes into this week's WIN_ ad set in the SCALE_ campaign (CBO), and
// the test ad is paused. Kado only pauses or adds ads inside the TEST_ and
// SCALE_ campaigns it made; it never touches the client's other campaigns.

export const GRAD_PREFIX = 'ctg'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

async function pauseInMeta(ctx: BuildContext | null, id: string | null): Promise<boolean> {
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
  angles: { name: string; from: string; to: string }[]
  errors: string[]
}

/** Judge one client's live test ads and record the results. */
export async function judgeClient(clientId: string, todayOverride?: string): Promise<JudgeSummary> {
  const out: JudgeSummary = { clientId, watch: [], killed: [], unread: [], winners: [], ended: [], angles: [], errors: [] }
  const { rows: cr } = await db.query<{ timezone: string | null }>(`SELECT timezone FROM clients WHERE id = $1`, [clientId])
  const today = todayOverride ?? todayIn(cr[0]?.timezone ?? 'America/New_York')
  const s = await getSettings(clientId)
  const cold = await getPlan(clientId, s, 'COLD')
  const rt = s.rt_enabled ? await getPlan(clientId, s, 'RT') : null
  const judged = judgeAll(
    await listConcepts(clientId),
    {
      COLD: { targetCpa: cold.inputs.targetCpa, targetRoas: s.target_roas, mode: s.test_mode },
      RT: { targetCpa: rt?.inputs.targetCpa ?? null, targetRoas: s.target_roas, mode: s.test_mode },
    },
    today
  )
  const { rows: pr } = await db.query<{ auto_pause_kills: boolean | null }>(`SELECT auto_pause_kills FROM creative_settings WHERE client_id = $1`, [clientId])
  const autoPause = pr[0]?.auto_pause_kills !== false
  let ctx: BuildContext | null = null
  const meta = async () => {
    if (!ctx) ctx = await buildContext(clientId)
    return ctx
  }

  for (const c of judged) {
    const d = c.decision
    if (!d || d.verdict === 'pending') continue
    const id = (c as { id?: unknown }).id as string
    if (d.verdict === 'watch') {
      if (c.result === 'watch') continue
      await db.query(
        `UPDATE creative_concepts SET result = 'watch', result_reason = $2, watch_since = $3, result_at = NOW(), result_by = 'kado' WHERE id = $1 AND result IS NULL`,
        [id, d.reason, today]
      )
      out.watch.push(c.concept_id)
      continue
    }
    const result = d.verdict === 'winner' ? 'winner' : d.verdict === 'unread' ? 'unread' : 'killed'
    const { rowCount } = await db.query(
      `UPDATE creative_concepts SET result = $2, result_reason = $3, result_at = NOW(), result_by = 'kado'
       WHERE id = $1 AND (result IS NULL OR result = 'watch')`,
      [id, result, `${d.verdict === 'early_kill' ? 'Early kill. ' : ''}${d.reason}`]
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

  out.angles = await updateAngleStatuses(clientId, today)
  if (out.winners.length) await postWinners(clientId).catch((e) => out.errors.push(`winner post: ${(e as Error).message}`))
  return out
}

/** Weekly batches per angle, oldest first, once every ad in the batch has a final result or its week is over. */
export async function updateAngleStatuses(clientId: string, today: string): Promise<JudgeSummary['angles']> {
  const { rows } = await db.query<{ angle_id: string; name: string; status: string; launch_date: string; winners: string; read: string; open: string }>(
    `SELECT a.id AS angle_id, a.name, a.status, c.launch_date::text AS launch_date,
            COUNT(*) FILTER (WHERE c.result = 'winner') AS winners,
            COUNT(*) FILTER (WHERE c.result IN ('winner', 'killed', 'watch')) AS read,
            COUNT(*) FILTER (WHERE c.result IS NULL OR c.result = 'watch') AS open
     FROM creative_angles a
     JOIN creative_concepts c ON c.angle_id = a.id
     JOIN creative_adsets s ON s.id = c.adset_id AND s.kind = 'test' AND s.status IN ('live', 'manual_done', 'ended')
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
    elements: [{ type: 'mrkdwn', text: "Graduate moves this ad (same post, so its likes and comments come along) into this week's WIN_ ad set in the SCALE_ campaign and pauses the test ad." }],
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
            s.name AS adset_name, s.daily_budget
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
    const res = await fetch(cfg.teamUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // Buttons sit in top-level blocks (Slack sends them back on click); the green bar is a small attachment, like the approval posts.
      body: JSON.stringify({
        text: fallback, unfurl_links: false, unfurl_media: false, blocks: winnerBlocks(w),
        attachments: [{ color: SLACK_COLORS.win, fallback, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'Creative test winner · graduate to scale' }] }] }],
      }),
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
async function ensureScaleCampaign(clientId: string, ctx: BuildContext, startBudget: number): Promise<string> {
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
  const made = await metaGraph('POST', `${ctx.account}/campaigns`, ctx.token, scaleCampaignParams(scaleCampaignName('COLD', r.brand_code || r.name), budget))
  await db.query(`UPDATE creative_settings SET scale_cold_campaign_id = $2 WHERE client_id = $1`, [clientId, made.id])
  return String(made.id)
}

export function scaleCampaignParams(name: string, dailyBudget: number): Record<string, unknown> {
  return {
    name,
    objective: 'OUTCOME_SALES',
    buying_type: 'AUCTION',
    special_ad_categories: [],
    // CBO: Meta splits the campaign budget across the WIN_ ad sets.
    daily_budget: Math.round(dailyBudget * 100),
    bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
    status: 'ACTIVE',
  }
}

export function winnerAdsetParams(ctx: BuildContext, name: string, campaignId: string): Record<string, unknown> {
  return {
    name,
    campaign_id: campaignId,
    billing_event: 'IMPRESSIONS',
    optimization_goal: 'OFFSITE_CONVERSIONS',
    promoted_object: { pixel_id: ctx.pixelId, custom_event_type: 'PURCHASE' },
    targeting: { geo_locations: { countries: ctx.countries }, age_min: ctx.minAge, targeting_automation: { advantage_audience: 1 } },
    attribution_spec: [
      { event_type: 'CLICK_THROUGH', window_days: 7 },
      { event_type: 'VIEW_THROUGH', window_days: 1 },
    ],
    status: 'ACTIVE',
  }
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
  const undo = () => db.query(`UPDATE creative_concepts SET graduated_at = NULL WHERE id = $1 AND scale_ad_id IS NULL`, [conceptUuid])
  if (!w.meta_creative_id) {
    await undo()
    return { ok: false, message: `${w.concept_id} was uploaded by hand, so Kado doesn't have its creative. Duplicate it into the SCALE campaign in Meta (use existing post).` }
  }
  try {
    const ctx = await buildContext(w.client_id)
    const today = todayIn('America/New_York')
    const campaignId = await ensureScaleCampaign(w.client_id, ctx, Number(w.daily_budget ?? 0) || 20)
    const adsetName = winnerAdsetName(w.audience as never, today)

    // This week's WIN_ ad set: reuse it, or make it.
    await db.query(
      `INSERT INTO creative_adsets (client_id, kind, name, audience, launch_date, status, meta_campaign_id)
       VALUES ($1, 'winner', $2, $3, $4, 'building', $5) ON CONFLICT (client_id, name) DO NOTHING`,
      [w.client_id, adsetName, w.audience, today, campaignId]
    )
    const { rows: ar } = await db.query<{ id: string; meta_adset_id: string | null }>(
      `SELECT id, meta_adset_id FROM creative_adsets WHERE client_id = $1 AND name = $2`,
      [w.client_id, adsetName]
    )
    let metaAdsetId = ar[0].meta_adset_id
    if (!metaAdsetId) {
      const made = await metaGraph('POST', `${ctx.account}/adsets`, ctx.token, winnerAdsetParams(ctx, adsetName, campaignId))
      metaAdsetId = String(made.id)
      await db.query(`UPDATE creative_adsets SET meta_adset_id = $2, status = 'live', built_at = NOW() WHERE id = $1`, [ar[0].id, metaAdsetId])
    }

    // Same creative id = same post, so engagement carries over.
    const ad = await metaGraph('POST', `${ctx.account}/ads`, ctx.token, {
      name: w.concept_id, adset_id: metaAdsetId, creative: { creative_id: w.meta_creative_id }, status: 'ACTIVE',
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
      summary: `:mortar_board: *Graduated* by <@${slackUserId}> into \`${adsetName}\` (SCALE campaign). Same post, tracking checked. Test ad paused.`,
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

