import { db } from '../../db'
import { addDays, etToday } from '../metrics/etDate'
import { weekStart } from '../funnel'
import { metaFor } from '../sop/meta'
import { postColored, SLACK_COLORS } from '../slackPost'
import { getSlackConfig } from '../slackUpdates'
import { claimAlert, releaseAlert } from './alertLog'
import { MetaError, metaGraph } from './metaBuilder'

// Ad rejection and account health monitor (2026-12-23). Every morning at
// 6:10 AM ET, for every client with a connected Meta ad account, Kado reads:
//   - the ads Meta rejected (DISAPPROVED) or flagged (WITH_ISSUES), with
//     Meta's review feedback
//   - the ad account's own status (anything but 1, active, is urgent)
//   - how many ads were made in the last 30 days and how many of those Meta
//     rejected: the rejection rate
// It stores what it found (migration 179) and posts in the team channel only:
//   - each new rejected ad once, with Meta's reason and the fix
//   - the rejection rate at 5% (warning) and 10% (urgent), once per level per
//     ET week, only with 10+ ads made in 30 days. Meta doesn't publish a
//     limit: these levels are GCG's own.
//   - an account that isn't active, every morning until it's fixed
// Nothing posts when nothing is wrong. Read only: Kado never edits, turns off
// or re-submits an ad.

export const RATE_WARN = 0.05
export const RATE_URGENT = 0.1
/** Fewer ads than this in 30 days and the rate says too little to warn on. */
export const MIN_ADS_FOR_RATE = 10
export const WINDOW_DAYS = 30
/** Rejected ads older than this (by Meta's updated time) are stored and shown, not posted. */
export const POST_RECENT_DAYS = 14
/** Ads named in one Slack post; the rest are counted. */
export const MAX_LISTED = 10
const MAX_PAGES = 20

export const AD_FIX =
  "Edit the ad to fix what Meta flagged, then request a review in Ads Manager. Or turn it off and replace it with a new ad. Don't keep re-submitting the same ad: every rejection counts against the account."

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
/** No em or en dashes in anything Kado posts, Meta's own text included. */
export const noDash = (t: string) => t.replace(/\s*[–—]\s*/g, ', ')
const clean = (t: string) => noDash(t.replace(/\s+/g, ' ').trim())
const pct = (r: number) => `${(Math.round(r * 1000) / 10).toFixed(1).replace(/\.0$/, '')}%`

// ---------- pure: rate and levels ----------

/** Rejected / made, last 30 days. null when nothing was made. */
export function rejectionRate(made: number, rejected: number): number | null {
  if (!(made > 0)) return null
  return Math.min(1, Math.max(0, rejected / made))
}

export type RateLevel = 'ok' | 'warning' | 'urgent' | 'too_few'

export function rateLevel(made: number, rejected: number): RateLevel {
  if (made < MIN_ADS_FOR_RATE) return 'too_few'
  const r = rejectionRate(made, rejected) ?? 0
  if (r >= RATE_URGENT) return 'urgent'
  if (r >= RATE_WARN) return 'warning'
  return 'ok'
}

// ---------- pure: de-dup keys (creative_alerts) ----------

/** Same key the creative test alerts use (alerts.ts), so a rejected test ad posts once, from whichever check sees it first. */
export const adAlertKey = (adId: string) => `meta_rejected:${adId}`
/** Once per level per ET week (weekOf = that week's Monday). */
export const rateAlertKey = (level: 'warning' | 'urgent', weekOf: string) => `meta_reject_rate:${level}:${weekOf}`
/** Every ET day the account isn't active. */
export const accountAlertKey = (status: number, date: string) => `meta_account:${status}:${date}`

// ---------- pure: Meta's words ----------

/** A Meta policy code like PERSONAL_ATTRIBUTES as words; anything else as is. */
function words(k: string): string {
  const t = clean(k)
  if (/^[A-Z0-9_]+$/.test(t) && /[A-Z]/.test(t)) {
    const s = t.replace(/_+/g, ' ').toLowerCase().trim()
    return s.charAt(0).toUpperCase() + s.slice(1)
  }
  return t
}

const PLACE: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', audience_network: 'Audience Network', messenger: 'Messenger', threads: 'Threads', whatsapp: 'WhatsApp' }

function mapReasons(m: unknown, prefix = ''): string[] {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return []
  const out: string[] = []
  for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
    const key = words(k)
    const text = typeof v === 'string' ? clean(v).slice(0, 400) : ''
    out.push(prefix + (text && text.toLowerCase() !== key.toLowerCase() ? `${key}: ${text}` : key))
  }
  return out
}

/**
 * Meta's ad_review_feedback (and issues_info for WITH_ISSUES ads) as readable
 * reasons, one per policy, no repeats. ad_review_feedback is
 * { global: { policy: text }, placement_specific: { instagram: { policy: text } } }.
 */
export function feedbackReasons(feedback: unknown, issues?: unknown): string[] {
  const out: string[] = []
  if (feedback && typeof feedback === 'object' && !Array.isArray(feedback)) {
    const f = feedback as Record<string, unknown>
    const known = 'global' in f || 'placement_specific' in f
    if (known) {
      out.push(...mapReasons(f.global))
      const ps = f.placement_specific
      if (ps && typeof ps === 'object') {
        for (const [place, m] of Object.entries(ps as Record<string, unknown>)) out.push(...mapReasons(m, `On ${PLACE[place] ?? words(place)}: `))
      }
    } else out.push(...mapReasons(f))
  }
  if (Array.isArray(issues)) {
    for (const i of issues as Record<string, unknown>[]) {
      const summary = typeof i?.error_summary === 'string' ? clean(i.error_summary) : ''
      const msg = typeof i?.error_message === 'string' ? clean(i.error_message).slice(0, 400) : ''
      const line = summary && msg && summary !== msg ? `${summary}: ${msg}` : summary || msg
      if (line) out.push(line)
    }
  }
  return [...new Set(out.filter(Boolean))]
}

export const ACCOUNT_STATUS: Record<number, { label: string; fix: string }> = {
  1: { label: 'Active', fix: '' },
  2: {
    label: 'Disabled: Meta turned the ad account off',
    fix: 'Open Account Quality in Meta Business Suite to see why. If it looks wrong, request a review there. Don\'t make a new ad account to get around it.',
  },
  3: { label: 'Unsettled: there is an unpaid balance', fix: 'Pay the balance or fix the payment method in Ads Manager > Billing.' },
  7: { label: 'Under risk review by Meta', fix: 'Open Account Quality in Meta Business Suite and give Meta anything it asks for. Ads stay off until the review ends.' },
  8: { label: 'Waiting on a payment', fix: 'Pay the balance or fix the payment method in Ads Manager > Billing.' },
  9: { label: 'In a grace period: a payment failed', fix: 'Fix the payment method in Ads Manager > Billing before the grace period ends.' },
  100: { label: 'Being closed', fix: 'Check with the client whether they closed it. If not, contact Meta support.' },
  101: { label: 'Closed', fix: 'Check with the client whether they closed it. If not, contact Meta support.' },
}

export const DISABLE_REASON: Record<number, string> = {
  1: 'ad policy problems',
  2: 'an intellectual property review',
  3: 'a payment risk',
  4: 'the account was shut down',
  5: 'an ads review',
  6: 'a business integrity review',
  7: 'it was closed for good',
  8: 'an unused reseller account',
  9: 'the account was unused',
}

export function accountStatusText(status: number | null, disableReason: number | null): { label: string; fix: string } {
  if (status === null) return { label: 'Unknown', fix: '' }
  const s = ACCOUNT_STATUS[status] ?? { label: `Not active (Meta status ${status})`, fix: 'Open Account Quality in Meta Business Suite to see what Meta needs.' }
  const why = disableReason ? DISABLE_REASON[disableReason] : null
  return { label: why && status !== 1 ? `${s.label} (Meta's reason: ${why})` : s.label, fix: s.fix }
}

// ---------- pure: Slack ----------

export interface FlaggedAd {
  id: string
  name: string
  status: string
  campaignName: string | null
  adsetName: string | null
  reasons: string[]
  createdTime: string | null
  updatedTime: string | null
}

/** Meta times look like 2026-12-20T10:11:12-0500. */
export function metaTime(t: string | null | undefined): number | null {
  if (!t) return null
  const n = Date.parse(t.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
  return Number.isFinite(n) ? n : null
}

/** Only ads Meta touched recently post; older ones that were already sitting rejected are stored and shown on the page. */
export function postable(ads: FlaggedAd[], now: Date): FlaggedAd[] {
  const since = now.getTime() - POST_RECENT_DAYS * 86400000
  return ads.filter((a) => Math.max(metaTime(a.updatedTime) ?? 0, metaTime(a.createdTime) ?? 0) >= since)
}

export interface SlackPost {
  color: string
  title: string
  body: string
  blocks: unknown[]
}

const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text: noDash(text).slice(0, 2900) } })
const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text: noDash(text).slice(0, 2900) }] })

function adLine(a: FlaggedAd): string {
  const where = [a.campaignName ? `Campaign: ${esc(clean(a.campaignName))}` : null, a.adsetName ? `Ad set: ${esc(clean(a.adsetName))}` : null].filter(Boolean).join(' · ')
  const what = a.status === 'WITH_ISSUES' ? 'Has an issue' : 'Rejected'
  const why = a.reasons.length ? a.reasons.map((r) => esc(r)).join('; ') : "Meta didn't give a reason. Open the ad in Ads Manager to see it."
  return `*${esc(clean(a.name))}* (${what})${where ? `\n${where}` : ''}\n*Why:* ${why}`
}

export function rejectedAdsPost(clientName: string, ads: FlaggedAd[]): SlackPost {
  const n = ads.length
  const shown = ads.slice(0, MAX_LISTED)
  const more = n - shown.length
  const verb = ads.every((a) => a.status === 'DISAPPROVED') ? 'rejected' : 'rejected or flagged'
  const title = `:no_entry: *Meta ${verb} ${n} ad${n === 1 ? '' : 's'}: ${esc(clean(clientName))}*`
  const lines = shown.map(adLine)
  if (more > 0) lines.push(`And ${more} more. See Creative Testing > Settings > Ad account health in Kado.`)
  const fix = `*Fix:* ${AD_FIX}`
  return {
    color: SLACK_COLORS.urgent,
    title: noDash(title),
    body: noDash([...lines, fix].join('\n\n')),
    blocks: [...lines.map(section), section(fix)],
  }
}

export function ratePost(clientName: string, made: number, rejected: number, level: 'warning' | 'urgent'): SlackPost {
  const rate = rejectionRate(made, rejected) ?? 0
  const title =
    level === 'urgent'
      ? `:rotating_light: *Meta rejection rate is very high: ${esc(clean(clientName))}*`
      : `:warning: *Meta rejection rate is getting high: ${esc(clean(clientName))}*`
  const what = `${rejected} of the ${made} ads made in the last ${WINDOW_DAYS} days were rejected (${pct(rate)}). Too many rejections can get the ad account restricted.`
  const fix = "*Fix:* Check new ads against Meta's ad policies before they go live. Fix or turn off the rejected ones instead of re-submitting them."
  const note = `Meta doesn't publish an exact limit. These levels are GCG's own: ${pct(RATE_WARN)} is a warning, ${pct(RATE_URGENT)} is urgent, once ${MIN_ADS_FOR_RATE}+ ads were made in ${WINDOW_DAYS} days.`
  return {
    color: level === 'urgent' ? SLACK_COLORS.urgent : SLACK_COLORS.followUp,
    title: noDash(title),
    body: noDash([what, fix, `_${note}_`].join('\n')),
    blocks: [section(what), section(fix), context(note)],
  }
}

/** Meta couldn't be read 2 days running: once a week, so the monitor never goes quiet unnoticed. */
export function readFailedPost(clientName: string, error: string): SlackPost {
  const text = `Kado couldn't read rejected ads for ${esc(clean(clientName))} for 2 days: ${esc(clean(error)).slice(0, 500)}. Check the Meta connection in Integrations.`
  return {
    color: SLACK_COLORS.followUp,
    title: noDash(`:warning: *Ad rejection check can't read Meta: ${esc(clean(clientName))}*`),
    body: noDash(text),
    blocks: [section(text)],
  }
}

export const readFailedKey = (weekOf: string) => `meta_read_failed:${weekOf}`

export function accountPost(clientName: string, status: number, disableReason: number | null): SlackPost {
  const s = accountStatusText(status, disableReason)
  const title = `:rotating_light: *Meta ad account is not active: ${esc(clean(clientName))}*`
  const what = `*Status:* ${esc(s.label)}. No ads run until this is fixed.`
  const fix = `*Fix:* ${esc(s.fix)}`
  const note = 'Kado posts this every morning until the account is active again.'
  return {
    color: SLACK_COLORS.urgent,
    title: noDash(title),
    body: noDash([what, fix, `_${note}_`].join('\n')),
    blocks: [section(what), section(fix), context(note)],
  }
}

// ---------- reading Meta (graph is injectable so tests use a fake) ----------

export type Graph = (method: 'GET', path: string, token: string, params?: Record<string, unknown>) => Promise<Record<string, any>> // eslint-disable-line @typescript-eslint/no-explicit-any

async function pages(graph: Graph, path: string, token: string, params: Record<string, unknown>): Promise<Record<string, any>[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: Record<string, any>[] = [] // eslint-disable-line @typescript-eslint/no-explicit-any
  let after: string | undefined
  for (let p = 0; p < MAX_PAGES; p++) {
    const res = await graph('GET', path, token, { ...params, ...(after ? { after } : {}) })
    out.push(...((res.data ?? []) as Record<string, any>[])) // eslint-disable-line @typescript-eslint/no-explicit-any
    after = res.paging?.next ? res.paging?.cursors?.after : undefined
    if (!after) break
  }
  return out
}

export const FLAGGED_STATUSES = ['DISAPPROVED', 'WITH_ISSUES']

/**
 * What this run has learned Meta won't take, so it's dropped for every later
 * client instead of failing (or retrying) on each one.
 */
export interface ReadOpts {
  noIssuesInfo: boolean
  noStatusFilter: boolean
}
export const freshReadOpts = (): ReadOpts => ({ noIssuesInfo: false, noStatusFilter: false })

/** A permanent "bad field or parameter" answer from Meta (code 100, or one naming a field we send). */
export function isParamError(e: unknown): boolean {
  if (!(e instanceof MetaError) || e.transient) return false
  return Number(e.code) === 100 || /issues_info|effective_status|nonexisting field|invalid parameter/i.test(e.message)
}

const FLAGGED_FIELDS = 'id,name,effective_status,ad_review_feedback,updated_time,created_time,campaign{name},adset{name}'

/**
 * Every ad Meta rejected or flagged in the account, with its feedback. If Meta
 * refuses issues_info, it's dropped; if it then refuses the effective_status
 * filter, Kado reads the ads without it and filters here.
 */
export async function fetchFlaggedAds(graph: Graph, account: string, token: string, opts: ReadOpts = freshReadOpts()): Promise<FlaggedAd[]> {
  let rows: Record<string, any>[] // eslint-disable-line @typescript-eslint/no-explicit-any
  for (;;) {
    try {
      rows = await pages(graph, `${account}/ads`, token, {
        fields: opts.noIssuesInfo ? FLAGGED_FIELDS : `${FLAGGED_FIELDS},issues_info`,
        ...(opts.noStatusFilter ? {} : { effective_status: FLAGGED_STATUSES }),
        limit: 200,
      })
      break
    } catch (e) {
      if (!isParamError(e)) throw e
      const names = (e as Error).message
      if (!opts.noIssuesInfo && !/effective_status/i.test(names)) opts.noIssuesInfo = true
      else if (!opts.noStatusFilter) opts.noStatusFilter = true
      else throw e
    }
  }
  return rows
    .filter((r) => FLAGGED_STATUSES.includes(String(r.effective_status)))
    .map((r) => ({
      id: String(r.id),
      name: String(r.name ?? r.id),
      status: String(r.effective_status),
      campaignName: r.campaign?.name ?? null,
      adsetName: r.adset?.name ?? null,
      reasons: feedbackReasons(r.ad_review_feedback, r.issues_info),
      createdTime: r.created_time ?? null,
      updatedTime: r.updated_time ?? null,
    }))
}

/**
 * Ads made in the last 30 days and how many of those Meta rejected. Asks Meta
 * to filter on created_time; if Meta won't, reads the ads without the filter
 * (up to 20 pages) and counts here. Deleted and archived ads aren't listed
 * by Meta's /ads edge by default, so they aren't counted.
 */
export async function countRecentAds(graph: Graph, account: string, token: string, now: Date): Promise<{ made: number; rejected: number }> {
  const since = now.getTime() - WINDOW_DAYS * 86400000
  const base = { fields: 'id,effective_status,created_time', limit: 500 }
  let rows: Record<string, any>[] // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    rows = await pages(graph, `${account}/ads`, token, {
      ...base,
      filtering: [{ field: 'created_time', operator: 'GREATER_THAN', value: Math.floor(since / 1000) }],
    })
  } catch (e) {
    if (!(e instanceof MetaError) || e.transient) throw e
    rows = await pages(graph, `${account}/ads`, token, base)
  }
  const recent = rows.filter((r) => (metaTime(r.created_time) ?? 0) >= since)
  return { made: recent.length, rejected: recent.filter((r) => r.effective_status === 'DISAPPROVED').length }
}

export async function fetchAccount(graph: Graph, account: string, token: string): Promise<{ status: number | null; disableReason: number | null }> {
  const r = await graph('GET', account, token, { fields: 'account_status,disable_reason' })
  const n = (v: unknown) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? null : Number(v))
  return { status: n(r.account_status), disableReason: n(r.disable_reason) }
}

// ---------- running it ----------

export interface RejectionSummary {
  clientId: string
  skipped?: string
  flagged: number
  made30: number
  rejected30: number
  level?: RateLevel
  accountStatus?: number | null
  posted: string[]
  errors: string[]
}

async function store(clientId: string, today: string, ads: FlaggedAd[], made: number, rejected: number, account: { status: number | null; disableReason: number | null }): Promise<void> {
  for (const a of ads) {
    const created = metaTime(a.createdTime)
    await db.query(
      `INSERT INTO meta_rejected_ads (client_id, meta_ad_id, ad_name, campaign_name, adset_name, status, reasons, ad_created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (client_id, meta_ad_id) DO UPDATE SET ad_name = EXCLUDED.ad_name, campaign_name = EXCLUDED.campaign_name, adset_name = EXCLUDED.adset_name,
         status = EXCLUDED.status, reasons = EXCLUDED.reasons, ad_created_at = EXCLUDED.ad_created_at, last_seen = NOW(), resolved_at = NULL`,
      [clientId, a.id, a.name, a.campaignName, a.adsetName, a.status, a.reasons.join('\n') || null, created ? new Date(created) : null]
    )
  }
  await db.query(
    `UPDATE meta_rejected_ads SET resolved_at = NOW() WHERE client_id = $1 AND resolved_at IS NULL AND NOT (meta_ad_id = ANY($2::text[]))`,
    [clientId, ads.map((a) => a.id)]
  )
  await db.query(
    `INSERT INTO meta_account_health (client_id, date, ads_made_30d, rejected_30d, rate, account_status, disable_reason, error, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NOW())
     ON CONFLICT (client_id, date) DO UPDATE SET ads_made_30d = EXCLUDED.ads_made_30d, rejected_30d = EXCLUDED.rejected_30d, rate = EXCLUDED.rate,
       account_status = EXCLUDED.account_status, disable_reason = EXCLUDED.disable_reason, error = NULL, checked_at = NOW()`,
    [clientId, today, made, rejected, rejectionRate(made, rejected), account.status, account.disableReason]
  )
}

/** Claim the keys, post, and give the claims back if Slack fails. */
async function postOnce(clientId: string, url: string, keys: string[], build: (claimed: string[]) => SlackPost | null, out: RejectionSummary): Promise<void> {
  const claimed: string[] = []
  for (const k of keys) if (await claimAlert(clientId, k)) claimed.push(k)
  if (!claimed.length) return
  const post = build(claimed)
  if (!post) {
    for (const k of claimed) await releaseAlert(clientId, k)
    return
  }
  try {
    await postColored(url, post)
    out.posted.push(...claimed)
  } catch (e) {
    for (const k of claimed) await releaseAlert(clientId, k)
    out.errors.push(`Slack: ${(e as Error).message}`)
  }
}

export async function checkClientRejections(clientId: string, now: Date = new Date(), graph: Graph = metaGraph, opts: ReadOpts = freshReadOpts()): Promise<RejectionSummary> {
  const out: RejectionSummary = { clientId, flagged: 0, made30: 0, rejected30: 0, posted: [], errors: [] }
  const m = await metaFor(clientId)
  if (!m) return { ...out, skipped: 'no Meta ad account' }
  const today = etToday(now)
  const fail = async (msg: string, account: { status: number | null; disableReason: number | null } | null) => {
    // Meta's message only (never the token). Shown on the page.
    await db.query(
      `INSERT INTO meta_account_health (client_id, date, account_status, disable_reason, error, checked_at) VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (client_id, date) DO UPDATE SET account_status = COALESCE(EXCLUDED.account_status, meta_account_health.account_status),
         disable_reason = COALESCE(EXCLUDED.disable_reason, meta_account_health.disable_reason), error = EXCLUDED.error, checked_at = NOW()`,
      [clientId, today, account?.status ?? null, account?.disableReason ?? null, msg.slice(0, 500)]
    )
    out.errors.push(msg.slice(0, 500))
    // Yesterday failed too: say so once a week in the team channel.
    const { rows: y } = await db.query<{ error: string | null }>(
      `SELECT error FROM meta_account_health WHERE client_id = $1 AND date = $2::date`,
      [clientId, addDays(today, -1)]
    )
    if (!y[0]?.error) return
    const { teamUrl } = await getSlackConfig(clientId)
    if (!teamUrl) return
    const { rows: c } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId])
    await postOnce(clientId, teamUrl, [readFailedKey(weekStart(today))], () => readFailedPost(c[0]?.name ?? 'Client', msg), out)
  }
  let account: { status: number | null; disableReason: number | null }
  try {
    account = await fetchAccount(graph, m.account, m.token)
  } catch (e) {
    await fail((e as Error).message, null)
    return out
  }
  out.accountStatus = account.status
  let ads: FlaggedAd[] = []
  let counts: { made: number; rejected: number } | null = null
  try {
    ads = await fetchFlaggedAds(graph, m.account, m.token, opts)
    counts = await countRecentAds(graph, m.account, m.token, now)
  } catch (e) {
    // A disabled account can still say so even when its ads can't be read.
    await fail((e as Error).message, account)
  }
  if (counts) {
    await store(clientId, today, ads, counts.made, counts.rejected, account)
    Object.assign(out, { flagged: ads.length, made30: counts.made, rejected30: counts.rejected })
  }
  const level: RateLevel | undefined = counts ? rateLevel(counts.made, counts.rejected) : undefined
  out.level = level

  const fresh = counts ? postable(ads, now) : []
  const accountDown = account.status !== null && account.status !== 1
  const rateBad = level === 'warning' || level === 'urgent'
  if (!fresh.length && !accountDown && !rateBad) return out

  const { rows } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId])
  const name = rows[0]?.name ?? 'Client'
  const { teamUrl } = await getSlackConfig(clientId)
  if (!teamUrl) return { ...out, skipped: 'no team channel' }

  if (accountDown) {
    const status = account.status as number
    await postOnce(clientId, teamUrl, [accountAlertKey(status, today)], () => accountPost(name, status, account.disableReason), out)
  }
  if (rateBad) {
    const lv = level as 'warning' | 'urgent'
    const c = counts as { made: number; rejected: number }
    await postOnce(clientId, teamUrl, [rateAlertKey(lv, weekStart(today))], () => ratePost(name, c.made, c.rejected, lv), out)
  }
  if (fresh.length) {
    await postOnce(clientId, teamUrl, fresh.map((a) => adAlertKey(a.id)), (claimed) => {
      const list = fresh.filter((a) => claimed.includes(adAlertKey(a.id)))
      return list.length ? rejectedAdsPost(name, list) : null
    }, out)
  }
  return out
}

/** Scheduler: every client with a connected Meta ad account (demo clients left out). */
export async function runMetaRejections(now: Date = new Date()): Promise<RejectionSummary[]> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT DISTINCT ci.client_id FROM client_integrations ci JOIN clients c ON c.id = ci.client_id
     WHERE ci.platform = 'facebook_ads' AND NOT COALESCE(c.is_demo, false)`
  )
  const out: RejectionSummary[] = []
  const opts = freshReadOpts()
  for (const r of rows) {
    try {
      const s = await checkClientRejections(r.client_id, now, metaGraph, opts)
      if (s.errors.length) console.error('[meta rejections]', r.client_id, s.errors.join(' | '))
      out.push(s)
    } catch (e) {
      console.error('[meta rejections] failed', r.client_id, (e as Error).message)
    }
  }
  return out
}

// ---------- the dashboard card (reads Kado's tables only) ----------

export interface AdHealth {
  checkedOn: string | null
  checkedAt: string | null
  error: string | null
  accountStatus: number | null
  accountLabel: string
  accountFix: string
  adsMade30d: number | null
  rejected30d: number | null
  rate: number | null
  level: RateLevel | null
  levels: { warn: number; urgent: number; minAds: number }
  ads: { meta_ad_id: string; ad_name: string | null; campaign_name: string | null; adset_name: string | null; status: string; reasons: string[]; first_seen: string; last_seen: string }[]
}

export async function adHealthFor(clientId: string): Promise<AdHealth> {
  const { rows: snaps } = await db.query<{ date: string; checked_at: Date; error: string | null; account_status: number | null; disable_reason: number | null; ads_made_30d: number | null; rejected_30d: number | null; rate: string | null }>(
    `SELECT date::text AS date, checked_at, error, account_status, disable_reason, ads_made_30d, rejected_30d, rate
     FROM meta_account_health WHERE client_id = $1 ORDER BY date DESC LIMIT 1`,
    [clientId]
  )
  // The last good numbers, if today's read failed.
  const { rows: good } = await db.query<{ account_status: number | null; disable_reason: number | null; ads_made_30d: number | null; rejected_30d: number | null; rate: string | null }>(
    `SELECT account_status, disable_reason, ads_made_30d, rejected_30d, rate FROM meta_account_health
     WHERE client_id = $1 AND error IS NULL AND date >= $2::date ORDER BY date DESC LIMIT 1`,
    [clientId, addDays(etToday(), -7)]
  )
  const { rows: ads } = await db.query<{ meta_ad_id: string; ad_name: string | null; campaign_name: string | null; adset_name: string | null; status: string; reasons: string | null; first_seen: Date; last_seen: Date }>(
    `SELECT meta_ad_id, ad_name, campaign_name, adset_name, status, reasons, first_seen, last_seen
     FROM meta_rejected_ads WHERE client_id = $1 AND resolved_at IS NULL ORDER BY last_seen DESC, first_seen DESC LIMIT 200`,
    [clientId]
  )
  const s = snaps[0]
  const g = good[0]
  const made = g?.ads_made_30d ?? null
  const rejected = g?.rejected_30d ?? null
  const acct = accountStatusText(g?.account_status ?? null, g?.disable_reason ?? null)
  return {
    checkedOn: s?.date ?? null,
    checkedAt: s?.checked_at ? new Date(s.checked_at).toISOString() : null,
    error: s?.error ?? null,
    accountStatus: g?.account_status ?? null,
    accountLabel: acct.label,
    accountFix: acct.fix,
    adsMade30d: made,
    rejected30d: rejected,
    rate: g?.rate !== null && g?.rate !== undefined ? Number(g.rate) : null,
    level: made !== null && rejected !== null ? rateLevel(made, rejected) : null,
    levels: { warn: RATE_WARN, urgent: RATE_URGENT, minAds: MIN_ADS_FOR_RATE },
    ads: ads.map((a) => ({
      meta_ad_id: a.meta_ad_id, ad_name: a.ad_name, campaign_name: a.campaign_name, adset_name: a.adset_name, status: a.status,
      reasons: a.reasons ? a.reasons.split('\n') : [],
      first_seen: new Date(a.first_seen).toISOString(), last_seen: new Date(a.last_seen).toISOString(),
    })),
  }
}
