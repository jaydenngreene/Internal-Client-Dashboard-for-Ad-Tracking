import { db } from '../db'
import { metaGraph } from './creativeTesting/metaBuilder'
import { convertToBaseCurrency, getClientCurrency } from './currency'
import { Actor, recordBudgetChange } from './budgetChanges'
import { metaFor, MetaConn, setDailyBudgetCents } from './sop/meta'
import { checkBudgetChange, cooldownStatus, etLabel, loadBudgetChanges } from './rulebook/cooldown'
import { getRuleSettings } from './rulebook/settings'
import { RULE_DEFAULTS, RuleSettings } from './rulebook/defaults'

// Budgets card (2026-12-21, Jayden): change a Meta campaign (CBO) or ad set
// budget from the dashboard by +10%, +20%, -10%, -20% or a custom amount, and
// see how long ago that budget last changed (in Kado or Ads Manager) so nobody
// moves it again a day later.
//
// Money here is in the AD ACCOUNT's currency (what Meta stores, in minor
// units), because that's what the buttons change. budget_changes and the
// change log are in the client's base currency, like the 15-minute snapshots,
// so the amounts are converted before they're recorded.
//
// Every change is one person's click with a confirm. Kado re-reads the live
// budget from Meta first and checks the rulebook (72 hours between changes,
// at most 20% at a time). Breaking a rule needs "Change anyway" (override),
// and the change-log line says which rule was broken.

export type Level = 'campaign' | 'adset'

export interface LastChange {
  at: string
  atLabel: string
  by: string
  via: 'slack' | 'dashboard' | 'ads_manager'
  /** Decimal days since the change. */
  daysAgo: number
  hoursAgo: number
}

export interface BudgetOwner {
  objectId: string
  level: Level
  name: string
  /** Daily budget in the ad account's currency, null when it has none (lifetime, or none of its own). */
  daily: number | null
  /** Lifetime budgets can't use these buttons; shown read-only. */
  lifetime: boolean
  lastChange: LastChange | null
  /** First time the 15-minute budget check saw it, when there's no change on record. */
  watchingSince: string | null
  watchingSinceLabel: string | null
  cooldown: { inCooldown: boolean; nextAt: string | null; label: string | null }
}

export interface BudgetCampaign {
  id: string
  name: string
  /** Campaign budget (CBO): the budget lives on the campaign, not its ad sets. */
  cbo: boolean
  /** The campaign's own budget when cbo. */
  owner: BudgetOwner | null
  adsetCount: number
  /** Each ad set's budget when not cbo. */
  adsets: BudgetOwner[]
}

export interface BudgetList {
  connected: boolean
  /** The ad account's currency: every amount on the card is in it. */
  currency: string
  baseCurrency: string
  rules: { cooldownHours: number; maxChangePct: number }
  campaigns: BudgetCampaign[]
}

export class BudgetError extends Error {
  constructor(message: string, readonly code: number, readonly extra: Record<string, unknown> = {}) {
    super(message)
  }
}

export const PCT_STEPS = [10, 20, -10, -20] as const
export type PctStep = (typeof PCT_STEPS)[number]
/** Meta's floor for a daily budget, in minor units ($1.00/day). */
export const MIN_DAILY_CENTS = 100

export type ChangeRequest = { objectId: string; level?: Level; override: boolean; expected?: number } & (
  | { mode: 'pct'; pct: PctStep }
  | { mode: 'amount'; daily: number }
)

/** Check the POST body. Returns the request, or the error to send back. */
export function parseChange(body: unknown): ChangeRequest | string {
  const b = (body ?? {}) as Record<string, unknown>
  if (typeof b.objectId !== 'string' || !/^\d{5,25}$/.test(b.objectId)) return 'Send the Meta id of the campaign or ad set (objectId).'
  if (b.level !== undefined && b.level !== 'campaign' && b.level !== 'adset') return 'level must be campaign or adset.'
  if (b.override !== undefined && typeof b.override !== 'boolean') return 'override must be true or false.'
  if (b.expected !== undefined && (typeof b.expected !== 'number' || !Number.isFinite(b.expected))) return 'expected must be a number.'
  const base = { objectId: b.objectId, level: b.level as Level | undefined, override: b.override === true, expected: b.expected as number | undefined }
  if (b.mode === 'pct') {
    if (!(PCT_STEPS as readonly unknown[]).includes(b.pct)) return 'pct must be 10, 20, -10 or -20.'
    return { ...base, mode: 'pct', pct: b.pct as PctStep }
  }
  if (b.mode === 'amount') {
    if (typeof b.daily !== 'number' || !Number.isFinite(b.daily)) return 'Send the new daily budget as a number (daily).'
    return { ...base, mode: 'amount', daily: b.daily }
  }
  return "mode must be 'pct' or 'amount'."
}

/**
 * The new budget in minor units, rounded to the cent. Refuses zero, negative,
 * under Meta's $1/day, and no change at all.
 */
export function newBudgetCents(currentCents: number, req: { mode: 'pct'; pct: number } | { mode: 'amount'; daily: number }): { ok: true; cents: number } | { ok: false; message: string } {
  const cents = req.mode === 'pct' ? Math.round(currentCents * (1 + req.pct / 100)) : Math.round(req.daily * 100)
  if (!(cents > 0)) return { ok: false, message: 'A daily budget has to be more than 0. To stop spending, turn it off instead.' }
  if (cents < MIN_DAILY_CENTS) return { ok: false, message: `Meta's lowest daily budget is 1.00 a day. ${(cents / 100).toFixed(2)} is too low. Nothing was changed.` }
  if (cents === currentCents) return { ok: false, message: 'That is the budget it has now. Nothing was changed.' }
  return { ok: true, cents }
}

const cents = (v: unknown): number | null => (Number(v) > 0 ? Math.round(Number(v)) : null)

// ---------- list ----------

const MAX_PAGES = 10

async function listActive(m: MetaConn, edge: 'campaigns' | 'adsets', fields: string): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = []
  let after: string | undefined
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = await metaGraph('GET', `${m.account}/${edge}`, m.token, { fields, effective_status: ['ACTIVE'], limit: 500, ...(after ? { after } : {}) })
    out.push(...((r.data ?? []) as Record<string, any>[]))
    after = r.paging?.next ? r.paging?.cursors?.after : undefined
    if (!after) break
  }
  return out
}

type ChangeRow = { object_id: string; created_at: Date | string; changed_by: string; via: LastChange['via'] }

/** The latest budget change on record per object (any age, Kado or Ads Manager). */
async function lastChanges(clientId: string, ids: string[]): Promise<Map<string, ChangeRow>> {
  const out = new Map<string, ChangeRow>()
  if (!ids.length) return out
  const { rows } = await db.query<ChangeRow>(
    `SELECT DISTINCT ON (object_id) object_id, created_at, changed_by, via FROM budget_changes
     WHERE client_id = $1 AND object_id = ANY($2::text[])
     ORDER BY object_id, created_at DESC`,
    [clientId, ids]
  )
  for (const r of rows) out.set(r.object_id, r)
  return out
}

async function firstSeen(clientId: string, ids: string[]): Promise<Map<string, Date>> {
  const out = new Map<string, Date>()
  if (!ids.length) return out
  const { rows } = await db.query<{ object_id: string; first_seen_at: Date | string }>(
    `SELECT object_id, first_seen_at FROM budget_snapshots WHERE client_id = $1 AND platform = 'facebook_ads' AND object_id = ANY($2::text[])`,
    [clientId, ids]
  )
  for (const r of rows) out.set(r.object_id, new Date(r.first_seen_at))
  return out
}

/** Pure: the "last changed" and cooldown part of one row. */
export function ownerTiming(
  change: ChangeRow | undefined,
  seen: Date | undefined,
  now: Date,
  s: Pick<RuleSettings, 'cooldownHours' | 'maxChangePct'> = RULE_DEFAULTS
): Pick<BudgetOwner, 'lastChange' | 'watchingSince' | 'watchingSinceLabel' | 'cooldown'> {
  if (!change) {
    return {
      lastChange: null,
      watchingSince: seen ? seen.toISOString() : null,
      watchingSinceLabel: seen ? etLabel(seen) : null,
      cooldown: { inCooldown: false, nextAt: null, label: null },
    }
  }
  const at = new Date(change.created_at)
  const ms = Math.max(0, now.getTime() - at.getTime())
  const cd = cooldownStatus([{ at: at.toISOString(), before: null, after: null }], now, s)
  return {
    lastChange: {
      at: at.toISOString(),
      atLabel: etLabel(at),
      by: change.changed_by,
      via: change.via,
      daysAgo: Math.round((ms / 86400000) * 10) / 10,
      hoursAgo: Math.round((ms / 3600000) * 10) / 10,
    },
    watchingSince: null,
    watchingSinceLabel: null,
    cooldown: { inCooldown: cd.inCooldown, nextAt: cd.nextAt?.toISOString() ?? null, label: cd.label },
  }
}

/** Every active campaign and its active ad sets, with where the budget lives and when it last changed. */
export async function listBudgets(clientId: string, now: Date = new Date()): Promise<BudgetList> {
  const settings = await getRuleSettings(clientId)
  const rules = { cooldownHours: settings.cooldownHours, maxChangePct: settings.maxChangePct }
  const baseCurrency = await getClientCurrency(clientId)
  const m = await metaFor(clientId)
  if (!m) return { connected: false, currency: baseCurrency, baseCurrency, rules, campaigns: [] }
  const currency = m.config.currency ?? baseCurrency
  const [camps, sets] = await Promise.all([
    listActive(m, 'campaigns', 'id,name,daily_budget,lifetime_budget'),
    listActive(m, 'adsets', 'id,name,campaign_id,daily_budget,lifetime_budget'),
  ])
  const setsByCampaign = new Map<string, Record<string, any>[]>()
  for (const a of sets) setsByCampaign.set(String(a.campaign_id), [...(setsByCampaign.get(String(a.campaign_id)) ?? []), a])

  const isCbo = (c: Record<string, any>) => cents(c.daily_budget) !== null || cents(c.lifetime_budget) !== null
  const ownerIds: string[] = []
  for (const c of camps) {
    if (isCbo(c)) ownerIds.push(String(c.id))
    else for (const a of setsByCampaign.get(String(c.id)) ?? []) ownerIds.push(String(a.id))
  }
  const [changes, seen] = await Promise.all([lastChanges(clientId, ownerIds), firstSeen(clientId, ownerIds)])

  const owner = (o: Record<string, any>, level: Level): BudgetOwner => {
    const d = cents(o.daily_budget)
    const id = String(o.id)
    return {
      objectId: id,
      level,
      name: String(o.name ?? id),
      daily: d === null ? null : d / 100,
      lifetime: cents(o.lifetime_budget) !== null,
      ...ownerTiming(changes.get(id), seen.get(id), now, settings),
    }
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)
  const campaigns: BudgetCampaign[] = camps
    .map((c) => {
      const cbo = isCbo(c)
      const children = setsByCampaign.get(String(c.id)) ?? []
      return {
        id: String(c.id),
        name: String(c.name ?? c.id),
        cbo,
        owner: cbo ? owner(c, 'campaign') : null,
        adsetCount: children.length,
        adsets: cbo ? [] : children.map((a) => owner(a, 'adset')).sort(byName),
      }
    })
    .sort(byName)
  return { connected: true, currency, baseCurrency, rules, campaigns }
}

// ---------- change ----------

export interface ChangeResult {
  objectId: string
  level: Level
  name: string
  currency: string
  /** Account currency per day. */
  before: number
  after: number
  changedBy: string
  at: string
  atLabel: string
  /** Rules broken with "Change anyway", as written in the change log. */
  notes: string[]
}

interface LiveOwner {
  level: Level
  name: string
  dailyCents: number
}

/** campaign or adset, from Meta, when the page didn't say. */
async function detectLevel(m: MetaConn, objectId: string): Promise<Level> {
  const r = await metaGraph('GET', objectId, m.token, { fields: 'id', metadata: 1 }).catch(() => null)
  const type = String(r?.metadata?.type ?? '')
  if (type === 'campaign' || type === 'adset') return type
  throw new BudgetError('That is not a campaign or ad set in Meta.', 404)
}

/** Read the budget from Meta right now (never the page's number), and check it can be changed here. */
async function readLive(m: MetaConn, objectId: string, level: Level): Promise<LiveOwner> {
  const fields = level === 'adset' ? 'id,name,account_id,daily_budget,lifetime_budget,campaign{id,name,daily_budget,lifetime_budget}' : 'id,name,account_id,daily_budget,lifetime_budget'
  const o = await metaGraph('GET', objectId, m.token, { fields }).catch(() => null)
  if (!o || String(o.account_id ?? '') !== m.account.replace(/^act_/, '')) throw new BudgetError(`That ${level === 'adset' ? 'ad set' : 'campaign'} isn't in this client's ad account.`, 404)
  const name = String(o.name ?? objectId)
  if (level === 'adset') {
    const c = o.campaign ?? {}
    if (cents(c.daily_budget) !== null || cents(c.lifetime_budget) !== null) {
      throw new BudgetError(`${name} runs in a CBO campaign (${String(c.name ?? c.id ?? 'its campaign')}): the budget is on the campaign. Change the campaign's budget instead.`, 409, { reason: 'cbo' })
    }
  } else if (cents(o.daily_budget) === null && cents(o.lifetime_budget) === null) {
    throw new BudgetError(`${name} doesn't use a campaign budget (CBO): each ad set has its own. Change the ad set budgets instead.`, 409, { reason: 'not_cbo' })
  }
  if (cents(o.lifetime_budget) !== null) throw new BudgetError(`${name} has a lifetime budget. Change it in Ads Manager.`, 409, { reason: 'lifetime' })
  const d = cents(o.daily_budget)
  if (d === null) throw new BudgetError(`${name} has no daily budget of its own.`, 409, { reason: 'no_budget' })
  return { level, name, dailyCents: d }
}

// One change at a time per budget, so a double click changes it once.
const busy = new Set<string>()

export async function changeBudget(clientId: string, req: ChangeRequest, by: Actor, now: Date = new Date()): Promise<ChangeResult> {
  const m = await metaFor(clientId)
  if (!m) throw new BudgetError('Meta is not connected for this client.', 400)
  const key = `${clientId}:${req.objectId}`
  if (busy.has(key)) throw new BudgetError('This budget is being changed right now. Refresh in a moment.', 409, { reason: 'busy' })
  busy.add(key)
  try {
    const level = req.level ?? (await detectLevel(m, req.objectId))
    const live = await readLive(m, req.objectId, level)
    const before = live.dailyCents
    if (req.expected !== undefined && Math.abs(req.expected * 100 - before) >= 1) {
      throw new BudgetError(`The budget changed since this page loaded: it's ${(before / 100).toFixed(2)}/day now. Nothing was changed. Check the new number and try again.`, 409, {
        reason: 'stale',
        currentDaily: before / 100,
      })
    }
    const next = newBudgetCents(before, req)
    if (!next.ok) throw new BudgetError(next.message, 400)
    const after = next.cents

    // The rulebook: cooldown (Kado and Ads Manager changes) and the step size.
    const [changes, s] = await Promise.all([loadBudgetChanges(clientId, [req.objectId]), getRuleSettings(clientId)])
    const list = changes.get(req.objectId) ?? []
    const cd = cooldownStatus(list, now, s)
    const timing = checkBudgetChange({ before: before / 100, after: after / 100, changes: list, now }, s)
    const size = checkBudgetChange({ before: before / 100, after: after / 100, changes: [], now }, s)
    const reasons: ('cooldown' | 'too_big')[] = []
    const messages: string[] = []
    const notes: string[] = []
    if (cd.inCooldown && !timing.ok) {
      reasons.push('cooldown')
      messages.push(timing.message.replace(/ Nothing was changed\.$/, ''))
      notes.push('Changed inside the cooldown')
    }
    if (!size.ok) {
      reasons.push('too_big')
      messages.push(size.message.replace(/ Nothing was changed\.$/, ''))
      notes.push(`Bigger than the ${Math.round(s.maxChangePct * 100)}% step`)
    }
    if (reasons.length && !req.override) {
      throw new BudgetError(`${messages.join(' ')} Nothing was changed.`, 409, {
        reason: reasons[0],
        reasons,
        label: cd.label,
        nextAt: cd.nextAt?.toISOString() ?? null,
        before: before / 100,
        after: after / 100,
      })
    }

    await setDailyBudgetCents(m, req.objectId, after)

    const baseCurrency = await getClientCurrency(clientId)
    const currency = m.config.currency ?? baseCurrency
    const toBase = async (c: number) => (currency === baseCurrency ? c / 100 : Math.round((await convertToBaseCurrency(c / 100, currency, baseCurrency)) * 100) / 100)
    // The change already happened in Meta: a failed conversion must not hide it.
    const [beforeBase, afterBase] = await Promise.all([toBase(before), toBase(after)]).catch(() => [before / 100, after / 100])
    await recordBudgetChange({
      clientId,
      platform: 'facebook_ads',
      objectId: req.objectId,
      objectName: live.name,
      level,
      beforeDaily: beforeBase,
      afterDaily: afterBase,
      by,
      note: notes.length ? notes.join('. ') : null,
    })
    return {
      objectId: req.objectId,
      level,
      name: live.name,
      currency,
      before: before / 100,
      after: after / 100,
      changedBy: by.label,
      at: now.toISOString(),
      atLabel: etLabel(now),
      notes,
    }
  } finally {
    busy.delete(key)
  }
}
