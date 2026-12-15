/* Fatigue backtest (2026-12-14). READ ONLY: session pooler,
 * default_transaction_read_only = on, SELECT only. No Meta, no Slack.
 *
 * Frequency: Agent 3's daily Meta 7-day frequency per ad (CSV per client).
 * Impressions, link clicks, spend and Kado purchases: ad_costs + the
 * last-paid-click SQL fallback (lib/rulebook/fallback.ts), ET days.
 *
 * Run from api/: node -r tsx/cjs scripts/backtest/fatigue.ts <dataDir> <outDir>
 */
import * as fs from 'fs'
import * as path from 'path'

const DATA = process.argv[2]
const OUT = process.argv[3]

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

const FILES: Record<string, { file: string; like: string }> = {
  BlackB4U: { file: 'blackb4u.csv', like: 'blackb4u%' },
  'DW Appeal': { file: 'dw-appeal.csv', like: 'dw appeal%' },
  'IKO Sportswear': { file: 'iko-sportswear.csv', like: 'iko%' },
  'Nothing But Buckets': { file: 'nothing-but-buckets.csv', like: 'nothing but buckets%' },
  oko: { file: 'oko.csv', like: '%oko%' },
}
const WINDOW = { from: '2026-10-15', to: '2026-12-13' }

interface Freq {
  freq: number
  reach: number
  imp7: number
}
interface Day {
  spend: number
  imp: number
  clicks: number
  purchases: number
  revenue: number
}
type Out = { ctrFell: boolean | null; roasWorse: boolean | null; cpaWorse: boolean | null; stopped: boolean | null }
interface Cand {
  client: string
  adId: string
  adsetId: string | null
  campaign: string | null
  date: string
  warm: boolean
  freq: number
  drop: number
  ctr7: number
  ctrPrior7: number
  out: Out | null
  oldJob: boolean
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
  const { RULE_DEFAULTS, DW_APPEAL_OVERRIDES, isTestCampaign } = require('../../src/lib/rulebook/defaults') as typeof import('../../src/lib/rulebook/defaults')
  const { addDays } = require('../../src/lib/rulebook/metricsPort') as typeof import('../../src/lib/rulebook/metricsPort')
  fs.mkdirSync(OUT, { recursive: true })

  const hasRuleSettings = (await db.query(`SELECT to_regclass('public.client_rule_settings') AS t`)).rows[0]?.t !== null
  const all: Cand[] = []
  const diag: { client: string; adsetId: string; date: string; freq: number; out: Out | null }[] = []
  const meta: Record<string, unknown> = { hasRuleSettings }

  for (const [name, f] of Object.entries(FILES)) {
    const { rows: cl } = await db.query<{ id: string; name: string }>(`SELECT id, name FROM clients WHERE name ILIKE $1 ORDER BY name LIMIT 1`, [f.like])
    const client = cl[0]
    if (!client) {
      meta[name] = 'client not found'
      continue
    }
    let settings = { ...RULE_DEFAULTS, ...(name === 'DW Appeal' ? DW_APPEAL_OVERRIDES : {}) }
    if (hasRuleSettings) {
      const { rows } = await db.query<{ overrides: Record<string, number> }>(`SELECT overrides FROM client_rule_settings WHERE client_id = $1`, [client.id])
      settings = { ...RULE_DEFAULTS, ...(rows[0]?.overrides ?? {}) }
    }
    const { rows: warmRows } = await db.query<{ entity_id: string; uses_custom_audience: boolean | null }>(
      `SELECT entity_id, uses_custom_audience FROM meta_delivery_status WHERE client_id = $1 AND level = 'adset'`,
      [client.id]
    )
    const warmSet = new Set(warmRows.filter((r) => r.uses_custom_audience === true).map((r) => r.entity_id))

    // Frequency CSV.
    const lines = fs.readFileSync(path.join(DATA, f.file), 'utf8').trim().split(/\r?\n/)
    const head = lines[0].split(',')
    const ix = (k: string) => head.indexOf(k)
    const freq = new Map<string, Freq>() // adId|date
    const adMeta = new Map<string, { adsetId: string; campaign: string }>()
    let minD = '9999', maxD = '0000'
    for (const l of lines.slice(1)) {
      const c = l.split(',')
      const adId = c[ix('ad_id')], date = c[ix('et_date')]
      freq.set(`${adId}|${date}`, { freq: Number(c[ix('frequency7d')]), reach: Number(c[ix('reach7d')]), imp7: Number(c[ix('impressions7d')]) })
      adMeta.set(adId, { adsetId: c[ix('adset_id')], campaign: c[ix('campaign_name')] })
      if (date < minD) minD = date
      if (date > maxD) maxD = date
    }

    // Daily ad rows from the DB (ET days).
    const rows = await getDailyAdRows(client.id, addDays(minD, -21), addDays(maxD, 7))
    const days = new Map<string, Map<string, Day>>() // adId -> date -> Day
    const adsetDays = new Map<string, Map<string, Day>>()
    const adInfo = new Map<string, { adsetId: string | null; campaign: string | null }>()
    const add = (m: Map<string, Map<string, Day>>, id: string, r: (typeof rows)[number]) => {
      const dm = m.get(id) ?? m.set(id, new Map()).get(id)!
      const d = dm.get(r.date) ?? { spend: 0, imp: 0, clicks: 0, purchases: 0, revenue: 0 }
      d.spend += r.spend; d.imp += r.impressions; d.clicks += r.linkClicks; d.purchases += r.kadoPurchases; d.revenue += r.kadoRevenue
      dm.set(r.date, d)
    }
    let lastDb = '0000'
    for (const r of rows) {
      if (r.platform !== 'facebook_ads') continue
      if (r.spend > 0 && r.date > lastDb) lastDb = r.date
      if (r.adId) {
        add(days, r.adId, r)
        if (!adInfo.has(r.adId)) adInfo.set(r.adId, { adsetId: r.adsetId, campaign: r.campaignName })
      }
      if (r.adsetId) add(adsetDays, r.adsetId, r)
    }
    const sum = (m: Map<string, Day> | undefined, from: string, to: string): Day => {
      const t = { spend: 0, imp: 0, clicks: 0, purchases: 0, revenue: 0 }
      if (!m) return t
      for (const [d, x] of m) if (d >= from && d <= to) { t.spend += x.spend; t.imp += x.imp; t.clicks += x.clicks; t.purchases += x.purchases; t.revenue += x.revenue }
      return t
    }
    const ctr = (x: Day) => (x.imp > 0 ? x.clicks / x.imp : null)
    const roas = (x: Day) => (x.spend > 0 ? x.revenue / x.spend : null)
    const cpa = (x: Day) => (x.spend > 0 ? (x.purchases > 0 ? x.spend / x.purchases : Infinity) : null)
    const outcome = (m: Map<string, Day> | undefined, D: string, before: Day): Out | null => {
      if (addDays(D, 6) > lastDb) return null
      const next = sum(m, D, addDays(D, 6))
      const tail = sum(m, addDays(D, 4), addDays(D, 6))
      const cb = ctr(before), cn = ctr(next)
      const rb = roas(before), rn = roas(next)
      const pb = cpa(before), pn = cpa(next)
      return {
        ctrFell: cb !== null && cn !== null ? cn < cb : null,
        roasWorse: rb !== null && rn !== null ? rn < rb : null,
        cpaWorse: pb !== null && pn !== null && !(pb === Infinity && pn === Infinity) ? pn > pb : null,
        stopped: tail.spend === 0,
      }
    }
    // Old job's gate: 30-day cost per purchase (Kado tracked here), x3.
    const acct = new Map<string, Day>()
    for (const m of days.values()) for (const [d, x] of m) {
      const a = acct.get(d) ?? { spend: 0, imp: 0, clicks: 0, purchases: 0, revenue: 0 }
      a.spend += x.spend; a.purchases += x.purchases
      acct.set(d, a)
    }

    let n = 0
    for (const [adId, dm] of days) {
      const info = adMeta.get(adId) ?? adInfo.get(adId)
      const campaign = info?.campaign ?? null
      if (isTestCampaign(campaign)) continue
      const adsetId = info?.adsetId ?? null
      const warm = adsetId ? warmSet.has(adsetId) : false
      for (let D = addDays(minD, 1); D <= addDays(maxD, 1); D = addDays(D, 1)) {
        const y = addDays(D, -1)
        if (!(dm.get(y)?.spend ?? 0)) continue // live = spent yesterday
        const fq = freq.get(`${adId}|${y}`)
        const fresh7 = sum(dm, addDays(y, -6), y)
        const prior7 = sum(dm, addDays(y, -13), addDays(y, -7))
        // Old creativeFatigue job (692d67a), on the same day.
        const rs = sum(dm, addDays(y, -2), y), ps = sum(dm, addDays(y, -9), addDays(y, -3))
        const rl = fresh7, pl = sum(dm, addDays(y, -20), addDays(y, -7))
        let oldJob = false
        if (rs.imp >= 1000 && ps.imp >= 1000 && rl.imp >= 1000 && pl.imp >= 1000) {
          const m3 = (x: Day) => ({ ctr: ctr(x), roas: x.purchases >= 3 ? roas(x) : null, cpa: x.purchases >= 3 ? x.spend / x.purchases : null })
          const a = m3(rs), b = m3(ps), c = m3(rl), d = m3(pl)
          const dec = (r: number | null, p: number | null) => r !== null && p !== null && p > 0 && r < p * 0.7
          const inc = (r: number | null, p: number | null) => r !== null && p !== null && p > 0 && r > p * 1.3
          const trig = (dec(a.ctr, b.ctr) && dec(c.ctr, d.ctr)) || (dec(a.roas, b.roas) && dec(c.roas, d.roas)) || (inc(a.cpa, b.cpa) && inc(c.cpa, d.cpa))
          if (trig) {
            let daysLive = 0
            for (const [dd, x] of dm) if (dd <= y && x.spend > 0) daysLive++
            const acct30 = sum(acct, addDays(y, -29), y)
            const lb = sum(dm, addDays(y, -29), y)
            const cpp = acct30.purchases >= 10 ? acct30.spend / acct30.purchases : null
            oldJob = daysLive >= 7 || (cpp !== null && lb.spend >= cpp * 3)
          }
        }
        if (!fq || fresh7.imp < settings.fatigueMinImpressions || prior7.imp < settings.fatigueMinImpressions) {
          if (oldJob) all.push({ client: name, adId, adsetId, campaign, date: D, warm, freq: fq?.freq ?? NaN, drop: NaN, ctr7: ctr(fresh7) ?? 0, ctrPrior7: ctr(prior7) ?? 0, out: outcome(dm, D, fresh7), oldJob })
          continue
        }
        const c7 = ctr(fresh7), cp = ctr(prior7)
        if (c7 === null || cp === null || cp <= 0) continue
        all.push({ client: name, adId, adsetId, campaign, date: D, warm, freq: fq.freq, drop: 1 - c7 / cp, ctr7: c7, ctrPrior7: cp, out: outcome(dm, D, fresh7), oldJob })
        n++
      }
    }

    // Old diagnosticAlerts fatigue (ad set level): ad set frequency approximated
    // as sum of ad impressions / sum of ad reach (overcounts reach, so a low
    // estimate); last 3 days vs the 7 before; 1,000 / 2,000 impressions; CTR down 20%+.
    const adsetsOfAd = new Map<string, string[]>()
    for (const [adId, m] of adMeta) adsetsOfAd.set(m.adsetId, [...(adsetsOfAd.get(m.adsetId) ?? []), adId])
    for (const [adsetId, ads] of adsetsOfAd) {
      const dm = adsetDays.get(adsetId)
      for (let D = addDays(minD, 1); D <= addDays(maxD, 1); D = addDays(D, 1)) {
        const y = addDays(D, -1)
        let imp = 0, reach = 0
        for (const a of ads) {
          const fq = freq.get(`${a}|${y}`)
          if (fq) { imp += fq.imp7; reach += fq.reach }
        }
        if (reach <= 0) continue
        const fr = imp / reach
        if (fr < 3) continue
        const r = sum(dm, addDays(y, -2), y), p = sum(dm, addDays(y, -9), addDays(y, -3))
        if (r.imp < 1000 || p.imp < 2000) continue
        const rc = ctr(r), pc = ctr(p)
        if (rc === null || pc === null || pc <= 0 || rc > pc * 0.8) continue
        diag.push({ client: name, adsetId, date: D, freq: fr, out: outcome(dm, D, sum(dm, addDays(y, -6), y)) })
      }
    }
    meta[name] = { clientFound: true, warmAdsets: warmSet.size, settings: { cold: settings.fatigueFrequencyCold, warm: settings.fatigueFrequencyWarm, drop: settings.fatigueCtrDropPct, minImp: settings.fatigueMinImpressions }, freqDays: `${minD}..${maxD}`, dbLastSpendDay: lastDb, candidates: n }
    console.log(`[fatigue] ${name}: ${n} eligible ad-days`)
  }

  // ---- summarise ----
  const bin = (f: number) => Math.floor(f * 2) / 2
  const settingsOf = (client: string) => ({ cold: client === 'DW Appeal' ? 2.5 : 3, warm: client === 'DW Appeal' ? 3.5 : 5 })
  const isNew = (c: Cand, o: { cold?: number; warm?: number; drop?: number } = {}) => {
    if (Number.isNaN(c.drop)) return false
    const s = settingsOf(c.client)
    const bar = c.warm ? o.warm ?? s.warm : o.cold ?? s.cold
    return c.freq >= bar - 1e-9 && c.drop >= (o.drop ?? 0.2) - 1e-9
  }
  type Rate = { n: number; ctrFell: [number, number]; roasWorse: [number, number]; cpaWorse: [number, number]; stopped: [number, number] }
  const empty = (): Rate => ({ n: 0, ctrFell: [0, 0], roasWorse: [0, 0], cpaWorse: [0, 0], stopped: [0, 0] })
  const addOut = (r: Rate, o: Out | null, w = 1) => {
    r.n += 1
    if (!o) return
    for (const k of ['ctrFell', 'roasWorse', 'cpaWorse', 'stopped'] as const) {
      if (o[k] === null) continue
      r[k][1] += w
      if (o[k]) r[k][0] += w
    }
  }
  // Baseline: eligible ad-days that were NOT flagged, reweighted to the flagged
  // ones' frequency mix (0.5-wide bins).
  const baseline = (flagged: Cand[], pool: Cand[]) => {
    const byBin = new Map<number, Cand[]>()
    for (const c of pool) if (!Number.isNaN(c.freq)) byBin.set(bin(c.freq), [...(byBin.get(bin(c.freq)) ?? []), c])
    const want = new Map<number, number>()
    for (const c of flagged) if (!Number.isNaN(c.freq)) want.set(bin(c.freq), (want.get(bin(c.freq)) ?? 0) + 1)
    const r = empty()
    for (const [b, k] of want) {
      const xs = byBin.get(b) ?? []
      if (!xs.length) continue
      for (const x of xs) addOut(r, x.out, k / xs.length)
    }
    r.n = [...want.entries()].filter(([b]) => byBin.has(b)).reduce((s, [, k]) => s + k, 0)
    return r
  }
  const rate = (r: Rate) => {
    const p = ([a, b]: [number, number]) => (b > 0 ? `${Math.round((a / b) * 100)}%` : 'n/a')
    return { n: r.n, ctrFell: p(r.ctrFell), roasWorse: p(r.roasWorse), cpaWorse: p(r.cpaWorse), stopped: p(r.stopped), judged: Math.round(r.ctrFell[1]) }
  }
  const scope = (inWin: boolean) => (c: { date: string }) => !inWin || (c.date >= WINDOW.from && c.date <= WINDOW.to)
  const result: Record<string, unknown> = { meta }
  for (const [label, inWin] of [['full', false], ['window', true]] as const) {
    const cs = all.filter(scope(inWin))
    const eligible = cs.filter((c) => !Number.isNaN(c.drop))
    const per: Record<string, unknown> = {}
    for (const client of [...Object.keys(FILES), 'ALL']) {
      const mine = client === 'ALL' ? cs : cs.filter((c) => c.client === client)
      const el = mine.filter((c) => !Number.isNaN(c.drop))
      const newF = el.filter((c) => isNew(c))
      const oldF = mine.filter((c) => c.oldJob)
      const rNew = empty(); newF.forEach((c) => addOut(rNew, c.out))
      const rOld = empty(); oldF.forEach((c) => addOut(rOld, c.out))
      const dg = diag.filter(scope(inWin)).filter((d) => client === 'ALL' || d.client === client)
      const rDiag = empty(); dg.forEach((d) => addOut(rDiag, d.out))
      per[client] = {
        newFlags: newF.length, newUniqueAds: new Set(newF.map((c) => c.adId)).size,
        oldJobFlags: oldF.length, oldJobUniqueAds: new Set(oldF.map((c) => c.adId)).size,
        oldDiagAdsetFlags: dg.length, oldDiagUniqueAdsets: new Set(dg.map((d) => d.adsetId)).size,
        newCold: newF.filter((c) => !c.warm).length, newWarm: newF.filter((c) => c.warm).length,
        eligibleAdDays: el.length, eligibleWarm: el.filter((c) => c.warm).length,
        hitNew: rate(rNew), baselineNew: rate(baseline(newF, el.filter((c) => !isNew(c)))),
        hitOldJob: rate(rOld), baselineOldJob: rate(baseline(oldF.filter((c) => !Number.isNaN(c.freq)), el.filter((c) => !c.oldJob))),
        hitOldDiag: rate(rDiag),
      }
    }
    // Sensitivity (all clients, DW at its own bars shifted the same way).
    const grid: Record<string, unknown> = {}
    for (const temp of ['cold', 'warm'] as const) {
      const pool = eligible.filter((c) => (temp === 'warm') === c.warm)
      for (const bar of temp === 'cold' ? [2.5, 3, 3.5] : [4, 5, 6]) {
        for (const drop of [0.15, 0.2, 0.3]) {
          const o = temp === 'cold' ? { cold: bar, drop } : { warm: bar, drop }
          const f = pool.filter((c) => c.client !== 'DW Appeal' && isNew(c, o))
          const r = empty(); f.forEach((c) => addOut(r, c.out))
          grid[`${temp} ${bar} / ${Math.round(drop * 100)}%`] = { flags: f.length, uniqueAds: new Set(f.map((c) => c.adId)).size, hit: rate(r), baseline: rate(baseline(f, pool.filter((c) => c.client !== 'DW Appeal' && !isNew(c, o)))) }
        }
      }
    }
    result[label] = { per, grid }
  }

  for (const client of Object.keys(FILES)) {
    const cs = all.filter((c) => c.client === client)
    const head = 'date,ad_id,adset_id,campaign,warm,frequency7d,ctr7,ctr_prior7,ctr_drop,new_flag,old_job_flag,next_ctr_fell,next_roas_worse,next_cpa_worse,next_stopped'
    const body = cs.map((c) => [c.date, c.adId, c.adsetId, `"${(c.campaign ?? '').replace(/"/g, '')}"`, c.warm ? 1 : 0, Number.isNaN(c.freq) ? '' : c.freq, c.ctr7.toFixed(5), c.ctrPrior7.toFixed(5), Number.isNaN(c.drop) ? '' : c.drop.toFixed(3), isNew(c) ? 1 : 0, c.oldJob ? 1 : 0, c.out?.ctrFell ?? '', c.out?.roasWorse ?? '', c.out?.cpaWorse ?? '', c.out?.stopped ?? ''].join(','))
    fs.writeFileSync(path.join(OUT, `${client.replace(/[^A-Za-z0-9]+/g, '_')}.csv`), [head, ...body].join('\n'))
    const dg = diag.filter((d) => d.client === client)
    fs.writeFileSync(path.join(OUT, `${client.replace(/[^A-Za-z0-9]+/g, '_')}_old_diag_adsets.csv`), ['date,adset_id,adset_frequency_est,next_ctr_fell,next_roas_worse,next_cpa_worse,next_stopped', ...dg.map((d) => [d.date, d.adsetId, d.freq.toFixed(3), d.out?.ctrFell ?? '', d.out?.roasWorse ?? '', d.out?.cpaWorse ?? '', d.out?.stopped ?? ''].join(','))].join('\n'))
  }
  fs.writeFileSync(path.join(OUT, 'fatigue_results.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result))
  await db.end()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
