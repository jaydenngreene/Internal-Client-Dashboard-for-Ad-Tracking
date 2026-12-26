import { db } from '../db'
import { shopifyAuth } from '../jobs/shopifyAnalytics/run'
import { getSlackConfig, postSlack } from './slackUpdates'
import { isTrackingMuted, PRELAUNCH_SPEND_DAYS } from './prelaunch'
import { BusinessType, testingProfile } from './creativeTesting/businessType'
import { missingCostScopes } from './costs/shopifyAdmin'

// Per-client setup checklist and connection health (2026-12-11).
//
// One list of items. "auto" items are checked by Kado (connections, data
// flowing); "manual" items are ticked by a person in the dashboard (calls,
// questionnaires, access the client grants). The dashboard shows a
// "Setup: N left" to-do on every client page until everything is done.
//
// Health: the "health" auto checks run every morning. When one breaks or gets
// fixed, Kado posts once to the client's internal gcg- team channel (the team
// webhook), so whoever is assigned to the client sees it and can act.

export type ItemKind = 'auto' | 'manual'
export interface SetupItemDef {
  key: string
  group: 'Kickoff' | 'Access' | 'Kado' | 'Agents'
  label: string
  kind: ItemKind
  /** What to do when it isn't done. */
  fix: string
  /** Who can fix it, when it isn't the assigned team. */
  owner?: string
  /** Manual items that may not apply (no TikTok Shop, no GA4...). */
  canSkip?: boolean
  /** Auto checks that also run as daily health alerts. */
  health?: boolean
  /** Manual items only the account owner (Jayden) can tick (2026-12-11). */
  ownerOnly?: boolean
  /** Only for these business types (clients.niche); every type when unset. */
  types?: BusinessType[]
  /** A different fix for some business types (2026-12-26: the pixel goes on a site or funnel, not Shopify, for lead clients). */
  fixByType?: Partial<Record<BusinessType, string>>
}

/** Shopify stores (and "other", which is treated as a store) vs. lead and call businesses. */
export const STORE_TYPES: BusinessType[] = ['ecommerce', 'other']
export const SERVICE_TYPES: BusinessType[] = ['info_product', 'call', 'lead_gen', 'saas']

const PIXEL_SITE_FIX =
  'Copy the Kado pixel script from Kado Settings, Tracking, Kado pixel, Other website, into the header of every landing page, funnel step and thank-you page (GoHighLevel, WordPress, Webflow, ClickFunnels...), so Kado sees visits and form fills.'

export const SETUP_ITEMS: SetupItemDef[] = [
  // Kickoff
  { key: 'onboarding_call', group: 'Kickoff', label: 'Onboarding call done', kind: 'manual', fix: 'Book it from the client channel (GHL onboarding calendar).' },
  { key: 'ica_questionnaire', group: 'Kickoff', label: 'ICA questionnaire filled out (same as the discovery questionnaire)', kind: 'manual', fix: 'Send the ICA questionnaire and save the answers to the client folder (context/ica.md).' },
  // Access the client grants
  { key: 'access_shopify', group: 'Access', label: 'Shopify collaborator access', kind: 'manual', fix: 'Client adds GCG as a collaborator (Settings, Users and permissions, Collaborators).', types: STORE_TYPES },
  { key: 'access_meta', group: 'Access', label: 'Meta Business Manager: partner access with full control (ad account, pixel, page, Instagram, catalog)', kind: 'manual', fix: 'Client shares each asset with GCG as a partner, with full control.' },
  { key: 'access_klaviyo', group: 'Access', label: 'Klaviyo admin access', kind: 'manual', fix: 'Client invites GCG as an admin user (Settings, Users).', canSkip: true, types: STORE_TYPES },
  { key: 'access_tiktok_shop', group: 'Access', label: 'TikTok Shop seller center access', kind: 'manual', fix: 'Client adds GCG in TikTok Shop Seller Center (Account, User management).', canSkip: true, types: STORE_TYPES },
  // Lead, call and info businesses (2026-12-11): CRM, site or funnel, Google Business Profile.
  { key: 'access_crm', group: 'Access', label: 'CRM user login for GCG (GoHighLevel or theirs)', kind: 'manual', fix: 'Client adds a GCG user to their CRM so we can see which leads show up, book and buy.', types: SERVICE_TYPES },
  { key: 'access_website', group: 'Access', label: 'Website or funnel access (landing pages, booking calendar, checkout)', kind: 'manual', fix: 'Client gives GCG access to their site or funnel builder (WordPress, Webflow, GHL, ClickFunnels, Kajabi, Stripe...).', types: SERVICE_TYPES },
  { key: 'access_gbp', group: 'Access', label: 'Google Business Profile manager access', kind: 'manual', fix: 'Client adds GCG as a manager on their Google Business Profile.', canSkip: true, types: ['call'] },
  { key: 'access_google_ads', group: 'Access', label: 'Google Ads admin access', kind: 'manual', fix: 'Client adds GCG as an admin in Google Ads (Admin, Access and security).', canSkip: true },
  { key: 'access_tiktok_ads', group: 'Access', label: 'TikTok Ads Manager access', kind: 'manual', fix: 'Client adds GCG to their TikTok Business Center ad account.', canSkip: true },
  { key: 'brand_assets', group: 'Access', label: 'Brand assets shared (logo, fonts, brand guide, product photos)', kind: 'manual', fix: 'Client shares a folder with logo files, fonts, brand guide and product photos.' },
  { key: 'access_ga4', group: 'Access', label: 'Google Analytics (GA4) editor access', kind: 'manual', fix: 'Client adds GCG with editor access, or GCG sets GA4 up.', canSkip: true },
  // Kado connections (checked automatically)
  { key: 'meta_connected', group: 'Kado', label: 'Meta ad account connected to Kado', kind: 'auto', fix: 'Assign the ad account to the Kado system user in Business Manager, then add it in Kado Settings.', owner: 'Jayden (system user)' },
  { key: 'meta_spend', group: 'Kado', label: 'Meta spend syncing', kind: 'auto', health: true, fix: 'Check the ad account is still assigned to the Kado system user and the token works (Kado Settings, Facebook Ads).', owner: 'Jayden (system user)' },
  { key: 'shopify_connected', group: 'Kado', label: 'Shopify orders reaching Kado', kind: 'auto', health: true, fix: 'Check the Shopify order webhooks in Kado Settings, Shopify.', types: STORE_TYPES },
  { key: 'shopify_app', group: 'Kado', label: 'Kado Shopify app installed (read orders + read reports)', kind: 'auto', health: true, fix: 'Install the Kado app on the store with read_orders and read_reports, release the new version, and approve it on the store.', owner: 'Jayden or the store owner', types: STORE_TYPES },
  // Real costs per product (fix/costs). Not a health alert: Kado works without it, on the COGS %.
  { key: 'shopify_cost_scopes', group: 'Kado', label: 'Kado Shopify app can read product costs (read_products, read_inventory, read_all_orders)', kind: 'auto', fix: 'Add read_products, read_inventory and read_all_orders to the Kado app, release the new version, and approve it on the store. Until then the COGS % is used and only about 60 days of orders can be backfilled.', owner: 'Jayden or the store owner', types: STORE_TYPES },
  { key: 'kado_pixel', group: 'Kado', label: 'Kado pixel seeing visits', kind: 'auto', health: true, fix: 'Add the Kado pixel (Shopify Customer Events snippet) from Kado Settings.', fixByType: Object.fromEntries(SERVICE_TYPES.map((t) => [t, PIXEL_SITE_FIX])) },
  { key: 'klaviyo_connected', group: 'Kado', label: 'Klaviyo connected to Kado', kind: 'auto', fix: 'Add the Klaviyo private API key in Kado Settings.' },
  { key: 'slack_team', group: 'Kado', label: 'Team Slack channel hooked up (gcg-)', kind: 'auto', fix: 'Click Build or check channels in Kado Settings, People & sharing.' },
  { key: 'slack_client', group: 'Kado', label: 'Client Slack channel hooked up (client-)', kind: 'auto', fix: 'Click Build or check channels in Kado Settings, People & sharing.' },
  { key: 'start_date', group: 'Kado', label: 'GCG start date set', kind: 'auto', fix: 'Set it in Kado Settings, General, Client profile (admins).' },
  { key: 'targets', group: 'Kado', label: 'Target ROAS or CPA set', kind: 'auto', fix: 'Set it in Kado Settings, General, Goals & targets.' },
  // Overnight agents
  {
    key: 'agent_rules', group: 'Agents', label: 'Client rules added to gcg-agents', kind: 'manual', owner: 'Jayden only', ownerOnly: true,
    fix: 'Jayden: save the rules file to E:\\Clients\\<client>\\context\\rules.md, then copy it to gcg-agents clients/<client>/rules.md with client.json (Kado client id, #gcg- channel name and id).',
  },
]
const BY_KEY = new Map(SETUP_ITEMS.map((i) => [i.key, i]))

export interface CheckResult {
  ok: boolean
  /** false: doesn't apply yet (e.g. pre-launch brand, no orders expected). */
  applies: boolean
  detail: string
}

/** Run every automatic check for one client (live calls to Shopify included). */
export async function runChecks(clientId: string): Promise<Record<string, CheckResult>> {
  const [{ rows: integ }, { rows: cl }, { rows: fresh }, slack] = await Promise.all([
    db.query<{ platform: string; config: Record<string, string> }>(`SELECT platform, config FROM client_integrations WHERE client_id = $1`, [clientId]),
    db.query<{ gcg_start_date: string | null; target_roas: string | null; target_cpa: string | null; pre_launch?: boolean; niche?: string | null }>(
      `SELECT gcg_start_date::text, target_roas, target_cpa, pre_launch, niche FROM clients WHERE id = $1`, [clientId]),
    db.query<{ last_spend: string | null; any_spend: boolean; spend_7d?: boolean; last_order: Date | null; any_order: boolean; last_visit: Date | null }>(
      `SELECT (SELECT MAX(date)::text FROM ad_costs WHERE client_id = $1 AND platform = 'facebook_ads' AND spend > 0) AS last_spend,
              EXISTS (SELECT 1 FROM ad_costs WHERE client_id = $1 AND spend > 0 AND date >= CURRENT_DATE - 30) AS any_spend,
              EXISTS (SELECT 1 FROM ad_costs WHERE client_id = $1 AND spend > 0 AND date >= CURRENT_DATE - ${PRELAUNCH_SPEND_DAYS}) AS spend_7d,
              (SELECT MAX(purchased_at) FROM purchases WHERE client_id = $1) AS last_order,
              EXISTS (SELECT 1 FROM purchases WHERE client_id = $1 AND purchased_at >= NOW() - interval '30 days') AS any_order,
              (SELECT MAX(started_at) FROM sessions WHERE client_id = $1 AND NOT COALESCE(from_order, false)) AS last_visit`,
      [clientId]),
    getSlackConfig(clientId),
  ])
  const cfg = new Map(integ.map((r) => [r.platform, r.config ?? {}]))
  const c = cl[0] ?? { gcg_start_date: null, target_roas: null, target_cpa: null }
  const f = fresh[0]
  const today = new Date().toISOString().slice(0, 10)
  // Pre-launch: GCG starts in the future and nothing is selling yet.
  const live = !(c.gcg_start_date && c.gcg_start_date > today && !f.any_order)
  const hoursSince = (d: Date | null) => (d ? (Date.now() - new Date(d).getTime()) / 3600000 : Infinity)
  const out: Record<string, CheckResult> = {}
  const set = (key: string, ok: boolean, detail: string, applies = true) => (out[key] = { ok, applies, detail })

  const fb = cfg.get('facebook_ads')
  set('meta_connected', !!(fb?.access_token && fb?.ad_account_id), fb?.ad_account_id ? `Ad account ${fb.ad_account_id}` : 'No Meta ad account in Kado')
  {
    // Spend synced through yesterday (or the day before) whenever ads ran in the last 30 days.
    const daysBehind = f.last_spend ? Math.round((Date.parse(today) - Date.parse(f.last_spend)) / 86400000) : null
    const applies = live && !!fb?.access_token && f.any_spend
    set('meta_spend', daysBehind !== null && daysBehind <= 2, daysBehind === null ? 'No Meta spend synced' : `Last spend synced for ${f.last_spend} (${daysBehind} day${daysBehind === 1 ? '' : 's'} ago)`, applies)
  }
  {
    const h = hoursSince(f.last_order)
    set('shopify_connected', h <= 72, f.last_order ? `Last order ${Math.round(h)}h ago` : 'No orders in Kado yet', live && !!cfg.get('shopify'))
    if (!cfg.get('shopify')) set('shopify_connected', false, 'Shopify not connected in Kado', live)
  }
  {
    let ok = false, detail = 'No Kado Shopify app (no app credentials in Kado)'
    let costOk = false, costDetail = detail
    const sh = cfg.get('shopify')
    if (sh?.admin_api_token || (sh?.app_client_id && sh?.app_client_secret)) {
      try {
        const auth = await shopifyAuth(clientId)
        if (!auth) detail = 'Shopify store address missing'
        else {
          const r = await fetch(`https://${auth.domain}/admin/oauth/access_scopes.json`, { headers: { 'X-Shopify-Access-Token': auth.token } })
          const scopes: string[] = r.ok ? (((await r.json()) as { access_scopes?: { handle: string }[] }).access_scopes ?? []).map((s) => s.handle) : []
          const missing = ['read_orders', 'read_reports'].filter((s) => !scopes.includes(s))
          ok = r.ok && missing.length === 0
          detail = !r.ok ? `Shopify refused the app (${r.status})` : missing.length ? `App is missing ${missing.join(' and ')}` : 'App can read orders and reports'
          const costMissing = missingCostScopes(scopes)
          costOk = r.ok && costMissing.length === 0
          costDetail = !r.ok ? detail : costMissing.length ? `App is missing ${costMissing.join(', ')}: COGS % used for products` : 'App can read product costs and all orders'
        }
      } catch (err) {
        detail = err instanceof Error ? err.message.slice(0, 200) : String(err)
        costDetail = detail
      }
    }
    set('shopify_app', ok, detail, !!sh)
    set('shopify_cost_scopes', costOk, costDetail, !!sh)
  }
  {
    const h = hoursSince(f.last_visit)
    // Pre-launch with no spend in 7 days (lib/prelaunch.ts): no visits expected yet.
    const muted = isTrackingMuted(c.pre_launch === true, f.spend_7d ? 1 : 0)
    set('kado_pixel', h <= 24, f.last_visit ? `Last visit ${h < 1 ? 'under an hour' : `${Math.round(h)}h`} ago` : 'The Kado pixel has never seen a visit', live && !muted)
  }
  set('klaviyo_connected', !!cfg.get('klaviyo')?.api_key, cfg.get('klaviyo')?.api_key ? 'Connected' : 'Not connected')
  set('slack_team', !!slack.teamUrl, slack.teamUrl ? 'Connected' : 'No team channel (webhook or Kado channel)')
  set('slack_client', !!slack.clientUrl, slack.clientUrl ? 'Connected' : 'No client channel (webhook or Kado channel)')
  set('start_date', !!c.gcg_start_date, c.gcg_start_date ? `Started ${c.gcg_start_date}` : 'Not set')
  set('targets', !!(c.target_roas || c.target_cpa), c.target_roas ? `Target ROAS ${Number(c.target_roas)}x` : c.target_cpa ? `Target CPA $${Number(c.target_cpa)}` : 'No target set')
  // Checks for another business type never apply (2026-12-26): a lead gen
  // client with no Shopify got "Shopify orders reaching Kado is broken".
  const type = testingProfile(c.niche).type
  for (const key of Object.keys(out)) {
    const d = BY_KEY.get(key)
    if (d?.types && !d.types.includes(type)) out[key] = { ...out[key], applies: false, detail: `Not used for ${testingProfile(c.niche).label} clients` }
  }
  return out
}

/** The fix to show for this business type. */
export function fixFor(d: SetupItemDef, niche: string | null | undefined): string {
  return d.fixByType?.[testingProfile(niche).type] ?? d.fix
}

/** Run the checks and store them. Returns what changed (for health alerts). */
export async function refreshChecks(clientId: string): Promise<{ results: Record<string, CheckResult>; broke: string[]; fixed: string[] }> {
  const results = await runChecks(clientId)
  const { rows: prev } = await db.query<{ check_key: string; ok: boolean; applies: boolean }>(
    `SELECT check_key, ok, applies FROM client_health_state WHERE client_id = $1`, [clientId])
  const before = new Map(prev.map((p) => [p.check_key, p]))
  const broke: string[] = [], fixed: string[] = []
  let changed = false
  for (const [key, r] of Object.entries(results)) {
    const p = before.get(key)
    if (!p || p.ok !== r.ok || p.applies !== r.applies) changed = true
    const wasBad = p ? p.applies && !p.ok : false
    const isBad = r.applies && !r.ok
    if (BY_KEY.get(key)?.health) {
      if (isBad && !wasBad) broke.push(key)
      if (!isBad && wasBad) fixed.push(key)
    }
    await db.query(
      `INSERT INTO client_health_state (client_id, check_key, ok, applies, detail) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (client_id, check_key) DO UPDATE SET
         since = CASE WHEN client_health_state.ok = EXCLUDED.ok AND client_health_state.applies = EXCLUDED.applies THEN client_health_state.since ELSE NOW() END,
         ok = EXCLUDED.ok, applies = EXCLUDED.applies, detail = EXCLUDED.detail, checked_at = NOW()`,
      [clientId, key, r.ok, r.applies, r.detail]
    )
  }
  // An auto item passed or broke: redraw the live Slack checklists right away.
  if (changed) {
    import('./setupSlack/run')
      .then((m) => m.onSetupChanged(clientId))
      .catch((err) => console.warn('[client-setup] Slack checklist redraw failed', err))
  }
  return { results, broke, fixed }
}

/** Slack text for health changes, for the client's internal team channel. */
export function healthMessage(clientName: string, broke: string[], fixed: string[], results: Record<string, CheckResult>, niche?: string | null): string {
  const lines: string[] = []
  for (const k of broke) {
    const d = BY_KEY.get(k)!
    lines.push(
      `:rotating_light: *${clientName}: ${d.label} is broken.* ${results[k].detail}.`,
      `   How to fix: ${fixFor(d, niche)}${d.owner ? ` (needs ${d.owner})` : ''}`
    )
  }
  for (const k of fixed) lines.push(`:white_check_mark: *${clientName}: ${BY_KEY.get(k)!.label} is working again.* ${results[k].detail}.`)
  return lines.join('\n')
}

/** Daily: every client's checks; post breaks and fixes to that client's team channel. */
export async function runHealthChecks(): Promise<{ clients: number; alerts: number }> {
  const { rows: clients } = await db.query<{ id: string; name: string; niche: string | null }>(`SELECT id, name, niche FROM clients WHERE NOT is_demo ORDER BY name`)
  let alerts = 0
  for (const cl of clients) {
    try {
      const { results, broke, fixed } = await refreshChecks(cl.id)
      if (!broke.length && !fixed.length) continue
      const { teamUrl } = await getSlackConfig(cl.id)
      if (!teamUrl) continue // nowhere internal to post; it still shows in the Kado checklist
      await postSlack(teamUrl, healthMessage(cl.name, broke, fixed, results, cl.niche))
      alerts++
    } catch (err) {
      console.error(`[client-health] ${cl.name} failed`, err)
    }
  }
  return { clients: clients.length, alerts }
}

export type SetupStatus = 'done' | 'todo' | 'not_needed' | 'not_yet' | 'client_done'

export interface SetupItemView extends SetupItemDef {
  /**
   * client_done (2026-12-11): the client ticked it in their Slack channel.
   * It still counts as left until a GCG person confirms it.
   */
  status: SetupStatus
  detail: string | null
  doneBy: string | null
  doneAt: string | null
  checkedAt: string | null
}

/** The checklist items for one business type (clients.niche). */
export function itemsFor(niche: string | null | undefined): SetupItemDef[] {
  const type = testingProfile(niche).type
  return SETUP_ITEMS.filter((i) => !i.types || i.types.includes(type))
}

export function setupItemDef(key: string): SetupItemDef | undefined {
  return BY_KEY.get(key)
}

/** The checklist as the dashboard (and Slack) shows it (uses stored check results; no live calls). */
export async function getSetup(clientId: string): Promise<{ items: SetupItemView[]; left: number; total: number; niche: string | null }> {
  const [{ rows: manual }, { rows: health }, { rows: cl }] = await Promise.all([
    db.query<{ item_key: string; status: 'done' | 'not_needed' | 'client_done'; done_by: string | null; done_at: Date }>(
      `SELECT item_key, status, done_by, done_at FROM client_setup_items WHERE client_id = $1`, [clientId]),
    db.query<{ check_key: string; ok: boolean; applies: boolean; detail: string | null; checked_at: Date }>(
      `SELECT check_key, ok, applies, detail, checked_at FROM client_health_state WHERE client_id = $1`, [clientId]),
    db.query<{ niche: string | null; ica_submitted: Date | null }>(
      `SELECT c.niche, (SELECT MAX(r.submitted_at) FROM ica_runs r WHERE r.client_id = c.id) AS ica_submitted FROM clients c WHERE c.id = $1`, [clientId]),
  ])
  const m = new Map(manual.map((r) => [r.item_key, r]))
  const h = new Map(health.map((r) => [r.check_key, r]))
  const niche = cl[0]?.niche ?? null
  const icaSubmitted = cl[0]?.ica_submitted ?? null
  const items: SetupItemView[] = itemsFor(niche).map((def) => {
    const d = { ...def, fix: fixFor(def, niche) }
    if (d.kind === 'manual') {
      const r = m.get(d.key)
      // The ICA ticks itself once the form is submitted.
      if (d.key === 'ica_questionnaire' && icaSubmitted && r?.status !== 'done') {
        return { ...d, status: 'done', detail: null, doneBy: 'ICA form', doneAt: new Date(icaSubmitted).toISOString(), checkedAt: null }
      }
      return { ...d, status: r?.status ?? 'todo', detail: null, doneBy: r?.done_by ?? null, doneAt: r ? new Date(r.done_at).toISOString() : null, checkedAt: null }
    }
    const r = h.get(d.key)
    const status = !r ? 'todo' : !r.applies ? 'not_yet' : r.ok ? 'done' : 'todo'
    return { ...d, status, detail: r?.detail ?? 'Not checked yet', doneBy: null, doneAt: null, checkedAt: r ? new Date(r.checked_at).toISOString() : null }
  })
  const counted = items.filter((i) => i.status !== 'not_yet' && i.status !== 'not_needed')
  return { items, left: counted.filter((i) => i.status === 'todo' || i.status === 'client_done').length, total: counted.length, niche }
}

/** Items only the account owner can tick. */
export function isOwnerOnlyItem(key: string): boolean {
  return BY_KEY.get(key)?.ownerOnly === true
}

export async function setManualItem(
  clientId: string,
  key: string,
  status: 'done' | 'not_needed' | 'todo' | 'client_done',
  by: string
): Promise<boolean> {
  const d = BY_KEY.get(key)
  if (!d || d.kind !== 'manual') return false
  if (status === 'not_needed' && !d.canSkip) return false
  if (status === 'todo') await db.query(`DELETE FROM client_setup_items WHERE client_id = $1 AND item_key = $2`, [clientId, key])
  else
    await db.query(
      `INSERT INTO client_setup_items (client_id, item_key, status, done_by) VALUES ($1,$2,$3,$4)
       ON CONFLICT (client_id, item_key) DO UPDATE SET status = EXCLUDED.status, done_by = EXCLUDED.done_by, done_at = NOW()`,
      [clientId, key, status, by]
    )
  return true
}
