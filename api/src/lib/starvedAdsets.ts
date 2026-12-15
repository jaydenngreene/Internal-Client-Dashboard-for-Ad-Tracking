import { db } from '../db'
import { RULE_DEFAULTS, type RuleSettings } from './rulebook/defaults'
import { factValue } from './rulebook/cards'
import { addDays, etToday, type EtDate } from './rulebook/metricsPort'
import type { SavedVerdict } from './rulebook/store'

// Starved ads, grouped per ad set (2026-12-14, Jayden). The brief and /daily
// show one line per ad set ("Set_A: 4 starved ads (live 5+ days, under 10% of
// the set's 7-day spend)"), with the client's own rule numbers, at most 5
// lines per client, then "+N more" linking to the client's ads page.
// Each ad set shows at most once a week, unless its starved count changes
// (table starved_adset_shown, migration 138). Dismissing a starved to-do still
// mutes it for 7 days on the agent's side (handled.ts HANDLED_DAYS).

export const STARVED_MAX_LINES = 5
export const STARVED_REPEAT_DAYS = 7

export interface StarvedAdset {
  adsetId: string
  adset: string
  campaign: string | null
  count: number
  minDaysLive: number | null
  adsetSpend7d: number | null
  ads: { adId: string; name: string; spend7d: number | null }[]
  line: string
}

type StarvedSettings = Pick<RuleSettings, 'starvedMinDays' | 'starvedSpendShare' | 'starvedCpaMultiple'>

const pct = (f: number) => `${Math.round(f * 1000) / 10}%`

export function starvedLine(g: Pick<StarvedAdset, 'adset' | 'count' | 'minDaysLive'>, s: StarvedSettings): string {
  const days = Math.max(g.minDaysLive ?? s.starvedMinDays, s.starvedMinDays)
  return `${g.adset}: ${g.count} starved ad${g.count === 1 ? '' : 's'} (live ${days}+ days, under ${pct(s.starvedSpendShare)} of the set's 7-day spend)`
}

/** Today's starved verdicts, one group per ad set, most starved ads first. */
export function groupStarved(verdicts: SavedVerdict[], s: StarvedSettings = RULE_DEFAULTS): StarvedAdset[] {
  const by = new Map<string, Omit<StarvedAdset, 'line'>>()
  for (const v of verdicts) {
    if (v.action !== 'starved' || v.level !== 'ad') continue
    const id = v.adsetId ?? `_${v.campaignId ?? 'none'}`
    const g = by.get(id) ?? { adsetId: id, adset: v.adsetName ?? id, campaign: v.campaignName, count: 0, minDaysLive: null, adsetSpend7d: null, ads: [] }
    g.count++
    const d = factValue(v, 'daysLive')
    if (d !== null) g.minDaysLive = g.minDaysLive === null ? d : Math.min(g.minDaysLive, d)
    g.adsetSpend7d = g.adsetSpend7d ?? factValue(v, 'adsetSpend7')
    g.ads.push({ adId: v.entityId, name: v.entityName ?? v.entityId, spend7d: factValue(v, 'spend7day') })
    by.set(id, g)
  }
  return [...by.values()]
    .map((g) => ({ ...g, line: starvedLine(g, s) }))
    .sort((a, b) => b.count - a.count || (b.adsetSpend7d ?? 0) - (a.adsetSpend7d ?? 0) || a.adset.localeCompare(b.adset))
}

export interface ShownRow {
  starvedCount: number
  shownOn: EtDate
}

/** Which ad sets show today: not shown in the last 7 ET days, or shown with a
 * different count, or already shown today (a second look the same day sees
 * the same lines). At most `max`; the rest count toward "+N more". */
export function pickStarved(groups: StarvedAdset[], shown: Map<string, ShownRow>, today: EtDate, max = STARVED_MAX_LINES) {
  const repeatFrom = addDays(today, -STARVED_REPEAT_DAYS)
  const eligible = groups.filter((g) => {
    const r = shown.get(g.adsetId)
    return !r || r.starvedCount !== g.count || r.shownOn === today || r.shownOn <= repeatFrom
  })
  const show = eligible.slice(0, max)
  return { show, more: eligible.length - show.length, muted: groups.length - eligible.length }
}

export function starvedMoreLine(more: number, url: string | null): string | null {
  if (more <= 0) return null
  return url ? `+${more} more: ${url}` : `+${more} more in Kado`
}

/** The client's ads page in the dashboard (same DASHBOARD_URL pattern as the brief's link). */
export function adsPageUrl(clientId: string): string | null {
  const base = (process.env.DASHBOARD_URL ?? '').trim().replace(/\/+$/, '')
  return base ? `${base}/clients/${clientId}/ad-breakdown` : null
}

export interface StarvedSection {
  adsets: StarvedAdset[]
  more: number
  moreLine: string | null
  moreUrl: string | null
  muted: number
}

/**
 * Picks today's starved lines and records them as shown, in one transaction
 * under a per-client advisory lock, so two brief runs at once can't both
 * decide an ad set is new. Dates are ET days.
 */
export async function starvedSection(clientId: string, verdicts: SavedVerdict[], deps: { today?: EtDate } = {}): Promise<StarvedSection> {
  const today = deps.today ?? etToday()
  const moreUrl = adsPageUrl(clientId)
  const { rows: ev } = await db.query<{ settings: Partial<RuleSettings> | null }>(
    `SELECT settings FROM rule_evaluations WHERE client_id = $1 AND status = 'ok' ORDER BY as_of DESC LIMIT 1`,
    [clientId]
  )
  const settings = { ...RULE_DEFAULTS, ...(ev[0]?.settings ?? {}) }
  const groups = groupStarved(verdicts, settings)
  if (!groups.length) return { adsets: [], more: 0, moreLine: null, moreUrl, muted: 0 }

  const client = await db.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('starved_adset_shown:' || $1))`, [clientId])
    const { rows } = await client.query<{ adset_id: string; starved_count: number; shown_on: string }>(
      `SELECT adset_id, starved_count, shown_on::text AS shown_on FROM starved_adset_shown WHERE client_id = $1 AND adset_id = ANY($2::text[])`,
      [clientId, groups.map((g) => g.adsetId)]
    )
    const shown = new Map(rows.map((r) => [r.adset_id, { starvedCount: Number(r.starved_count), shownOn: r.shown_on }]))
    const pick = pickStarved(groups, shown, today)
    if (pick.show.length) {
      await client.query(
        `INSERT INTO starved_adset_shown (client_id, adset_id, starved_count, shown_on)
         SELECT $1, a, c, $4::date FROM unnest($2::text[], $3::int[]) AS x(a, c)
         ON CONFLICT (client_id, adset_id) DO UPDATE SET starved_count = EXCLUDED.starved_count, shown_on = EXCLUDED.shown_on, updated_at = NOW()`,
        [clientId, pick.show.map((g) => g.adsetId), pick.show.map((g) => g.count), today]
      )
    }
    await client.query('COMMIT')
    return { adsets: pick.show, more: pick.more, moreLine: starvedMoreLine(pick.more, moreUrl), moreUrl, muted: pick.muted }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}
