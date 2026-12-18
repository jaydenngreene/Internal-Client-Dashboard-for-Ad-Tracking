import { metaGraph } from './creativeTesting/metaBuilder'
import { postChange } from './changeLog'
import { Actor } from './budgetChanges'
import { metaFor, setStatus } from './sop/meta'

// Turn campaigns, ad sets and ads on or off from the dashboard (2026-12-17,
// Jayden). The list is read live from Meta (not the synced spend tables), so
// it shows what Ads Manager shows right now, archived and deleted left out.
// Every switch is one person's click with a confirm; Kado checks the object
// is in this client's ad account, sets it in Meta, and posts the change-log
// line in the team channel like every other Kado change.

export type Level = 'campaign' | 'adset' | 'ad'
export type Status = 'ACTIVE' | 'PAUSED'

export interface MetaAd { id: string; name: string; status: Status; effective: string }
export interface MetaAdsetNode extends MetaAd { ads: MetaAd[] }
export interface MetaCampaignNode extends MetaAd { adsets: MetaAdsetNode[] }

export class SwitchError extends Error {
  constructor(message: string, readonly code: number) {
    super(message)
  }
}

const MAX_PAGES = 10

async function listAll(token: string, path: string, fields: string): Promise<Record<string, string>[]> {
  const out: Record<string, string>[] = []
  let after: string | undefined
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = await metaGraph('GET', path, token, { fields, limit: 500, ...(after ? { after } : {}) })
    out.push(...((r.data ?? []) as Record<string, string>[]))
    after = r.paging?.next ? r.paging?.cursors?.after : undefined
    if (!after) break
  }
  // Archived and deleted objects can't be switched back on here.
  return out.filter((o) => o.status === 'ACTIVE' || o.status === 'PAUSED')
}

const node = (o: Record<string, string>): MetaAd => ({
  id: String(o.id), name: String(o.name ?? o.id), status: o.status as Status, effective: String(o.effective_status ?? o.status),
})
const byActiveThenName = (a: MetaAd, b: MetaAd) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') || a.name.localeCompare(b.name)

/** Every campaign, ad set and ad that is on or paused, as a tree. */
export async function listMetaObjects(clientId: string): Promise<{ connected: boolean; campaigns: MetaCampaignNode[] }> {
  const m = await metaFor(clientId)
  if (!m) return { connected: false, campaigns: [] }
  const base = 'id,name,status,effective_status'
  const [campaigns, adsets, ads] = await Promise.all([
    listAll(m.token, `${m.account}/campaigns`, base),
    listAll(m.token, `${m.account}/adsets`, `${base},campaign_id`),
    listAll(m.token, `${m.account}/ads`, `${base},adset_id`),
  ])
  const adsBySet = new Map<string, MetaAd[]>()
  for (const a of ads) adsBySet.set(String(a.adset_id), [...(adsBySet.get(String(a.adset_id)) ?? []), node(a)])
  const setsByCampaign = new Map<string, MetaAdsetNode[]>()
  for (const s of adsets) {
    const n: MetaAdsetNode = { ...node(s), ads: (adsBySet.get(String(s.id)) ?? []).sort(byActiveThenName) }
    setsByCampaign.set(String(s.campaign_id), [...(setsByCampaign.get(String(s.campaign_id)) ?? []), n])
  }
  return {
    connected: true,
    campaigns: campaigns.map((c) => ({ ...node(c), adsets: (setsByCampaign.get(String(c.id)) ?? []).sort(byActiveThenName) })).sort(byActiveThenName),
  }
}

export const isLevel = (l: unknown): l is Level => l === 'campaign' || l === 'adset' || l === 'ad'
export const isStatus = (s: unknown): s is Status => s === 'ACTIVE' || s === 'PAUSED'

/** Turn one campaign, ad set or ad on or off in Meta. */
export async function switchMetaObject(clientId: string, objectId: string, level: Level, status: Status, by: Actor): Promise<{ id: string; name: string; status: Status; changed: boolean }> {
  if (!/^\d{5,25}$/.test(objectId)) throw new SwitchError('That is not a Meta id.', 400)
  const m = await metaFor(clientId)
  if (!m) throw new SwitchError('Meta is not connected for this client.', 400)
  const o = await metaGraph('GET', objectId, m.token, { fields: 'id,name,status,account_id' }).catch(() => null)
  if (!o || String(o.account_id ?? '') !== m.account.replace(/^act_/, '')) throw new SwitchError("That isn't in this client's ad account.", 404)
  const name = String(o.name ?? objectId)
  if (o.status === status) return { id: objectId, name, status, changed: false }
  if (o.status !== 'ACTIVE' && o.status !== 'PAUSED') throw new SwitchError(`It is ${String(o.status).toLowerCase()} in Meta and can't be switched here.`, 409)
  await setStatus(m, objectId, status)
  await postChange({ clientId, action: status === 'PAUSED' ? 'pause' : 'turn_on', level, objectId, objectName: name, by }).catch(() => false)
  return { id: objectId, name, status, changed: true }
}
