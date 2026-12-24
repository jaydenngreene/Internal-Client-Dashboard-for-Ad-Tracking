import { addDays, etToday } from '../metrics/etDate'
import { buildContext, metaGraph, type BuildContext } from './metaBuilder'

// Warm audiences (2026-12-23, Jayden): one click on the Creative Testing page
// makes the custom audiences SCALE_WARM needs in the client's Meta ad account,
// each named HOT / WARM / EXCLUDE plus what it is and its window. Kado only
// makes ones that aren't there yet (matched by exact name) and never edits or
// deletes an audience. Nothing runs on a schedule.

export type WarmKey = 'hot_cart' | 'warm_site' | 'warm_video' | 'warm_fb' | 'warm_ig' | 'exclude_buyers'

export interface WarmSpec {
  key: WarmKey
  name: string
  description: string
  params: Record<string, unknown> | null
  /** Why it can't be made for this client (no Instagram account, no videos). */
  skip?: string
}

const DAY = 86400
const EVENT: Record<BuildContext['metaEvent'], string> = { PURCHASE: 'Purchase', LEAD: 'Lead', SCHEDULE: 'Schedule' }
const BUYER: Record<BuildContext['metaEvent'], string> = { PURCHASE: 'Purchasers', LEAD: 'Leads', SCHEDULE: 'Booked calls' }

function pixelRule(pixelId: string, days: number, filters: Record<string, unknown>[][]): string {
  return JSON.stringify({
    inclusions: {
      operator: 'or',
      rules: filters.map((f) => ({
        event_sources: [{ id: pixelId, type: 'pixel' }],
        retention_seconds: days * DAY,
        filter: { operator: 'and', filters: f },
      })),
    },
  })
}

function engagementRule(id: string, type: 'page' | 'ig_business', event: string, days: number): string {
  return JSON.stringify({
    inclusions: { operator: 'or', rules: [{ event_sources: [{ id, type }], retention_seconds: days * DAY, filter: { operator: 'and', filters: [{ field: 'event', operator: 'eq', value: event }] } }] },
  })
}

const ev = (value: string) => [{ field: 'event', operator: 'eq', value }]

/** Pure: the audiences for one client. */
export function warmAudienceSpecs(ctx: Pick<BuildContext, 'pixelId' | 'pageId' | 'instagramId' | 'metaEvent'>, videoIds: string[]): WarmSpec[] {
  const ecom = ctx.metaEvent === 'PURCHASE'
  const buyer = BUYER[ctx.metaEvent]
  const specs: WarmSpec[] = [
    {
      key: 'hot_cart',
      name: 'HOT | Added to cart or started checkout | 14 days | Kado',
      description: 'Hot: people who added to cart or started checkout on the site in the last 14 days. For WARM_HOT in SCALE_WARM. Made by Kado.',
      params: ecom ? { rule: pixelRule(ctx.pixelId, 14, [ev('AddToCart'), ev('InitiateCheckout')]), prefill: true } : null,
      skip: ecom ? undefined : 'Only for ecommerce clients (needs add to cart and checkout events).',
    },
    {
      key: 'warm_site',
      name: 'WARM | Website visitors | 30 days | Kado',
      description: 'Warm: everyone who visited the site in the last 30 days. For WARM_ENGAGED in SCALE_WARM. Made by Kado.',
      params: { rule: pixelRule(ctx.pixelId, 30, [[{ field: 'url', operator: 'i_contains', value: '' }]]), prefill: true },
    },
    {
      key: 'warm_video',
      name: 'WARM | Video viewers 50%+ | 90 days | Kado',
      description: `Warm: people who watched 50% or more of the brand's ${videoIds.length} most recent ad videos in the last 90 days. For WARM_ENGAGED in SCALE_WARM. New videos aren't added on their own. Made by Kado.`,
      params: videoIds.length
        ? { subtype: 'ENGAGEMENT', retention_days: 90, prefill: true, rule: JSON.stringify(videoIds.map((id) => ({ object_id: id, event_name: 'video_view_50_percent' }))) }
        : null,
      skip: videoIds.length ? undefined : 'No ad videos in the last 180 days.',
    },
    {
      key: 'warm_fb',
      name: 'WARM | Facebook page engagers | 90 days | Kado',
      description: 'Warm: people who engaged with the Facebook page or its posts and ads in the last 90 days. For WARM_ENGAGED in SCALE_WARM. Made by Kado.',
      params: { rule: engagementRule(ctx.pageId, 'page', 'page_engaged', 90), prefill: true },
    },
    {
      key: 'warm_ig',
      name: 'WARM | Instagram engagers | 90 days | Kado',
      description: 'Warm: people who engaged with the Instagram account or its posts and ads in the last 90 days. For WARM_ENGAGED in SCALE_WARM. Made by Kado.',
      params: ctx.instagramId ? { rule: engagementRule(ctx.instagramId, 'ig_business', 'ig_business_profile_all', 90), prefill: true } : null,
      skip: ctx.instagramId ? undefined : 'No Instagram account found on this client\'s ads.',
    },
    {
      key: 'exclude_buyers',
      name: `EXCLUDE | ${buyer} | 180 days | Kado`,
      description: `Exclude: ${buyer.toLowerCase()} in the last 180 days. Leave them out of every SCALE_WARM ad set. Made by Kado.`,
      params: { rule: pixelRule(ctx.pixelId, 180, [ev(EVENT[ctx.metaEvent])]), prefill: true },
    },
  ]
  return specs
}

export interface WarmStatus {
  key: WarmKey
  name: string
  description: string
  metaId: string | null
  skip: string | null
}

async function existingByName(ctx: BuildContext): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  let after: string | undefined
  for (let page = 0; page < 10; page++) {
    const res = await metaGraph('GET', `${ctx.account}/customaudiences`, ctx.token, { fields: 'id,name', limit: 200, ...(after ? { after } : {}) })
    for (const a of res.data ?? []) out.set(String(a.name), String(a.id))
    after = res.paging?.next ? res.paging?.cursors?.after : undefined
    if (!after) break
  }
  return out
}

/** The brand's ad videos from the last 180 days, newest first, at most 50. */
async function recentVideoIds(ctx: BuildContext): Promise<string[]> {
  const since = addDays(etToday(), -180)
  const res = await metaGraph('GET', `${ctx.account}/advideos`, ctx.token, { fields: 'id,created_time', limit: 100 }).catch(() => ({ data: [] }))
  return (res.data ?? [])
    .filter((v: { created_time?: string }) => (v.created_time ?? '').slice(0, 10) >= since)
    .sort((a: { created_time: string }, b: { created_time: string }) => b.created_time.localeCompare(a.created_time))
    .slice(0, 50)
    .map((v: { id: string }) => String(v.id))
}

async function load(clientId: string): Promise<{ ctx: BuildContext; specs: WarmSpec[]; have: Map<string, string> }> {
  const ctx = await buildContext(clientId)
  const [videoIds, have] = await Promise.all([recentVideoIds(ctx), existingByName(ctx)])
  return { ctx, specs: warmAudienceSpecs(ctx, videoIds), have }
}

/** What's there and what isn't (reads Meta only). */
export async function warmAudienceStatus(clientId: string): Promise<WarmStatus[]> {
  const { specs, have } = await load(clientId)
  return specs.map((s) => ({ key: s.key, name: s.name, description: s.description, metaId: have.get(s.name) ?? null, skip: s.skip ?? null }))
}

export interface WarmResult extends WarmStatus {
  made: boolean
  error: string | null
}

/** Make the missing ones. Each is made on its own, so one Meta refusal never stops the rest. */
export async function createWarmAudiences(clientId: string): Promise<WarmResult[]> {
  const { ctx, specs, have } = await load(clientId)
  const out: WarmResult[] = []
  for (const s of specs) {
    const base = { key: s.key, name: s.name, description: s.description, skip: s.skip ?? null }
    const existing = have.get(s.name)
    if (existing) {
      out.push({ ...base, metaId: existing, made: false, error: null })
      continue
    }
    if (!s.params) {
      out.push({ ...base, metaId: null, made: false, error: null })
      continue
    }
    try {
      const res = await metaGraph('POST', `${ctx.account}/customaudiences`, ctx.token, { name: s.name, description: s.description, ...s.params })
      out.push({ ...base, metaId: String(res.id), made: true, error: null })
    } catch (e) {
      out.push({ ...base, metaId: null, made: false, error: `${(e as Error).message}. Make this one in Ads Manager (Audiences > Create > Custom audience).` })
    }
  }
  return out
}
