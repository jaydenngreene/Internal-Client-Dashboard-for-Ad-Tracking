import { db } from '../db'
import { getMetaTimezone } from './metrics/metaTimezone'
import { ROAS_LABEL } from './metrics/roas'
import { computeTrueProfit, MarginConfig } from './margin'
import { getPaceReport, isLeadBusiness, leadKey, PacePeriod } from './pace'
import { addDays, getWindowPerformance, normPlatform, revenueOf, roasOf, salesOf, todayIn } from './recommendations/performance'
import { closeResolved, getLiveMeta } from './liveAds'
import { chartImage, COLORS, dayLabel, SlackImage } from './slackCharts'
import { cardWhy, listRecItems, recBlocks, RecItem, RecKind } from './recActions'
import { listWinningAds, offerBlocks, WinningAd } from './creativeTesting/variations'
import { claimedThisWeek, DiagIssue, evaluateDiagnostics, loadDiagnosticData, mondayOf } from './diagnosticAlerts'
import { limitedCardBlocks, listLimitedCards } from './learningLimited'
import { addTodos, countOpenTodos, isCarried, listOpenTodos, openTodoBlocks, PRIORITIES, previewTodoBlock, StoredTodo, TodoPriority } from './briefTodos'
import { asksTurnOff, MAX_OFF_TARGETS, OffTarget, resolveOffTargets } from './todoOff'
import { getDecisionSourceState, latestEvaluation } from './rulebook/store'
import { SOURCE_LABEL, type DecisionSource } from './rulebook/source'
import { BREAK_EVEN_UNKNOWN } from './rulebook/explain'
import { getHeadroom, pacingNote } from './budgetAware'
import { getCostReport } from './costs/report'

// Morning brief layout (2026-12-09). The overnight agent decides WHAT matters
// (headline, to-dos, ad notes); Kado fills in every number and draws the
// layout and charts, so briefs look the same every day and the numbers can't
// drift from Kado's own. Posted to the client's TEAM channel only.
//
// One reading order, every day (2026-12-12, Jayden: a real brief, not stats
// pasted three times):
//   1. the headline, and anything that makes the numbers untrustworthy
//   2. the numbers
//   3. Decide: every budget, turn-off and new-version call, one numbered list
//      with buttons, money leaks first. An ad or ad set appears here once.
//   4. To do: work that needs a person outside Slack, with checkboxes
//   5. Watch: nothing to do yet
//   6. charts
// Whatever is under Decide is left out of To do and Watch.

export interface BriefTodo {
  who: string
  text: string
  /** Defaults to medium. Within a priority, the list order is the agent's. */
  priority?: TodoPriority
  /** Ad or ad set ids this to-do says to turn off: it gets a Turn off button. */
  turnOff?: string[]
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
  /** To-dos left out because Decide already has a button for them. */
  leftOut: string[]
  /** Turn-off to-dos sent without turnOff ids, so they have no button. */
  noButton: string[]
}

const LIMITS = { todo: 20, ads: 5, who: 40, text: 240, name: 120, note: 200, headline: 200 }
/** Slack takes 50 blocks a message; the rest are counted in one line. */
const SHOW_TODOS = 15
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
    if (t.turnOff !== undefined && (!Array.isArray(t.turnOff) || !t.turnOff.length || t.turnOff.length > MAX_OFF_TARGETS || t.turnOff.some((x) => typeof x !== 'string' || !/^\d{5,25}$/.test(x)))) {
      return `todo turnOff must be 1 to ${MAX_OFF_TARGETS} Meta ad or ad set ids`
    }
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

// ---------- what goes where ----------

const DECIDE_ORDER: RecKind[] = ['p', 'd', 's', 'f', 'b']
const DECIDE_TEXT: Record<RecKind, string> = { p: 'Turn off?', d: 'Cut budget?', s: 'Shift budget?', f: 'Tired ad', b: 'Raise budget?' }

/** Stop losses first, then shifts, tired ads and raises. */
export const decideOrder = (items: RecItem[]) => [...items].sort((a, b) => DECIDE_ORDER.indexOf(a.kind) - DECIDE_ORDER.indexOf(b.kind))

const ACTION = /turn (it|them|this|off)|\bpause|\braise|\bcut\b|\bscale|budget|variation|new version/i

/**
 * Does a to-do ask for something Decide already has a button for? True when
 * the first ad or ad set it names is under Decide and it's that kind of work.
 */
export function coveredByDecide(text: string, decideNames: Set<string>): boolean {
  const first = (text.match(/[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+/) ?? [])[0]?.toLowerCase()
  return !!first && decideNames.has(first) && ACTION.test(text)
}

/** Checks every to-do's turnOff ids against the client's own ads. Returns an error message, or null when fine. */
export async function checkTurnOffs(clientId: string, input: BriefInput): Promise<string | null> {
  for (const t of input.todo ?? []) {
    if (!t.turnOff) continue
    const r = await resolveOffTargets(clientId, t.turnOff, t.text)
    if ('error' in r) return r.error
  }
  return null
}

// ---------- build ----------

// Ads chart: tag Meta ads that are off now (2026-12-11). The chart covers the
// last 7 days, so an ad turned off a few days ago still shows its spend there;
// the tag says it is already off. Null liveIds (Meta unreachable) tags nothing.
export function chartAdName(name: string, platform: string, adId: string | null, liveIds: Set<string> | null): string {
  if (!liveIds || !adId || normPlatform(platform) !== 'facebook' || liveIds.has(adId)) return name
  return `[OFF] ${name}`
}

/** The brief's rulebook lines: source, tracking warning, break-even note, stale verdicts. Pure. */
export function rulebookLines(
  state: { source: DecisionSource; ratio: number | null } | null,
  evaluation: { asOf: string; target: { breakEvenKnown?: boolean } | null } | null,
  today: string
): { warning: string | null; lines: string[] } {
  const source: DecisionSource = state?.source ?? 'kado'
  const lines = [`Decisions use ${SOURCE_LABEL[source]}; ${SOURCE_LABEL[source === 'kado' ? 'meta' : 'kado']} shown beside.`]
  let warning: string | null = null
  if (source === 'meta') {
    const pct = state?.ratio !== null && state?.ratio !== undefined ? `${Math.round(state.ratio * 100)}%` : 'under half'
    warning = `Tracking check: Kado tracked ${pct} of Meta's purchases over 7 days, so Meta's numbers decide until it's back to 50%.`
  }
  if (evaluation?.target && evaluation.target.breakEvenKnown === false) lines.push(BREAK_EVEN_UNKNOWN)
  if (!evaluation || evaluation.asOf !== today) {
    lines.push(`No rulebook verdicts for today yet${evaluation ? ` (last ${evaluation.asOf})` : ''}: no turn off, cut or raise buttons until they run.`)
  }
  return { warning, lines }
}

export async function buildDailyBrief(
  clientId: string,
  input: BriefInput,
  opts: { persist: boolean } = { persist: false }
): Promise<BuiltBrief | null> {
  const { rows } = await db.query<MarginConfig & { name: string; niche: string | null }>(
    `SELECT name, niche, cogs_percent, payment_fee_percent, fulfillment_cost_flat FROM clients WHERE id = $1`,
    [clientId]
  )
  const client = rows[0]
  if (!client) return null
  const day = input.date ?? addDays(todayIn(), -1)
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
  const title = `:sunny: *${esc(client.name)} brief* · results for ${longDate(day)}`
  const blocks: unknown[] = []
  const text: string[] = []

  // 1. Headline, then anything that makes today's numbers untrustworthy.
  if (input.headline?.trim()) {
    blocks.push(section(`*${esc(input.headline.trim())}*`))
    text.push(input.headline.trim(), '')
  }
  if (tracking.length) {
    blocks.push(section(`:warning: *Tracking problem, so read today's numbers with care*\n${tracking.map((t) => `• ${esc(t.message)}`).join('\n')}`))
    text.push('Tracking problem', ...tracking.map((t) => `- ${t.message}`), '')
  }

  // The one rulebook (2026-12-14): which numbers decided today, the tracking
  // warning when Kado is missing sales, and the break-even note.
  const [sourceState, evaluation] = await Promise.all([getDecisionSourceState(clientId), latestEvaluation(clientId)])
  const rb = rulebookLines(sourceState, evaluation, todayIn('America/New_York'))
  if (rb.warning) {
    blocks.push(section(`:warning: *${esc(rb.warning)}*`))
    text.push(rb.warning, '')
  }
  if (rb.lines.length) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: rb.lines.map(esc).join('\n') }] })
    text.push(...rb.lines, '')
  }
  // Real costs (fix/costs): which break-even was used, units with a Shopify
  // cost, top products with no cost (5 at most, "+N more"), missing scopes.
  const leadBiz = isLeadBusiness(client.niche)
  const costLines = leadBiz ? [] : (await getCostReport(clientId, evaluation?.target ?? null).catch((err) => {
    console.error('[brief] cost report failed', err)
    return null
  }))?.lines ?? []
  if (costLines.length) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: costLines.map(esc).join('\n') }] })
    text.push(...costLines, '')
  }

  // 2. The numbers. With no costs saved, "profit" is only sales minus ad spend, so it says that.
  const hasCosts = [client.cogs_percent, client.payment_fee_percent, client.fulfillment_cost_flat].some((v) => Number(v) > 0)
  const profitLabel = hasCosts ? 'Profit' : 'Sales minus ad spend'
  const orders = (n: number) => `${count(n)} order${Math.round(n) === 1 ? '' : 's'}`
  // Lead, call, SaaS and info clients (2026-12-26): leads, cost per lead and booked calls, not store sales.
  const lk = leadKey(weekPace.periods)
  const cplOf = (p: PacePeriod) => (p.totals[lk] > 0 ? money(p.totals.spend / p.totals[lk]) : 'n/a')
  const leadsText = (p: PacePeriod) => `${count(p.totals[lk])} lead${Math.round(p.totals[lk]) === 1 ? '' : 's'}${lk === 'metaLeads' ? ' (Meta)' : ''}`
  if (leadBiz) blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: `*Yesterday* vs the day before` },
    fields: [
      field('Leads', leadsText(y), arrow(dayPace.change[lk])),
      field('Cost per lead', cplOf(y), yb.totals[lk] > 0 ? `was ${cplOf(yb)}` : ''),
      field('Booked calls (Meta)', count(y.totals.bookedCalls), arrow(dayPace.change.bookedCalls)),
      field('Ad spend', money(y.totals.spend), arrow(dayPace.change.spend)),
    ],
  })
  else blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: `*Yesterday* vs the day before` },
    fields: [
      field('Sales', `${money(y.totals.revenue)} · ${orders(y.totals.orders)}`, arrow(dayPace.change.revenue)),
      field('Ad spend', money(y.totals.spend), arrow(dayPace.change.spend)),
      field(ROAS_LABEL.mer, roasX(y.blendedRoas), yb.blendedRoas !== null ? `was ${roasX(yb.blendedRoas)}` : ''),
      field(profitLabel, money(y.totals.profit), arrow(dayPace.change.profit)),
    ],
  })
  const weekText = leadBiz
    ? `${leadsText(w)} ${arrow(weekPace.change[lk])} · ${cplOf(w)} per lead (was ${cplOf(wb)}) · ${count(w.totals.bookedCalls)} booked calls · ${money(w.totals.spend)} spend ${arrow(weekPace.change.spend)}`
    : `${money(w.totals.revenue)} sales ${arrow(weekPace.change.revenue)} · ${money(w.totals.spend)} spend ${arrow(weekPace.change.spend)} · ${ROAS_LABEL.mer} ${roasX(w.blendedRoas)} (was ${roasX(wb.blendedRoas)})`
  const g = monthPace.goal
  const monthText = leadBiz
    ? `${leadsText(m)} · ${cplOf(m)} per lead · ${count(m.totals.bookedCalls)} booked calls · ${money(m.totals.spend)} spend`
    : `${money(m.totals.revenue)} sales · ${money(m.totals.spend)} spend · ${ROAS_LABEL.mer} ${roasX(m.blendedRoas)}` +
    (g ? ` · ${Math.round(g.pctOfGoal)}% of the ${money(g.monthly)} goal, ${g.status.replace('_', ' ')}` : '')
  // Monthly ad budget pacing (2026-12-14, SOP 7b, lib/budgetAware.ts).
  const pacing = await getHeadroom(clientId).then(pacingNote).catch(() => null)
  blocks.push(section(`*Last 7 days:* ${weekText}\n*Month so far:* ${monthText}${pacing ? `\n${esc(pacing)}` : ''}`))
  text.push(
    leadBiz
      ? `Yesterday (${shortDate(day)}): ${leadsText(y)}, ${cplOf(y)} per lead, ${count(y.totals.bookedCalls)} booked calls, ${money(y.totals.spend)} ad spend`
      : `Yesterday (${shortDate(day)}): ${money(y.totals.revenue)} sales, ${orders(y.totals.orders)}, ${money(y.totals.spend)} ad spend, ${ROAS_LABEL.mer} ${roasX(y.blendedRoas)}, ${profitLabel.toLowerCase()} ${money(y.totals.profit)}`,
    `Last 7 days: ${weekText}`,
    `Month so far: ${monthText}`,
    ...(pacing ? [pacing] : []),
    ''
  )

  // 3. Decide: one numbered list, each ad or ad set once.
  const recItems = decideOrder(await listRecItems(clientId))
  const recAdIds = new Set(recItems.flatMap((r) => (r.adId ? [r.adId] : [])))
  const winners = await listWinningAds(clientId, recAdIds, live).catch((err): WinningAd[] => {
    console.error('[brief] winning ads failed', err)
    return []
  })
  const recNames = new Set(recItems.flatMap((r) => (r.pair ? [r.pair.from.name, r.pair.to.name] : [r.adName])).map((n) => n.trim().toLowerCase()))
  const offers = winners.filter((a) => a.offer?.daily.length && !recNames.has(a.name.trim().toLowerCase()))
  const resting = winners.filter((a) => !offers.includes(a))
  // Learning Limited ad sets (lib/learningLimited.ts): Combine / Raise / Widen buttons.
  const limited = (await listLimitedCards(clientId).catch((err) => {
    console.error('[brief] learning limited cards failed', err)
    return []
  })).filter((c) => !recNames.has(c.adset.name.trim().toLowerCase()))
  const decideNames = new Set([...recNames, ...offers.map((a) => a.name.trim().toLowerCase()), ...limited.map((c) => c.adset.name.trim().toLowerCase())])
  const decisions = recItems.length + offers.length + limited.length
  if (decisions) {
    blocks.push(divider, section(`*:point_right: Decide* (${decisions})`))
    text.push(`Decide (${decisions})`)
    let n = 0
    for (const r of recItems) {
      const [head, ...rest] = recBlocks(r) as { text: { text: string } }[]
      n++
      blocks.push({ ...head, text: { ...head.text, text: `*${n}.* ${head.text.text}` } }, ...rest)
      text.push(`${n}. ${DECIDE_TEXT[r.kind]} ${r.adName}: ${cardWhy(r)}`)
    }
    for (const a of offers) {
      n++
      const o = a.offer!
      blocks.push(section(`*${n}.* *Winning ad* \`${esc(a.name)}\`\n${a.lines.map(esc).join('\n')}`.slice(0, 2900)), ...offerBlocks(o))
      text.push(`${n}. Winning ad ${a.name}. Make new versions? Suggested ${o.suggested} at $${o.daily[(o.suggested ?? 1) - 1]}/day extra`, ...a.lines)
    }
    for (const c of limited) {
      n++
      const [head, ...rest] = limitedCardBlocks(c.adset, c.suggestion) as { text: { text: string } }[]
      blocks.push({ ...head, text: { ...head.text, text: `*${n}.* ${head.text.text}` } }, ...rest)
      text.push(`${n}. Learning Limited ${c.adset.name}: Kado suggests ${c.suggestion.fix}. ${c.suggestion.why}`)
    }
    text.push('')
  }
  if (resting.length) {
    const line = resting.map((a) => `\`${esc(a.name)}\`${a.offer?.note ? ` (${esc(a.offer.note.replace(/ Kado only makes.*$/, '').replace(/\.$/, ''))})` : ''}`).join(' · ')
    if (!decisions) blocks.push(divider)
    blocks.push(context(`:trophy: *Also winning, leave running:* ${line}`))
    text.push(`Also winning, leave running: ${line}`, '')
  }

  // 4. To do: open ones from earlier days first (red was high priority), then
  // today's in priority order. A real post saves the new ones so they get
  // checkboxes; a dry run only previews them.
  const rankOf = (p: TodoPriority) => PRIORITIES.indexOf(p)
  const asked = (input.todo ?? []).map((t, i) => ({ who: t.who.trim(), text: t.text.trim(), priority: t.priority ?? ('medium' as TodoPriority), i }))
  const leftOut = asked.filter((t) => coveredByDecide(t.text, decideNames)).map((t) => t.text)
  const noButton: string[] = []
  const targetsOf = new Map<string, OffTarget[]>()
  for (const t of input.todo ?? []) {
    const text = t.text.trim()
    if (leftOut.includes(text)) continue
    const r = t.turnOff ? await resolveOffTargets(clientId, t.turnOff, text) : null
    if (r && 'targets' in r) targetsOf.set(text, r.targets)
    else if (asksTurnOff(text)) noButton.push(text)
  }
  const newTodos = asked
    .filter((t) => !leftOut.includes(t.text))
    .sort((a, b) => rankOf(a.priority) - rankOf(b.priority) || a.i - b.i)
    .map(({ who, text, priority }) => ({ who, text, priority, offTargets: targetsOf.get(text) ?? null }))
  if (opts.persist) await addTodos(clientId, day, newTodos)
  const listed = await listOpenTodos(clientId, SHOW_TODOS, day)
  // Decide already has the button for this ad: show it there, not twice.
  const open = listed.filter((t) => !t.off_targets?.length || !t.off_targets.every((x) => decideNames.has(x.name.trim().toLowerCase())))
  const totalOpen = (await countOpenTodos(clientId)) - (listed.length - open.length)
  const openKeys = new Set(open.map((t) => t.text.trim().toLowerCase()))
  const previews = opts.persist ? [] : newTodos.filter((t) => !openKeys.has(t.text.toLowerCase()))
  const total = totalOpen + previews.length
  const carried = open.filter((t) => isCarried(t, day))
  const fresh = open.filter((t) => !isCarried(t, day))
  const shown: StoredTodo[] = []
  let used = 0
  if (total) {
    blocks.push(divider, section(`*:white_check_mark: To do* (${total})`))
    // Room for the rest of the brief: watch, charts and the footer.
    const room = 49 - blocks.length - 10
    for (const t of [...carried, ...fresh]) {
      const b = openTodoBlocks(t, day)
      if (shown.length >= 3 && used + b.length > room) break
      blocks.push(...b)
      used += b.length
      shown.push(t)
    }
    for (const t of previews) blocks.push(previewTodoBlock(t))
    if (totalOpen > shown.length) blocks.push(context(`+${totalOpen - shown.length} more open. They show up as these get done.`))
  }
  const button = (x?: OffTarget[] | null) => (x?.length ? ` [Turn off button: ${x.map((o) => o.name).join(', ')}]` : '')
  const tag = (p: TodoPriority) => (p === 'high' ? '[HIGH] ' : '')
  if (total) {
    text.push(
      `To do (${total})`,
      ...carried.map((t) => `- [ ] ${tag(t.priority)}${t.who}: ${t.text}${button(t.off_targets)} (since ${shortDate(t.first_brief_date)})`),
      ...fresh.map((t) => `- [ ] ${tag(t.priority)}${t.who}: ${t.text}${button(t.off_targets)}`),
      ...previews.map((t) => `- [ ] ${tag(t.priority)}${t.who}: ${t.text}${button(t.offTargets)} (new)`),
      ''
    )
  }
  if (!decisions && !total) {
    blocks.push(divider, section(':white_check_mark: *Nothing to decide or do today.*'))
    text.push('Nothing to decide or do today.', '')
  }

  // 5. Watch: the agent's notes, and the weekly ad account checks. Each check
  // shows once a week: here when the brief posts, otherwise in the 8 AM post.
  const spoken = new Set([...decideNames, ...winners.map((a) => a.name.trim().toLowerCase())])
  const allTodos = [...open, ...previews].map((t) => t.text.toLowerCase())
  const notes = (input.ads ?? [])
    .filter((a) => !spoken.has(a.name.trim().toLowerCase()) && !allTodos.some((t) => t.includes(a.name.trim().toLowerCase())))
    .map((a) => `\`${esc(a.name.trim())}\` · ${esc(a.note.trim())}`)
  const checks = (await freshChecks(clientId, recItems.some((r) => r.kind === 'f'), opts.persist)).map((i) => `*${esc(i.title)}* · ${esc(i.todo)}`)
  const watch = [...notes, ...checks]
  if (watch.length) {
    blocks.push(divider, section(`*:eyes: Watch*\n${watch.map((l) => `• ${l}`).join('\n')}`.slice(0, 2900)))
    text.push('Watch', ...watch.map((l) => `- ${l.replace(/[*`]/g, '')}`), '')
  }

  // 6. Charts
  const images: SlackImage[] = []
  const days = weekPace.daily.filter((d) => d.date <= day).slice(-14)
  const trend =
    days.length > 1
      ? chartImage(
          {
            k: 'bars',
            t: 'Last 14 days',
            s: 'Sales vs ad spend by day',
            l: days.map((d) => dayLabel(d.date)),
            series: [
              { n: 'Sales', c: COLORS.revenue, v: days.map((d) => d.revenue) },
              { n: 'Ad spend', c: COLORS.spend, v: days.map((d) => d.spend) },
            ],
          },
          `${client.name}: sales and ad spend, last 14 days`
        )
      : null
  if (trend) images.push(trend)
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
  if (adChart) images.push(adChart)
  if (images.length) blocks.push(divider, ...images.map((i) => ({ type: 'image', image_url: i.url, alt_text: i.alt })))

  const base = (process.env.DASHBOARD_URL ?? '').trim().replace(/\/+$/, '')
  const link = /^https:\/\//.test(base) ? `<${base}/clients/${clientId}|Open in Kado>` : ''
  const metaTz = (await getMetaTimezone(clientId)).note // non-ET Meta ad account (2026-12-14)
  const footer = [metaTz ?? '', decisions ? 'Admins and media buyers can press the buttons' : '', link].filter(Boolean).join('   ·   ')
  if (footer) blocks.push(context(footer))

  // Slack takes 50 blocks and the title is one. A huge brief drops the charts
  // first, then the new version buttons, so it still posts with its layout.
  const tooBig = (b: unknown[]) => b.length >= 50
  let fits = blocks
  if (tooBig(fits)) fits = fits.filter((b) => (b as { type?: string }).type !== 'image')
  if (tooBig(fits)) fits = fits.filter((b) => !/^var(act)?:/.test((b as { block_id?: string }).block_id ?? ''))
  return { title, body: text.join('\n').trim(), blocks: fits, images, leftOut, noButton }
}

/** This week's ad account checks nobody has seen yet. A real post marks them as shown. Never throws. */
async function freshChecks(clientId: string, hasTired: boolean, persist: boolean): Promise<DiagIssue[]> {
  try {
    const today = todayIn()
    const data = await loadDiagnosticData(clientId, today)
    if (!data.enabled) return []
    const out: DiagIssue[] = []
    for (const i of evaluateDiagnostics(data.rows, data.status, today, data.profile)) {
      // A tired ad already has its own card under Decide; Learning Limited ad sets do too.
      if (i.rule === 'fatigue' && hasTired) continue
      if (i.rule === 'learning_limited') continue
      if (await claimedThisWeek(clientId, i, mondayOf(today), persist)) continue
      out.push(i)
    }
    return out
  } catch (err) {
    console.error('[brief] ad account checks failed', err)
    return []
  }
}
