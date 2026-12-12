import { testingProfile } from '../creativeTesting/businessType'
import { SLACK_COLORS } from '../slackPost'
import type { SetupItemDef, SetupStatus } from '../clientSetup'

// Onboarding checklists in Slack (2026-12-11): what the messages look like.
// Pure functions only (no database, no Slack calls), so every line and colour
// is tested. The effects live in ./run.ts.
//
// Two lists, both read from the same rows Kado's "Setup: N left" panel uses:
//   #client-<brand>  the client's own items, one Slack checkbox each. A client
//                    tick means "client says done" until GCG confirms it.
//   #gcg-<brand>     the full setup checklist for the team, every group,
//                    auto items with their status, owner-only items marked.
// Each weekday the old message becomes a short "Moved to today" line and a
// fresh list is posted, like the morning to-dos.

/** GHL calendar "GCG Onboarding Call" (same link the GCG Ops bot sends). */
export const KICKOFF_URL = 'https://api.leadconnectorhq.com/widget/bookings/partnerwithgcg-onboarding'

/** Open items that turn the list red: without these nothing can start. */
export const HIGH_PRIORITY = new Set(['access_meta', 'access_shopify', 'access_crm', 'ica_questionnaire'])
/** Any item open this many days turns the list red too. */
export const RED_AFTER_DAYS = 3

export const CHECK_PREFIX = 'setup'

export interface ClientItemDef {
  key: string
  /** One line, Slack mrkdwn, written to the client. */
  text: string
}

/** What we need from the client, by business type (clients.niche), ICA and kickoff first. */
export function clientItemDefs(niche: string | null | undefined, icaUrl: string | null): ClientItemDef[] {
  return [
    {
      key: 'ica_questionnaire',
      text: `${icaUrl ? `<${icaUrl}|Fill out the ICA questionnaire>` : '*Fill out the ICA questionnaire*'} (about 15 minutes: who your best customers are and why they buy)`,
    },
    { key: 'onboarding_call', text: `<${KICKOFF_URL}|Book your kickoff call>` },
    ...accessItemDefs(niche),
  ]
}

/** The access part of the client's list (the welcome's old access checklist, same words). */
export function accessItemDefs(niche: string | null | undefined): ClientItemDef[] {
  const type = testingProfile(niche).type
  const meta = '*Meta:* partner access to your Business Manager with full control (ad account, pixel, page, Instagram)'
  const ga4 = "*Google Analytics (GA4):* editor access if it's set up. If not, we'll set it up."
  if (type === 'ecommerce' || type === 'other') {
    return [
      { key: 'access_shopify', text: '*Shopify:* add us as a collaborator (Settings, Users and permissions, Collaborators)' },
      { key: 'access_meta', text: meta.replace('Instagram)', 'Instagram, catalog)') },
      { key: 'access_klaviyo', text: '*Klaviyo:* invite us as an admin user (Settings, Users). Using a different email tool? Let us know.' },
      { key: 'access_ga4', text: ga4 },
      { key: 'access_tiktok_shop', text: '*TikTok Shop:* seller center access, if you have a shop' },
      { key: 'brand_assets', text: '*Brand assets:* a shared folder with your logo, fonts, brand guide and product photos' },
    ]
  }
  const site =
    type === 'info_product'
      ? '*Funnel and checkout:* access to your landing pages, booking calendar and checkout (ClickFunnels, GHL, Kajabi, Stripe or whatever you use)'
      : '*Website:* access to your site or landing pages (WordPress, Webflow, GHL or whatever you use)'
  const out: ClientItemDef[] = [
    { key: 'access_meta', text: meta },
    { key: 'access_crm', text: '*CRM (GoHighLevel or yours):* a user login for GCG, so we can see which leads show up, book and buy' },
    { key: 'access_website', text: site },
    { key: 'access_google_ads', text: '*Google Ads:* admin access, if you run Google ads' },
    { key: 'access_ga4', text: ga4 },
    { key: 'brand_assets', text: '*Brand assets:* a shared folder with your logo, photos, past ads and any reviews or testimonials' },
  ]
  if (type === 'call') out.splice(3, 0, { key: 'access_gbp', text: '*Google Business Profile:* manager access, so we can track calls and reviews' })
  return out
}

/** "oko" -> "OKO", "acme brand" -> "Acme Brand"; names with capitals stay as typed. */
export function brandName(name: string): string {
  const raw = name.trim()
  return raw !== raw.toLowerCase() ? raw : raw.length <= 4 ? raw.toUpperCase() : raw.replace(/\b\w/g, (x) => x.toUpperCase())
}

/** YYYY-MM-DD in US Eastern time. */
export function etDay(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

/** Whole ET calendar days from `since` to `today` (YYYY-MM-DD). */
export function daysOpen(since: Date | string, today: string): number {
  const from = etDay(new Date(since))
  return Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000))
}

export const dayCount = (days: number): string => (days >= 1 ? `open ${days} day${days === 1 ? '' : 's'}` : 'new today')

export interface OpenItem {
  key: string
  days: number
}

/** Red when a high-priority item is open or anything has been open 3+ days; yellow otherwise. */
export function checklistColor(open: OpenItem[]): string {
  return open.some((i) => HIGH_PRIORITY.has(i.key) || i.days >= RED_AFTER_DAYS) ? SLACK_COLORS.urgent : SLACK_COLORS.followUp
}

// ---------- Slack actions ----------

export type Side = 'client' | 'team'
const SIDE_CODE: Record<Side, string> = { client: 'c', team: 't' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const actionId = (side: Side, clientId: string, key: string) => `${CHECK_PREFIX}:${SIDE_CODE[side]}:${clientId}:${key}`

/** What someone picked on a checklist line. */
export type Pick = 'done' | 'not_needed' | 'confirm' | 'reject' | 'none'

export interface ChecklistAction {
  side: Side
  clientId: string
  key: string
  pick: Pick
}

export function isChecklistAction(actionIdValue: string | undefined): boolean {
  return (actionIdValue ?? '').startsWith(`${CHECK_PREFIX}:`)
}

export function decodeChecklistAction(a: { action_id?: string; selected_options?: { value: string }[] }): ChecklistAction | null {
  const [prefix, code, clientId, key] = (a.action_id ?? '').split(':')
  if (prefix !== CHECK_PREFIX || !clientId || !UUID_RE.test(clientId) || !key || !/^[a-z0-9_]+$/.test(key)) return null
  const side = code === 'c' ? 'client' : code === 't' ? 'team' : null
  if (!side) return null
  const picked = (a.selected_options ?? []).map((o) => o.value)
  const order: Pick[] = ['confirm', 'reject', 'done', 'not_needed']
  const pick = order.find((p) => picked.includes(p)) ?? 'none'
  return { side, clientId, key, pick }
}

// ---------- Blocks ----------

interface Option {
  text: { type: 'mrkdwn'; text: string }
  value: string
}
const opt = (label: string, value: Pick): Option => ({ text: { type: 'mrkdwn', text: label }, value })
const section = (text: string, blockId?: string, accessory?: unknown) => ({
  type: 'section',
  ...(blockId ? { block_id: blockId } : {}),
  text: { type: 'mrkdwn', text },
  ...(accessory ? { accessory } : {}),
})
const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] })
const checkboxes = (id: string, options: Option[], ticked: Option[]) => ({
  type: 'checkboxes',
  action_id: id,
  options,
  ...(ticked.length ? { initial_options: ticked } : {}),
})

export interface ClientLine {
  def: ClientItemDef
  status: SetupStatus
  days: number
}

/** One client item: its line, plus a Done checkbox (ticked once the client or GCG says so). */
export function clientLineBlock(clientId: string, l: ClientLine): unknown {
  const done = opt('Done', 'done')
  const blockId = `${CHECK_PREFIX}:${l.def.key}`
  if (l.status === 'not_needed') return section(`~${l.def.text}~  ·  _not needed_`, blockId)
  if (l.status === 'done') return section(`~${l.def.text}~  ·  _done_ :white_check_mark:`, blockId, checkboxes(actionId('client', clientId, l.def.key), [done], [done]))
  if (l.status === 'client_done')
    return section(`~${l.def.text}~  ·  _thanks! We're checking it_`, blockId, checkboxes(actionId('client', clientId, l.def.key), [done], [done]))
  return section(`${l.def.text}  ·  _${dayCount(l.days)}_`, blockId, checkboxes(actionId('client', clientId, l.def.key), [done], []))
}

export const STUCK_LINE = "Stuck on any of these? Post here and we'll walk you through it."

export function clientOpenCount(lines: ClientLine[]): number {
  return lines.filter((l) => l.status === 'todo').length
}

/** The welcome post: intro on top, then the checklist (no colour, it's the first hello). */
export function welcomeMessage(clientId: string, intro: string, lines: ClientLine[], fallback: string, whoToAdd: string | null): Record<string, unknown> {
  return {
    text: fallback,
    blocks: [
      section(intro),
      ...lines.map((l) => clientLineBlock(clientId, l)),
      ...(whoToAdd ? [context(`:busts_in_silhouette: ${whoToAdd}`)] : []),
      context(STUCK_LINE),
    ],
  }
}

/** Intro of the welcome post (kept when its checklist moves to a newer message). */
export function welcomeIntro(userId: string, firstName: string, brand: string): string {
  return [
    `:tada: Hey <@${userId}>, welcome in${firstName ? `, ${firstName}` : ''}! This is ${brand}'s private channel with the GCG team.`,
    '',
    "*Your setup checklist.* Tick each box when it's done and we'll check it on our side. Start with the ICA questionnaire: it's how we learn your customers, everything we build starts from it.",
  ].join('\n')
}

/** Today's list in #client-<brand>: the items still open when it was posted, in a coloured bar. */
export function clientDailyMessage(clientId: string, mention: string, brand: string, lines: ClientLine[], whoToAdd: string | null): Record<string, unknown> {
  const left = clientOpenCount(lines)
  const title =
    left === 0
      ? `${mention} That's everything on today's list for ${brand}. Thank you!`
      : `${mention} Good morning! ${left === 1 ? 'One thing' : `${left} things`} left to get ${brand} set up. Tick each one when it's done.`
  const open = lines.filter((l) => l.status === 'todo').map((l) => ({ key: l.def.key, days: l.days }))
  const blocks = [
    ...lines.map((l) => clientLineBlock(clientId, l)),
    ...(whoToAdd && lines.some((l) => l.status === 'todo' && l.def.key.startsWith('access_')) ? [context(`:busts_in_silhouette: ${whoToAdd}`)] : []),
    context(STUCK_LINE),
  ]
  return { text: title, attachments: [{ color: checklistColor(open), fallback: title, blocks }] }
}

export const MOVED_LINE = ":arrow_down: Moved to today's checklist."

/** Yesterday's message once today's is posted: a short line (the welcome keeps its intro). */
export function movedMessage(intro: string | null): Record<string, unknown> {
  return {
    text: MOVED_LINE,
    blocks: [...(intro ? [section(intro)] : []), context(MOVED_LINE)],
    attachments: [],
  }
}

export function allSetText(mention: string, brand: string): string {
  return `${mention} :tada: All set, thank you! That's everything we need from you to get ${brand} started. We'll take it from here.`
}

/** In the thread when GCG checks a client tick and it isn't there yet. */
export function notYetText(mention: string, def: ClientItemDef): string {
  return `${mention} We checked this one and don't see it yet:\n${def.text}\nCould you take another look? If you're stuck, reply here and we'll walk you through it.`
}

// ---------- Team list ----------

export interface TeamLine {
  def: SetupItemDef
  status: SetupStatus
  detail: string | null
  doneBy: string | null
  days: number
}

const GROUP_LABEL: Record<SetupItemDef['group'], string> = {
  Kickoff: 'Kickoff',
  Access: 'Access from the client',
  Kado: 'Kado connections (checked automatically)',
  Agents: 'Overnight agents',
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** One team item: manual ones get checkboxes, auto ones a status dot. */
export function teamLineBlock(clientId: string, l: TeamLine): unknown {
  const d = l.def
  const blockId = `${CHECK_PREFIX}:${d.key}`
  const id = actionId('team', clientId, d.key)
  const jayden = d.ownerOnly ? '  ·  *Jayden only*' : ''
  const age = `  ·  _${dayCount(l.days)}_`
  if (d.kind === 'auto') {
    const dot = l.status === 'done' ? ':large_green_circle:' : l.status === 'not_yet' ? ':white_circle:' : ':red_circle:'
    const note = l.status === 'not_yet' ? `Doesn't apply yet: ${l.detail ?? ''}` : l.detail ?? ''
    const text = l.status === 'done' ? `${dot} ~${esc(d.label)}~` : `${dot} ${esc(d.label)}${l.status === 'todo' ? age : ''}`
    return section(`${text}${note ? `\n_${esc(note)}_` : ''}`, blockId)
  }
  const done = opt('Done', 'done')
  const skip = opt('Not needed', 'not_needed')
  const options = d.canSkip ? [done, skip] : [done]
  if (l.status === 'client_done') {
    const confirm = opt('*Confirm*', 'confirm')
    const reject = opt('Not yet', 'reject')
    return section(`:eyes: ${esc(d.label)}${jayden}  ·  *Client says done, check it*${age}`, blockId, checkboxes(id, [confirm, reject], []))
  }
  if (l.status === 'done' || l.status === 'not_needed') {
    const by = l.doneBy ? ` by ${esc(l.doneBy)}` : ''
    const what = l.status === 'done' ? `done${by}` : `not needed${by}`
    return section(`~${esc(d.label)}~${jayden}  ·  _${what}_`, blockId, checkboxes(id, options, [l.status === 'done' ? done : skip]))
  }
  return section(`${esc(d.label)}${jayden}${age}`, blockId, checkboxes(id, options, []))
}

/** Counted like Kado's panel: not-yet and not-needed items don't count. */
export function teamCounts(lines: TeamLine[]): { left: number; total: number } {
  const counted = lines.filter((l) => l.status !== 'not_yet' && l.status !== 'not_needed')
  return { left: counted.filter((l) => l.status === 'todo' || l.status === 'client_done').length, total: counted.length }
}

export function teamMessage(clientId: string, brand: string, lines: TeamLine[], kadoUrl: string | null): Record<string, unknown> {
  const { left, total } = teamCounts(lines)
  const title =
    left === 0
      ? `:white_check_mark: *${brand} setup is done.* Everything on the checklist is ticked.`
      : `:clipboard: *${brand} setup: ${left} left* (${total - left} of ${total} done)`
  const blocks: unknown[] = []
  for (const g of ['Kickoff', 'Access', 'Kado', 'Agents'] as const) {
    const inGroup = lines.filter((l) => l.def.group === g)
    if (!inGroup.length) continue
    blocks.push(context(`*${GROUP_LABEL[g]}*`))
    for (const l of inGroup) blocks.push(teamLineBlock(clientId, l))
  }
  blocks.push(
    context(
      `Ticking here ticks it in Kado too, and the other way round. Kado checks the connection items itself.${kadoUrl ? ` <${kadoUrl}|Open in Kado>` : ''}`
    )
  )
  const open = lines.filter((l) => l.status === 'todo' || l.status === 'client_done').map((l) => ({ key: l.def.key, days: l.days }))
  return { text: title, attachments: [{ color: left === 0 ? SLACK_COLORS.win : checklistColor(open), fallback: title, blocks }] }
}
