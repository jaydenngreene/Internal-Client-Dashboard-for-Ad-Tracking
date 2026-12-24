import { db } from '../../db'
import { addDays, etToday } from '../metrics/etDate'
import { getDailyAdRows, type DailyAdRow } from '../metrics/adStats'
import { getDecisionSourceState } from '../rulebook/store'
import { getRuleSettings } from '../rulebook/settings'
import type { DecisionSource } from '../rulebook/source'
import type { RuleSettings } from '../rulebook/defaults'
import { slackSend, SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { judge, linkCtr, median, type Decision } from './decisions'
import { testTargetCpa } from './funding'
import { buildContext, metaGraph } from './metaBuilder'
import { abandonWinnerAdset, createWinnerAdset, ensureScaleCampaign, MIN_SPEND_DAYS, pauseInMeta } from './results'

// Your own test campaigns (2026-12-23, Jayden). Campaigns built by hand in
// Ads Manager, with the spend picked by hand, judged every morning with the
// same test rules as Kado's TEST_ campaigns (rulebook judgeTestAd, through
// decisions.ts judge): pending under 1x target CPA, tested at 2x, Watch for 3
// days, the early kill, no kill before 72 hours, a winner needs 3+ purchases
// and must still hit the bar in the last 3 days. Volume mode: Meta spreads the
// spend, so an ad still under its test spend after 7 days is "unread".
//
// Kado never changes these campaigns by itself. New results go to the team
// channel in one post: winners get Graduate (the same post, so likes and
// comments carry over, goes into its own WIN_ ad set in the client's
// SCALE_COLD campaign, made with the first winner; the test ad is paused),
// kills and unread ads get Turn off. The rulebook leaves these campaigns out
// like TEST_ ones, so they never get scale or kill cards.

export const OWN_PREFIX = 'otc'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** An ad with no spend in this many days (through yesterday) was turned off by hand: not judged. */
const IDLE_DAYS = 2

export interface OwnCampaign {
  meta_campaign_id: string
  name: string | null
  added_by: string | null
  added_at: string
}

export async function listOwnTestCampaigns(clientId: string): Promise<OwnCampaign[]> {
  const { rows } = await db.query<OwnCampaign>(
    `SELECT meta_campaign_id, name, added_by, added_at::text AS added_at FROM own_test_campaigns WHERE client_id = $1 ORDER BY added_at`,
    [clientId]
  )
  return rows
}

export async function ownTestCampaignIds(clientId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>(`SELECT meta_campaign_id AS id FROM own_test_campaigns WHERE client_id = $1`, [clientId])
  return new Set(rows.map((r) => r.id))
}

/** Campaigns this client spent on in the last 30 days, for the picker. */
export async function recentCampaigns(clientId: string): Promise<{ id: string; name: string | null; spend: number; last: string }[]> {
  const { rows } = await db.query<{ id: string; name: string | null; spend: string; last: string }>(
    `SELECT campaign_id AS id, (ARRAY_AGG(campaign_name ORDER BY date DESC))[1] AS name, SUM(spend) AS spend, MAX(date)::text AS last
     FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND campaign_id IS NOT NULL
       AND date >= (NOW() AT TIME ZONE 'America/New_York')::date - 30
     GROUP BY campaign_id HAVING SUM(spend) > 0 ORDER BY MAX(date) DESC, SUM(spend) DESC`,
    [clientId]
  )
  return rows.map((r) => ({ id: r.id, name: r.name, spend: Math.round(Number(r.spend) * 100) / 100, last: r.last }))
}

/** Replace the client's list. Ids must be campaigns it spent on in the last 30 days. */
export async function setOwnTestCampaigns(clientId: string, ids: string[], by: string | null): Promise<{ ok: true } | { ok: false; error: string }> {
  const uniq = [...new Set(ids.map((i) => String(i).trim()).filter(Boolean))]
  if (uniq.some((i) => !/^\d{5,25}$/.test(i))) return { ok: false, error: 'Campaign ids are digits only.' }
  if (uniq.length > 20) return { ok: false, error: 'At most 20 test campaigns.' }
  const known = new Map((await recentCampaigns(clientId)).map((c) => [c.id, c.name]))
  const current = await ownTestCampaignIds(clientId)
  const bad = uniq.filter((i) => !known.has(i) && !current.has(i))
  if (bad.length) return { ok: false, error: `Not a campaign this client spent on in the last 30 days: ${bad.join(', ')}` }
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    await client.query(`DELETE FROM own_test_campaigns WHERE client_id = $1 AND NOT (meta_campaign_id = ANY($2::text[]))`, [clientId, uniq])
    for (const id of uniq) {
      await client.query(
        `INSERT INTO own_test_campaigns (client_id, meta_campaign_id, name, added_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (client_id, meta_campaign_id) DO UPDATE SET name = COALESCE(EXCLUDED.name, own_test_campaigns.name)`,
        [clientId, id, known.get(id) ?? null, by]
      )
    }
    await client.query('COMMIT')
  } catch (e) {
    await client.query('ROLLBACK')
    throw e
  } finally {
    client.release()
  }
  return { ok: true }
}

// ---------- judging ----------

export interface OwnAdStats {
  adId: string
  campaignId: string
  adName: string
  adsetName: string | null
  firstSpend: string
  lastSpend: string
  spend: number
  impressions: number
  linkClicks: number
  addToCarts: number
  purchases: number
  revenue: number
  otherPurchases: number
  otherRevenue: number
  recent: { spend: number; purchases: number; revenue: number }
}

/** Pure: daily rows to per-ad totals since each ad's first spend, on the decision source. */
export function aggregateOwnAds(rows: DailyAdRow[], campaignIds: Set<string>, source: DecisionSource, today: string): OwnAdStats[] {
  const recentFrom = addDays(today, -3)
  const by = new Map<string, OwnAdStats>()
  for (const r of rows) {
    if (r.platform !== 'facebook_ads' || !r.adId || !r.campaignId || !campaignIds.has(r.campaignId)) continue
    let a = by.get(r.adId)
    if (!a) {
      a = {
        adId: r.adId, campaignId: r.campaignId, adName: r.adName ?? r.adId, adsetName: r.adsetName, firstSpend: '', lastSpend: '',
        spend: 0, impressions: 0, linkClicks: 0, addToCarts: 0, purchases: 0, revenue: 0, otherPurchases: 0, otherRevenue: 0,
        recent: { spend: 0, purchases: 0, revenue: 0 },
      }
      by.set(r.adId, a)
    }
    if (r.adName) a.adName = r.adName
    if (r.adsetName) a.adsetName = r.adsetName
    if (r.spend > 0) {
      if (!a.firstSpend || r.date < a.firstSpend) a.firstSpend = r.date
      if (!a.lastSpend || r.date > a.lastSpend) a.lastSpend = r.date
    }
    const mine = source === 'kado' ? { p: r.kadoPurchases, v: r.kadoRevenue } : { p: r.metaPurchases, v: r.metaRevenue }
    const theirs = source === 'kado' ? { p: r.metaPurchases, v: r.metaRevenue } : { p: r.kadoPurchases, v: r.kadoRevenue }
    a.spend += r.spend
    a.impressions += r.impressions
    a.linkClicks += r.linkClicks
    a.addToCarts += r.addToCarts
    a.purchases += mine.p
    a.revenue += mine.v
    a.otherPurchases += theirs.p
    a.otherRevenue += theirs.v
    if (r.date >= recentFrom) {
      a.recent.spend += r.spend
      a.recent.purchases += mine.p
      a.recent.revenue += mine.v
    }
  }
  return [...by.values()].filter((a) => a.firstSpend)
}

export interface OwnJudged {
  ad: OwnAdStats
  decision: Decision
}

/** Pure: today's decision for every ad still spending. Ads with a final result are left out by the caller. */
export function judgeOwnAds(
  ads: OwnAdStats[],
  state: Map<string, { watchSince: string | null }>,
  bar: { targetCpa: number; targetRoas: number | null; source: DecisionSource; settings: RuleSettings; today: string }
): OwnJudged[] {
  const med = median(ads.filter((a) => a.spend >= bar.targetCpa).map((a) => linkCtr(a)).filter((x): x is number => x !== null))
  const idleFrom = addDays(bar.today, -IDLE_DAYS)
  return ads
    .filter((a) => a.lastSpend >= idleFrom)
    .map((a) => ({
      ad: a,
      decision: judge(
        {
          spend: a.spend, purchases: a.purchases, revenue: a.revenue, impressions: a.impressions, linkClicks: a.linkClicks, addToCarts: a.addToCarts,
          watchSince: state.get(a.adId)?.watchSince ?? null, launchDate: a.firstSpend, recent: a.recent,
          other: { purchases: a.otherPurchases, revenue: a.otherRevenue },
        },
        { targetCpa: bar.targetCpa, targetRoas: bar.targetRoas, medianLinkCtr: med, today: bar.today, mode: 'volume', source: bar.source, ecommerce: true, settings: bar.settings }
      ),
    }))
}

export interface OwnSummary {
  clientId: string
  skipped?: string
  watch: string[]
  winners: string[]
  killed: string[]
  unread: string[]
  posted: boolean
  errors: string[]
}

/** Judge one client's own test campaigns, record results, post anything new. */
export async function judgeOwnClient(clientId: string, todayOverride?: string): Promise<OwnSummary> {
  const out: OwnSummary = { clientId, watch: [], winners: [], killed: [], unread: [], posted: false, errors: [] }
  const today = todayOverride ?? etToday()
  const ids = await ownTestCampaignIds(clientId)
  if (!ids.size) return { ...out, skipped: 'no test campaigns picked' }
  const { rows: nr } = await db.query<{ niche: string | null }>(`SELECT niche FROM clients WHERE id = $1`, [clientId])
  if (nr[0]?.niche !== 'ecommerce') return { ...out, skipped: 'own test campaigns are judged for ecommerce clients only' }
  const targetCpa = await testTargetCpa(clientId, 'COLD')
  if (!targetCpa) return { ...out, skipped: 'no target CPA' }
  const { rows: sr } = await db.query<{ target_roas: string | null }>(`SELECT target_roas FROM creative_settings WHERE client_id = $1`, [clientId])
  const source: DecisionSource = (await getDecisionSourceState(clientId).catch(() => null))?.source ?? 'kado'
  const settings = await getRuleSettings(clientId)

  const { rows: fr } = await db.query<{ first: string | null }>(
    `SELECT MIN(date)::text AS first FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND spend > 0 AND campaign_id = ANY($2::text[])`,
    [clientId, [...ids]]
  )
  if (!fr[0]?.first) return { ...out, skipped: 'no spend yet' }
  const rows = await getDailyAdRows(clientId, fr[0].first, addDays(today, -1))
  const ads = aggregateOwnAds(rows, ids, source, today)

  const { rows: prior } = await db.query<{ meta_ad_id: string; result: string | null; watch_since: string | null }>(
    `SELECT meta_ad_id, result, watch_since::text AS watch_since FROM own_test_ads WHERE client_id = $1`,
    [clientId]
  )
  const done = new Set(prior.filter((p) => p.result && p.result !== 'watch').map((p) => p.meta_ad_id))
  const state = new Map(prior.map((p) => [p.meta_ad_id, { watchSince: p.watch_since, result: p.result }]))
  const judged = judgeOwnAds(ads.filter((a) => !done.has(a.adId)), state, {
    targetCpa, targetRoas: sr[0]?.target_roas ? Number(sr[0].target_roas) : null, source, settings, today,
  })

  for (const { ad, decision: d } of judged) {
    if (d.verdict === 'pending') continue
    const result = d.verdict === 'watch' ? 'watch' : d.verdict === 'winner' ? 'winner' : d.verdict === 'unread' ? 'unread' : 'killed'
    const was = state.get(ad.adId)?.result ?? null
    if (result === 'watch' && was === 'watch') continue
    const reason = `${d.verdict === 'early_kill' ? 'Early kill. ' : ''}${d.reason}`
    await db.query(
      `INSERT INTO own_test_ads (client_id, meta_campaign_id, meta_ad_id, ad_name, adset_name, first_spend, result, result_reason, watch_since, result_at, posted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7 = 'watch' THEN $9::date END, NOW(), NULL)
       ON CONFLICT (client_id, meta_ad_id) DO UPDATE SET result = EXCLUDED.result, result_reason = EXCLUDED.result_reason,
         watch_since = COALESCE(own_test_ads.watch_since, EXCLUDED.watch_since), result_at = NOW(), posted_at = NULL,
         ad_name = EXCLUDED.ad_name, adset_name = EXCLUDED.adset_name
       WHERE own_test_ads.result IS NULL OR own_test_ads.result = 'watch'`,
      [clientId, ad.campaignId, ad.adId, ad.adName, ad.adsetName, ad.firstSpend, result, reason, today]
    )
    ;({ watch: out.watch, winner: out.winners, killed: out.killed, unread: out.unread } as Record<string, string[]>)[result].push(ad.adName)
  }
  out.posted = await postOwnResults(clientId).catch((e) => {
    out.errors.push(`post: ${(e as Error).message}`)
    return false
  })
  return out
}

// ---------- the Slack post ----------

export interface OwnRow {
  id: string
  meta_ad_id: string
  ad_name: string | null
  adset_name: string | null
  result: 'watch' | 'winner' | 'killed' | 'unread'
  result_reason: string | null
}

export function ownResultBlocks(clientName: string, rows: OwnRow[], scaleName: string | null): unknown[] {
  const name = (r: OwnRow) => `\`${esc(r.ad_name ?? r.meta_ad_id)}\`${r.adset_name ? ` · ${esc(r.adset_name)}` : ''}`
  const blocks: unknown[] = [{ type: 'header', text: { type: 'plain_text', text: `Your test campaigns · ${clientName}`.slice(0, 150) } }]
  const winners = rows.filter((r) => r.result === 'winner')
  const kills = rows.filter((r) => r.result === 'killed' || r.result === 'unread')
  const watch = rows.filter((r) => r.result === 'watch')
  if (winners.length) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '*Winners: graduate these*' } })
    for (const r of winners) {
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `:trophy: ${name(r)}\n${esc(r.result_reason ?? '')}`.slice(0, 2900) } })
      blocks.push({
        type: 'actions',
        block_id: `${OWN_PREFIX}_${r.id}`,
        elements: [{ type: 'button', style: 'primary', action_id: `${OWN_PREFIX}:grad:${r.id}`, value: r.id, text: { type: 'plain_text', text: 'Graduate' } }],
      })
    }
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: scaleName
        ? `Graduate copies the same post (likes and comments come along) into its own WIN_ ad set in \`${esc(scaleName)}\` (with a minimum spend for its first week) and pauses the test ad.`
        : 'Graduate makes the SCALE campaign with the first winner, then gives each winner its own WIN_ ad set (same post, likes and comments come along, with a minimum spend for its first week) and pauses the test ad.' }],
    })
  }
  if (kills.length) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '*Losers: turn these off*' } })
    for (const r of kills) {
      const why = r.result === 'unread' ? `Meta didn't spend enough on it in 7 days to judge it. ${r.result_reason ?? ''}` : r.result_reason ?? ''
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `:x: ${name(r)}\n${esc(why)}`.slice(0, 2900) } })
      blocks.push({
        type: 'actions',
        block_id: `${OWN_PREFIX}_${r.id}`,
        elements: [{ type: 'button', style: 'danger', action_id: `${OWN_PREFIX}:off:${r.id}`, value: r.id, text: { type: 'plain_text', text: 'Turn off' } }],
      })
    }
  }
  if (watch.length) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*On watch (3 more days)*\n${watch.map((r) => `• ${name(r)}: ${esc(r.result_reason ?? '')}`).join('\n')}`.slice(0, 2900) } })
  }
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: 'Same rules as Kado\'s own tests. Kado never changes these campaigns unless someone clicks a button.' }] })
  return blocks
}

/** One post with every result not posted yet, when there is a winner or a loser in it. */
export async function postOwnResults(clientId: string): Promise<boolean> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) return false
  const { rows } = await db.query<OwnRow>(
    `SELECT id, meta_ad_id, ad_name, adset_name, result, result_reason FROM own_test_ads
     WHERE client_id = $1 AND posted_at IS NULL AND result IS NOT NULL AND graduated_at IS NULL AND turned_off_at IS NULL
     ORDER BY CASE result WHEN 'winner' THEN 0 WHEN 'killed' THEN 1 WHEN 'unread' THEN 2 ELSE 3 END, ad_name`,
    [clientId]
  )
  if (!rows.some((r) => r.result !== 'watch')) return false
  // Slack allows 50 blocks: 20 ads with buttons fit; the rest go out tomorrow.
  const batch = rows.slice(0, 20)
  const { rows: cr } = await db.query<{ name: string; scale_cold_campaign_id: string | null }>(
    `SELECT c.name, s.scale_cold_campaign_id FROM clients c LEFT JOIN creative_settings s ON s.client_id = c.id WHERE c.id = $1`,
    [clientId]
  )
  const scaleName = cr[0]?.scale_cold_campaign_id ? 'the SCALE campaign' : null
  const w = batch.filter((r) => r.result === 'winner').length
  const k = batch.filter((r) => r.result === 'killed' || r.result === 'unread').length
  const fallback = `Your test campaigns: ${w} winner(s), ${k} to turn off`
  const res = await slackSend(cfg.teamUrl, {
    text: fallback, unfurl_links: false, unfurl_media: false, blocks: ownResultBlocks(cr[0]?.name ?? 'client', batch, scaleName),
    attachments: [{ color: w ? SLACK_COLORS.win : SLACK_COLORS.creative, fallback, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'Creative test results · your campaigns' }] }] }],
  })
  if (!res.ok) return false
  await db.query(`UPDATE own_test_ads SET posted_at = NOW() WHERE id = ANY($1::uuid[])`, [batch.map((r) => r.id)])
  return true
}

// ---------- buttons ----------

export function decodeOwnAction(actionId: string): { kind: 'grad' | 'off'; id: string } | null {
  const [prefix, kind, id] = actionId.split(':')
  if (prefix !== OWN_PREFIX || (kind !== 'grad' && kind !== 'off') || !UUID_RE.test(id ?? '')) return null
  return { kind, id }
}

export type OwnActionResult = { ok: true; line: string } | { ok: false; message: string }

/** Turn off: pause the ad in Meta. */
export async function turnOffOwn(id: string, slackUserId: string): Promise<OwnActionResult> {
  const { rows } = await db.query<{ client_id: string; meta_ad_id: string; ad_name: string | null; turned_off_at: Date | null; graduated_at: Date | null }>(
    `SELECT client_id, meta_ad_id, ad_name, turned_off_at, graduated_at FROM own_test_ads WHERE id = $1`,
    [id]
  )
  const a = rows[0]
  if (!a) return { ok: false, message: "Kado can't find this ad anymore. Nothing was changed." }
  const label = `\`${esc(a.ad_name ?? a.meta_ad_id)}\``
  if (a.turned_off_at) return { ok: true, line: `:white_check_mark: ${label} is already off.` }
  if (a.graduated_at) return { ok: false, message: `${label} was graduated. Nothing was changed.` }
  try {
    const ctx = await metaToken(a.client_id)
    await metaGraph('POST', a.meta_ad_id, ctx, { status: 'PAUSED' })
  } catch (e) {
    return { ok: false, message: `Couldn't turn off ${label}: ${(e as Error).message}. Turn it off in Ads Manager.` }
  }
  await db.query(`UPDATE own_test_ads SET turned_off_at = NOW(), turned_off_by = $2 WHERE id = $1`, [id, `slack:${slackUserId}`])
  return { ok: true, line: `:white_check_mark: ${label} turned off by <@${slackUserId}>.` }
}

/** Just the Meta token: turning an ad off needs no pixel or page. */
async function metaToken(clientId: string): Promise<string> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const t = rows[0]?.config?.access_token
  if (!t) throw new Error('No Meta ad account connected in Kado for this client')
  return t
}

/** Graduate: same creative (same post) into its own WIN_ ad set in SCALE_COLD, made with the first winner. Pauses the test ad. */
export async function graduateOwn(id: string, slackUserId: string): Promise<OwnActionResult> {
  const claim = await db.query<{ client_id: string; meta_ad_id: string; ad_name: string | null }>(
    `UPDATE own_test_ads SET graduated_at = NOW(), graduated_by = $2
     WHERE id = $1 AND result = 'winner' AND graduated_at IS NULL AND turned_off_at IS NULL
     RETURNING client_id, meta_ad_id, ad_name`,
    [id, `slack:${slackUserId}`]
  )
  if (!claim.rowCount) return { ok: false, message: 'This ad was already graduated or turned off, or it is not a winner.' }
  const w = claim.rows[0]
  const label = `\`${esc(w.ad_name ?? w.meta_ad_id)}\``
  const undo = () => db.query(`UPDATE own_test_ads SET graduated_at = NULL, graduated_by = NULL WHERE id = $1 AND scale_ad_id IS NULL`, [id])
  try {
    // The SCALE campaign settings live in creative_settings; a row with testing off is enough.
    await db.query(`INSERT INTO creative_settings (client_id) VALUES ($1) ON CONFLICT (client_id) DO NOTHING`, [w.client_id])
    const ctx = await buildContext(w.client_id)
    const src = await metaGraph('GET', w.meta_ad_id, ctx.token, { fields: 'creative{id,url_tags},adset{daily_budget},campaign{daily_budget}' })
    const creativeId = src?.creative?.id ? String(src.creative.id) : null
    if (!creativeId) throw new Error("Meta didn't return the ad's creative")
    const daily = Number(src?.adset?.daily_budget ?? src?.campaign?.daily_budget ?? 0) / 100
    const today = etToday()
    const campaignId = await ensureScaleCampaign(w.client_id, ctx, daily > 0 ? daily : 20)
    const set = await createWinnerAdset(w.client_id, ctx, campaignId, w.ad_name ?? `graduated_${w.meta_ad_id}`, 'COLD', today)
    const adsetName = set.name
    const ad = await metaGraph('POST', `${ctx.account}/ads`, ctx.token, {
      name: w.ad_name ?? `graduated_${w.meta_ad_id}`, adset_id: set.metaAdsetId, creative: { creative_id: creativeId }, status: 'ACTIVE',
    }).catch(async (e) => {
      await abandonWinnerAdset(ctx, set).catch(() => undefined)
      throw e
    })
    await db.query(`UPDATE own_test_ads SET scale_ad_id = $2, graduated_to = $3 WHERE id = $1`, [id, String(ad.id), adsetName])
    const paused = await pauseInMeta(ctx, w.meta_ad_id)
    if (paused) await db.query(`UPDATE own_test_ads SET turned_off_at = NOW(), turned_off_by = $2 WHERE id = $1`, [id, `graduate:${slackUserId}`])
    // Same creative, so the link tags are the test ad's own. Only a note if they aren't Kado's.
    const tagNote = (src?.creative?.url_tags ?? '') !== ctx.urlTags ? " Note: this ad's link tags aren't Kado's standard ones, so Kado may miss some of its sales." : ''
    return {
      ok: true,
      line: `:mortar_board: ${label} graduated by <@${slackUserId}> into its own ad set \`${adsetName}\` (SCALE campaign)${set.minSpend ? `, $${set.minSpend.toFixed(2)}/day minimum for ${MIN_SPEND_DAYS} days` : ''}. Same post.${paused ? ' Test ad paused.' : ' Pause the test ad in Ads Manager: Kado couldn\'t.'}${tagNote}`,
    }
  } catch (e) {
    await undo()
    return { ok: false, message: `Kado couldn't graduate ${label}: ${(e as Error).message}. Try again, or duplicate it into SCALE by hand (use existing post).` }
  }
}

/** The post after a click: that ad's button becomes one line saying what happened. */
export function ownActedMessage(message: { text?: string; blocks?: { block_id?: string }[]; attachments?: unknown[] }, id: string, line: string): Record<string, unknown> {
  const blocks = (message.blocks ?? []).map((b) => (b.block_id === `${OWN_PREFIX}_${id}` ? { type: 'context', block_id: `${OWN_PREFIX}_${id}`, elements: [{ type: 'mrkdwn', text: line }] } : b))
  return { replace_original: true, text: message.text ?? '', blocks, ...(message.attachments ? { attachments: message.attachments } : {}) }
}

/** Scheduler: every client with own test campaigns. */
export async function judgeOwnAllClients(): Promise<OwnSummary[]> {
  const { rows } = await db.query<{ client_id: string }>(`SELECT DISTINCT client_id FROM own_test_campaigns`)
  const out: OwnSummary[] = []
  for (const r of rows) {
    try {
      out.push(await judgeOwnClient(r.client_id))
    } catch (e) {
      console.error('[own tests] judging failed', r.client_id, e)
    }
  }
  return out
}
