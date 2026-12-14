import { db } from '../db'
import { clientMention } from './slackChannels'
import { getStorefrontStats, type StorefrontStats } from './storefrontStats'
import { computeTrueProfit, MarginConfig } from './margin'
import { getPaceReport, PacePeriod } from './pace'
import { addDays, getWindowPerformance, revenueOf, salesOf, roasOf, todayIn } from './recommendations/performance'
import { chartImage, COLORS, dayLabel, shortLabel, SlackImage } from './slackCharts'
import { postColored, postSlack, SLACK_COLORS, slackUrls } from './slackPost'

// Slack updates (2026-12-08). Every Monday at 8am (client's timezone):
//   - TEAM message (private GCG channel): everything, incl. profit, add to
//     carts, cart abandonment, top/losing ads, open recommendations, results
//     of confirmed ones, tracking problems.
//   - CLIENT message: plain language, revenue-only (no profit, no recs, no
//     tracking, no cart data). Posted straight to the client channel only if
//     that's switched on; otherwise posted in the team channel to forward.
// The 1st of every month (8am client time) posts a recap of the previous
// calendar month on its own (2026-12-14, Jayden: Feb 1-28 is February, posted
// Mar 1; it used to ride along with the first Monday's weekly update).
// All ROAS is blended (store revenue / ad spend).

export interface SlackConfig {
  teamUrl: string | null
  clientUrl: string | null
  clientAutoSend: boolean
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
    clientAutoSend: c.client_auto_send === true || c.client_auto_send === 'true',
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
  const { rows } = await db.query<MarginConfig & { name: string; timezone: string | null }>(
    `SELECT name, timezone, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
    [clientId]
  )
  const client = rows[0]
  if (!client) throw new Error('Client not found')
  const margin: MarginConfig = client
  const today = todayOverride ?? todayIn(client.timezone)
  const to = addDays(today, -1)
  const from = addDays(to, -6)
  const prevFrom = addDays(from, -7)
  const prevTo = addDays(from, -1)
  const monthStart = `${today.slice(0, 7)}-01`

  const [week, month, cart, prevCart, ads, recs, outcomes, tracking] = await Promise.all([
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
  t.push(`• Ad spend: ${money(w.totals.spend)}${delta(week.change.spend)}  ·  Blended ROAS: *${roasX(w.blendedRoas)}* (was ${roasX(pw.blendedRoas)})`)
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
    t.push(`• Profit on pace for *${money(mProj.profit)}*  ·  Blended ROAS on pace for ${roasX(m.projectedBlendedRoas)}`)
    if (month.goal) {
      const g = month.goal
      t.push(
        `• Goal ${money(g.period)}: on pace for *${g.pctOfGoal.toFixed(0)}%*${g.neededPerDay ? `, needs ${money(g.neededPerDay)}/day (now ${money(mPerDay.revenue)}/day)` : ''}`
      )
    }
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

  // ----- CLIENT -----
  const clientTitle = `*${client.name}: weekly update, ${range}*`
  const c: string[] = []
  c.push(clientBlock(w, pw, 'the week before'))
  if (cart.people.people > 0) {
    c.push(
      `• People who visited the site: *${count(cart.people.people)}*${words(pctChange(cart.people.people, prevCart.people.people), 'the week before')}  ·  New visitors: *${count(cart.people.newPeople)}*  ·  Returning visitors: *${count(cart.people.returningPeople)}*`
    )
  }
  c.push('')
  c.push('_Sales = total store sales (refunds excluded). Return on ad spend = total sales ÷ ad spend._')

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
  const { rows } = await db.query<{ name: string; timezone: string | null }>(`SELECT name, timezone FROM clients WHERE id = $1`, [clientId])
  const client = rows[0]
  if (!client) throw new Error('Client not found')
  const today = todayOverride ?? todayIn(client.timezone)
  const to = addDays(`${today.slice(0, 7)}-01`, -1)
  const from = `${to.slice(0, 7)}-01`
  const recap = await getPaceReport(clientId, from, to, 'months')
  const dashboard = process.env.DASHBOARD_URL ? `${process.env.DASHBOARD_URL}/clients/${clientId}` : null
  const r = recap.current
  const rp = recap.previous
  const rt: string[] = []
  rt.push(`_${shortDate(from)} to ${shortDate(to)} vs ${monthName(rp.from)}, per day_`)
  rt.push(`• Revenue *${money(r.totals.revenue)}*${delta(recap.change.revenue)}  ·  Profit *${money(r.totals.profit)}*${delta(recap.change.profit)}`)
  rt.push(`• Spend ${money(r.totals.spend)}  ·  Blended ROAS ${roasX(r.blendedRoas)} (was ${roasX(rp.blendedRoas)})`)
  rt.push(`• Orders ${count(r.totals.orders)}  ·  New ${count(r.totals.newCustomers)}  ·  Returning ${count(r.totals.returningCustomers)}`)
  if (r.revenueGoal) rt.push(`• Goal ${money(r.revenueGoal)}: ${r.totals.revenue >= r.revenueGoal ? '✅ hit' : '❌ missed'} (${((r.totals.revenue / r.revenueGoal) * 100).toFixed(0)}%)`)
  if (dashboard) rt.push('', `<${dashboard}/overview|Open in Kado>`)
  return {
    team: { title: `*${client.name}: ${monthName(from)} recap*  _(team only)_`, body: rt.join('\n') },
    client: {
      title: `*${client.name}: ${monthName(from)} recap* (${shortDate(from)} to ${shortDate(to)})`,
      body: clientBlock(r, rp, monthName(rp.from).split(' ')[0]),
    },
    month: { from, to },
  }
}

// Client comparisons use plain totals (what a client would check by hand),
// not the per-day rates the team view uses.
function clientBlock(p: PacePeriod, prev: PacePeriod, prevLabel: string): string {
  const lines = [
    `• Sales: *${money(p.totals.revenue)}*${words(pctChange(p.totals.revenue, prev.totals.revenue), prevLabel)}`,
    `• Orders: *${count(p.totals.orders)}*${words(pctChange(p.totals.orders, prev.totals.orders), prevLabel)}`,
    `• New customers: *${count(p.totals.newCustomers)}*  ·  Returning customers: *${count(p.totals.returningCustomers)}*`,
    `• Average order: ${aov(p) !== null ? money(aov(p)!) : 'n/a'}`,
    `• Ad spend: ${money(p.totals.spend)}  ·  Return on ad spend: *${p.blendedRoas !== null ? `$${p.blendedRoas.toFixed(2)}` : 'n/a'}* in sales for every $1 spent`,
  ]
  return lines.join('\n')
}

// ---------- delivery ----------

// Client-facing message outside the weekly update (goal hit, records, new
// winning ad): straight to the client channel if auto-send is on, otherwise
// posted on its own in the team channel to share. Same rule as the weekly
// client update.
// Client-facing messages are never colored: color bars mark team-only
// "tickets". Same for the client-ready copy posted in the team channel to
// forward.
export async function deliverClientMessage(clientId: string, text: string): Promise<'channel' | 'team' | 'skipped'> {
  const cfg = await getSlackConfig(clientId)
  if (cfg.clientUrl && cfg.clientAutoSend) {
    // Every message in the client channel @s the client (2026-12-11).
    await postSlack(cfg.clientUrl, `${await clientMention(clientId)} ${text}`)
    return 'channel'
  }
  if (!cfg.teamUrl) return 'skipped'
  await postSlack(cfg.teamUrl, '👇 _Client-ready version below: use "Share message" to send it to the client channel._')
  await postSlack(cfg.teamUrl, text)
  return 'team'
}

const joinSection = (s: SlackSection) => `${s.title}\n\n${s.body}`

export async function sendWeeklyUpdate(clientId: string, opts: { test?: boolean } = {}): Promise<{ team: boolean; client: 'channel' | 'team' | 'skipped' }> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) throw new Error('No team Slack webhook set for this client (Settings → Integrations → Alerts)')
  const u = await buildWeeklyUpdate(clientId)
  const testTag = opts.test ? '🧪 *TEST* (only posted here)  ' : ''
  // Scheduled updates @channel everyone in the channel (team side: everyone
  // with access; client side: the client). Tests never ping anyone. The
  // monthly recap follows as its own teal message, without a second ping.
  const ping = opts.test ? '' : '<!channel> '
  const weekly = SLACK_COLORS.weekly
  await postColored(cfg.teamUrl, { color: weekly, title: testTag + ping + u.team.title, body: u.team.body, images: u.teamImages })
  // A test never posts to the client's channel.
  // Client versions are plain (no color bar), wherever they're posted.
  if (cfg.clientUrl && cfg.clientAutoSend && !opts.test) {
    const at = await clientMention(clientId)
    await postSlack(cfg.clientUrl, `${at} ${joinSection(u.client)}`, u.clientImages)
    await postSlack(cfg.teamUrl, `_Client update for ${shortDate(u.week.from)} to ${shortDate(u.week.to)} was posted to the client channel._`)
    return { team: true, client: 'channel' }
  }
  // Separate messages so "Share message" forwards only the client text.
  await postSlack(cfg.teamUrl, `${testTag}👇 _Client-ready version below: use "Share message" to send it to the client channel._`)
  await postSlack(cfg.teamUrl, joinSection(u.client), u.clientImages)
  return { team: true, client: 'team' }
}

/** The monthly recap on the 1st: team (teal) and client versions, same delivery rules as the weekly update. */
export async function sendMonthlyRecap(clientId: string, opts: { test?: boolean } = {}): Promise<{ team: boolean; client: 'channel' | 'team' }> {
  const cfg = await getSlackConfig(clientId)
  if (!cfg.teamUrl) throw new Error('No team Slack webhook set for this client (Settings → Integrations → Alerts)')
  const u = await buildMonthlyRecap(clientId)
  const testTag = opts.test ? '🧪 *TEST* (only posted here)  ' : ''
  const ping = opts.test ? '' : '<!channel> '
  await postColored(cfg.teamUrl, { color: SLACK_COLORS.monthly, title: testTag + ping + u.team.title, body: u.team.body })
  if (cfg.clientUrl && cfg.clientAutoSend && !opts.test) {
    await postSlack(cfg.clientUrl, `${await clientMention(clientId)} ${joinSection(u.client)}`)
    await postSlack(cfg.teamUrl, `_Client recap for ${monthName(u.month.from)} was posted to the client channel._`)
    return { team: true, client: 'channel' }
  }
  await postSlack(cfg.teamUrl, `${testTag}👇 _Client-ready version below: use "Share message" to send it to the client channel._`)
  await postSlack(cfg.teamUrl, joinSection(u.client))
  return { team: true, client: 'team' }
}
