import { db } from '../db'
import { ROAS_LABEL } from './metrics/roas'
import { metaGraph } from './creativeTesting/metaBuilder'
import { executeBudgetStep, getFacebookBudget } from './adBudget'
import { Actor, recordBudgetChange } from './budgetChanges'
import { ClientTarget, getClientTarget } from './recommendations/targets'
import { CONVERSION_COLUMN, CONVERSION_WORD, ConversionEvent, testingProfile } from './creativeTesting/businessType'
import { DIAG, isKadoTestCampaign } from './diagnosticAlerts'
import { addDays, todayIn } from './recommendations/performance'
import { targetsWarmAudience } from '../jobs/adCosts/facebook'
import { BUDGET_STEPS } from './recActions'
import { getTodaysVerdictsFor, type SavedVerdict } from './rulebook/store'
import { verdictRuleLine, verdictSourceLine } from './rulebook/cards'
import { cooldownLabels, guardBudgetChange } from './rulebook/cooldown'
import { combineAmounts, combineConfirmText, moveFor, type CombineMode } from './llCombine'

// Learning Limited cards (2026-12-14, Jayden). An active Meta ad set that has
// been Learning Limited for 3+ days gets a card under Decide in the morning
// brief with what Kado suggests and three buttons, each opening its options
// right in the card:
//   Combine: pick the ad set (same goal; Kado's pick first). Kado copies the
//     ads there (same posts, so likes and comments stay), moves the daily
//     budget over when both have their own, and pauses the limited one.
//   Raise budget: +10 / +15 / +20% with the dollars, Kado's step marked.
//   Widen audience: Kado's options for this ad set's targeting (Advantage+
//     audience, drop interests, open ages) and audiences to add (lookalikes
//     for a cold ad set, other warm audiences for a warm one).
// One change per ad set per week: after a change or Dismiss, the card waits
// 7 days so Meta has time to react. Only admins and media buyers can click.

export const LL_PREFIX = 'll'
export type Fix = 'combine' | 'raise' | 'widen'
const FIXES: Fix[] = ['combine', 'raise', 'widen']
const FIX_LABEL: Record<Fix, string> = { combine: 'Combine with another ad set', raise: 'Raise budget', widen: 'Widen audience' }
const WEEKLY_GOAL = 50 // Meta's rough bar to finish learning

export interface LimitedAdset {
  clientId: string
  adsetId: string
  name: string
  campaignId: string | null
  campaignName: string | null
  days: number
  warm: boolean
  spend: number
  conversions: number
  value: number
  event: ConversionEvent
}
export interface Suggestion { fix: Fix; why: string }

const money = (v: number) => `$${v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2)}`
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
const plain = (t: string) => ({ type: 'plain_text', text: cut(t, 75) })
const section = (blockId: string, text: string) => ({ type: 'section', block_id: blockId, text: { type: 'mrkdwn', text: cut(text, 2900) } })
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const META_ID = /^\d{1,30}$/

// ---------- Kado's suggestion ----------

export function cpaOf(a: Pick<LimitedAdset, 'spend' | 'conversions'>): number | null {
  return a.conversions > 0 ? a.spend / a.conversions : null
}

/** At or better than the client's target on 3+ conversions in 7 days. */
export function atTarget(a: LimitedAdset, t: Pick<ClientTarget, 'targetRoas' | 'targetCpa'>): boolean {
  if (a.conversions < 3) return false
  if (a.event === 'purchase' && t.targetRoas) return a.spend > 0 && a.value / a.spend >= t.targetRoas
  const cpa = cpaOf(a)
  return t.targetCpa !== null && cpa !== null && cpa <= t.targetCpa
}

function targetText(a: LimitedAdset, t: Pick<ClientTarget, 'targetRoas' | 'targetCpa'>): string {
  if (a.event === 'purchase' && t.targetRoas) return `${a.spend > 0 ? (a.value / a.spend).toFixed(2) : '0.00'}x ${ROAS_LABEL.meta} vs your ${t.targetRoas.toFixed(2)}x target`
  const cpa = cpaOf(a)
  const [one] = CONVERSION_WORD[a.event]
  return t.targetCpa !== null ? `${cpa !== null ? money(cpa) : 'no'} per ${one} vs your ${money(t.targetCpa)} target` : 'no target set'
}

/**
 * Raise when it's paying off: more budget buys more conversions at a good
 * price. Otherwise combine: pooling with another ad set gives Meta more to
 * learn from without spending more. Widen is never the default: every ad
 * set on these accounts already runs Advantage+ audience.
 */
export function suggestFix(a: LimitedAdset, t: Pick<ClientTarget, 'targetRoas' | 'targetCpa'>): Suggestion {
  const [, plural] = CONVERSION_WORD[a.event]
  if (atTarget(a, t)) {
    return { fix: 'raise', why: `It's paying off (${targetText(a, t)}), so more budget should buy more ${plural} at a good price. Raise in steps of up to 20%, 3 days apart.` }
  }
  if (a.warm) {
    return { fix: 'combine', why: `Warm audiences are small, so more budget mostly shows the same people again. Pooling it with another warm ad set gives Meta more ${plural} to learn from.` }
  }
  return {
    fix: 'combine',
    why: a.conversions >= 3
      ? `It's under target (${targetText(a, t)}), so raising buys expensive ${plural}. Combining pools its ${plural} with another ad set's without spending more.`
      : `With ${a.conversions} ${a.conversions === 1 ? CONVERSION_WORD[a.event][0] : plural} in 7 days, a raise won't get it near ${WEEKLY_GOAL} a week. Combining pools it with another ad set's ${plural} without spending more.`,
  }
}

function statsLine(a: LimitedAdset): string {
  const [one, plural] = CONVERSION_WORD[a.event]
  const cpa = cpaOf(a)
  const roas = a.event === 'purchase' && a.spend > 0 && a.conversions > 0 ? `, ${(a.value / a.spend).toFixed(2)}x ${ROAS_LABEL.meta}` : ''
  const need = cpa !== null ? ` At ${money(cpa)} each, ${WEEKLY_GOAL} a week is about ${money((cpa * WEEKLY_GOAL) / 7)}/day.` : ''
  return (
    `Limited ${a.days} days. Last 7 days: ${money(a.spend)} spend, ${a.conversions} ${a.conversions === 1 ? one : plural}` +
    `${cpa !== null ? ` (${money(cpa)} each)` : ''}${roas}. Meta wants about ${WEEKLY_GOAL} ${plural} a week to finish learning.${need}`
  )
}

// ---------- the card ----------

const aid = (verb: string, a: Pick<LimitedAdset, 'clientId' | 'adsetId'>, ...rest: (string | number)[]) =>
  [LL_PREFIX, verb, a.clientId, a.adsetId, ...rest].join(':')
export const headerId = (adsetId: string) => `${LL_PREFIX}:${adsetId}`
const rowId = (adsetId: string, n: number) => `llx:${adsetId}:${n}`

/** The three buttons (Kado's pick in green) and Dismiss. */
export function mainRow(a: Pick<LimitedAdset, 'clientId' | 'adsetId'>, fix: Fix): unknown {
  return {
    type: 'actions',
    block_id: rowId(a.adsetId, 0),
    elements: [
      ...FIXES.map((f) => ({ type: 'button', action_id: aid('open', a, f), value: f, text: plain(FIX_LABEL[f]), ...(f === fix ? { style: 'primary' } : {}) })),
      { type: 'button', action_id: aid('dismiss', a), value: 'dismiss', text: plain('Dismiss') },
    ],
  }
}

export function limitedCardBlocks(a: LimitedAdset, s: Suggestion): unknown[] {
  const where = a.campaignName ? ` in \`${esc(a.campaignName)}\`` : ''
  return [
    section(headerId(a.adsetId), `*Learning Limited* \`${esc(a.name)}\`${where}\n${esc(statsLine(a))}\n_Kado suggests:_ *${FIX_LABEL[s.fix]}*. ${esc(s.why)}`),
    mainRow(a, s.fix),
  ]
}

// ---------- data ----------

async function clientEvent(clientId: string): Promise<{ event: ConversionEvent; tz: string | null; minAge: number }> {
  const { rows } = await db.query<{ niche: string | null; conversion_event: ConversionEvent | null; min_age: number | null }>(
    `SELECT c.niche, s.conversion_event, s.min_age FROM clients c LEFT JOIN creative_settings s ON s.client_id = c.id WHERE c.id = $1`,
    [clientId]
  )
  const r = rows[0]
  return { event: testingProfile(r?.niche, r?.conversion_event).conversion, tz: null, minAge: Number(r?.min_age ?? 18) }
}

/** Spend and conversions per ad set over the last 7 full days. */
async function adsetStats(clientId: string, ids: string[], event: ConversionEvent, tz: string | null): Promise<Map<string, { spend: number; conversions: number; value: number }>> {
  const out = new Map<string, { spend: number; conversions: number; value: number }>()
  if (!ids.length) return out
  const today = todayIn(tz)
  const col = CONVERSION_COLUMN[event] // whitelisted column name
  const { rows } = await db.query<{ adset_id: string; spend: string; conv: string; value: string }>(
    `SELECT adset_id, SUM(spend) AS spend, SUM(COALESCE(${col}, 0)) AS conv, SUM(COALESCE(platform_purchase_value, 0)) AS value
     FROM ad_costs WHERE client_id = $1 AND adset_id = ANY($2) AND date BETWEEN $3 AND $4 GROUP BY adset_id`,
    [clientId, ids, addDays(today, -7), addDays(today, -1)]
  )
  for (const r of rows) out.set(r.adset_id, { spend: Number(r.spend), conversions: Number(r.conv), value: Number(r.value) })
  return out
}

const RECENT_ACTION = `EXISTS (SELECT 1 FROM learning_limited_actions x WHERE x.client_id = s.client_id AND x.adset_id = s.entity_id
  AND x.status <> 'failed' AND x.created_at > NOW() - INTERVAL '7 days')`

async function load(clientId: string, adsetId: string | null): Promise<LimitedAdset[]> {
  const { event, tz } = await clientEvent(clientId)
  const { rows } = await db.query<{ entity_id: string; name: string | null; campaign_id: string | null; campaign_name: string | null; days: number; warm: boolean | null }>(
    `SELECT s.entity_id, s.name, s.campaign_id, s.campaign_name, (CURRENT_DATE - s.learning_limited_since) AS days, s.uses_custom_audience AS warm
     FROM meta_delivery_status s
     WHERE s.client_id = $1 AND s.level = 'adset' AND s.effective_status = 'ACTIVE' AND s.learning_limited_since IS NOT NULL
       AND s.checked_at > NOW() - INTERVAL '2 days' AND (CURRENT_DATE - s.learning_limited_since) >= $2
       AND ${adsetId ? 's.entity_id = $3' : `NOT ${RECENT_ACTION}`}
     ORDER BY s.learning_limited_since`,
    adsetId ? [clientId, DIAG.learningLimitedDays, adsetId] : [clientId, DIAG.learningLimitedDays]
  )
  const live = rows.filter((r) => !isKadoTestCampaign(r.campaign_name))
  const stats = await adsetStats(clientId, live.map((r) => r.entity_id), event, tz)
  return live.map((r) => ({
    clientId,
    adsetId: r.entity_id,
    name: r.name ?? r.entity_id,
    campaignId: r.campaign_id,
    campaignName: r.campaign_name,
    days: Number(r.days),
    warm: r.warm === true,
    spend: stats.get(r.entity_id)?.spend ?? 0,
    conversions: stats.get(r.entity_id)?.conversions ?? 0,
    value: stats.get(r.entity_id)?.value ?? 0,
    event,
  }))
}

/** The cards for the brief: Learning Limited 3+ days, not Kado's TEST_ ad sets, nothing done in the last 7 days. */
export async function listLimitedCards(clientId: string, limit = 3): Promise<{ adset: LimitedAdset; suggestion: Suggestion }[]> {
  const sets = (await load(clientId, null)).slice(0, limit)
  if (!sets.length) return []
  const target = await getClientTarget(clientId)
  const out: { adset: LimitedAdset; suggestion: Suggestion }[] = []
  for (const adset of sets) out.push({ adset, suggestion: withVerdict(suggestFix(adset, target), await getTodaysVerdictsFor(clientId, adset.adsetId)) })
  return out
}

/**
 * The raise follows today's rulebook verdict (2026-12-14): only an ad set the
 * rulebook says to raise gets "Raise" as Kado's pick, with the rule's line.
 * When the rulebook says no (hold, cooldown, wait, learning), combine is the
 * pick and the card says why.
 */
export function withVerdict(s: Suggestion, verdicts: SavedVerdict[]): Suggestion {
  const raise = verdicts.find((v) => v.action === 'raise')
  if (raise) return { fix: 'raise', why: `${verdictRuleLine(raise)}\n${verdictSourceLine(raise)}` }
  if (s.fix !== 'raise') return s
  const no = verdicts.find((v) => ['hold', 'cooldown', 'wait', 'learning', 'cut', 'pause', 'rollback'].includes(v.action))
  return { fix: 'combine', why: no ? `No raise today: ${verdictRuleLine(no)} Combining pools its conversions with another ad set's without spending more.` : s.why }
}

async function one(clientId: string, adsetId: string): Promise<{ adset: LimitedAdset; suggestion: Suggestion } | null> {
  const [adset] = await load(clientId, adsetId)
  if (!adset) return null
  return { adset, suggestion: withVerdict(suggestFix(adset, await getClientTarget(clientId)), await getTodaysVerdictsFor(clientId, adsetId)) }
}

interface Meta { config: Record<string, string>; token: string; account: string }
async function metaFor(clientId: string): Promise<Meta | null> {
  const { rows } = await db.query<{ config: Record<string, string> }>(`SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'facebook_ads'`, [clientId])
  const c = rows[0]?.config
  if (!c?.access_token || !c.ad_account_id) return null
  return { config: c, token: c.access_token, account: c.ad_account_id.startsWith('act_') ? c.ad_account_id : `act_${c.ad_account_id}` }
}

/** One change per ad set per 7 days; a double click gets null. */
async function claim(clientId: string, adsetId: string, action: string, slackUser: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO learning_limited_actions (client_id, adset_id, action, slack_user)
     SELECT $1, $2, $3, $4 WHERE NOT EXISTS (
       SELECT 1 FROM learning_limited_actions WHERE client_id = $1 AND adset_id = $2 AND status <> 'failed' AND created_at > NOW() - INTERVAL '7 days')
     RETURNING id`,
    [clientId, adsetId, action, slackUser || null]
  )
  return rows[0]?.id ?? null
}
async function finish(id: string, status: 'done' | 'failed', detail: string) {
  await db.query(`UPDATE learning_limited_actions SET status = $2, detail = $3 WHERE id = $1`, [id, status, detail]).catch((err) => console.error('[learning-limited] save failed', err))
}
const ALREADY = 'Someone already made a change to this ad set (or dismissed it) in the last 7 days. Nothing was changed this time.'

// ---------- Meta ----------

interface MetaAdset {
  id: string
  name?: string
  campaign_id?: string
  campaign?: { name?: string }
  optimization_goal?: string
  promoted_object?: { custom_event_type?: string; pixel_id?: string }
  daily_budget?: string
  targeting?: Record<string, any>
}

async function activeAdsets(m: Meta): Promise<MetaAdset[]> {
  const r = await metaGraph('GET', `${m.account}/adsets`, m.token, {
    fields: 'id,name,campaign_id,campaign{name},optimization_goal,promoted_object,daily_budget,targeting',
    effective_status: ['ACTIVE'],
    limit: 200,
  })
  return (r.data ?? []) as MetaAdset[]
}

const sameGoal = (a: MetaAdset, b: MetaAdset) =>
  a.optimization_goal === b.optimization_goal && (a.promoted_object?.custom_event_type ?? null) === (b.promoted_object?.custom_event_type ?? null)
const cents = (v?: string) => (Number(v) > 0 ? Number(v) : null)

/** Ad sets the limited one could merge into: same goal, not a Kado test. Kado's pick first. */
async function combineCandidates(clientId: string, m: Meta, src: MetaAdset, all: MetaAdset[], event: ConversionEvent, tz: string | null) {
  const cands = all.filter((x) => x.id !== src.id && sameGoal(x, src) && !isKadoTestCampaign(x.campaign?.name))
  const stats = await adsetStats(clientId, cands.map((c) => c.id), event, tz)
  const warm = targetsWarmAudience(src.targeting)
  const score = (x: MetaAdset) => [
    targetsWarmAudience(x.targeting) === warm ? 1 : 0,
    x.campaign_id === src.campaign_id ? 1 : 0,
    stats.get(x.id)?.conversions ?? 0,
  ]
  cands.sort((a, b) => {
    const sa = score(a), sb = score(b)
    for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sb[i] - sa[i]
    return 0
  })
  return { cands, stats }
}

// ---------- what each click does ----------

export type LLAction =
  | { verb: 'open'; fix: Fix; clientId: string; adsetId: string }
  | { verb: 'back' | 'dismiss'; clientId: string; adsetId: string }
  | { verb: 'combine'; clientId: string; adsetId: string; target: string }
  | { verb: 'combinego'; clientId: string; adsetId: string; target: string; mode: CombineMode }
  | { verb: 'raise'; clientId: string; adsetId: string; pct: number; cents: number }
  | { verb: 'widen'; clientId: string; adsetId: string; opt: WidenOpt }
  | { verb: 'addaud'; clientId: string; adsetId: string; audience: string }
type WidenOpt = 'adv' | 'broad' | 'ages'
const WIDEN_OPTS: WidenOpt[] = ['adv', 'broad', 'ages']

export function decodeLL(actionId: string, picked?: string | null): LLAction | null {
  const [prefix, verb, clientId, adsetId, x, y] = actionId.split(':')
  if (prefix !== LL_PREFIX || !UUID_RE.test(clientId ?? '') || !META_ID.test(adsetId ?? '')) return null
  const base = { clientId, adsetId }
  switch (verb) {
    case 'open':
      return FIXES.includes(x as Fix) ? { verb, fix: x as Fix, ...base } : null
    case 'back':
    case 'dismiss':
      return { verb, ...base }
    case 'combine':
      return picked && META_ID.test(picked) && picked !== adsetId ? { verb, ...base, target: picked } : null
    case 'combinego':
      return META_ID.test(x ?? '') && x !== adsetId && ['cap', 'full', 'none'].includes(y) ? { verb, ...base, target: x, mode: y as CombineMode } : null
    case 'raise': {
      const pct = Number(x), c = Number(y)
      return (BUDGET_STEPS as readonly number[]).includes(pct) && Number.isInteger(c) && c > 0 ? { verb, ...base, pct, cents: c } : null
    }
    case 'widen':
      return WIDEN_OPTS.includes(x as WidenOpt) ? { verb, ...base, opt: x as WidenOpt } : null
    case 'addaud':
      return picked && META_ID.test(picked) ? { verb, ...base, audience: picked } : null
    default:
      return null
  }
}

/** rows: replace the card's option rows with these. line: the card becomes this one line. */
export type LLResult = { ok: true; rows?: unknown[]; line?: string } | { ok: false; message: string }

const backButton = (a: Pick<LimitedAdset, 'clientId' | 'adsetId'>) => ({ type: 'button', action_id: aid('back', a), value: 'back', text: plain('Back') })

export async function handleLL(act: LLAction, slackUser: string, by: Actor): Promise<LLResult> {
  const card = await one(act.clientId, act.adsetId)
  if (!card) return { ok: false, message: "This ad set isn't Learning Limited and active any more (or Kado hasn't checked it in 2 days). Nothing was changed." }
  const a = card.adset
  const who = slackUser ? `<@${slackUser}>` : by.label
  if (act.verb === 'back') return { ok: true, rows: [mainRow(a, card.suggestion.fix)] }
  if (act.verb === 'dismiss') {
    const id = await claim(a.clientId, a.adsetId, 'dismiss', slackUser)
    if (!id) return { ok: false, message: ALREADY }
    await finish(id, 'done', 'dismissed')
    return { ok: true, line: `:heavy_minus_sign: Learning Limited \`${esc(a.name)}\` dismissed by ${who}. Kado asks again in a week if it's still limited.` }
  }
  const m = await metaFor(a.clientId)
  if (!m) return { ok: false, message: 'This client has no Meta connection in Kado.' }
  if (act.verb === 'open') {
    if (act.fix === 'combine') return openCombine(a, m, card.suggestion)
    if (act.fix === 'raise') return openRaise(a, m, card.suggestion)
    return openWiden(a, m)
  }
  // Picking the ad set shows the two amounts (20% cap, or the full budget) before anything changes.
  if (act.verb === 'combine') return confirmCombine(a, m, act.target)
  const id = await claim(a.clientId, a.adsetId, act.verb === 'addaud' ? 'widen' : act.verb === 'combinego' ? 'combine' : act.verb, slackUser)
  if (!id) return { ok: false, message: ALREADY }
  let r: { ok: true; line: string } | { ok: false; message: string }
  try {
    r =
      act.verb === 'combinego' ? await doCombine(a, m, act.target, who, by, act.mode)
      : act.verb === 'raise' ? await doRaise(a, m, act.pct, act.cents, who, by)
      : act.verb === 'widen' ? await doWiden(a, m, { opt: act.opt }, who)
      : await doWiden(a, m, { audience: (act as { audience: string }).audience }, who)
  } catch (err) {
    r = { ok: false, message: `Meta refused it: ${err instanceof Error ? err.message : String(err)}` }
  }
  await finish(id, r.ok ? 'done' : 'failed', r.ok ? r.line : r.message)
  return r
}

// Combine

async function openCombine(a: LimitedAdset, m: Meta, s: Suggestion): Promise<LLResult> {
  const all = await activeAdsets(m)
  const src = all.find((x) => x.id === a.adsetId)
  if (!src) return { ok: false, message: `\`${a.name}\` isn't active in Meta any more. Nothing was changed.` }
  const { tz } = await clientEvent(a.clientId)
  const { cands, stats } = await combineCandidates(a.clientId, m, src, all, a.event, tz)
  if (!cands.length) {
    return {
      ok: true,
      rows: [
        section(rowId(a.adsetId, 1), `*Combine:* no other active ad set has the same goal (${esc(src.optimization_goal ?? 'unknown')}${src.promoted_object?.custom_event_type ? `, ${esc(src.promoted_object.custom_event_type)}` : ''}), so there's nothing to combine it with. Raise its budget or widen it instead.`),
        { type: 'actions', block_id: rowId(a.adsetId, 2), elements: [backButton(a)] },
      ],
    }
  }
  const [, plural] = CONVERSION_WORD[a.event]
  const pick = cands[0]
  const pickWhy = [`${stats.get(pick.id)?.conversions ?? 0} ${plural} in the last 7 days`, ...(pick.campaign_id === src.campaign_id ? ['same campaign'] : [])].join(', ')
  const budget = cents(src.daily_budget)
  const budgetText = budget
    ? `Up to 20% of the picked ad set's budget moves over from its ${money(budget / 100)}/day (or the full budget, if you pick that next) when the picked one has its own daily budget.`
    : 'Its budget is on the campaign, so no budget moves.'
  return {
    ok: true,
    rows: [
      section(
        rowId(a.adsetId, 1),
        `*Combine:* Kado copies \`${esc(a.name)}\`'s active ads into the ad set you pick (same posts, so likes and comments stay), then pauses \`${esc(a.name)}\`. ${budgetText}\n` +
          `Same goal only. Kado's pick is first: \`${esc(pick.name ?? pick.id)}\` (${pickWhy}).`
      ),
      {
        type: 'actions',
        block_id: rowId(a.adsetId, 2),
        elements: [
          {
            type: 'static_select',
            action_id: aid('combine', a),
            placeholder: plain('Pick the ad set'),
            options: cands.slice(0, 25).map((x, i) => ({
              text: plain(`${i === 0 ? 'Kado pick: ' : ''}${x.name ?? x.id}${x.campaign?.name ? ` (${x.campaign.name})` : ''}`),
              value: x.id,
            })),
          },
          backButton(a),
        ],
      },
    ],
  }
}

/** After the pick: "Move up to 20%" or "Move the full budget ($X/day)", each confirm showing both amounts. */
async function confirmCombine(a: LimitedAdset, m: Meta, targetId: string): Promise<LLResult> {
  const all = await activeAdsets(m)
  const src = all.find((x) => x.id === a.adsetId)
  const tgt = all.find((x) => x.id === targetId)
  if (!src || !tgt || !sameGoal(src, tgt)) return { ok: false, message: "That ad set isn't active with the same goal any more. Nothing was changed." }
  const tgtName = tgt.name ?? tgt.id
  const amounts = combineAmounts(cents(src.daily_budget), cents(tgt.daily_budget))
  const cooling = amounts.canMove ? (await cooldownLabels(a.clientId, [tgt.id])).get(tgt.id) ?? null : null
  const t = cents(tgt.daily_budget) ?? 0
  const go = (mode: CombineMode, label: string, primary = false) => ({
    type: 'button',
    action_id: aid('combinego', a, tgt.id, mode),
    value: mode,
    text: plain(label),
    ...(primary ? { style: 'primary' } : {}),
    confirm: {
      title: plain('Combine these ad sets?'),
      text: { type: 'mrkdwn', text: cut(combineConfirmText(esc(a.name), esc(tgtName), t, amounts, mode), 300) },
      confirm: plain('Yes, combine'),
      deny: plain('No'),
    },
  })
  const buttons = !amounts.canMove || cooling
    ? [go('none', 'Combine (no budget moves)', true)]
    : [go('cap', `Move up to 20% (+${money(amounts.capCents / 100)}/day)`, true), go('full', `Move the full budget (${money(amounts.fullCents / 100)}/day)`)]
  const head = !amounts.canMove
    ? `*Combine into* \`${esc(tgtName)}\`: no budget moves (one of them has its budget on the campaign).`
    : cooling
      ? `*Combine into* \`${esc(tgtName)}\`: its budget changed in the last 72 hours, so no budget moves now. ${cooling}.`
      : `*Combine into* \`${esc(tgtName)}\` (${money(t / 100)}/day): budgets move 20% at a time, so Kado moves ${money(amounts.capCents / 100)}/day unless you pick the full ${money(amounts.fullCents / 100)}/day.`
  return { ok: true, rows: [section(rowId(a.adsetId, 1), head), { type: 'actions', block_id: rowId(a.adsetId, 2), elements: [...buttons, backButton(a)] }] }
}

async function doCombine(a: LimitedAdset, m: Meta, targetId: string, who: string, by: Actor, mode: CombineMode = 'cap'): Promise<{ ok: true; line: string } | { ok: false; message: string }> {
  const all = await activeAdsets(m)
  const src = all.find((x) => x.id === a.adsetId)
  const tgt = all.find((x) => x.id === targetId)
  if (!src) return { ok: false, message: `\`${a.name}\` isn't active in Meta any more. Nothing was changed.` }
  if (!tgt || !sameGoal(src, tgt) || isKadoTestCampaign(tgt.campaign?.name)) return { ok: false, message: "That ad set isn't active with the same goal any more. Nothing was changed." }
  {
    // 72h cooldown on the target, and the 20% cap unless "Move the full budget" was picked.
    const t0 = cents(tgt.daily_budget)
    const mv = moveFor(mode, combineAmounts(cents(src.daily_budget), t0))
    if (t0 && mv > 0) {
      const g = await guardBudgetChange(a.clientId, tgt.id, t0 / 100, (t0 + mv) / 100, { allowFull: mode === 'full' })
      if (!g.ok) return { ok: false, message: g.message }
    }
  }
  const ads = ((await metaGraph('GET', `${src.id}/ads`, m.token, { fields: 'id,name', effective_status: ['ACTIVE'], limit: 100 })).data ?? []) as { id: string; name?: string }[]
  if (!ads.length) return { ok: false, message: `\`${a.name}\` has no active ads to move. Nothing was changed.` }
  let copied = 0
  for (const ad of ads) {
    try {
      await metaGraph('POST', `${ad.id}/copies`, m.token, { adset_id: tgt.id, status_option: 'ACTIVE' })
      copied++
    } catch (err) {
      return { ok: false, message: `Kado copied ${copied} of ${ads.length} ads into \`${tgt.name}\`, then Meta refused one: ${(err as Error).message}. \`${a.name}\` was not paused or changed.` }
    }
  }
  const tgtName = tgt.name ?? tgt.id
  let moved = ''
  const s = cents(src.daily_budget), t = cents(tgt.daily_budget)
  const move = moveFor(mode, combineAmounts(s, t))
  if (s && t && move > 0) {
    try {
      const r = await executeBudgetStep('facebook_ads', m.config, tgt.id, 'increase', move / t)
      await recordBudgetChange({ clientId: a.clientId, platform: 'facebook_ads', objectId: tgt.id, objectName: tgtName, level: 'adset', beforeDaily: r.beforeCents / 100, afterDaily: r.afterCents / 100, by, note: `Combined ${a.name} into it.` })
      moved = `, ${money(move / 100)}/day moved over${mode === 'full' ? ' (the full budget)' : move < s ? ` (20% cap; ${money((s - move) / 100)}/day freed)` : ''} (\`${esc(tgtName)}\` now ${money(r.afterCents / 100)}/day)`
    } catch (err) {
      return { ok: false, message: `Kado copied all ${copied} ads into \`${tgtName}\`, but Meta refused the budget move: ${(err as Error).message}. \`${a.name}\` is still on; pause it or move its budget in Meta.` }
    }
  } else if (s && !t) moved = `; \`${esc(tgtName)}\`'s budget is on its campaign, so the ${money(s / 100)}/day wasn't moved`
  await metaGraph('POST', src.id, m.token, { status: 'PAUSED' })
  return { ok: true, line: `:link: Learning Limited \`${esc(a.name)}\` *combined into* \`${esc(tgtName)}\` by ${who}: ${copied} ad${copied === 1 ? '' : 's'} copied${moved}, \`${esc(a.name)}\` paused (changed in Meta).` }
}

// Raise

async function budgetOwner(a: LimitedAdset, m: Meta): Promise<{ id: string; level: 'adset' | 'campaign'; cents: number } | { error: string }> {
  const own = await getFacebookBudget(m.token, a.adsetId)
  if (own.dailyCents) return { id: a.adsetId, level: 'adset', cents: own.dailyCents }
  if (own.hasLifetimeBudget) return { error: `\`${a.name}\` has a lifetime budget. Change it in Ads Manager.` }
  if (a.campaignId) {
    const c = await getFacebookBudget(m.token, a.campaignId)
    if (c.dailyCents) return { id: a.campaignId, level: 'campaign', cents: c.dailyCents }
  }
  return { error: `Kado couldn't find a daily budget for \`${a.name}\` or its campaign. Change it in Ads Manager.` }
}

async function openRaise(a: LimitedAdset, m: Meta, s: Suggestion): Promise<LLResult> {
  const o = await budgetOwner(a, m)
  if ('error' in o) return { ok: false, message: o.error }
  const daily = o.cents / 100
  // 72h cooldown, counting Kado and Ads Manager changes (2026-12-14).
  const cooling = (await cooldownLabels(a.clientId, [o.id])).get(o.id) ?? null
  if (cooling) {
    return { ok: true, rows: [section(rowId(a.adsetId, 1), `*Raise budget:* its budget changed in the last 72 hours (in Kado or Ads Manager). ${cooling}.`), { type: 'actions', block_id: rowId(a.adsetId, 2), elements: [backButton(a)] }] }
  }
  const recent = ''
  const step = s.fix === 'raise' && !recent ? 20 : 10
  const cpa = cpaOf(a)
  const where = o.level === 'campaign' ? `Its budget is on the campaign \`${esc(a.campaignName ?? a.campaignId ?? '')}\` (${money(daily)}/day), shared with the campaign's other ad sets, so Meta decides how much of a raise this one gets.` : `${money(daily)}/day now.`
  const need = cpa !== null ? ` ${WEEKLY_GOAL} a week at ${money(cpa)} each is about ${money((cpa * WEEKLY_GOAL) / 7)}/day.` : ''
  const kado = s.fix === 'raise' ? `Kado suggests +${step}%.` : `Kado doesn't suggest raising this one (it suggests ${FIX_LABEL[s.fix].toLowerCase()}); if you do, +10%.`
  const name = o.level === 'campaign' ? a.campaignName ?? a.campaignId ?? a.name : a.name
  return {
    ok: true,
    rows: [
      section(rowId(a.adsetId, 1), `*Raise budget:* ${where}${need}${recent} ${kado}`),
      {
        type: 'actions',
        block_id: rowId(a.adsetId, 2),
        elements: [
          ...BUDGET_STEPS.map((pct) => {
            const add = Math.round(daily * pct) / 100
            return {
              type: 'button',
              action_id: aid('raise', a, pct, o.cents),
              value: String(pct),
              text: plain(`+${pct}% (+${money(add)})`),
              ...(pct === step ? { style: 'primary' } : {}),
              confirm: {
                title: plain('Raise this budget?'),
                text: { type: 'mrkdwn', text: cut(`Are you sure you want to add ${money(add)} a day to *${esc(name)}*? It goes from ${money(daily)} to ${money(daily + add)} a day.`, 300) },
                confirm: plain('Yes, raise it'),
                deny: plain('No'),
              },
            }
          }),
          backButton(a),
        ],
      },
    ],
  }
}

async function doRaise(a: LimitedAdset, m: Meta, pct: number, shownCents: number, who: string, by: Actor): Promise<{ ok: true; line: string } | { ok: false; message: string }> {
  const o = await budgetOwner(a, m)
  if ('error' in o) return { ok: false, message: o.error }
  if (Math.abs(o.cents - shownCents) > Math.max(100, shownCents * 0.02)) {
    return { ok: false, message: `The budget changed since the card was opened: it's ${money(o.cents / 100)}/day now, not ${money(shownCents / 100)}. Nothing was changed. Press Raise budget again for fresh numbers.` }
  }
  const g = await guardBudgetChange(a.clientId, o.id, o.cents / 100, (o.cents * (1 + pct / 100)) / 100)
  if (!g.ok) return { ok: false, message: g.message }
  const r = await executeBudgetStep('facebook_ads', m.config, o.id, 'increase', pct / 100)
  await recordBudgetChange({ clientId: a.clientId, platform: 'facebook_ads', objectId: o.id, objectName: o.level === 'campaign' ? a.campaignName ?? o.id : a.name, level: o.level, beforeDaily: r.beforeCents / 100, afterDaily: r.afterCents / 100, by })
  const what = o.level === 'campaign' ? `its campaign \`${esc(a.campaignName ?? o.id)}\`` : `\`${esc(a.name)}\``
  return { ok: true, line: `:chart_with_upwards_trend: Learning Limited \`${esc(a.name)}\`: ${what} budget *raised ${pct}%* by ${who} (${money(r.beforeCents / 100)} → ${money(r.afterCents / 100)}/day, changed in Meta).` }
}

// Widen

interface Audience { id: string; name?: string; subtype?: string; approximate_count_lower_bound?: number }
const LOOKALIKE_RE = /lookalike|(^|[^a-z0-9])(lal|lla)([^a-z0-9]|$)/i
const isLookalike = (x: Audience) => x.subtype === 'LOOKALIKE' || LOOKALIKE_RE.test(x.name ?? '')

interface WidenPlan {
  targeting: Record<string, any>
  adv: boolean
  warm: boolean
  ages: [number, number]
  opts: { opt: WidenOpt; label: string; why: string }[]
  audiences: Audience[]
  audienceNote: string
}

/** Pure: what can widen this targeting. Exported for tests. */
export function widenPlan(t: Record<string, any>, all: Audience[], minAge: number): WidenPlan {
  const adv = Number(t.targeting_automation?.advantage_audience) === 1
  const warm = targetsWarmAudience(t as any)
  const ages: [number, number] = [Number(t.age_min ?? 18), Number(t.age_max ?? 65)]
  const interests = Array.isArray(t.flexible_spec) && t.flexible_spec.length > 0
  const opts: WidenPlan['opts'] = []
  if (!adv) {
    opts.push({
      opt: 'adv',
      label: 'Turn on Advantage+ audience',
      why: warm
        ? 'Its audiences become suggestions and Meta can reach anyone, so it stops being a warm-only ad set.'
        : 'Its audiences and interests become suggestions and Meta can reach anyone likely to buy.',
    })
  }
  if (interests) opts.push({ opt: 'broad', label: 'Remove interests', why: 'Meta finds buyers on its own; interests mostly narrow who it can show the ad to.' })
  if (ages[0] > minAge || ages[1] < 65) opts.push({ opt: 'ages', label: `Open ages to ${minAge}-65`, why: `It's ${ages[0]}-${ages[1]} now.` })
  const have = new Set([...(t.custom_audiences ?? []), ...(t.excluded_custom_audiences ?? [])].map((x: { id?: string }) => String(x.id)))
  const has = (t.custom_audiences ?? []).length > 0
  let audiences: Audience[] = []
  let audienceNote = ''
  if (warm && !adv) {
    audiences = all.filter((x) => !isLookalike(x) && !have.has(x.id))
    audienceNote = 'Add a warm audience: more people who already know the brand.'
  } else if (adv) {
    audiences = all.filter((x) => isLookalike(x) && !have.has(x.id))
    audienceNote = 'Add a cold audience (lookalike) as a suggestion. With Advantage+ audience on, Meta starts there and still goes past it, so it guides more than it widens.'
  } else if (has) {
    audiences = all.filter((x) => isLookalike(x) && !have.has(x.id))
    audienceNote = 'Add a cold audience (lookalike): Meta shows the ad to people in any of its audiences, so each one adds reach.'
  } else {
    audienceNote = "A lookalike would narrow this one: with no audiences on it now, Meta would show it only to people in that lookalike."
  }
  return { targeting: t, adv, warm, ages, opts, audiences: audiences.slice(0, 25), audienceNote }
}

async function loadWiden(a: LimitedAdset, m: Meta): Promise<WidenPlan> {
  const { minAge } = await clientEvent(a.clientId)
  const set = await metaGraph('GET', a.adsetId, m.token, { fields: 'targeting' })
  const aud = await metaGraph('GET', `${m.account}/customaudiences`, m.token, { fields: 'id,name,subtype,approximate_count_lower_bound', limit: 200 })
  return widenPlan(set.targeting ?? {}, (aud.data ?? []) as Audience[], minAge)
}

async function openWiden(a: LimitedAdset, m: Meta): Promise<LLResult> {
  const p = await loadWiden(a, m)
  const now = [
    p.adv ? 'Advantage+ audience is on' : 'Advantage+ audience is off',
    `ages ${p.ages[0]}-${p.ages[1]}`,
    (p.targeting.flexible_spec ?? []).length ? 'with interests' : 'no interests',
    `${(p.targeting.custom_audiences ?? []).length} audience${(p.targeting.custom_audiences ?? []).length === 1 ? '' : 's'}`,
  ].join(', ')
  const already = p.adv && !p.opts.length ? ' Meta can already reach anyone in its locations, so widening won\'t add much here: combining or a raise does more.' : ''
  const lines = p.opts.map((o) => `• *${o.label}*: ${o.why}`)
  const elements: unknown[] = p.opts.map((o, i) => ({
    type: 'button',
    action_id: aid('widen', a, o.opt),
    value: o.opt,
    text: plain(o.label),
    ...(i === 0 ? { style: 'primary' } : {}),
    confirm: {
      title: plain('Change the audience?'),
      text: { type: 'mrkdwn', text: cut(`${o.label} on *${esc(a.name)}*? Kado changes it in Meta right away. ${o.why}`, 300) },
      confirm: plain('Yes, change it'),
      deny: plain('No'),
    },
  }))
  if (p.audiences.length) {
    elements.push({
      type: 'static_select',
      action_id: aid('addaud', a),
      placeholder: plain(p.warm && !p.adv ? 'Add a warm audience' : 'Add a cold audience'),
      options: p.audiences.map((x) => ({
        text: plain(`${x.name ?? x.id}${x.approximate_count_lower_bound ? ` (${Math.round(x.approximate_count_lower_bound).toLocaleString('en-US')}+)` : ''}`),
        value: x.id,
      })),
      confirm: {
        title: plain('Add this audience?'),
        text: { type: 'mrkdwn', text: cut(`Kado adds the audience you picked to *${esc(a.name)}* in Meta right away.`, 300) },
        confirm: plain('Yes, add it'),
        deny: plain('No'),
      },
    })
  }
  elements.push(backButton(a))
  const audienceLine = p.audiences.length || !p.adv ? `\n${esc(p.audienceNote)}` : `\n${esc(p.audienceNote)} (No lookalikes in the ad account that it doesn't already use.)`
  return {
    ok: true,
    rows: [
      section(rowId(a.adsetId, 1), `*Widen audience:* ${now}.${already}${lines.length ? `\nKado's options:\n${lines.join('\n')}` : ''}${audienceLine}`),
      { type: 'actions', block_id: rowId(a.adsetId, 2), elements },
    ],
  }
}

/** Meta takes audiences back as ids. */
function writable(t: Record<string, any>): Record<string, any> {
  const out = { ...t }
  for (const k of ['custom_audiences', 'excluded_custom_audiences']) if (Array.isArray(out[k])) out[k] = out[k].map((x: { id: string }) => ({ id: x.id }))
  return out
}

/** Pure: the targeting after one change. Exported for tests. */
export function widened(t: Record<string, any>, change: { opt: WidenOpt } | { audience: string }, minAge: number): Record<string, any> {
  const out = writable(t)
  if ('audience' in change) {
    out.custom_audiences = [...(out.custom_audiences ?? []), { id: change.audience }]
  } else if (change.opt === 'adv') {
    out.targeting_automation = { ...(out.targeting_automation ?? {}), advantage_audience: 1 }
    out.age_max = 65 // Meta requires 65 with Advantage+ audience
  } else if (change.opt === 'broad') {
    delete out.flexible_spec
  } else {
    out.age_min = minAge
    out.age_max = 65
  }
  return out
}

async function doWiden(a: LimitedAdset, m: Meta, change: { opt: WidenOpt } | { audience: string }, who: string): Promise<{ ok: true; line: string } | { ok: false; message: string }> {
  const { minAge } = await clientEvent(a.clientId)
  const p = await loadWiden(a, m)
  let what: string
  if ('audience' in change) {
    const aud = p.audiences.find((x) => x.id === change.audience)
    if (!aud) return { ok: false, message: "That audience can't be added to this ad set any more. Nothing was changed." }
    what = `added ${p.warm && !p.adv ? 'warm' : 'cold'} audience \`${esc(aud.name ?? aud.id)}\``
  } else {
    const o = p.opts.find((x) => x.opt === change.opt)
    if (!o) return { ok: false, message: 'That change was already made in Meta. Nothing was changed.' }
    what = o.label.charAt(0).toLowerCase() + o.label.slice(1)
  }
  await metaGraph('POST', a.adsetId, m.token, { targeting: widened(p.targeting, change, minAge) })
  return { ok: true, line: `:busts_in_silhouette: Learning Limited \`${esc(a.name)}\` *widened* by ${who}: ${what} (changed in Meta).` }
}

// ---------- the Slack message after a click ----------

/** The card with its option rows swapped (rows) or turned into one line (line). Works in the open layout and inside a colored bar. */
export function updatedCard(
  message: { text?: string; blocks?: { block_id?: string }[]; attachments?: { color?: string; fallback?: string; blocks?: { block_id?: string }[] }[] },
  adsetId: string,
  r: { rows?: unknown[]; line?: string }
): Record<string, unknown> | null {
  const swap = (blocks?: { block_id?: string }[]) => {
    if (!blocks) return null
    const i = blocks.findIndex((b) => b.block_id === headerId(adsetId))
    if (i < 0) return null
    const header = blocks[i] as { text?: { text?: string } }
    // Keep the card's number ("*3.* ") when it becomes one line.
    const num = /^\*\d+\.\* /.exec(header.text?.text ?? '')?.[0] ?? ''
    const head = r.line ? section(headerId(adsetId), `${num}${r.line}`) : blocks[i]
    const rest = blocks.filter((b, k) => k !== i && !(b.block_id ?? '').startsWith(`llx:${adsetId}:`))
    const at = rest.indexOf(blocks.slice(0, i).reverse().find((b) => rest.includes(b)) as { block_id?: string }) + 1
    return [...rest.slice(0, at), head, ...(r.line ? [] : r.rows ?? []), ...rest.slice(at)]
  }
  const atts = message.attachments ?? []
  for (let n = 0; n < atts.length; n++) {
    const blocks = swap(atts[n].blocks)
    if (blocks) {
      return { replace_original: true, text: message.text ?? '', attachments: atts.map((x, k) => ({ color: x.color, fallback: x.fallback, blocks: k === n ? blocks : x.blocks })) }
    }
  }
  const top = swap(message.blocks)
  if (!top) return null
  return { replace_original: true, text: message.text ?? '', blocks: top, ...(atts.length ? { attachments: atts.map((x) => ({ color: x.color, fallback: x.fallback, blocks: x.blocks })) } : {}) }
}
