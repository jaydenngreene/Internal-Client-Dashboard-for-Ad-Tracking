/* Rulebook backtest (one rulebook, step 8, 2026-12-14). READ ONLY.
 *
 * For each client and each of the last N ET days, judge the morning the way
 * rulebook_evaluate would have (new rules) and the way the old rules would
 * have (scripts/backtest/legacy, copied from 692d67a), then look at what
 * happened in the 7 days after each verdict.
 *
 * Run from api/:  node -r tsx/cjs scripts/rulebookBacktest.ts <outDir> [days]
 * Needs DATABASE_URL (read from the main checkout's .env when not set). The
 * connection goes through the Supabase session pooler with
 * default_transaction_read_only = on, and only SELECTs are sent.
 *
 * Known limits (also written to summary.md): no history of Meta learning,
 * live status, campaign vs ad set budgets or attribution windows, so live =
 * spent the day before, nothing is in learning, budgets are judged per ad
 * set, and Meta's window is taken as 7dc+1dv. Kado tracked purchases are the
 * stand-in last-paid-click SQL (lib/rulebook/fallback.ts) unless lib/metrics
 * is present. Targets use today's manual targets and margins. The old rules
 * run against the same target, so the comparison isolates the rules; the old
 * revenue-floor hold and the old data gate are left out.
 */
import * as fs from 'fs'
import * as path from 'path'

const OUT = process.argv[2] ?? path.join(process.cwd(), 'backtest-out')
const DAYS = Number(process.argv[3] ?? 60)

function loadDatabaseUrl(): void {
  if (!process.env.DATABASE_URL) {
    const env = fs.readFileSync(process.env.KADO_ENV_FILE ?? 'C:/Users/socia/Projects/internal-ad-tracking/.env', 'utf8')
    const m = /^DATABASE_URL=(.*)$/m.exec(env)
    if (!m) throw new Error('DATABASE_URL not found')
    process.env.DATABASE_URL = m[1].trim().replace(/^['"]|['"]$/g, '')
  }
  // Direct host -> session pooler (IPv4), user postgres.<ref>.
  const u = new URL(process.env.DATABASE_URL)
  const ref = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(u.hostname)?.[1]
  if (ref) {
    u.hostname = 'aws-1-us-west-2.pooler.supabase.com'
    u.port = '5432'
    u.username = `postgres.${ref}`
  }
  process.env.DATABASE_URL = u.toString()
  process.env.DB_POOL_MAX = '3'
}

type Row = import('../src/lib/rulebook/fallback').DailyAdRow

async function main() {
  loadDatabaseUrl()
  const { db } = (require('../src/db') as typeof import('../src/db'))
  db.on('connect', (client) => {
    client.query('SET default_transaction_read_only = on').catch((e) => console.error('read-only SET failed', e.message))
  })
  const ro = await db.query<{ default_transaction_read_only: string }>('SHOW default_transaction_read_only')
  if (ro.rows[0]?.default_transaction_read_only !== 'on') throw new Error('connection is not read only, stopping')

  const { evaluateDay } = (require('../src/lib/rulebook/evaluate') as typeof import('../src/lib/rulebook/evaluate'))
  const { getDailyAdRows: fallbackRows } = (require('../src/lib/rulebook/fallback') as typeof import('../src/lib/rulebook/fallback'))
  const { RULE_DEFAULTS, isTestCampaign } = (require('../src/lib/rulebook/defaults') as typeof import('../src/lib/rulebook/defaults'))
  const { mergeSettings, parseOverrides } = (require('../src/lib/rulebook/settings') as typeof import('../src/lib/rulebook/settings'))
  const { chooseSource, numbersFor } = (require('../src/lib/rulebook/source') as typeof import('../src/lib/rulebook/source'))
  const { resolveRulebookTarget } = (require('../src/lib/rulebook/target') as typeof import('../src/lib/rulebook/target'))
  const { addDays, etToday } = (require('../src/lib/rulebook/metricsPort') as typeof import('../src/lib/rulebook/metricsPort'))
  const legacy = (require('./backtest/legacy/rules') as typeof import('./backtest/legacy/rules'))

  let dataLabel = 'Kado tracked = last-paid-click SQL fallback (lib/rulebook/fallback.ts): lib/metrics getDailyAdRows not in this checkout'
  let getRows: (c: string, f: string, t: string) => Promise<Row[]> = fallbackRows
  try {
    const metricsPath = '../src/lib/metrics/adStats'
    const m = require(metricsPath) as { getDailyAdRows?: typeof fallbackRows }
    if (m.getDailyAdRows) {
      getRows = m.getDailyAdRows
      dataLabel = "Kado tracked = lib/metrics getDailyAdRows (Agent 3's decision_attributions)"
    }
  } catch {
    /* fallback */
  }

  fs.mkdirSync(OUT, { recursive: true })
  const today = etToday()
  const lastDay = addDays(today, -1)
  const firstDay = addDays(today, -DAYS)
  const loadFrom = addDays(firstDay, -45)

  const { rows: clients } = await db.query<{ id: string; name: string; niche: string | null; target_roas: string | null; target_cpa: string | null; cogs_percent: string | null; payment_fee_percent: string | null; fulfillment_cost_flat: string | null; overrides: unknown }>(
    `SELECT c.id, c.name, c.niche, c.target_roas, c.target_cpa, c.cogs_percent, c.payment_fee_percent, c.fulfillment_cost_flat, s.overrides
     FROM clients c LEFT JOIN client_rule_settings s ON s.client_id = c.id
     WHERE EXISTS (SELECT 1 FROM ad_costs a WHERE a.client_id = c.id AND a.platform = 'facebook_ads' AND a.date >= $1 AND a.spend > 0)
     ORDER BY c.name`,
    [firstDay]
  ).catch(async () =>
    // client_rule_settings may not exist in production yet (migration 135 unmerged).
    db.query(
      `SELECT c.id, c.name, c.niche, c.target_roas, c.target_cpa, c.cogs_percent, c.payment_fee_percent, c.fulfillment_cost_flat, NULL AS overrides
       FROM clients c WHERE EXISTS (SELECT 1 FROM ad_costs a WHERE a.client_id = c.id AND a.platform = 'facebook_ads' AND a.date >= $1 AND a.spend > 0)
       ORDER BY c.name`,
      [firstDay]
    )
  )

  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))
  type Tally = Record<string, number>
  const summary: Record<string, unknown>[] = []
  const totals = { newCounts: {} as Tally, oldCounts: {} as Tally, newUnique: {} as Tally, oldUnique: {} as Tally, next: {} as Record<string, { n: number; good: number }>, oldNext: {} as Record<string, { n: number; good: number }> }
  const variants = { raisesB1: 0, raisesB0: 0, holdsBlockingRaise: 0, sourceDaysMeta0: 0, sourceDaysMeta3: 0, sourceFlips0: 0, sourceFlips3: 0, clientDays: 0 }
  const bump = (t: Tally, k: string, n = 1) => (t[k] = (t[k] ?? 0) + n)

  for (const c of clients) {
    const settings = mergeSettings(parseOverrides(c.overrides ?? {}))
    const ecommerce = c.niche === 'ecommerce'
    let rows: Row[]
    try {
      rows = (await getRows(c.id, loadFrom, lastDay)).filter((r) => r.platform === 'facebook_ads')
    } catch (e) {
      summary.push({ client: c.name, error: (e as Error).message.slice(0, 200) })
      continue
    }
    const { rows: changes } = await db.query<{ object_id: string; before_daily: string | null; after_daily: string | null; created_at: Date }>(
      `SELECT object_id, before_daily, after_daily, created_at FROM budget_changes WHERE client_id = $1 AND created_at >= $2::date`,
      [c.id, loadFrom]
    )
    const nonTest = rows.filter((r) => !isTestCampaign(r.campaignName))
    const sumWin = (from: string, to: string) => {
      const t = { spend: 0, kadoPurchases: 0, kadoRevenue: 0, metaPurchases: 0, metaRevenue: 0 }
      for (const r of nonTest) if (r.date >= from && r.date <= to) {
        t.spend += r.spend; t.kadoPurchases += r.kadoPurchases; t.kadoRevenue += r.kadoRevenue; t.metaPurchases += r.metaPurchases; t.metaRevenue += r.metaRevenue
      }
      return t
    }
    // What happened next: an entity's numbers over D..D+6 on a source.
    const nextOf = (level: string, id: string, from: string, source: 'kado' | 'meta') => {
      const t = { spend: 0, kadoPurchases: 0, kadoRevenue: 0, metaPurchases: 0, metaRevenue: 0, impressions: 0, linkClicks: 0 }
      const to = addDays(from, 6)
      for (const r of nonTest) {
        if (r.date < from || r.date > to) continue
        const key = level === 'ad' ? r.adId : level === 'adset' ? r.adsetId : r.campaignId
        if (key !== id) continue
        t.spend += r.spend; t.kadoPurchases += r.kadoPurchases; t.kadoRevenue += r.kadoRevenue; t.metaPurchases += r.metaPurchases; t.metaRevenue += r.metaRevenue
        t.impressions += r.impressions; t.linkClicks += r.linkClicks
      }
      return { ...numbersFor(t, source), impressions: t.impressions, linkClicks: t.linkClicks }
    }

    const perClient: Record<string, unknown>[] = []
    let prevSource0: string | null = null
    let prevSource3: string | null = null
    const uniqNew = new Map<string, Set<string>>()
    const uniqOld = new Map<string, Set<string>>()
    const addU = (m: Map<string, Set<string>>, k: string, id: string) => (m.get(k) ?? m.set(k, new Set()).get(k)!).add(id)

    for (let D = firstDay; D <= lastDay; D = addDays(D, 1)) {
      const dayRows = rows.filter((r) => r.date < D)
      const settledEnd = addDays(D, -settings.settledLagDays)
      const check = sumWin(addDays(settledEnd, -(settings.trackingCheckDays - 1)), settledEnd)
      const counts = { kadoPurchases: check.kadoPurchases, metaPurchases: check.metaPurchases, metaWindowKnown: true }
      const s0 = chooseSource(counts, { ...settings, trackingCheckMinMetaPurchases: 0 })
      const s3 = chooseSource(counts, { ...settings, trackingCheckMinMetaPurchases: 3 })
      variants.clientDays++
      if (s0.source === 'meta') variants.sourceDaysMeta0++
      if (s3.source === 'meta') variants.sourceDaysMeta3++
      if (prevSource0 !== null && prevSource0 !== s0.source) variants.sourceFlips0++
      if (prevSource3 !== null && prevSource3 !== s3.source) variants.sourceFlips3++
      prevSource0 = s0.source
      prevSource3 = s3.source
      const source = s0.source
      const t30 = sumWin(addDays(settledEnd, -29), settledEnd)
      const n30 = numbersFor(t30, source)
      const target = resolveRulebookTarget({
        manualRoas: num(c.target_roas),
        manualCpa: num(c.target_cpa),
        margins: { cogsPercent: num(c.cogs_percent) ?? 0, feePercent: num(c.payment_fee_percent) ?? 0, fulfillmentFlat: num(c.fulfillment_cost_flat) ?? 0 },
        real30: { spend: n30.spend, purchases: n30.purchases, revenue: n30.revenue },
        decisionSource: source,
        window: { from: addDays(settledEnd, -29), to: settledEnd },
        settings,
      })
      const now = new Date(`${D}T04:45:00-05:00`)
      const budgetChanges = new Map<string, { at: string; before: number | null; after: number | null }[]>()
      for (const ch of changes) {
        if (new Date(ch.created_at) >= now) continue
        const l = budgetChanges.get(ch.object_id) ?? []
        l.push({ at: new Date(ch.created_at).toISOString(), before: num(ch.before_daily), after: num(ch.after_daily) })
        budgetChanges.set(ch.object_id, l)
      }
      const input = { today: D, now, settings, fullSettings: settings, rows: dayRows, meta: { liveAds: null, liveAdsets: null, learning: new Map(), campaignBudgets: new Map() }, budgetChanges, target, source, ecommerce }
      const run1 = evaluateDay(input)
      const run0 = evaluateDay({ ...input, fullSettings: { ...settings, holdBlocksRaises: 0 } })
      variants.raisesB1 += run1.verdicts.filter((v) => v.action === 'raise').length
      variants.raisesB0 += run0.verdicts.filter((v) => v.action === 'raise').length
      variants.holdsBlockingRaise += run1.verdicts.filter((v) => v.action === 'hold' && v.blocked === 'raise').length

      const hasNext = addDays(D, 6) <= lastDay
      const judgeNext = (kind: string, level: string, id: string, into: Record<string, { n: number; good: number }>) => {
        if (!hasNext) return
        const n = nextOf(level, id, D, source)
        let good: boolean | null = null
        const tRoas = target.roas
        if (tRoas === null) return
        if (kind === 'flagged' || kind === 'cut') good = (n.roas ?? 0) < tRoas // it kept losing: the call was right
        else if (kind === 'raised' || kind === 'winners') good = n.roas !== null && n.roas >= tRoas
        else if (kind === 'holds') good = n.roas !== null && n.roas >= target.holdRoas
        else if (kind === 'starved') good = n.spend < (target.cpa ?? Infinity) // still starved
        else if (kind === 'fatigue') good = (n.roas ?? 0) < tRoas
        if (good === null) return
        const x = (into[kind] ??= { n: 0, good: 0 })
        x.n++
        if (good) x.good++
      }

      // New rules.
      const kindOf = (a: string, level: string): string | null =>
        a === 'turn_off' ? 'flagged' : a === 'cut' || a === 'rollback' || a === 'pause' ? 'cut' : a === 'raise' || a === 'shift' ? 'raised' : a === 'winner' && level === 'ad' ? 'winners' : a === 'fatigued' || a === 'refresh' ? 'fatigue' : a === 'starved' ? 'starved' : a === 'hold' ? 'holds' : null
      const dayNew: Tally = {}
      for (const v of run1.verdicts) {
        const k = kindOf(v.action, v.level)
        if (!k) continue
        bump(dayNew, k)
        bump(totals.newCounts, k)
        addU(uniqNew, k, v.entityId)
        judgeNext(k, v.level, v.entityId, totals.next)
      }

      // Old rules, same target.
      const oldTarget = { targetRoas: target.roas, targetCpa: target.cpa, breakEvenRoas: target.breakEvenRoas, source: 'manual', baselineMonthlyRevenue: null, revenuePace30d: null }
      const gate = (target.cpa ?? 0) * 3
      const dayOld: Tally = {}
      const perf = (e: { windows: { fresh14: { spend: number; kadoPurchases: number; kadoRevenue: number }; fresh7: { spend: number; kadoPurchases: number; kadoRevenue: number }; fresh3: { spend: number; kadoPurchases: number; kadoRevenue: number } } }, w: 'fresh14' | 'fresh7' | 'fresh3') => {
        const x = e.windows[w]
        return { spend: x.spend, tracedRevenue: x.kadoRevenue, tracedSales: x.kadoPurchases, blendedRevenue: null, blendedSales: null }
      }
      for (const ad of run1.entities.ads) {
        if (!ad.live) continue
        const l = perf(ad, 'fresh14'), r = perf(ad, 'fresh7')
        if (legacy.shouldPause(l, r, oldTarget, gate)) { bump(dayOld, 'flagged'); bump(totals.oldCounts, 'flagged'); addU(uniqOld, 'flagged', ad.id); judgeNext('flagged', 'ad', ad.id, totals.oldNext) }
        if (legacy.isWinningAd(l, r, oldTarget)) { bump(dayOld, 'winners'); bump(totals.oldCounts, 'winners'); addU(uniqOld, 'winners', ad.id); judgeNext('winners', 'ad', ad.id, totals.oldNext) }
        if (oldTarget.targetRoas !== null && legacy.isKeeper(legacy.roasOf(r), oldTarget) && (legacy.roasOf(l) ?? 0) < oldTarget.targetRoas * 0.8) {
          bump(dayOld, 'holds'); bump(totals.oldCounts, 'holds'); addU(uniqOld, 'holds', ad.id); judgeNext('holds', 'ad', ad.id, totals.oldNext)
        }
      }
      // Old starved: under $5 in 7 days while a sibling took $20+.
      const bySet = new Map<string, typeof run1.entities.ads>()
      for (const ad of run1.entities.ads) if (ad.live && ad.adsetId) bySet.set(ad.adsetId, [...(bySet.get(ad.adsetId) ?? []), ad])
      for (const ads of bySet.values()) {
        if (ads.length < 2) continue
        const top = Math.max(...ads.map((a) => a.windows.fresh7.spend))
        if (top < 20) continue
        for (const a of ads) {
          if (a.windows.fresh7.spend >= 5 || a.windows.fresh7.spend === top) continue
          if (a.firstSpendDate && a.firstSpendDate > addDays(D, -3)) continue
          bump(dayOld, 'starved'); bump(totals.oldCounts, 'starved'); addU(uniqOld, 'starved', a.id); judgeNext('starved', 'ad', a.id, totals.oldNext)
        }
      }
      for (const s of run1.entities.adsets) {
        if (!s.live) continue
        const v = legacy.budgetVerdict(perf(s, 'fresh14'), perf(s, 'fresh7'), oldTarget, gate, perf(s, 'fresh3'))
        if (!v) continue
        const k = v.action === 'increase' ? 'raised' : 'cut'
        bump(dayOld, k); bump(totals.oldCounts, k); addU(uniqOld, k, s.id); judgeNext(k, 'adset', s.id, totals.oldNext)
      }

      perClient.push({
        date: D,
        source: s0.source,
        sourceIfMin3: s3.source,
        trackingRatio: s0.ratio === null ? '' : s0.ratio.toFixed(3),
        targetRoas: target.roas?.toFixed(2) ?? '',
        targetCpa: target.cpa?.toFixed(2) ?? '',
        targetSource: target.source,
        holdRoas: target.holdRoas.toFixed(2),
        ...Object.fromEntries(['flagged', 'cut', 'raised', 'winners', 'fatigue', 'starved', 'holds'].flatMap((k) => [[`new_${k}`, dayNew[k] ?? 0], [`old_${k}`, dayOld[k] ?? 0]])),
        raisesIfHoldAllowsRaises: run0.verdicts.filter((v) => v.action === 'raise').length,
      })
    }
    for (const [k, s] of uniqNew) bump(totals.newUnique, k, s.size)
    for (const [k, s] of uniqOld) bump(totals.oldUnique, k, s.size)

    const safe = c.name.replace(/[^A-Za-z0-9]+/g, '_')
    const cols = Object.keys(perClient[0] ?? { date: '' })
    fs.writeFileSync(path.join(OUT, `${safe}.csv`), [cols.join(','), ...perClient.map((r) => cols.map((k) => String(r[k] ?? '')).join(','))].join('\n'))
    summary.push({ client: c.name, days: perClient.length, metaDays: perClient.filter((r) => r.source === 'meta').length })
    console.log(`[backtest] ${c.name}: ${perClient.length} days`)
  }

  const kinds = ['flagged', 'cut', 'raised', 'winners', 'fatigue', 'starved', 'holds']
  const pct = (x?: { n: number; good: number }) => (x && x.n ? `${Math.round((x.good / x.n) * 100)}% of ${x.n}` : 'n/a')
  const outJson = { dataLabel, firstDay, lastDay, clients: summary, totals, variants, kinds, pct: Object.fromEntries(kinds.map((k) => [k, { new: pct(totals.next[k]), old: pct(totals.oldNext[k]) }])) }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(outJson, null, 2))
  console.log(JSON.stringify(outJson, null, 2))
  await db.end()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
