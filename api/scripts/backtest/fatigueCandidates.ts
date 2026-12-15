/* Fatigue candidates backtest (2026-12-14). READ ONLY: session pooler,
 * default_transaction_read_only = on, SELECT only. No Meta, no Slack.
 *
 * Same eligible ad-days as scripts/backtest/fatigue.ts: ET morning D, the ad
 * spent on D-1, not in a TEST_ campaign, inside the client's frequency CSV
 * coverage. Latest window L = D-7..D-1. Kado purchases from the fallback SQL.
 *
 *   (a) frequency7d(D-1) >= 2.0, link CTR(L) down 20%+ vs D-14..D-8,
 *       2,000+ impressions in L only
 *   (b) L vs the ad's first 14 days live
 *   (c) L vs the previous 30 days, D-37..D-8
 *   (d) L vs the ad's best 14-day stretch in the last 60 days (ending D-8 or
 *       earlier), counted only if that stretch was at or above the client's
 *       target ROAS (real 30-day, as of the stretch's end) with 3+ purchases
 *   (b)-(d) flag when link CTR is down 25%+ AND CPA is up 25%+, 2,000+
 *   impressions in both windows, purchases in the reference window. 0
 *   purchases in L counts as CPA up when L's spend >= the reference CPA.
 *
 * Run from api/: node -r tsx/cjs scripts/backtest/fatigueCandidates.ts <dataDir> <outDir>
 */
import * as fs from 'fs'
import * as path from 'path'

const DATA = process.argv[2]
const OUT = process.argv[3]
const WINDOW = { from: '2026-10-15', to: '2026-12-13' }
const FILES: Record<string, { file: string; like: string }> = {
  BlackB4U: { file: 'blackb4u.csv', like: 'blackb4u%' },
  'DW Appeal': { file: 'dw-appeal.csv', like: 'dw appeal%' },
  'IKO Sportswear': { file: 'iko-sportswear.csv', like: 'iko%' },
  'Nothing But Buckets': { file: 'nothing-but-buckets.csv', like: 'nothing but buckets%' },
  oko: { file: 'oko.csv', like: '%oko%' },
}
const CANDS = ['a', 'b', 'c', 'd'] as const
type CandId = (typeof CANDS)[number]

function loadDatabaseUrl(): void {
  const env = fs.readFileSync('C:/Users/socia/Projects/internal-ad-tracking/.env', 'utf8')
  const u = new URL((/^DATABASE_URL=(.*)$/m.exec(env)?.[1] ?? '').trim().replace(/^['"]|['"]$/g, ''))
  const ref = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(u.hostname)?.[1]
  if (ref) {
    u.hostname = 'aws-1-us-west-2.pooler.supabase.com'
    u.port = '5432'
    u.username = `postgres.${ref}`
  }
  process.env.DATABASE_URL = u.toString()
  process.env.DB_POOL_MAX = '2'
}

interface Day {
  spend: number
  imp: number
  clicks: number
  purchases: number
  revenue: number
}
const zero = (): Day => ({ spend: 0, imp: 0, clicks: 0, purchases: 0, revenue: 0 })
type Out = { ctrFell: boolean | null; roasWorse: boolean | null; cpaWorse: boolean | null; stopped: boolean | null }
interface Row {
  client: string
  adId: string
  adName: string
  date: string
  freq: number | null
  ctrL: number
  cpaL: number | null
  roasL: number | null
  spendL: number
  purchasesL: number
  out: Out | null
  daysToOff: number | null
  daysToBelow: number | null
  belowAtFlag: boolean
  elig: Record<CandId, boolean>
  flag: Record<CandId, boolean>
  ref: Partial<Record<CandId, { from: string; to: string; ctr: number; cpa: number | null; roas: number | null }>>
}

async function main() {
  loadDatabaseUrl()
  const { db } = require('../../src/db') as typeof import('../../src/db')
  db.on('connect', (c) => {
    c.query('SET default_transaction_read_only = on').catch(() => undefined)
  })
  const ro = await db.query<{ default_transaction_read_only: string }>('SHOW default_transaction_read_only')
  if (ro.rows[0]?.default_transaction_read_only !== 'on') throw new Error('not read only')
  const { getDailyAdRows } = require('../../src/lib/rulebook/fallback') as typeof import('../../src/lib/rulebook/fallback')
  const { RULE_DEFAULTS, isTestCampaign } = require('../../src/lib/rulebook/defaults') as typeof import('../../src/lib/rulebook/defaults')
  const { resolveRulebookTarget } = require('../../src/lib/rulebook/target') as typeof import('../../src/lib/rulebook/target')
  const { addDays } = require('../../src/lib/rulebook/metricsPort') as typeof import('../../src/lib/rulebook/metricsPort')
  fs.mkdirSync(OUT, { recursive: true })
  const all: Row[] = []
  const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v))

  for (const [name, f] of Object.entries(FILES)) {
    const { rows: cl } = await db.query<{ id: string; target_roas: string | null; target_cpa: string | null; cogs_percent: string | null; payment_fee_percent: string | null; fulfillment_cost_flat: string | null }>(
      `SELECT id, target_roas, target_cpa, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE name ILIKE $1 ORDER BY name LIMIT 1`,
      [f.like]
    )
    const client = cl[0]
    if (!client) continue
    const lines = fs.readFileSync(path.join(DATA, f.file), 'utf8').trim().split(/\r?\n/)
    const head = lines[0].split(',')
    const ix = (k: string) => head.indexOf(k)
    const freq = new Map<string, number>()
    let minD = '9999', maxD = '0000'
    for (const l of lines.slice(1)) {
      const c = l.split(',')
      const date = c[ix('et_date')]
      freq.set(`${c[ix('ad_id')]}|${date}`, Number(c[ix('frequency7d')]))
      if (date < minD) minD = date
      if (date > maxD) maxD = date
    }
    // History from 75 days before coverage so (c) and (d) have their windows.
    const rows = await getDailyAdRows(client.id, addDays(minD, -75), addDays(maxD, 8))
    const days = new Map<string, Map<string, Day>>()
    const info = new Map<string, { name: string; campaign: string | null }>()
    const acct = new Map<string, Day>()
    let lastDb = '0000'
    for (const r of rows) {
      if (r.platform !== 'facebook_ads' || isTestCampaign(r.campaignName)) continue
      if (r.spend > 0 && r.date > lastDb) lastDb = r.date
      const a = acct.get(r.date) ?? zero()
      a.spend += r.spend; a.purchases += r.kadoPurchases; a.revenue += r.kadoRevenue
      acct.set(r.date, a)
      if (!r.adId) continue
      const dm = days.get(r.adId) ?? days.set(r.adId, new Map()).get(r.adId)!
      const d = dm.get(r.date) ?? zero()
      d.spend += r.spend; d.imp += r.impressions; d.clicks += r.linkClicks; d.purchases += r.kadoPurchases; d.revenue += r.kadoRevenue
      dm.set(r.date, d)
      if (!info.has(r.adId) || (r.adName && info.get(r.adId)!.name === r.adId)) info.set(r.adId, { name: r.adName ?? r.adId, campaign: r.campaignName })
    }
    const sum = (m: Map<string, Day> | undefined, from: string, to: string): Day => {
      const t = zero()
      if (!m) return t
      for (const [d, x] of m) if (d >= from && d <= to) { t.spend += x.spend; t.imp += x.imp; t.clicks += x.clicks; t.purchases += x.purchases; t.revenue += x.revenue }
      return t
    }
    const ctr = (x: Day) => (x.imp > 0 ? x.clicks / x.imp : null)
    const roas = (x: Day) => (x.spend > 0 ? x.revenue / x.spend : null)
    const cpa = (x: Day) => (x.purchases > 0 ? x.spend / x.purchases : null)
    // Target as of an ET morning (same as the backtest: real 30 settled days, or manual).
    const tCache = new Map<string, number | null>()
    const targetRoas = (morning: string): number | null => {
      if (tCache.has(morning)) return tCache.get(morning)!
      const end = addDays(morning, -RULE_DEFAULTS.settledLagDays)
      const s = sum(acct, addDays(end, -29), end)
      const t = resolveRulebookTarget({
        manualRoas: num(client.target_roas), manualCpa: num(client.target_cpa),
        margins: { cogsPercent: num(client.cogs_percent) ?? 0, feePercent: num(client.payment_fee_percent) ?? 0, fulfillmentFlat: num(client.fulfillment_cost_flat) ?? 0 },
        real30: { spend: s.spend, purchases: s.purchases, revenue: s.revenue }, decisionSource: 'kado', window: null, settings: RULE_DEFAULTS,
      }).roas
      tCache.set(morning, t)
      return t
    }
    const outcome = (dm: Map<string, Day>, D: string, L: Day): Out | null => {
      if (addDays(D, 6) > lastDb) return null
      const next = sum(dm, D, addDays(D, 6))
      const cb = ctr(L), cn = ctr(next), rb = roas(L), rn = roas(next)
      const pb = L.spend > 0 ? (L.purchases > 0 ? L.spend / L.purchases : Infinity) : null
      const pn = next.spend > 0 ? (next.purchases > 0 ? next.spend / next.purchases : Infinity) : null
      return {
        ctrFell: cb !== null && cn !== null ? cn < cb : null,
        roasWorse: rb !== null && rn !== null ? rn < rb : null,
        cpaWorse: pb !== null && pn !== null && !(pb === Infinity && pn === Infinity) ? pn > pb : null,
        stopped: sum(dm, addDays(D, 4), addDays(D, 6)).spend === 0,
      }
    }
    // (b)-(d) test: CTR down 25%+ and CPA up 25%+ (0 purchases in L = up if spend >= ref CPA).
    const declined = (L: Day, R: Day): boolean => {
      if (L.imp < 2000 || R.imp < 2000 || R.purchases <= 0) return false
      const cl = ctr(L), cr = ctr(R)
      if (cl === null || cr === null || cr <= 0 || cl > cr * 0.75) return false
      const refCpa = R.spend / R.purchases
      if (L.purchases === 0) return L.spend >= refCpa
      return L.spend / L.purchases >= refCpa * 1.25
    }
    const refOk = (L: Day, R: Day) => L.imp >= 2000 && R.imp >= 2000 && R.purchases > 0

    for (const [adId, dm] of days) {
      const spendDays = [...dm.entries()].filter(([, x]) => x.spend > 0).map(([d]) => d).sort()
      if (!spendDays.length) continue
      const first = spendDays[0]
      const lastSpend = spendDays[spendDays.length - 1]
      const nm = info.get(adId)!
      for (let D = addDays(minD, 1); D <= addDays(maxD, 1); D = addDays(D, 1)) {
        const y = addDays(D, -1)
        if (!(dm.get(y)?.spend ?? 0)) continue
        const L = sum(dm, addDays(D, -7), y)
        const cL = ctr(L)
        if (cL === null) continue
        const elig = { a: false, b: false, c: false, d: false }
        const flag = { a: false, b: false, c: false, d: false }
        const ref: Row['ref'] = {}
        // (a)
        const fq = freq.get(`${adId}|${y}`) ?? null
        const P = sum(dm, addDays(D, -14), addDays(D, -8))
        const cP = ctr(P)
        if (fq !== null && L.imp >= 2000 && cP !== null && cP > 0) {
          elig.a = true
          flag.a = fq >= 2.0 && cL <= cP * 0.8
          ref.a = { from: addDays(D, -14), to: addDays(D, -8), ctr: cP, cpa: cpa(P), roas: roas(P) }
        }
        // (b) first 14 days live, only once L starts after them.
        const bEnd = addDays(first, 13)
        if (addDays(D, -7) > bEnd) {
          const R = sum(dm, first, bEnd)
          if (refOk(L, R)) { elig.b = true; flag.b = declined(L, R) }
          ref.b = { from: first, to: bEnd, ctr: ctr(R) ?? 0, cpa: cpa(R), roas: roas(R) }
        }
        // (c) previous 30 days.
        {
          const R = sum(dm, addDays(D, -37), addDays(D, -8))
          if (refOk(L, R)) { elig.c = true; flag.c = declined(L, R) }
          ref.c = { from: addDays(D, -37), to: addDays(D, -8), ctr: ctr(R) ?? 0, cpa: cpa(R), roas: roas(R) }
        }
        // (d) best qualifying 14-day stretch, ending D-8 or earlier, inside the last 60 days.
        {
          let best: { from: string; to: string; R: Day; r: number } | null = null
          for (let end = addDays(D, -8); end >= addDays(D, -47); end = addDays(end, -1)) {
            const from = addDays(end, -13)
            if (from < addDays(D, -60)) break
            const R = sum(dm, from, end)
            const r = roas(R)
            if (r === null || R.purchases < 3) continue
            const t = targetRoas(addDays(end, 1))
            if (t === null || r < t) continue
            if (!best || r > best.r) best = { from, to: end, R, r }
          }
          if (best && refOk(L, best.R)) { elig.d = true; flag.d = declined(L, best.R) }
          if (best) ref.d = { from: best.from, to: best.to, ctr: ctr(best.R) ?? 0, cpa: cpa(best.R), roas: best.r }
        }
        if (!elig.a && !elig.b && !elig.c && !elig.d) continue
        // Lead time: days from D until the ad stopped for good, and until its trailing 7-day ROAS fell under target.
        const daysToOff = lastSpend < addDays(lastDb, -3) && lastSpend >= D ? Math.round((Date.parse(lastSpend) - Date.parse(D)) / 86400000) + 1 : null
        const tNow = targetRoas(D)
        const below = (e: string) => {
          const r = roas(sum(dm, addDays(e, -6), e))
          return tNow !== null && r !== null && r < tNow
        }
        const belowAtFlag = below(y)
        let daysToBelow: number | null = null
        if (!belowAtFlag) for (let k = 0; k <= 30 && addDays(D, k) <= lastDb; k++) if (below(addDays(D, k))) { daysToBelow = k; break }
        all.push({
          client: name, adId, adName: nm.name, date: D, freq: fq, ctrL: cL, cpaL: cpa(L), roasL: roas(L), spendL: L.spend, purchasesL: L.purchases,
          out: outcome(dm, D, L), daysToOff, daysToBelow, belowAtFlag, elig, flag, ref,
        })
      }
    }
    console.log(`[candidates] ${name}: done`)
  }

  // ---- summary ----
  type Rate = Record<'ctrFell' | 'roasWorse' | 'cpaWorse' | 'stopped', [number, number]>
  const empty = (): Rate => ({ ctrFell: [0, 0], roasWorse: [0, 0], cpaWorse: [0, 0], stopped: [0, 0] })
  const addOut = (r: Rate, o: Out | null, w = 1) => {
    if (!o) return
    for (const k of Object.keys(r) as (keyof Rate)[]) if (o[k] !== null) { r[k][1] += w; if (o[k]) r[k][0] += w }
  }
  const pct = (r: Rate) => Object.fromEntries(Object.entries(r).map(([k, [a, b]]) => [k, b > 0 ? Math.round((a / b) * 100) : null]))
  const binOf = (c: CandId, x: Row) => (c === 'a' ? (x.freq === null ? null : Math.floor(x.freq * 4) / 4) : Math.floor(x.ctrL * 400) / 400)
  const result: Record<string, unknown> = {}
  for (const [label, inWin] of [['full', false], ['window', true]] as const) {
    const rs = all.filter((x) => !inWin || (x.date >= WINDOW.from && x.date <= WINDOW.to))
    const per: Record<string, unknown> = {}
    for (const c of CANDS) {
      const el = rs.filter((x) => x.elig[c])
      const fl = el.filter((x) => x.flag[c])
      const r = empty(); fl.forEach((x) => addOut(r, x.out))
      // Baseline: eligible, not flagged, reweighted to the flagged mix ((a) frequency, (b)-(d) latest link CTR).
      const bins = new Map<number, Row[]>()
      for (const x of el) if (!x.flag[c]) { const b = binOf(c, x); if (b !== null) bins.set(b, [...(bins.get(b) ?? []), x]) }
      const base = empty()
      for (const x of fl) { const b = binOf(c, x); const xs = b === null ? [] : bins.get(b) ?? []; for (const y of xs) addOut(base, y.out, 1 / xs.length) }
      // Episodes: first flag after 7+ days without one, per ad.
      const eps: Row[] = []
      const lastFlag = new Map<string, string>()
      for (const x of [...fl].sort((p, q) => p.date.localeCompare(q.date))) {
        const prev = lastFlag.get(x.adId)
        if (!prev || x.date > addDays(prev, 7)) eps.push(x)
        lastFlag.set(x.adId, x.date)
      }
      const med = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] : null)
      const off = eps.map((x) => x.daysToOff).filter((v): v is number => v !== null)
      const below = eps.map((x) => x.daysToBelow).filter((v): v is number => v !== null)
      per[c] = {
        eligibleAdDays: el.length,
        flags: fl.length,
        uniqueAds: new Set(fl.map((x) => x.adId)).size,
        episodes: eps.length,
        byClient: Object.fromEntries(Object.keys(FILES).map((k) => [k, { flags: fl.filter((x) => x.client === k).length, ads: new Set(fl.filter((x) => x.client === k).map((x) => x.adId)).size }])),
        hit: pct(r), judged: r.ctrFell[1], baseline: pct(base),
        lead: {
          episodesLaterSwitchedOff: off.length, medianDaysToOff: med(off),
          alreadyBelowTargetAtFlag: eps.filter((x) => x.belowAtFlag).length,
          laterFellBelowTarget: below.length, medianDaysToBelow: med(below),
          neverBelowWithin30: eps.filter((x) => !x.belowAtFlag && x.daysToBelow === null).length,
        },
        examples: eps.slice(0, 40).sort((p, q) => q.spendL - p.spendL).slice(0, 3).map((x) => ({
          client: x.client, ad: x.adName, flagged: x.date, latest7: { from: addDays(x.date, -7), to: addDays(x.date, -1), ctr: +(x.ctrL * 100).toFixed(2), cpa: x.cpaL === null ? null : +x.cpaL.toFixed(2), roas: x.roasL === null ? null : +x.roasL.toFixed(2), spend: +x.spendL.toFixed(2), purchases: x.purchasesL },
          reference: x.ref[c] ? { ...x.ref[c]!, ctr: +(x.ref[c]!.ctr * 100).toFixed(2), cpa: x.ref[c]!.cpa === null ? null : +x.ref[c]!.cpa!.toFixed(2), roas: x.ref[c]!.roas === null ? null : +x.ref[c]!.roas!.toFixed(2) } : null,
          frequency: x.freq, daysToOff: x.daysToOff, daysToBelowTarget: x.belowAtFlag ? 0 : x.daysToBelow,
        })),
      }
    }
    result[label] = per
  }
  for (const k of Object.keys(FILES)) {
    const rs = all.filter((x) => x.client === k)
    const headRow = 'date,ad_id,ad_name,frequency7d,ctr_latest7,cpa_latest7,roas_latest7,' + CANDS.map((c) => `elig_${c},flag_${c}`).join(',') + ',next_ctr_fell,next_roas_worse,next_cpa_worse,next_stopped,days_to_off,days_to_below_target,below_at_flag'
    fs.writeFileSync(path.join(OUT, `${k.replace(/[^A-Za-z0-9]+/g, '_')}.csv`), [headRow, ...rs.map((x) => [x.date, x.adId, `"${x.adName.replace(/"/g, '')}"`, x.freq ?? '', x.ctrL.toFixed(5), x.cpaL?.toFixed(2) ?? '', x.roasL?.toFixed(2) ?? '', ...CANDS.flatMap((c) => [x.elig[c] ? 1 : 0, x.flag[c] ? 1 : 0]), x.out?.ctrFell ?? '', x.out?.roasWorse ?? '', x.out?.cpaWorse ?? '', x.out?.stopped ?? '', x.daysToOff ?? '', x.daysToBelow ?? '', x.belowAtFlag ? 1 : 0].join(','))].join('\n'))
  }
  fs.writeFileSync(path.join(OUT, 'candidates_results.json'), JSON.stringify(result, null, 2))
  console.log('done')
  await db.end()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
