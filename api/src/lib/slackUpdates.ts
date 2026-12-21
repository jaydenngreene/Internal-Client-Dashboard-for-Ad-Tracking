import { db } from '../db'
import { ROAS_LABEL } from './metrics/roas'
import { getStorefrontStats, type StorefrontStats } from './storefrontStats'
import { computeTrueProfit, MarginConfig } from './margin'
import { getPaceReport, PacePeriod } from './pace'
import { addDays, getWindowPerformance, revenueOf, salesOf, roasOf, todayIn } from './recommendations/performance'
import { chartImage, COLORS, dayLabel, shortLabel, SlackImage } from './slackCharts'
import { postColored, postSlack, SLACK_COLORS, slackUrls } from './slackPost'
import { createClientDraft, sendClientDraftNow, type AutoSendResult, type DraftKind, type DraftResult } from './clientDrafts'
import { unsentDraft } from './clientDrafts/store'
import { CLIENT_ROAS_LABEL } from './clientFacing/clientRoas'
import { getBlendedMer, type BlendedMer } from './metrics/roas'
import { makeWindow } from './metrics/windows'
import { funnelWeeklySection } from './funnel'
import { NET_SALES_NOTE, NET_SALES_NOTE_KEY, needsNetSalesNote } from './clientFacing/revenueBasis'
import type { DraftPayload } from './clientDrafts/store'

// Slack updates (2026-12-08). Every Monday at 8 AM ET:
//   - TEAM message (private GCG channel): everything, incl. profit, add to
//     carts, cart abandonment, top/losing ads, open recommendations, results
//     of confirmed ones, tracking problems.
//   - CLIENT message (2026-12-21, Jayden: "clients get these every week,
//     it's their stats"): the weekly update as clients got it up to Dec 13
//     (sales, orders, new and returning customers, average order, ad spend,
//     return on ad spend, site visitors, and a 4-week sales chart), posted
//     straight to the client channel with no click (sendClientDraftNow). It
//     is still saved as a draft first, so it goes out once a week at most.
//     Every other client message (monthly recap, goal hit, records, winning
//     ad, ICA questions) still waits for Approve & send (lib/clientDrafts).
// The 1st of every month (8am client time) posts a recap of the previous
// calendar month on its own (2026-12-14, Jayden: Feb 1-28 is February, posted
// Mar 1; it used to ride along with the first Monday's weekly update).
// Team ROAS is blended (store revenue / ad spend). Client ROAS is the one
// client number: store sales / ad spend without custom costs
// (lib/metrics getBlendedMer), labeled "Return on ad spend".

export interface SlackConfig {
  teamUrl: string | null
  clientUrl: string | null
}

export async function getSlackConfig(clientId: string): Promise<SlackConfig> {
  const { rows } = await db.query<{ config: Record<string, unknown> }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'alerts'`,
    [clientId]
  )
  const c = rows[0]?.config ?? {}
  return {
    // A webhook if one is set, otherwise the channel Kado built (posted by id, slackPost.ts).
    ...slackUrls(c),
  }
}

export { postSlack } from './slackPost'

// ---------- formatting ----------

const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`
const count = (v: number) => Math.round(v).toLocaleString('en-US')
const roasX = (v: number | null) => (v === null ? 'n/a' : `${v.toFixed(2)}x`)

function shortDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))
}
function monthName(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))
}

function pctChange(now: number | null | undefined, before: number | null | undefined): number | null {
  if (now === null || now === undefined || before === null || before === undefined || before === 0) return null
  return ((now - before) / Math.abs(before)) * 100
}

// Team: compact arrow + signed %.
function delta(p: number | null): string {
  if (p === null) return ''
  const r = Math.round(p)
  const arrow = Math.abs(p) < 5 ? '→' : p > 0 ? '↑' : '↓'
  return ` (${arrow} ${r > 0 ? '+' : ''}${r === 0 ? 0 : r}%)`
}

// Client: plain words.
function words(p: number | null, what: string): string {
  if (p === null) return ''
  if (Math.abs(p) < 5) return `, about the same as ${what}`
  return `, ${p > 0 ? 'up' : 'down'} ${Math.abs(p).toFixed(0)}% from ${what}`
}

const aov = (p: PacePeriod) => (p.totals.orders > 0 ? p.totals.revenue / p.totals.orders : null)

// ---------- data ----------

export async function getCartStats(clientId: string, from: string, to: string): Promise<StorefrontStats & { abandonRate: number | null }> {
  // Same numbers as the dashboard: Shopify's when synced, else Kado's.
  return getStorefrontStats(clientId, from, to)
}

interface AdLine {
  name: string
  spend: number
  revenue: number
  profit: number
  roas: number | null
}

async function adLines(clientId: string, from: string, to: string, margin: MarginConfig): Promise<{ top: AdLine[]; losing: AdLine[] }> {
  const perf = await getWindowPerformance(clientId, from, to)
  const ads: AdLine[] = [...perf.ads.values()].map((e) => {
    const revenue = revenueOf(e)
    return {
      name: e.adName ?? e.adId ?? '(unnamed ad)',
      spend: e.spend,
      revenue,
      profit: computeTrueProfit(margin, revenue, e.spend, Math.round(salesOf(e))).trueProfit,
      roas: roasOf(e),
    }
  })
  return {
    top: ads.filter((a) => a.revenue > 0 && a.profit > 0).sort((a, b) => b.profit - a.profit).slice(0, 3),
    losing: ads.filter((a) => a.spend >= 50 && a.profit < 0).sort((a, b) => a.profit - b.profit).slice(0, 3),
  }
}

// ---------- builders ----------

export interface SlackSection {
  title: string
  body: string
}

export interface WeeklyUpdate {
  team: SlackSection
  client: SlackSection
  teamImages: SlackImage[]
  clientImages: SlackImage[]
  week: { from: string; to: string }
}

export async function buildWeeklyUpdate(clientId: string, todayOverride?: string): Promise<WeeklyUpdate> {
  const { rows } = await db.query<MarginConfig & { name: string }>(
    `SELECT name, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
    [clientId]
  )
  const client = rows[0]
  if (!client) throw new Error('Client not found')
  const margin: MarginConfig = client
  const today = todayOverride ?? todayIn()
  const to = addDays(today, -1)
  const from = addDays(to, -6)
  const prevFrom = addDays(from, -7)
  const prevTo = addDays(from, -1)
  const monthStart = `${today.slice(0, 7)}-01`

  const [mer, prevMer, week, month, cart, prevCart, ads, recs, outcomes, tracking] = await Promise.all([
    getBlendedMer(clientId, makeWindow(from, to)),
    getBlendedMer(clientId, makeWindow(prevFrom, prevTo)),
    getPaceReport(clientId, from, to, 'days'),
    today === monthStart ? Promise.resolve(null) : getPaceReport(clientId, monthStart, today, 'months'),
    getCartStats(clientId, from, to),
    getCartStats(clientId, prevFrom, prevTo),
    adLines(clientId, from, to, margin),
    db.query<{ kind: string; n: string }>(
      `SELECT 'pause' AS kind, COUNT(*) n FROM pause_candidates WHERE client_id = $1 AND status = 'pending'
       UNION ALL SELECT 'budget', COUNT(*) FROM budget_reallocation_suggestions WHERE client_id = $1 AND status = 'pending'
       UNION ALL SELECT 'fatigue', COUNT(*) FROM creative_fatigue_signals WHERE client_id = $1 AND status = 'active'`,
      [clientId]
    ),
    db.query<{ verdict: string | null; action: string; pre_profit: string | null; post_profit: string | null }>(
      `SELECT verdict, action, pre_profit, post_profit FROM recommendation_outcomes
       WHERE client_id = $1 AND evaluated_at > NOW() - INTERVAL '7 days' AND verdict IS NOT NULL`,
      [clientId]
    ),
    db.query<{ message: string; severity: string }>(
      // Last 7 days only: old signals never auto-resolve, and a months-old
      // "sessions dropped yesterday" would read as a live problem.
      `SELECT message, severity FROM tracking_health_signals
       WHERE client_id = $1 AND status = 'active' AND created_at > NOW() - INTERVAL '7 days'
       ORDER BY severity, created_at`,
      [clientId]
    ),
  ])

  const w = week.current
  const pw = week.previous
  const range = `${shortDate(from)} to ${shortDate(to)}`
  const dashboard = process.env.DASHBOARD_URL ? `${process.env.DASHBOARD_URL}/clients/${clientId}` : null

  // ----- TEAM -----
  const teamTitle = `*${client.name}: weekly update, ${range}*  _(team only)_`
  const t: string[] = []
  t.push('*Last 7 days vs the 7 days before*')
  t.push(`• Revenue: *${money(w.totals.revenue)}*${delta(week.change.revenue)}`)
  t.push(`• Profit (after ad spend + margins): *${money(w.totals.profit)}*${delta(week.change.profit)}`)
  t.push(`• Ad spend: ${money(w.totals.spend)}${delta(week.change.spend)}  ·  ${ROAS_LABEL.mer}: *${roasX(w.blendedRoas)}* (was ${roasX(pw.blendedRoas)})`)
  t.push(`• Orders: ${count(w.totals.orders)}${delta(week.change.orders)}  ·  AOV: ${aov(w) !== null ? money(aov(w)!) : 'n/a'}`)
  t.push(`• New customers: ${count(w.totals.newCustomers)}${delta(week.change.newCustomers)}  ·  Returning: ${count(w.totals.returningCustomers)}${delta(week.change.returningCustomers)}`)
  const pct1 = (v: number | null) => (v === null ? 'n/a' : `${v.toFixed(v < 10 ? 2 : 0)}%`)
  t.push(
    `• ${cart.source === 'shopify' ? 'Sessions (Shopify)' : 'Sessions'}: ${count(cart.sessions)}${delta(pctChange(cart.sessions, prevCart.sessions))}  ·  Conversion rate: *${pct1(cart.conversionRate)}*${prevCart.conversionRate !== null ? ` (was ${pct1(prevCart.conversionRate)})` : ''}`
  )
  t.push(
    `• People who visited: ${count(cart.people.people)}${delta(pctChange(cart.people.people, prevCart.people.people))}  ·  New: ${count(cart.people.newPeople)}${delta(pctChange(cart.people.newPeople, prevCart.people.newPeople))}  ·  Returning: ${count(cart.people.returningPeople)}${delta(pctChange(cart.people.returningPeople, prevCart.people.returningPeople))}`
  )
  t.push(
    `• ${cart.source === 'shopify' ? 'Sessions with add to cart' : 'People adding to cart'}: ${count(cart.addToCarts)}${delta(pctChange(cart.addToCarts, prevCart.addToCarts))}${cart.checkouts !== null ? `  ·  Reached checkout: ${count(cart.checkouts)}` : ''}`
  )
  t.push(
    `• Cart abandonment: *${cart.abandonRate !== null ? `${cart.abandonRate.toFixed(0)}%` : 'n/a'}*${prevCart.abandonRate !== null ? ` (was ${prevCart.abandonRate.toFixed(0)}%)` : ''}${cart.boughtLaterPct !== null && cart.boughtLaterPct > 0 ? `  ·  ${cart.boughtLaterPct.toFixed(0)}% of abandoned carts came back and bought within 7 days (not counted as abandoned)` : ''}`
  )
  const tr = week.trend
  const trendWord = (v: number | null) => {
    if (v === null) return 'n/a'
    const r = Math.round(v)
    return `${Math.abs(v) < 5 ? 'flat' : v > 0 ? 'up' : 'down'} ${r > 0 ? '+' : ''}${r === 0 ? 0 : r}%/wk`
  }
  t.push(`• 4-week trend: revenue ${trendWord(tr.revenue)}, profit ${trendWord(tr.profit)}, new customers ${trendWord(tr.newCustomers)}`)

  if (month && month.current.perDay && month.current.projected) {
    const mProj = month.current.projected
    const mPerDay = month.current.perDay
    const m = month.current
    t.push('')
    t.push(`*${monthName(monthStart)} so far* (${m.completeDays} of ${m.days} days)`)
    t.push(`• Revenue ${money(m.totals.revenue)} so far, on pace for *${money(mProj.revenue)}*  ·  per day vs last month${delta(month.change.revenue)}`)
    t.push(`• Profit on pace for *${money(mProj.profit)}*  ·  ${ROAS_LABEL.mer} on pace for ${roasX(m.projectedBlendedRoas)}`)
    if (month.goal) {
      const g = month.goal
      t.push(
        `• Goal ${money(g.period)}: on pace for *${g.pctOfGoal.toFixed(0)}%*${g.neededPerDay ? `, needs ${money(g.neededPerDay)}/day (now ${money(mPerDay.revenue)}/day)` : ''}`
      )
    }
  }

  // Funnel table (lib/funnel.ts, fix/sop-gaps): TEAM only, never in a client draft.
  const funnel = await funnelWeeklySection(clientId, today).catch((err) => {
    console.error(`[slackUpdates] funnel section failed for ${clientId}:`, (err as Error).message)
    return null
  })
  if (funnel) {
    t.push('')
    t.push(funnel)
  }

  if (ads.top.length > 0 || ads.losing.length > 0) {
    t.push('')
    if (ads.top.length > 0) {
      t.push('*Top ads (last 7 days, by profit)*')
      for (const a of ads.top) t.push(`• ${a.name}: ${money(a.profit)} profit on ${money(a.spend)} spend, ${roasX(a.roas)} ROAS`)
    }
    if (ads.losing.length > 0) {
      t.push('*Losing money*')
      for (const a of ads.losing) t.push(`• ${a.name}: ${money(a.profit)} on ${money(a.spend)} spend, ${roasX(a.roas)} ROAS`)
    }
  }

  const recCount = Object.fromEntries(recs.rows.map((r) => [r.kind, Number(r.n)]))
  const waiting = (recCount.pause ?? 0) + (recCount.budget ?? 0) + (recCount.fatigue ?? 0)
  if (waiting > 0 || outcomes.rows.length > 0) {
    t.push('')
    if (waiting > 0) {
      const parts = [
        recCount.pause ? `${recCount.pause} pause${recCount.pause === 1 ? '' : 's'}` : null,
        recCount.budget ? `${recCount.budget} budget change${recCount.budget === 1 ? '' : 's'}` : null,
        recCount.fatigue ? `${recCount.fatigue} tired creative${recCount.fatigue === 1 ? '' : 's'}` : null,
      ].filter(Boolean)
      t.push(`*Waiting on you:* ${parts.join(', ')}${dashboard ? ` <${dashboard}/recommendations|Review>` : ''}`)
    }
    if (outcomes.rows.length > 0) {
      const helped = outcomes.rows.filter((o) => o.verdict === 'helped').length
      const hurt = outcomes.rows.filter((o) => o.verdict === 'hurt').length
      const net = outcomes.rows.reduce((s, o) => s + (Number(o.post_profit ?? 0) - Number(o.pre_profit ?? 0)), 0)
      t.push(
        `*Confirmed changes scored this week:* ${outcomes.rows.length} (${helped} helped, ${hurt} hurt), net profit ${net >= 0 ? '+' : ''}${money(net)} in the week after vs the week before`
      )
    }
  }

  if (tracking.rows.length > 0) {
    t.push('')
    t.push('*Tracking problems*')
    for (const s of tracking.rows.slice(0, 3)) t.push(`• ${s.severity === 'critical' ? '🔴' : '🟡'} ${s.message}`)
  }

  if (dashboard) t.push('', `<${dashboard}/overview|Open in Kado>`)

  // ----- CLIENT ----- (the Dec 7-13 format, restored 2026-12-21)
  const clientTitle = `*${client.name}: weekly update, ${range}*`
  const c: string[] = []
  c.push(clientBlock(w, 'the week before', mer, prevMer))
  if (cart.people.people > 0) {
    c.push(
      `• People who visited the site: *${count(cart.people.people)}*${words(pctChange(cart.people.people, prevCart.people.people), 'the week before')}  ·  New visitors: *${count(cart.people.newPeople)}*  ·  Returning visitors: *${count(cart.people.returningPeople)}*`
    )
  }
  c.push('')
  c.push(`_Sales = total store sales (refunds excluded). ${CLIENT_ROAS_LABEL} = total sales ÷ ad spend._`)

  // ----- CHARTS -----
  // Team: 4-week trend, this week by day, top/losing ads. Client: sales only.
  const weeks = week.periods
  const weekLabels = weeks.map((p) => shortLabel(p.from))
  const days = week.daily.filter((d) => d.date >= from && d.date <= to)
  const adRows = [...ads.top, ...ads.losing]
  const teamImages = [
    chartImage(
      {
        k: 'bars',
        t: 'Last 4 weeks',
        s: 'Week starting',
        l: weekLabels,
        series: [
          { n: 'Revenue', c: COLORS.revenue, v: weeks.map((p) => p.totals.revenue) },
          { n: 'Profit', c: COLORS.profit, v: weeks.map((p) => p.totals.profit) },
          { n: 'Ad spend', c: COLORS.spend, v: weeks.map((p) => p.totals.spend) },
        ],
      },
      `${client.name}: revenue, profit and ad spend for the last 4 weeks`
    ),
    days.length > 0
      ? chartImage(
          {
            k: 'bars',
            t: `This week by day (${range})`,
            l: days.map((d) => dayLabel(d.date)),
            series: [
              { n: 'Revenue', c: COLORS.revenue, v: days.map((d) => d.revenue) },
              { n: 'Profit', c: COLORS.profit, v: days.map((d) => d.profit) },
              { n: 'Ad spend', c: COLORS.spend, v: days.map((d) => d.spend) },
            ],
          },
          `${client.name}: revenue, profit and ad spend by day`
        )
      : null,
    adRows.length > 0
      ? chartImage(
          {
            k: 'hbars',
            t: 'Ads by profit (last 7 days)',
            s: 'Top earners and money losers',
            c: COLORS.profit,
            nc: COLORS.loss,
            rows: adRows.map((a) => ({ n: a.name, v: a.profit, sub: `${money(a.spend)} spend · ${roasX(a.roas)} ROAS` })),
          },
          `${client.name}: top ads by profit`
        )
      : null,
  ].filter((i): i is SlackImage => i !== null)
  const clientImages = [
    chartImage(
      { k: 'bars', t: 'Sales, last 4 weeks', s: 'Week starting', l: weekLabels, series: [{ n: 'Sales', c: COLORS.revenue, v: weeks.map((p) => p.totals.revenue) }] },
      `${client.name}: sales for the last 4 weeks`
    ),
  ].filter((i): i is SlackImage => i !== null)
  return {
    team: { title: teamTitle, body: t.join('\n') },
    client: { title: clientTitle, body: c.join('\n') },
    teamImages,
    clientImages,
    week: { from, to },
  }
}

export interface MonthlyRecap {
  team: SlackSection
  client: SlackSection
  month: { from: string; to: string }
}

/** The previous calendar month vs the month before it (e.g. on Mar 1: Feb 1-28 vs January). */
export async function buildMonthlyRecap(clientId: string, todayOverride?: string): Promise<MonthlyRecap> {
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM clients WHERE id = $1`, [clientId])
  const client = rows[0]
  if (!client) throw new Error('Client not found')
  const today = todayOverride ?? todayIn()
  const to = addDays(`${today.slice(0, 7)}-01`, -1)
  const from = `${to.slice(0, 7)}-01`
  const prevTo = addDays(from, -1)
  const [recap, mer, prevMer] = await Promise.all([
    getPaceReport(clientId, from, to, 'months'),
    getBlendedMer(clientId, makeWindow(from, to)),
    getBlendedMer(clientId, makeWindow(`${prevTo.slice(0, 7)}-01`, prevTo)),
  ])
  const dashboard = process.env.DASHBOARD_URL ? `${process.env.DASHBOARD_URL}/clients/${clientId}` : null
  const r = recap.current
  const rp = recap.previous
  const rt: string[] = []
  rt.push(`_${shortDate(from)} to ${shortDate(to)} vs ${monthName(rp.from)}, per day_`)
  rt.push(`• Revenue *${money(r.totals.revenue)}*${delta(recap.change.revenue)}  ·  Profit *${money(r.totals.profit)}*${delta(recap.change.profit)}`)
  rt.push(`• Spend ${money(r.totals.spend)}  ·  ${ROAS_LABEL.mer} ${roasX(r.blendedRoas)} (was ${roasX(rp.blendedRoas)})`)
  rt.push(`• Orders ${count(r.totals.orders)}  ·  New ${count(r.totals.newCustomers)}  ·  Returning ${count(r.totals.returningCustomers)}`)
  if (r.revenueGoal) rt.push(`• Goal ${money(r.revenueGoal)}: ${r.totals.revenue >= r.revenueGoal ? '✅ hit' : '❌ missed'} (${((r.totals.revenue / r.revenueGoal) * 100).toFixed(0)}%)`)
  if (dashboard) rt.push('', `<${dashboard}/overview|Open in Kado>`)
  return {
    team: { title: `*${client.name}: ${monthName(from)} recap*  _(team only)_`, body: rt.join('\n') },
    client: {
      title: `*${client.name}: ${monthName(from)} recap* (${shortDate(from)} to ${shortDate(to)})`,
      body: clientBlock(r, monthName(rp.from).split(' ')[0], mer, prevMer),
    },
    month: { from, to },
  }
}

// Client comparisons use plain totals (what a client would check by hand),
// not the per-day rates the team view uses.
// Sales, orders, spend and return on ad spend are the one client number
// (lib/metrics getBlendedMer: ad spend without custom costs).
function clientBlock(p: PacePeriod, prevLabel: string, mer: BlendedMer, prevMer: BlendedMer): string {
  const avg = mer.orders > 0 ? mer.netSales / mer.orders : null
  const lines = [
    `• Sales: *${money(mer.netSales)}*${words(pctChange(mer.netSales, prevMer.netSales), prevLabel)}`,
    `• Orders: *${count(mer.orders)}*${words(pctChange(mer.orders, prevMer.orders), prevLabel)}`,
    `• New customers: *${count(p.totals.newCustomers)}*  ·  Returning customers: *${count(p.totals.returningCustomers)}*`,
    `• Average order: ${avg !== null ? money(avg) : 'n/a'}`,
    `• Ad spend: ${money(mer.adSpend)}  ·  ${CLIENT_ROAS_LABEL}: *${mer.mer !== null ? `$${mer.mer.toFixed(2)}` : 'n/a'}* in sales for every $1 spent`,
  ]
  return lines.join('\n')
}

// ---------- delivery ----------

// Every client-facing message (goal hit, records, new winning ad, the weekly
// summary, the monthly recap) becomes a draft in the team channel with
// Approve & send / Edit / Skip (lib/clientDrafts, 2026-12-14). Nothing here
// posts to a client channel; only clientDrafts/send.ts does, after a click.
export async function deliverClientMessage(clientId: string, kind: DraftKind, dedupeKey: string, text: string, payload?: DraftPayload): Promise<DraftResult> {
  return createClientDraft(clientId, { kind, dedupeKey, text, payload })
}

const joinSection = (s: SlackSection) => `${s.title}\n\n${s.body}`

const TEST_PREVIEW = '🧪 *TEST* (only posted here)  👇 _Client draft preview. Not saved and never sent: the real one comes with Approve & send / Edit / Skip._'
const WEEKLY_TEST_PREVIEW = '🧪 *TEST* (only posted here)  👇 _Client update preview. Not saved and not sent: on Mondays the real one posts in the client channel on its own._'

/** The client's weekly update text: the client section, plus the one-time net sales line if it's due. */
async function clientWeeklyText(clientId: string, u: WeeklyUpdate): Promise<{ text: string; notes: string[] }> {
  const netNote = await needsNetSalesNote(clientId)
  const body = netNote ? u.client.body.replace(/\n\n(_Sales = )/, `\n\n_${NET_SALES_NOTE}_\n\n$1`) : u.client.body
  return { text: `${u.client.title}\n\n${body}`, notes: netNote ? [NET_SALES_NOTE_KEY] : [] }
}

/** Posts the client's weekly update in their channel (no click), once per week. */
export async function sendClientWeekly(clientId: string, u: WeeklyUpdate): Promise<AutoSendResult> {
  const { text, notes } = await clientWeeklyText(clientId, u)
  return sendClientDraftNow(clientId, { kind: 'weekly_summary', dedupeKey: u.week.from, text, payload: { images: u.clientImages, notes } })
}

export async function sendWeeklyUpdate(clientId: string, opts: { test?: boolean } = {}): Promise<{ team: boolean; client: AutoSendResult | 'preview' }> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) throw new Error('No team Slack webhook set for this client (Settings → Integrations → Alerts)')
  const u = await buildWeeklyUpdate(clientId)
  const testTag = opts.test ? '🧪 *TEST* (only posted here)  ' : ''
  // Scheduled updates @channel everyone in the team channel. Tests never ping anyone.
  const ping = opts.test ? '' : '<!channel> '
  await postColored(cfg.teamUrl, { color: SLACK_COLORS.weekly, title: testTag + ping + u.team.title, body: u.team.body, images: u.teamImages })
  if (opts.test) {
    const { text } = await clientWeeklyText(clientId, u)
    await postSlack(cfg.teamUrl, `${WEEKLY_TEST_PREVIEW}\n\n${text}`, u.clientImages)
    return { team: true, client: 'preview' }
  }
  const client = await sendClientWeekly(clientId, u)
  if (client === 'sent') await postSlack(cfg.teamUrl, `_Client update for ${shortDate(u.week.from)} to ${shortDate(u.week.to)} was posted to the client channel._`)
  return { team: true, client }
}

/**
 * Catch-up (2026-12-21): this week's client update that never reached the
 * client (made while it still needed a click, or Slack refused it) is rebuilt
 * and sent. Runs on startup and with the 8 AM job. Only this week's, and only
 * clients that got a weekly update this week; a sent one is never resent.
 */
export async function catchUpClientWeekly(clientId: string, today: string): Promise<AutoSendResult | null> {
  const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7))
  const key = addDays(monday, -7)
  if (!(await unsentDraft(clientId, 'weekly_summary', key))) return null
  const cfg = await getSlackConfig(clientId)
  if (!cfg.clientUrl) return null
  const u = await buildWeeklyUpdate(clientId, monday)
  const result = await sendClientWeekly(clientId, u)
  if (result === 'sent' && cfg.teamUrl) await postSlack(cfg.teamUrl, `_Client update for ${shortDate(u.week.from)} to ${shortDate(u.week.to)} was posted to the client channel._`)
  return result
}

/** The monthly recap on the 1st: the team version (teal) and a client draft. */
export async function sendMonthlyRecap(clientId: string, opts: { test?: boolean } = {}): Promise<{ team: boolean; client: DraftResult | 'preview' }> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) throw new Error('No team Slack webhook set for this client (Settings → Integrations → Alerts)')
  const u = await buildMonthlyRecap(clientId)
  const testTag = opts.test ? '🧪 *TEST* (only posted here)  ' : ''
  const ping = opts.test ? '' : '<!channel> '
  await postColored(cfg.teamUrl, { color: SLACK_COLORS.monthly, title: testTag + ping + u.team.title, body: u.team.body })
  // The net sales switch line, on whichever summary reaches the client first.
  const netNote = await needsNetSalesNote(clientId)
  const text = joinSection(u.client) + (netNote ? `\n\n_${NET_SALES_NOTE}_` : '')
  if (opts.test) {
    await postSlack(cfg.teamUrl, `${TEST_PREVIEW}\n\n${text}`)
    return { team: true, client: 'preview' }
  }
  return { team: true, client: await deliverClientMessage(clientId, 'monthly_recap', u.month.from, text, { notes: netNote ? [NET_SALES_NOTE_KEY] : [] }) }
}
