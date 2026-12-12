import { db } from '../db'
import { computeTrueProfit, MarginConfig } from './margin'
import { getPaceReport, PacePeriod } from './pace'
import { addDays, getWindowPerformance, normPlatform, revenueOf, roasOf, salesOf, todayIn } from './recommendations/performance'
import { closeResolved, getLiveMeta } from './liveAds'
import { chartImage, COLORS, dayLabel, SlackImage } from './slackCharts'
import { listRecItems, recBlocks } from './recActions'
import { listWinningAds, offerBlocks } from './creativeTesting/variations'
import { addTodos, countOpenTodos, isCarried, listOpenTodos, openTodoBlock, PRIORITIES, previewTodoBlock, TodoPriority } from './briefTodos'

// Morning brief layout (2026-12-09). The overnight agent decides WHAT matters
// (headline, to-dos, ad notes); Kado fills in every number and draws the
// layout and charts, so briefs look the same every day and the numbers can't
// drift from Kado's own. Posted to the client's TEAM channel only.

export interface BriefTodo {
  who: string
  text: string
  /** Defaults to medium. Within a priority, the list order is the agent's. */
  priority?: TodoPriority
}
export interface BriefAd {
  name: string
  note: string
}
export interface BriefInput {
  date?: string
  headline?: string
  todo?: BriefTodo[]
  ads?: BriefAd[]
}

export interface BuiltBrief {
  title: string
  /** Plain-text version: the Slack fallback and what the reviewer reads. */
  body: string
  blocks: unknown[]
  images: SlackImage[]
}

const LIMITS = { todo: 20, ads: 5, who: 40, text: 400, name: 120, note: 300, headline: 200 }
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** Validates the agent's part. Returns an error message, or null when fine. */
export function validateBriefInput(b: BriefInput | undefined): string | null {
  if (!b || typeof b !== 'object') return 'JSON body required'
  if (b.date !== undefined && (typeof b.date !== 'string' || !DATE_RE.test(b.date))) return 'date must be YYYY-MM-DD'
  if (b.headline !== undefined && (typeof b.headline !== 'string' || b.headline.length > LIMITS.headline)) {
    return `headline must be text up to ${LIMITS.headline} chars`
  }
  const todo = b.todo ?? []
  if (!Array.isArray(todo) || todo.length > LIMITS.todo) return `todo must be a list of up to ${LIMITS.todo}`
  for (const t of todo) {
    if (!t || typeof t.who !== 'string' || typeof t.text !== 'string' || !t.who.trim() || !t.text.trim()) return 'each todo needs who and text'
    if (t.who.length > LIMITS.who || t.text.length > LIMITS.text) return `todo who up to ${LIMITS.who}, text up to ${LIMITS.text} chars`
    if (t.priority !== undefined && !PRIORITIES.includes(t.priority)) return `todo priority must be one of ${PRIORITIES.join(', ')}`
  }
  const ads = b.ads ?? []
  if (!Array.isArray(ads) || ads.length > LIMITS.ads) return `ads must be a list of up to ${LIMITS.ads}`
  for (const a of ads) {
    if (!a || typeof a.name !== 'string' || typeof a.note !== 'string' || !a.name.trim() || !a.note.trim()) return 'each ad needs name and note'
    if (a.name.length > LIMITS.name || a.note.length > LIMITS.note) return `ad name up to ${LIMITS.name}, note up to ${LIMITS.note} chars`
  }
  return null
}

// ---------- formatting ----------

/** Agent text is shown as-is, but can't create links or @-mentions. */
export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`
const count = (v: number) => Math.round(v).toLocaleString('en-US')
const roasX = (v: number | null) => (v === null || !Number.isFinite(v) ? 'n/a' : `${v.toFixed(2)}x`)

/** "▲ 7%", "▼ 33%", "• flat", or "" when there's nothing to compare to. */
export function arrow(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return ''
  if (Math.abs(p) < 1) return '• flat'
  return `${p > 0 ? '▲' : '▼'} ${Math.abs(Math.round(p))}%`
}

function pct(now: number, before: number): number | null {
  return before === 0 ? null : ((now - before) / Math.abs(before)) * 100
}

function longDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))
}
function shortDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))
}

const field = (label: string, value: string, change = '') => ({
  type: 'mrkdwn',
  text: `*${label}*\n${value}${change ? `   ${change}` : ''}`,
})
const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } })
const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] })
const divider = { type: 'divider' }

// ---------- build ----------

// Ads chart: tag Meta ads that are off now (2026-12-11). The chart covers the
// last 7 days, so an ad turned off a few days ago still shows its spend there;
// the tag says it is already off. Null liveIds (Meta unreachable) tags nothing.
export function chartAdName(name: string, platform: string, adId: string | null, liveIds: Set<string> | null): string {
  if (!liveIds || !adId || normPlatform(platform) !== 'facebook' || liveIds.has(adId)) return name
  return `[OFF] ${name}`
}

export async function buildDailyBrief(
  clientId: string,
  input: BriefInput,
  opts: { persist: boolean } = { persist: false }
): Promise<BuiltBrief | null> {
  const { rows } = await db.query<MarginConfig & { name: string; timezone: string | null }>(
    `SELECT name, timezone, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
    [clientId]
  )
  const client = rows[0]
  if (!client) return null
  const day = input.date ?? addDays(todayIn(client.timezone), -1)
  const weekFrom = addDays(day, -6)
  const monthStart = `${day.slice(0, 7)}-01`

  // Sequential on purpose: the DB pool is small (see db/index.ts).
  const dayPace = await getPaceReport(clientId, day, day, 'days')
  const weekPace = await getPaceReport(clientId, weekFrom, day, 'days')
  const monthPace = await getPaceReport(clientId, monthStart, day, 'months')
  const perf = await getWindowPerformance(clientId, weekFrom, day)
  // Ads turned off, budgets changed and to-dos already dealt with since the
  // last check drop out before anything is counted and listed.
  const live = await getLiveMeta(clientId)
  const liveIds = live?.ads ?? null
  await closeResolved(clientId, live)
  const { rows: recRows } = await db.query<{ kind: string; n: string }>(
    `SELECT 'pause' AS kind, COUNT(*) n FROM pause_candidates WHERE client_id = $1 AND status = 'pending'
     UNION ALL SELECT 'budget', COUNT(*) FROM budget_reallocation_suggestions WHERE client_id = $1 AND status = 'pending'
     UNION ALL SELECT 'fatigue', COUNT(*) FROM creative_fatigue_signals WHERE client_id = $1 AND status = 'active'`,
    [clientId]
  )
  const { rows: tracking } = await db.query<{ message: string }>(
    `SELECT message FROM tracking_health_signals
     WHERE client_id = $1 AND status = 'active' AND created_at > NOW() - INTERVAL '7 days'
     ORDER BY severity, created_at`,
    [clientId]
  )

  const y: PacePeriod = dayPace.current
  const yb: PacePeriod = dayPace.previous
  const w: PacePeriod = weekPace.current
  const wb: PacePeriod = weekPace.previous
  const m: PacePeriod = monthPace.current
  const aov = (p: PacePeriod) => (p.totals.orders > 0 ? p.totals.revenue / p.totals.orders : null)
  const yAov = aov(y)
  const ybAov = aov(yb)

  const title = `:sunny: *${esc(client.name)}* · Morning brief · ${longDate(day)}`
  const blocks: unknown[] = []
  const text: string[] = []

  // Headline
  if (input.headline?.trim()) {
    blocks.push(section(`_${esc(input.headline.trim())}_`))
    text.push(input.headline.trim(), '')
  }

  // To do (priority, 2026-12-10): first what's still open from earlier days
  // (red dot if it was high priority, yellow otherwise; highest priority and
  // oldest first), then today's new ones in priority order. A real post saves
  // the new ones so they get checkboxes; a dry run only previews them.
  const rankOf = (p: TodoPriority) => PRIORITIES.indexOf(p)
  const newTodos = (input.todo ?? [])
    .map((t, i) => ({ who: t.who.trim(), text: t.text.trim(), priority: t.priority ?? ('medium' as TodoPriority), i }))
    .sort((a, b) => rankOf(a.priority) - rankOf(b.priority) || a.i - b.i)
    .map(({ who, text, priority }) => ({ who, text, priority }))
  if (opts.persist) await addTodos(clientId, day, newTodos)
  const open = await listOpenTodos(clientId, undefined, day)
  const totalOpen = await countOpenTodos(clientId)
  const openKeys = new Set(open.map((t) => t.text.trim().toLowerCase()))
  const previews = opts.persist ? [] : newTodos.filter((t) => !openKeys.has(t.text.toLowerCase()))
  const carried = open.filter((t) => isCarried(t, day))
  const fresh = open.filter((t) => !isCarried(t, day))
  blocks.push(section(`*:white_check_mark: To do*${totalOpen + previews.length ? '' : '\nNothing open. Nice.'}`))
  if (carried.length) {
    blocks.push(context('*Still open from earlier days*  ·  :red_circle: was high priority  ·  :large_yellow_circle: medium or low'))
    for (const t of carried) blocks.push(openTodoBlock(t, day))
    if (fresh.length + previews.length) blocks.push(context('*Today, in priority order*  ·  :small_red_triangle: high priority'))
  }
  for (const t of fresh) blocks.push(openTodoBlock(t, day))
  for (const t of previews) blocks.push(previewTodoBlock(t))
  if (totalOpen > open.length) blocks.push(context(`+${totalOpen - open.length} more open, lower priority`))
  const tag = (p: TodoPriority) => (p === 'high' ? '[HIGH] ' : '')
  text.push(
    'To do',
    ...carried.map((t) => `- [ ] ${t.priority === 'high' ? '(red) ' : '(yellow) '}${t.who}: ${t.text} (from ${shortDate(t.first_brief_date)})`),
    ...fresh.map((t) => `- [ ] ${tag(t.priority)}${t.who}: ${t.text}`),
    ...previews.map((t) => `- [ ] ${tag(t.priority)}${t.who}: ${t.text} (new)`),
    ...(totalOpen + previews.length ? [] : ['- Nothing open.']),
    ''
  )

  // Yesterday
  blocks.push(divider)
  blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: `*:bar_chart: Yesterday* · ${shortDate(day)} vs ${shortDate(addDays(day, -1))}` },
    fields: [
      field('Revenue', money(y.totals.revenue), arrow(dayPace.change.revenue)),
      field('Orders', count(y.totals.orders), arrow(dayPace.change.orders)),
      field('Ad spend', money(y.totals.spend), arrow(dayPace.change.spend)),
      field('ROAS', roasX(y.blendedRoas), yb.blendedRoas !== null ? `was ${roasX(yb.blendedRoas)}` : ''),
      field('Profit', money(y.totals.profit), arrow(dayPace.change.profit)),
      field('Avg order', yAov !== null ? money(yAov) : 'n/a', yAov !== null && ybAov !== null ? arrow(pct(yAov, ybAov)) : ''),
    ],
  })
  const weekLine =
    `*Last 7 days* vs the 7 before:  revenue ${money(w.totals.revenue)} ${arrow(weekPace.change.revenue)}  ·  ` +
    `orders ${count(w.totals.orders)} ${arrow(weekPace.change.orders)}  ·  ` +
    `spend ${money(w.totals.spend)} ${arrow(weekPace.change.spend)}  ·  ROAS ${roasX(w.blendedRoas)} (was ${roasX(wb.blendedRoas)})`
  blocks.push(context(weekLine))
  text.push(
    `Yesterday (${shortDate(day)}): revenue ${money(y.totals.revenue)} ${arrow(dayPace.change.revenue)}, orders ${count(y.totals.orders)}, ` +
      `ad spend ${money(y.totals.spend)}, ROAS ${roasX(y.blendedRoas)}, profit ${money(y.totals.profit)}`,
    `Last 7 days: revenue ${money(w.totals.revenue)} ${arrow(weekPace.change.revenue)}, ROAS ${roasX(w.blendedRoas)} (was ${roasX(wb.blendedRoas)})`,
    ''
  )

  const images: SlackImage[] = []
  const days = weekPace.daily.filter((d) => d.date <= day).slice(-14)
  const trend =
    days.length > 1
      ? chartImage(
          {
            k: 'bars',
            t: 'Last 14 days',
            s: 'Revenue vs ad spend by day',
            l: days.map((d) => dayLabel(d.date)),
            series: [
              { n: 'Revenue', c: COLORS.revenue, v: days.map((d) => d.revenue) },
              { n: 'Ad spend', c: COLORS.spend, v: days.map((d) => d.spend) },
            ],
          },
          `${client.name}: revenue and ad spend, last 14 days`
        )
      : null
  if (trend) {
    blocks.push({ type: 'image', image_url: trend.url, alt_text: trend.alt })
    images.push(trend)
  }

  // Month so far
  const g = monthPace.goal
  const goalText = g
    ? `${money(g.soFar)} of ${money(g.monthly)} (${Math.round(g.pctOfGoal)}%) · ${g.status.replace('_', ' ')}`
    : 'No goal set in Kado'
  blocks.push(divider)
  blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: `*:calendar: Month so far* · ${shortDate(monthStart)} to ${shortDate(day)}` },
    fields: [
      field('Revenue', money(m.totals.revenue)),
      field('Ad spend', money(m.totals.spend)),
      field('ROAS', roasX(m.blendedRoas)),
      field('Goal', goalText),
    ],
  })
  text.push(`Month so far: revenue ${money(m.totals.revenue)}, spend ${money(m.totals.spend)}, ROAS ${roasX(m.blendedRoas)}. Goal: ${goalText}`, '')

  // Winning ads: Kado lists them itself with their numbers and the buttons to
  // make new versions. The agent's notes below cover the rest.
  const recItems = await listRecItems(clientId)
  const tiredIds = new Set(recItems.flatMap((r) => (r.adId ? [r.adId] : [])))
  const winners = await listWinningAds(clientId, tiredIds, live).catch((err) => {
    console.error('[brief] winning ads failed', err)
    return []
  })
  if (winners.length) {
    blocks.push(divider)
    winners.forEach((a, i) => {
      const head = i ? '' : '*:trophy: Winning ads*\n'
      blocks.push(section(`${head}\`${esc(a.name)}\`\n${a.lines.map(esc).join('\n')}`.slice(0, 2900)), ...offerBlocks(a.offer))
    })
    text.push('Winning ads')
    for (const a of winners) {
      text.push(`- ${a.name}`, ...a.lines)
      if (a.offer?.daily.length) text.push(`To do: make new versions? Suggested ${a.offer.suggested}. Extra budget a day for 7 days: ${a.offer.daily.map((d, i) => `${i + 1} = $${d}`).join(', ')}`)
    }
    text.push('')
  }

  // Ads
  const won = new Set(winners.map((a) => a.name.trim().toLowerCase()))
  const ads = (input.ads ?? []).filter((a) => !won.has(a.name.trim().toLowerCase()))
  if (ads.length) {
    blocks.push(divider)
    blocks.push(section(`*:dart: Ads to look at*\n${ads.map((a) => `• \`${esc(a.name.trim())}\` · ${esc(a.note.trim())}`).join('\n')}`))
    text.push('Ads to look at', ...ads.map((a) => `- ${a.name}: ${a.note}`), '')
  }
  const adRows = [...perf.ads.values()].map((e) => {
    const revenue = revenueOf(e)
    return {
      name: chartAdName(e.adName ?? e.adId ?? '(unnamed ad)', e.platform, e.adId, liveIds),
      spend: e.spend,
      roas: roasOf(e),
      profit: computeTrueProfit(client, revenue, e.spend, Math.round(salesOf(e))).trueProfit,
    }
  })
  const top = adRows.filter((a) => a.profit > 0).sort((a, b) => b.profit - a.profit).slice(0, 3)
  const losing = adRows.filter((a) => a.spend >= 50 && a.profit < 0).sort((a, b) => a.profit - b.profit).slice(0, 2)
  const adChart =
    top.length + losing.length > 0
      ? chartImage(
          {
            k: 'hbars',
            t: 'Ads by profit, last 7 days',
            s: 'Top earners and money losers',
            c: COLORS.profit,
            nc: COLORS.loss,
            rows: [...top, ...losing].map((a) => ({ n: a.name, v: a.profit, sub: `${money(a.spend)} spend · ${roasX(a.roas)} ROAS` })),
          },
          `${client.name}: ads by profit, last 7 days`
        )
      : null
  if (adChart) {
    if (!ads.length) blocks.push(divider)
    blocks.push({ type: 'image', image_url: adChart.url, alt_text: adChart.alt })
    images.push(adChart)
  }

  // Tracking problems (only when there are any)
  if (tracking.length) {
    blocks.push(divider)
    blocks.push(section(`*:warning: Tracking*\n${tracking.map((t) => `• ${esc(t.message)}`).join('\n')}`))
    text.push('Tracking', ...tracking.map((t) => `- ${t.message}`), '')
  }

  // Waiting on the team + link
  const recs = Object.fromEntries(recRows.map((r) => [r.kind, Number(r.n)]))
  const waiting = [
    recs.pause ? `${recs.pause} pause` : '',
    recs.budget ? `${recs.budget} budget` : '',
    recs.fatigue ? `${recs.fatigue} fatigue` : '',
  ].filter(Boolean)
  const base = (process.env.DASHBOARD_URL ?? '').trim().replace(/\/+$/, '')
  const link = /^https:\/\//.test(base) ? `<${base}/clients/${clientId}|Open in Kado>` : ''
  const footer = [waiting.length ? `:hourglass_flowing_sand: Waiting in Kado: ${waiting.join(' · ')}` : 'Nothing waiting in Kado', link]
    .filter(Boolean)
    .join('   ·   ')
  // Each pause recommendation and tired creative, with Turn off (asks first) and Dismiss.
  if (recItems.length) {
    blocks.push(divider)
    blocks.push(section('*:hourglass_flowing_sand: Your call* (admins and media buyers)'))
    for (const r of recItems) blocks.push(...recBlocks(r))
    text.push('Your call', ...recItems.map((r) => `- ${r.kind === 'p' ? 'Pause?' : r.kind === 'b' ? 'Raise budget?' : r.kind === 'd' ? 'Cut budget?' : r.kind === 's' ? 'Shift budget?' : 'Tired creative'} ${r.adName}: ${r.why}`), '')
  }
  blocks.push(divider)
  blocks.push(context(footer))
  text.push(waiting.length ? `Waiting in Kado: ${waiting.join(', ')}` : 'Nothing waiting in Kado')

  // Slack takes 50 blocks and the title is one. A huge brief drops the new
  // version buttons first, so it still posts with its layout.
  const fits = blocks.length < 50 ? blocks : blocks.filter((b) => !/^var(act)?:/.test((b as { block_id?: string }).block_id ?? ''))
  return { title, body: text.join('\n').trim(), blocks: fits, images }
}
