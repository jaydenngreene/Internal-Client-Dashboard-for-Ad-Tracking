import { db } from '../../db'
import { addDays, etToday } from '../metrics/etDate'
import { getDailyAdRows, type DailyAdRow } from '../metrics/adStats'
import { getDecisionSourceState } from '../rulebook/store'
import type { DecisionSource } from '../rulebook/source'
import { slackSend, SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { claimAlert, releaseAlert } from './alertLog'
import { testTargetCpa } from './funding'
import { metaGraph } from './metaBuilder'
import { MIN_SPEND_DAYS } from './results'

// SCALE check (2026-12-23, Jayden). Every graduated winner has its own WIN_
// ad set in the client's SCALE campaign (CBO), with a minimum daily spend for
// its first 7 days. Each morning Kado looks at the SCALE campaign and posts in
// the team channel only when there's something to decide:
//   day 4 of a new winner: is it getting spend, and is the campaign on target?
//   day 7: the minimum spend comes off, and the new winner is kept or offered
//          a Turn off button
//   more live ad sets than the budget carries (SCALE budget / target CPA,
//          between 2 and 10): a Turn off button for the weakest older one
// Kado never turns anything off by itself.

export const SCL_PREFIX = 'scl'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const money = (n: number) => `$${n.toFixed(2)}`

export const MIN_LIVE = 2
// Raised from 5 to 10 (2026-12-23, Jayden): the budget decides; past 10, start a second SCALE campaign.
export const MAX_LIVE = 10
export const CHECK_DAY = 4
/** A new winner under this share of the campaign's spend is "starved". */
export const STARVED_SHARE = 0.1
/** At day 7, a new winner this far over target CPA (with enough spend) is offered a Turn off. */
export const OFF_OVER = 0.5

/** Pure: how many WIN_ ad sets the SCALE budget carries (about one sale a day each). */
export function liveLimit(campaignDaily: number | null, targetCpa: number | null): number {
  if (!campaignDaily || !targetCpa || targetCpa <= 0) return MAX_LIVE
  return Math.max(MIN_LIVE, Math.min(MAX_LIVE, Math.floor(campaignDaily / targetCpa)))
}

export interface SetStats {
  id: string
  metaAdsetId: string
  name: string
  builtOn: string
  ageDays: number
  minSpend: number | null
  minSpendOn: boolean
  /** Since it was made. */
  spend: number
  purchases: number
  /** The last 7 days. */
  spend7: number
  purchases7: number
}

const cpa = (spend: number, p: number) => (p > 0 ? spend / p : null)

/** Pure: the weakest older ad set (7+ days old): highest 7-day CPA, no sales with spend counting as worst. */
export function weakestOlder(sets: SetStats[], exceptId?: string): SetStats | null {
  const older = sets.filter((s) => s.ageDays >= MIN_SPEND_DAYS && s.id !== exceptId)
  if (!older.length) return null
  const score = (s: SetStats) => (s.purchases7 > 0 ? s.spend7 / s.purchases7 : s.spend7 > 0 ? Number.POSITIVE_INFINITY : -1)
  return [...older].sort((a, b) => score(b) - score(a))[0]
}

export type CheckItem =
  | { kind: 'day4'; set: SetStats; share: number; campaignOnTarget: boolean; offer: SetStats | null; text: string }
  | { kind: 'day7'; set: SetStats; offer: SetStats | null; text: string }
  | { kind: 'over'; offer: SetStats; text: string }

/** Pure: what to say about one client's SCALE campaign today. */
export function planChecks(
  sets: SetStats[],
  o: { targetCpa: number; campaignDaily: number | null; campaignSpend7: number; campaignPurchases7: number; done: (key: string) => boolean; weekKey: string }
): { items: CheckItem[]; limit: number } {
  const items: CheckItem[] = []
  const limit = liveLimit(o.campaignDaily, o.targetCpa)
  const campCpa = cpa(o.campaignSpend7, o.campaignPurchases7)
  const campaignOnTarget = campCpa !== null && campCpa <= o.targetCpa
  for (const s of sets) {
    const sCpa = cpa(s.spend, s.purchases)
    const line = `\`${esc(s.name)}\`: ${money(s.spend)} spent, ${s.purchases} purchase(s)${sCpa !== null ? `, CPA ${money(sCpa)}` : ''} (target ${money(o.targetCpa)})`
    if (s.ageDays >= CHECK_DAY && s.ageDays < MIN_SPEND_DAYS && !o.done(`scale_day4:${s.id}`)) {
      const share = o.campaignSpend7 > 0 ? Math.min(1, s.spend / o.campaignSpend7) : 0
      const starved = share < STARVED_SHARE
      const weak = weakestOlder(sets, s.id)
      const weakCpa = weak ? cpa(weak.spend7, weak.purchases7) : null
      const weakBelow = !!weak && (weakCpa === null ? weak.spend7 > 0 : weakCpa > o.targetCpa)
      let text: string
      let offer: SetStats | null = null
      if (!starved) text = `${line}. Day ${s.ageDays}: getting ${Math.round(share * 100)}% of the campaign's spend. On track, leave it.`
      else if (campaignOnTarget && !weakBelow) text = `${line}. Day ${s.ageDays}: only ${Math.round(share * 100)}% of the spend, but the campaign is on target. Leave it.`
      else if (weak && weakBelow) {
        offer = weak
        text = `${line}. Day ${s.ageDays}: only ${Math.round(share * 100)}% of the spend, and \`${esc(weak.name)}\` is below target on its last 7 days (${weakCpa !== null ? `CPA ${money(weakCpa)}` : 'no sales'}). Turn it off to make room?`
      } else text = `${line}. Day ${s.ageDays}: only ${Math.round(share * 100)}% of the spend and the campaign is off target. Nothing older to turn off yet: check again on day 7.`
      items.push({ kind: 'day4', set: s, share, campaignOnTarget, offer, text })
    }
    // Day 7 is for new winners only (their second week), not ad sets that have run for a while.
    if (s.ageDays >= MIN_SPEND_DAYS && s.ageDays < 2 * MIN_SPEND_DAYS && !o.done(`scale_day7:${s.id}`)) {
      let text: string
      let offer: SetStats | null = null
      const minNote = s.minSpendOn ? ' Kado took its minimum spend off.' : ''
      if (s.spend < o.targetCpa) {
        offer = s
        text = `${line}. Day 7: Meta barely spent on it${s.minSpend ? ' even with the minimum' : ''}.${minNote} Turn it off, or leave it and let Meta decide.`
      } else if (sCpa !== null && sCpa <= o.targetCpa) {
        text = `${line}. Day 7: on target. Keep it.${minNote}`
      } else if (s.spend >= 2 * o.targetCpa && (s.purchases === 0 || (sCpa !== null && sCpa >= o.targetCpa * (1 + OFF_OVER)))) {
        offer = s
        text = `${line}. Day 7: ${s.purchases === 0 ? 'no sales' : `CPA ${Math.round(((sCpa as number) / o.targetCpa - 1) * 100)}% over target`} after 2x target CPA of spend.${minNote} Turn it off?`
      } else {
        text = `${line}. Day 7: close to target. Keep it and let Meta decide.${minNote}`
      }
      items.push({ kind: 'day7', set: s, offer, text })
    }
  }
  if (sets.length > limit && !o.done(`scale_over:${o.weekKey}:${sets.length}`)) {
    const weak = weakestOlder(sets)
    if (weak) {
      const wc = cpa(weak.spend7, weak.purchases7)
      items.push({
        kind: 'over',
        offer: weak,
        text: `${sets.length} live winner ad sets, but the SCALE budget${o.campaignDaily ? ` (${money(o.campaignDaily)}/day)` : ''} carries about ${limit} at a ${money(o.targetCpa)} target CPA. The weakest older one is \`${esc(weak.name)}\` (last 7 days: ${money(weak.spend7)}, ${wc !== null ? `CPA ${money(wc)}` : 'no sales'}).`,
      })
    }
  }
  return { items, limit }
}

/** Pure: ad set totals from daily rows, on the decision source. */
export function setTotals(rows: DailyAdRow[], adsetIds: Set<string>, source: DecisionSource, since: Map<string, string>, today: string): Map<string, { spend: number; purchases: number; spend7: number; purchases7: number }> {
  const from7 = addDays(today, -7)
  const out = new Map<string, { spend: number; purchases: number; spend7: number; purchases7: number }>()
  for (const r of rows) {
    if (r.platform !== 'facebook_ads' || !r.adsetId || !adsetIds.has(r.adsetId)) continue
    const p = source === 'kado' ? r.kadoPurchases : r.metaPurchases
    const x = out.get(r.adsetId) ?? { spend: 0, purchases: 0, spend7: 0, purchases7: 0 }
    if (r.date >= (since.get(r.adsetId) ?? '0000')) {
      x.spend += r.spend
      x.purchases += p
    }
    if (r.date >= from7) {
      x.spend7 += r.spend
      x.purchases7 += p
    }
    out.set(r.adsetId, x)
  }
  return out
}

async function token(clientId: string): Promise<string> {
  const { rows } = await db.query<{ config: Record<string, string> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const t = rows[0]?.config?.access_token
  if (!t) throw new Error('No Meta ad account connected in Kado for this client')
  return t
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000)

export interface ScaleCheckSummary {
  clientId: string
  skipped?: string
  posted: number
  limit?: number
  minRemoved: string[]
  errors: string[]
}

export async function checkScaleClient(clientId: string, todayOverride?: string): Promise<ScaleCheckSummary> {
  const out: ScaleCheckSummary = { clientId, posted: 0, minRemoved: [], errors: [] }
  const today = todayOverride ?? etToday()
  const { rows: sr } = await db.query<{ scale_cold_campaign_id: string | null; name: string }>(
    `SELECT s.scale_cold_campaign_id, c.name FROM creative_settings s JOIN clients c ON c.id = s.client_id WHERE s.client_id = $1`,
    [clientId]
  )
  const campaignId = sr[0]?.scale_cold_campaign_id
  if (!campaignId) return { ...out, skipped: 'no SCALE campaign' }
  const { rows: ar } = await db.query<{ id: string; meta_adset_id: string; name: string; built_on: string; min_spend: string | null; min_spend_until: string | null; min_spend_removed_at: Date | null }>(
    `SELECT id, meta_adset_id, name, COALESCE(built_at, created_at)::date::text AS built_on, min_spend, min_spend_until::text AS min_spend_until, min_spend_removed_at
     FROM creative_adsets WHERE client_id = $1 AND kind = 'winner' AND status = 'live' AND meta_campaign_id = $2 AND meta_adset_id IS NOT NULL`,
    [clientId, campaignId]
  )
  if (!ar.length) return { ...out, skipped: 'no live winner ad sets' }
  const targetCpa = await testTargetCpa(clientId, 'COLD')
  if (!targetCpa) return { ...out, skipped: 'no target CPA' }
  const t = await token(clientId)
  const camp = await metaGraph('GET', campaignId, t, { fields: 'daily_budget' }).catch(() => null)
  const campaignDaily = camp?.daily_budget ? Number(camp.daily_budget) / 100 : null
  const source: DecisionSource = (await getDecisionSourceState(clientId).catch(() => null))?.source ?? 'kado'
  const first = ar.map((a) => a.built_on).sort()[0]
  const from = [first, addDays(today, -7)].sort()[0]
  const rows = await getDailyAdRows(clientId, from, addDays(today, -1))
  const ids = new Set(ar.map((a) => a.meta_adset_id))
  const totals = setTotals(rows, ids, source, new Map(ar.map((a) => [a.meta_adset_id, a.built_on])), today)
  const from7 = addDays(today, -7)
  let campaignSpend7 = 0
  let campaignPurchases7 = 0
  for (const r of rows) {
    if (r.platform === 'facebook_ads' && r.campaignId === campaignId && r.date >= from7) {
      campaignSpend7 += r.spend
      campaignPurchases7 += source === 'kado' ? r.kadoPurchases : r.metaPurchases
    }
  }
  const sets: SetStats[] = ar.map((a) => {
    const x = totals.get(a.meta_adset_id) ?? { spend: 0, purchases: 0, spend7: 0, purchases7: 0 }
    return {
      id: a.id, metaAdsetId: a.meta_adset_id, name: a.name, builtOn: a.built_on, ageDays: daysBetween(a.built_on, today),
      minSpend: a.min_spend ? Number(a.min_spend) : null, minSpendOn: !!a.min_spend && !a.min_spend_removed_at, ...x,
    }
  })

  // Day 7: take each minimum off (Meta accepts 0 to clear it).
  for (const s of sets) {
    if (!s.minSpendOn || s.ageDays < MIN_SPEND_DAYS) continue
    try {
      await metaGraph('POST', s.metaAdsetId, t, { daily_min_spend_target: 0 })
      await db.query(`UPDATE creative_adsets SET min_spend_removed_at = NOW() WHERE id = $1`, [s.id])
      out.minRemoved.push(s.name)
    } catch (e) {
      s.minSpendOn = false
      out.errors.push(`${s.name}: couldn't take the minimum spend off (${(e as Error).message}). Take it off in Ads Manager.`)
    }
  }

  const { rows: done } = await db.query<{ alert_key: string }>(`SELECT alert_key FROM creative_alerts WHERE client_id = $1 AND alert_key LIKE 'scale%'`, [clientId])
  const doneSet = new Set(done.map((d) => d.alert_key))
  const weekKey = `${today.slice(0, 4)}W${Math.ceil(daysBetween(`${today.slice(0, 4)}-01-01`, today) / 7)}`
  const { items, limit } = planChecks(sets, { targetCpa, campaignDaily, campaignSpend7, campaignPurchases7, done: (k) => doneSet.has(k), weekKey })
  out.limit = limit
  if (!items.length && !out.errors.length) return out

  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) return { ...out, skipped: 'no team channel' }
  const keys = items.map((i) => (i.kind === 'over' ? `scale_over:${weekKey}:${sets.length}` : `scale_${i.kind}:${i.set.id}`))
  const claimed: string[] = []
  for (const k of keys) if (await claimAlert(clientId, k)) claimed.push(k)
  const post = items.filter((_, i) => claimed.includes(keys[i]))
  if (!post.length && !out.errors.length) return out
  try {
    const blocks = scaleCheckBlocks(sr[0].name, post, limit, sets.length, out.errors)
    const res = await slackSend(cfg.teamUrl, {
      text: `SCALE check · ${sr[0].name}`, unfurl_links: false, unfurl_media: false, blocks,
      attachments: [{ color: SLACK_COLORS.creative, blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: 'SCALE check · new winners and room in the campaign' }] }] }],
    })
    if (!res.ok) throw new Error('Slack post failed')
    out.posted = post.length
  } catch (e) {
    for (const k of claimed) await releaseAlert(clientId, k)
    out.errors.push((e as Error).message)
  }
  return out
}

export function scaleCheckBlocks(clientName: string, items: CheckItem[], limit: number, live: number, errors: string[]): unknown[] {
  const blocks: unknown[] = [{ type: 'header', text: { type: 'plain_text', text: `SCALE check · ${clientName}`.slice(0, 150) } }]
  const offered = new Set<string>()
  for (const i of items) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: i.text.slice(0, 2900) } })
    const offer = i.offer
    if (offer && !offered.has(offer.id)) {
      offered.add(offer.id)
      blocks.push({
        type: 'actions',
        block_id: `${SCL_PREFIX}_${offer.id}`,
        elements: [{ type: 'button', style: 'danger', action_id: `${SCL_PREFIX}:off:${offer.id}`, value: offer.id, text: { type: 'plain_text', text: `Turn off ${offer.name}`.slice(0, 75) } }],
      })
    }
  }
  for (const e of errors) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `:warning: ${esc(e)}`.slice(0, 2900) } })
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `${live} live winner ad set(s), the budget carries about ${limit}. One winner per ad set; new ones get a minimum spend for ${MIN_SPEND_DAYS} days. Kado turns nothing off unless someone clicks.` }] })
  return blocks
}

export function decodeScaleAction(actionId: string): string | null {
  const [p, kind, id] = actionId.split(':')
  return p === SCL_PREFIX && kind === 'off' && UUID_RE.test(id ?? '') ? id : null
}

/** The button: pause the WIN_ ad set in Meta. */
export async function turnOffWinnerAdset(id: string, slackUserId: string): Promise<{ ok: true; line: string } | { ok: false; message: string }> {
  const { rows } = await db.query<{ client_id: string; meta_adset_id: string | null; name: string; status: string }>(
    `SELECT client_id, meta_adset_id, name, status FROM creative_adsets WHERE id = $1 AND kind = 'winner'`,
    [id]
  )
  const a = rows[0]
  if (!a) return { ok: false, message: "Kado can't find this ad set anymore. Nothing was changed." }
  if (a.status !== 'live') return { ok: true, line: `:white_check_mark: \`${esc(a.name)}\` is already off.` }
  if (!a.meta_adset_id) return { ok: false, message: `\`${esc(a.name)}\` has no Meta ad set. Turn it off in Ads Manager.` }
  try {
    await metaGraph('POST', a.meta_adset_id, await token(a.client_id), { status: 'PAUSED' })
  } catch (e) {
    return { ok: false, message: `Couldn't turn off \`${esc(a.name)}\`: ${(e as Error).message}. Turn it off in Ads Manager.` }
  }
  await db.query(`UPDATE creative_adsets SET status = 'ended', turned_off_at = NOW(), turned_off_by = $2 WHERE id = $1`, [id, `slack:${slackUserId}`])
  return { ok: true, line: `:white_check_mark: \`${esc(a.name)}\` turned off by <@${slackUserId}>.` }
}

export function scaleActedMessage(message: { text?: string; blocks?: { block_id?: string }[]; attachments?: unknown[] }, id: string, line: string): Record<string, unknown> {
  const blocks = (message.blocks ?? []).map((b) => (b.block_id === `${SCL_PREFIX}_${id}` ? { type: 'context', block_id: `${SCL_PREFIX}_${id}`, elements: [{ type: 'mrkdwn', text: line }] } : b))
  return { replace_original: true, text: message.text ?? '', blocks, ...(message.attachments ? { attachments: message.attachments } : {}) }
}

/** Scheduler: every client with a SCALE campaign. */
export async function checkScaleAllClients(): Promise<ScaleCheckSummary[]> {
  const { rows } = await db.query<{ client_id: string }>(`SELECT client_id FROM creative_settings WHERE scale_cold_campaign_id IS NOT NULL`)
  const out: ScaleCheckSummary[] = []
  for (const r of rows) {
    try {
      out.push(await checkScaleClient(r.client_id))
    } catch (e) {
      console.error('[scale check] failed', r.client_id, e)
    }
  }
  return out
}
