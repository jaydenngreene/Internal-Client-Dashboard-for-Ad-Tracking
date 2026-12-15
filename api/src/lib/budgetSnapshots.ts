import { db } from '../db'
import { metaGraph } from './creativeTesting/metaBuilder'
import { convertToBaseCurrency, getClientCurrency } from './currency'
import { recordBudgetChange } from './budgetChanges'
import { metaFor } from './sop/meta'

// Ads Manager budget changes (SOP 2026-12-14). Every 15 minutes Kado reads the
// daily budget of every active Meta campaign and ad set (GET only) and
// compares it with the last snapshot. A budget that moved with no Kado change
// on record since the last look was changed in Ads Manager: it's logged in
// budget_changes with via = 'ads_manager' (so the 72-hour cooldown counts it),
// posted to the change log, and a cut gets its 3-day follow-up, all through
// recordBudgetChange. The first look at an object only records it.

export interface LiveBudget {
  objectId: string
  level: 'campaign' | 'adset'
  name: string | null
  campaignId: string | null
  /** Base currency per day, null when it has no daily budget of its own. */
  daily: number | null
}

export interface PrevBudget {
  daily: number | null
  seenAt: Date
}

export interface AdsManagerChange {
  objectId: string
  level: 'campaign' | 'adset'
  name: string | null
  before: number
  after: number
}

/**
 * Pure: budgets that moved since the last snapshot with no Kado change behind
 * them. `kadoSince` holds the objects with any budget_changes row since their
 * last snapshot (Kado's buttons, or a change handled.ts already logged).
 */
export function diffBudgets(prev: Map<string, PrevBudget>, live: LiveBudget[], kadoSince: Set<string>): AdsManagerChange[] {
  const out: AdsManagerChange[] = []
  for (const l of live) {
    const p = prev.get(l.objectId)
    if (!p || p.daily === null || l.daily === null) continue
    if (Math.abs(l.daily - p.daily) < 0.01) continue
    if (kadoSince.has(l.objectId)) continue
    out.push({ objectId: l.objectId, level: l.level, name: l.name, before: p.daily, after: l.daily })
  }
  return out
}

const centsToDaily = (v: unknown): number | null => (Number(v) > 0 ? Number(v) / 100 : null)

async function liveBudgets(clientId: string): Promise<LiveBudget[] | null> {
  const m = await metaFor(clientId)
  if (!m) return null
  const [camps, sets] = await Promise.all([
    metaGraph('GET', `${m.account}/campaigns`, m.token, { fields: 'id,name,daily_budget', effective_status: ['ACTIVE'], limit: 500 }),
    metaGraph('GET', `${m.account}/adsets`, m.token, { fields: 'id,name,campaign_id,daily_budget', effective_status: ['ACTIVE'], limit: 500 }),
  ])
  const base = await getClientCurrency(clientId)
  const account = m.config.currency ?? base
  const conv = async (v: number | null) => (v === null ? null : account === base ? v : Math.round((await convertToBaseCurrency(v, account, base)) * 100) / 100)
  const out: LiveBudget[] = []
  for (const c of (camps.data ?? []) as { id: string; name?: string; daily_budget?: string }[]) {
    out.push({ objectId: c.id, level: 'campaign', name: c.name ?? null, campaignId: c.id, daily: await conv(centsToDaily(c.daily_budget)) })
  }
  for (const a of (sets.data ?? []) as { id: string; name?: string; campaign_id?: string; daily_budget?: string }[]) {
    out.push({ objectId: a.id, level: 'adset', name: a.name ?? null, campaignId: a.campaign_id ?? null, daily: await conv(centsToDaily(a.daily_budget)) })
  }
  return out
}

/** One client: compare, log Ads Manager changes, save the new snapshot. Returns changes found. */
export async function snapshotClient(clientId: string, fetchLive: (id: string) => Promise<LiveBudget[] | null> = liveBudgets): Promise<number> {
  const live = await fetchLive(clientId)
  if (!live) return 0
  const { rows: prevRows } = await db.query<{ object_id: string; daily_budget: string | null; seen_at: Date }>(
    `SELECT object_id, daily_budget, seen_at FROM budget_snapshots WHERE client_id = $1 AND platform = 'facebook_ads'`,
    [clientId]
  )
  const prev = new Map(prevRows.map((r) => [r.object_id, { daily: r.daily_budget === null ? null : Number(r.daily_budget), seenAt: new Date(r.seen_at) }]))
  const oldest = prevRows.reduce<Date | null>((min, r) => (min === null || new Date(r.seen_at) < min ? new Date(r.seen_at) : min), null)
  const kadoSince = new Set<string>()
  if (oldest) {
    const { rows } = await db.query<{ object_id: string; created_at: Date }>(
      `SELECT object_id, created_at FROM budget_changes WHERE client_id = $1 AND created_at >= $2`,
      [clientId, new Date(oldest.getTime() - 60000)]
    )
    for (const r of rows) {
      const p = prev.get(r.object_id)
      if (p && new Date(r.created_at).getTime() >= p.seenAt.getTime() - 60000) kadoSince.add(r.object_id)
    }
  }
  const changes = diffBudgets(prev, live, kadoSince)
  for (const c of changes) {
    await recordBudgetChange({
      clientId,
      platform: 'facebook_ads',
      objectId: c.objectId,
      objectName: c.name,
      level: c.level,
      beforeDaily: c.before,
      afterDaily: c.after,
      by: { label: 'Someone', via: 'ads_manager' },
    })
  }
  for (const l of live) {
    await db.query(
      `INSERT INTO budget_snapshots (client_id, platform, object_id, level, name, campaign_id, daily_budget, seen_at)
       VALUES ($1, 'facebook_ads', $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (platform, object_id) DO UPDATE SET client_id = EXCLUDED.client_id, level = EXCLUDED.level, name = EXCLUDED.name,
         campaign_id = EXCLUDED.campaign_id, daily_budget = EXCLUDED.daily_budget, seen_at = NOW()`,
      [clientId, l.objectId, l.level, l.name, l.campaignId, l.daily]
    )
  }
  return changes.length
}

/** Every client with Meta connected. */
export async function runBudgetSnapshots(): Promise<number> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT DISTINCT ci.client_id FROM client_integrations ci JOIN clients c ON c.id = ci.client_id
     WHERE ci.platform = 'facebook_ads' AND NOT COALESCE(c.is_demo, false)`
  )
  let found = 0
  for (const r of rows) {
    try {
      found += await snapshotClient(r.client_id)
    } catch (err) {
      console.warn(`[budget-snapshots] ${r.client_id} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return found
}
