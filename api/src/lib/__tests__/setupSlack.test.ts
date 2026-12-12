import { beforeEach, describe, expect, it, vi } from 'vitest'

// Onboarding checklists in Slack (2026-12-11), on a fake database and a fake
// Slack: the client's list, the team's list, carryover and colours, client
// "says done" and GCG verifying, owner-only items, and two-way sync with Kado.

const CLIENT = '11111111-2222-4333-8444-555555555555'
const OWNER_ID = 'aaaaaaaa-2222-4333-8444-555555555555'
const BUYER_ID = 'bbbbbbbb-2222-4333-8444-555555555555'

interface Live { client_id: string; side: string; channel_id: string; message_ts: string | null; intro: string | null; posted_on: string | null; started_at: Date; finished_at: Date | null; item_keys: string[] | null }
const state = {
  niche: 'ecommerce',
  items: new Map<string, { status: string; done_by: string | null }>(),
  live: new Map<string, Live>(),
  icaSubmitted: null as Date | null,
  // Slack user -> email; email -> Kado user; Kado user -> role on the client
  slackEmail: { U_OWNER: 'owner@gcg.test', U_BUYER: 'buyer@gcg.test', U_VIEW: 'viewer@gcg.test' } as Record<string, string>,
  kadoUser: { 'owner@gcg.test': OWNER_ID, 'buyer@gcg.test': BUYER_ID, 'viewer@gcg.test': 'cccccccc-2222-4333-8444-555555555555' } as Record<string, string>,
  roles: { [OWNER_ID]: 'owner', [BUYER_ID]: 'media_buyer' } as Record<string, string>,
}

vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string, p: unknown[] = []) => {
      const rows = (r: unknown[], rowCount = r.length) => ({ rows: r, rowCount })
      if (sql.includes('SELECT item_key, status')) return rows([...state.items].map(([item_key, v]) => ({ item_key, ...v, done_at: new Date() })))
      if (sql.includes('INSERT INTO client_setup_items')) {
        state.items.set(p[1] as string, { status: p[2] as string, done_by: p[3] as string })
        return rows([])
      }
      if (sql.includes('DELETE FROM client_setup_items')) {
        state.items.delete(p[1] as string)
        return rows([])
      }
      if (sql.includes('FROM client_health_state')) return rows([])
      if (sql.includes('AS ica_submitted')) return rows([{ niche: state.niche, ica_submitted: state.icaSubmitted }])
      if (sql.includes('FROM slack_setup_checklists WHERE client_id = $1 AND side = $2')) return rows(state.live.has(p[1] as string) ? [state.live.get(p[1] as string)] : [])
      if (sql.includes("FROM slack_setup_checklists WHERE side = 'client'")) return rows([...state.live.values()].filter((l) => l.side === 'client'))
      if (sql.includes('INSERT INTO slack_setup_checklists')) {
        const old = state.live.get(p[1] as string)
        state.live.set(p[1] as string, {
          client_id: p[0] as string, side: p[1] as string, channel_id: p[2] as string, message_ts: p[3] as string, intro: p[4] as string | null,
          posted_on: p[5] as string, item_keys: p[6] as string[] | null, started_at: old?.started_at ?? new Date(), finished_at: old?.finished_at ?? null,
        })
        return rows([])
      }
      if (sql.includes('SET finished_at = NOW()')) {
        const l = state.live.get('client')
        if (!l || l.finished_at) return rows([], 0)
        l.finished_at = new Date()
        return rows([], 1)
      }
      if (sql.includes('SET finished_at = NULL')) {
        const l = state.live.get('client')
        if (l) l.finished_at = null
        return rows([])
      }
      if (sql.includes(`AS "clientChannel"`)) return rows([{ name: 'oko', niche: state.niche, clientChannel: 'CCLIENT', teamChannel: 'CTEAM' }])
      if (sql.includes("status = 'awaiting_form'")) return rows([{ token: 'tok123' }])
      if (sql.includes('FROM users WHERE LOWER(email)')) return rows(state.kadoUser[p[0] as string] ? [{ id: state.kadoUser[p[0] as string] }] : [])
      if (sql.includes('owner_user_id = $2 AS is_owner')) {
        const role = state.roles[p[1] as string] ?? null
        return rows([{ is_owner: role === 'owner', collab_role: role === 'owner' ? null : role, team_role: null }])
      }
      if (sql.includes("JSON_AGG") || sql.includes('slack_team_channel_id\' AS channel')) return rows([{ id: CLIENT, name: 'oko', channel: 'CTEAM' }])
      return rows([])
    }),
  },
}))

const slack: { method: string; body: Record<string, unknown> }[] = []
let tsSeq = 0
vi.mock('../slackChannels', () => ({
  slackCall: vi.fn(async (method: string, body: Record<string, unknown>) => {
    slack.push({ method, body })
    if (method === 'users.info') {
      const email = state.slackEmail[body.user as string]
      return { ok: true, user: { is_restricted: body.user === 'U_GUEST', profile: { email } } }
    }
    if (method === 'chat.postMessage') return { ok: true, ts: `100.${++tsSeq}` }
    return { ok: true }
  }),
  clientMention: vi.fn(async () => '<@U_GUEST>'),
}))
vi.mock('../budgetChanges', () => ({
  kadoActor: async (id: string) => ({ label: id === OWNER_ID ? 'Jayden Greene' : 'Mia Buyer', via: 'dashboard' }),
  slackActor: async () => ({ label: 'Cara Client', via: 'slack' }),
}))
vi.mock('../ica/pipeline', () => ({
  formUrl: (t: string) => `https://kado.test/ica/${t}`,
  ensureIcaRun: async () => ({ url: 'https://kado.test/ica/tok123', created: false }),
}))
vi.mock('../slackJoin', async (orig) => ({ ...(await orig<typeof import('../slackJoin')>()), clientOwnerAccess: async () => null }))

import {
  actionId, checklistColor, clientDailyMessage, clientItemDefs, ClientLine, dayCount, decodeChecklistAction, movedMessage, teamMessage, TeamLine, welcomeMessage,
} from '../setupSlack/render'
import { handleChecklistAction, onSetupChanged, postWelcome, runClientChecklists, runTeamChecklists, setItemFromKado } from '../setupSlack/run'
import { accessChecklist } from '../slackJoin'
import { getSetup, itemsFor, SETUP_ITEMS } from '../clientSetup'
import { SLACK_COLORS } from '../slackPost'

const flush = () => new Promise((r) => setTimeout(r, 10))
const posts = () => slack.filter((s) => s.method === 'chat.postMessage')
const updates = () => slack.filter((s) => s.method === 'chat.update')
const live = (side: string, o: Partial<Live> = {}): Live => ({
  client_id: CLIENT, side, channel_id: side === 'client' ? 'CCLIENT' : 'CTEAM', message_ts: side === 'client' ? '1.1' : '2.2',
  intro: null, posted_on: '2026-12-10', started_at: new Date(), finished_at: null, item_keys: null, ...o,
})
const json = (x: unknown) => JSON.stringify(x)

beforeEach(() => {
  slack.length = 0
  state.niche = 'ecommerce'
  state.items.clear()
  state.live.clear()
  state.icaSubmitted = null
})

// ---------- the lists ----------

describe('what is on each list', () => {
  it('maps every client line to a setup item, by business type', () => {
    const keys = (n: string) => clientItemDefs(n, 'https://x/ica').map((d) => d.key)
    expect(keys('ecommerce')).toEqual(['ica_questionnaire', 'onboarding_call', 'access_shopify', 'access_meta', 'access_klaviyo', 'access_ga4', 'access_tiktok_shop', 'brand_assets'])
    expect(keys('lead_gen')).toEqual(['ica_questionnaire', 'onboarding_call', 'access_meta', 'access_crm', 'access_website', 'access_google_ads', 'access_ga4', 'brand_assets'])
    expect(keys('call')).toContain('access_gbp')
    for (const n of ['ecommerce', 'lead_gen', 'call', 'info_product', 'saas', 'other']) {
      const setupKeys = itemsFor(n).map((i) => i.key)
      for (const k of keys(n)) expect(setupKeys).toContain(k)
    }
  })

  it('the welcome access lines are the same as the checklist lines', () => {
    expect(accessChecklist('call')).toEqual(clientItemDefs('call', null).slice(2).map((d) => d.text))
  })

  it('links the live ICA form and the kickoff calendar', () => {
    const [ica, kickoff] = clientItemDefs('ecommerce', 'https://kado.test/ica/tok123')
    expect(ica.text).toContain('<https://kado.test/ica/tok123|Fill out the ICA questionnaire>')
    expect(kickoff.text).toMatch(/^<https:\/\/api\.leadconnectorhq\.com\/widget\/bookings\/partnerwithgcg-onboarding\|Book your kickoff call>$/)
  })

  it('product samples are gone, CRM / website / GBP are only for service businesses', () => {
    expect(SETUP_ITEMS.some((i) => i.key === 'product_samples' || /sample/i.test(i.label))).toBe(false)
    expect(itemsFor('ecommerce').map((i) => i.key)).not.toContain('access_crm')
    expect(itemsFor('lead_gen').map((i) => i.key)).not.toContain('access_shopify')
    expect(itemsFor('lead_gen').map((i) => i.key)).not.toContain('access_gbp')
    expect(itemsFor('call').map((i) => i.key)).toContain('access_gbp')
  })

  it('decodes ticks, unticks, confirm and not yet', () => {
    const id = actionId('team', CLIENT, 'access_meta')
    expect(decodeChecklistAction({ action_id: id, selected_options: [{ value: 'done' }] })).toEqual({ side: 'team', clientId: CLIENT, key: 'access_meta', pick: 'done' })
    expect(decodeChecklistAction({ action_id: id, selected_options: [] })!.pick).toBe('none')
    expect(decodeChecklistAction({ action_id: id, selected_options: [{ value: 'reject' }] })!.pick).toBe('reject')
    expect(decodeChecklistAction({ action_id: actionId('client', CLIENT, 'access_meta'), selected_options: [{ value: 'done' }] })!.side).toBe('client')
    expect(decodeChecklistAction({ action_id: 'setup:x:abc:access_meta' })).toBeNull()
    expect(decodeChecklistAction({ action_id: 'todo:123' })).toBeNull()
  })
})

// ---------- carryover message and colour ----------

describe('carryover message and colour', () => {
  const defs = clientItemDefs('ecommerce', 'https://kado.test/ica/tok123')
  const line = (key: string, days: number, status: ClientLine['status'] = 'todo'): ClientLine => ({ def: defs.find((d) => d.key === key)!, status, days })

  it('red when a high-priority item is open or anything is 3+ days old, yellow otherwise', () => {
    expect(checklistColor([{ key: 'access_meta', days: 0 }])).toBe(SLACK_COLORS.urgent)
    expect(checklistColor([{ key: 'access_shopify', days: 0 }])).toBe(SLACK_COLORS.urgent)
    expect(checklistColor([{ key: 'access_crm', days: 0 }])).toBe(SLACK_COLORS.urgent)
    expect(checklistColor([{ key: 'ica_questionnaire', days: 1 }])).toBe(SLACK_COLORS.urgent)
    expect(checklistColor([{ key: 'brand_assets', days: 3 }])).toBe(SLACK_COLORS.urgent)
    expect(checklistColor([{ key: 'brand_assets', days: 2 }, { key: 'access_klaviyo', days: 2 }])).toBe(SLACK_COLORS.followUp)
  })

  it('one friendly line per item with a day count, and a checkbox each', () => {
    const m = clientDailyMessage(CLIENT, '<@U_GUEST>', 'OKO', [line('brand_assets', 2), line('access_klaviyo', 1)], null) as {
      text: string; attachments: { color: string; blocks: { text?: { text: string }; accessory?: { action_id: string } }[] }[]
    }
    expect(m.text).toBe("<@U_GUEST> Good morning! 2 things left to get OKO set up. Tick each one when it's done.")
    expect(m.attachments[0].color).toBe(SLACK_COLORS.followUp)
    expect(m.attachments[0].blocks[0].text!.text).toContain('open 2 days')
    expect(m.attachments[0].blocks[1].text!.text).toContain('open 1 day')
    expect(m.attachments[0].blocks[0].accessory!.action_id).toBe(actionId('client', CLIENT, 'brand_assets'))
    expect(dayCount(0)).toBe('new today')
    expect(json(m)).not.toContain('—')
  })

  it('a ticked line shows the client it is being checked', () => {
    const m = clientDailyMessage(CLIENT, '<@U>', 'OKO', [line('access_meta', 1, 'client_done')], null)
    expect(json(m)).toContain("We're checking it")
    expect(json(m)).toContain('initial_options')
  })

  it('yesterday\'s message becomes a short moved line; the welcome keeps its intro', () => {
    expect(json(movedMessage(null))).toContain("Moved to today's checklist")
    expect((movedMessage(null) as { attachments: unknown[] }).attachments).toEqual([])
    expect(json(movedMessage('Hey, welcome in'))).toContain('Hey, welcome in')
  })

  it('the team list shows every group, auto statuses, and Jayden-only items', async () => {
    state.items.set('access_meta', { status: 'client_done', done_by: 'Cara Client (client)' })
    const setup = await getSetup(CLIENT)
    const lines: TeamLine[] = setup.items.map((i) => ({ def: i, status: i.status, detail: i.detail, doneBy: i.doneBy, days: 1 }))
    const m = json(teamMessage(CLIENT, 'OKO', lines, null))
    for (const g of ['Kickoff', 'Access from the client', 'Kado connections', 'Overnight agents']) expect(m).toContain(g)
    expect(m).toContain('Jayden only')
    expect(m).toContain('Client says done, check it')
    expect(m).toContain(':red_circle:')
    expect(m).toContain(SLACK_COLORS.urgent)
    expect(m).not.toContain('—')
  })
})

// ---------- the client ticks, GCG verifies ----------

describe('client says done, GCG checks it', () => {
  beforeEach(() => {
    state.live.set('client', live('client'))
    state.live.set('team', live('team'))
  })

  it('a client tick is "client says done" and still counts as left in Kado', async () => {
    const r = await handleChecklistAction({ side: 'client', clientId: CLIENT, key: 'access_meta', pick: 'done' }, 'U_GUEST', 'CCLIENT')
    expect(r).toEqual({ ok: true, changed: true })
    expect(state.items.get('access_meta')).toEqual({ status: 'client_done', done_by: 'Cara Client (client)' })
    const setup = await getSetup(CLIENT)
    expect(setup.items.find((i) => i.key === 'access_meta')!.status).toBe('client_done')
    expect(setup.left).toBeGreaterThan(0)
  })

  it('refuses a click from another channel', async () => {
    const r = await handleChecklistAction({ side: 'client', clientId: CLIENT, key: 'access_meta', pick: 'done' }, 'U_GUEST', 'CELSEWHERE')
    expect(r.ok).toBe(false)
  })

  it('GCG confirms in Slack: done', async () => {
    state.items.set('access_meta', { status: 'client_done', done_by: 'Cara Client (client)' })
    await handleChecklistAction({ side: 'team', clientId: CLIENT, key: 'access_meta', pick: 'confirm' }, 'U_BUYER', 'CTEAM')
    expect(state.items.get('access_meta')).toEqual({ status: 'done', done_by: 'Mia Buyer' })
  })

  it('GCG says not yet: back to todo and the client hears it in the thread', async () => {
    state.items.set('access_meta', { status: 'client_done', done_by: 'Cara Client (client)' })
    await handleChecklistAction({ side: 'team', clientId: CLIENT, key: 'access_meta', pick: 'reject' }, 'U_BUYER', 'CTEAM')
    expect(state.items.has('access_meta')).toBe(false)
    const note = posts().find((p) => p.body.channel === 'CCLIENT')!
    expect(note.body.thread_ts).toBe('1.1')
    expect(note.body.text).toContain("We checked this one and don't see it yet")
    expect(note.body.text).toContain('*Meta:*')
  })

  it('unticking it in Kado tells the client too', async () => {
    state.items.set('brand_assets', { status: 'client_done', done_by: 'Cara Client (client)' })
    expect(await setItemFromKado(CLIENT, 'brand_assets', 'todo', 'Mia Buyer')).toBe(true)
    await flush()
    expect(posts().some((p) => p.body.thread_ts === '1.1' && String(p.body.text).includes('Brand assets'))).toBe(true)
  })

  it('the client cannot untick something GCG already confirmed', async () => {
    state.items.set('access_meta', { status: 'done', done_by: 'Mia Buyer' })
    const r = await handleChecklistAction({ side: 'client', clientId: CLIENT, key: 'access_meta', pick: 'none' }, 'U_GUEST', 'CCLIENT')
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('already checked') })
    expect(state.items.get('access_meta')!.status).toBe('done')
  })

  it('the ICA ticks itself once the form is submitted', async () => {
    state.icaSubmitted = new Date()
    const ica = (await getSetup(CLIENT)).items.find((i) => i.key === 'ica_questionnaire')!
    expect(ica).toMatchObject({ status: 'done', doneBy: 'ICA form' })
  })

  it('posts "All set, thank you!" once when the last client item is ticked', async () => {
    for (const d of clientItemDefs('ecommerce', null)) state.items.set(d.key, { status: 'client_done', done_by: 'Cara' })
    await onSetupChanged(CLIENT)
    await onSetupChanged(CLIENT)
    const allSet = posts().filter((p) => String(p.body.text).includes('All set, thank you!'))
    expect(allSet).toHaveLength(1)
    expect(allSet[0].body.channel).toBe('CCLIENT')
  })
})

// ---------- owner-only items ----------

describe('owner-only items in the team list', () => {
  beforeEach(() => state.live.set('team', live('team')))

  it('a media buyer cannot tick a Jayden-only item; the owner can', async () => {
    const no = await handleChecklistAction({ side: 'team', clientId: CLIENT, key: 'agent_rules', pick: 'done' }, 'U_BUYER', 'CTEAM')
    expect(no).toMatchObject({ ok: false, message: expect.stringContaining('Jayden only') })
    expect(state.items.has('agent_rules')).toBe(false)
    const yes = await handleChecklistAction({ side: 'team', clientId: CLIENT, key: 'agent_rules', pick: 'done' }, 'U_OWNER', 'CTEAM')
    expect(yes).toEqual({ ok: true, changed: true })
    expect(state.items.get('agent_rules')).toEqual({ status: 'done', done_by: 'Jayden Greene' })
  })

  it('a media buyer can tick normal items; viewers and guests cannot tick at all', async () => {
    expect(await handleChecklistAction({ side: 'team', clientId: CLIENT, key: 'brand_assets', pick: 'done' }, 'U_BUYER', 'CTEAM')).toEqual({ ok: true, changed: true })
    expect((await handleChecklistAction({ side: 'team', clientId: CLIENT, key: 'access_klaviyo', pick: 'done' }, 'U_VIEW', 'CTEAM')).ok).toBe(false)
    expect((await handleChecklistAction({ side: 'team', clientId: CLIENT, key: 'access_klaviyo', pick: 'done' }, 'U_GUEST', 'CTEAM')).ok).toBe(false)
  })

  it('auto items are not tickable', async () => {
    expect((await handleChecklistAction({ side: 'team', clientId: CLIENT, key: 'meta_connected', pick: 'done' }, 'U_OWNER', 'CTEAM')).ok).toBe(false)
  })
})

// ---------- two-way sync ----------

describe('ticks in Kado update the live Slack lists right away', () => {
  it('chat.update on both stored messages, showing the item ticked', async () => {
    state.live.set('client', live('client'))
    state.live.set('team', live('team'))
    expect(await setItemFromKado(CLIENT, 'access_shopify', 'done', 'Mia Buyer')).toBe(true)
    await flush()
    const u = updates()
    const client = u.find((x) => x.body.channel === 'CCLIENT' && x.body.ts === '1.1')!
    const team = u.find((x) => x.body.channel === 'CTEAM' && x.body.ts === '2.2')!
    expect(client).toBeTruthy()
    expect(team).toBeTruthy()
    expect(json(client.body)).toMatch(/~\*Shopify:\*[^~]*~/)
    expect(json(team.body)).toContain('~Shopify collaborator access~')
    expect(json(team.body)).toContain('done by Mia Buyer')
  })

  it('not needed shows on both too', async () => {
    state.live.set('client', live('client'))
    state.live.set('team', live('team'))
    await setItemFromKado(CLIENT, 'access_tiktok_shop', 'not_needed', 'Mia Buyer')
    await flush()
    expect(json(updates().find((x) => x.body.channel === 'CCLIENT')!.body)).toContain('not needed')
    expect(json(updates().find((x) => x.body.channel === 'CTEAM')!.body)).toContain('~TikTok Shop seller center access~')
  })
})

// ---------- posting ----------

describe('welcome and daily carryover', () => {
  it('the welcome becomes the live client list, with every client item', async () => {
    const ts = await postWelcome({ clientId: CLIENT, channel: 'CCLIENT', intro: 'Hey <@U_GUEST>, welcome in', fallback: 'Welcome', icaUrl: 'https://kado.test/ica/tok123', whoToAdd: null })
    const row = state.live.get('client')!
    expect(row).toMatchObject({ message_ts: ts, intro: 'Hey <@U_GUEST>, welcome in', channel_id: 'CCLIENT' })
    expect(row.item_keys).toHaveLength(8)
    expect(json(posts()[0].body)).toContain('https://kado.test/ica/tok123')
  })

  it('10 AM: posts the remaining items fresh and moves yesterday\'s (welcome keeps its intro)', async () => {
    state.live.set('client', live('client', { intro: 'Hey, welcome in' }))
    for (const k of ['ica_questionnaire', 'onboarding_call', 'access_shopify', 'access_klaviyo', 'access_ga4', 'access_tiktok_shop']) state.items.set(k, { status: 'done', done_by: 'x' })
    expect(await runClientChecklists()).toEqual({ posted: 1, allSet: 0 })
    const today = posts()[0]
    expect(today.body.channel).toBe('CCLIENT')
    expect(today.body.text).toContain('2 things left')
    expect(json(today.body)).toContain(SLACK_COLORS.urgent) // Meta access is open
    const moved = updates().find((u) => u.body.ts === '1.1')!
    expect(json(moved.body)).toContain("Moved to today's checklist")
    expect(json(moved.body)).toContain('Hey, welcome in')
    expect(state.live.get('client')!.item_keys).toEqual(['access_meta', 'brand_assets'])
    // Same day again: nothing new.
    slack.length = 0
    expect((await runClientChecklists()).posted).toBe(0)
  })

  it('stops when everything is ticked and says all set once', async () => {
    state.live.set('client', live('client'))
    for (const d of clientItemDefs('ecommerce', null)) state.items.set(d.key, { status: 'done', done_by: 'x' })
    expect(await runClientChecklists()).toEqual({ posted: 0, allSet: 1 })
    expect(await runClientChecklists()).toEqual({ posted: 0, allSet: 0 })
  })

  it('team list: posted while anything is left, yesterday\'s moved', async () => {
    state.live.set('team', live('team'))
    expect(await runTeamChecklists()).toEqual({ posted: 1 })
    expect(posts()[0].body.channel).toBe('CTEAM')
    expect(json(updates().find((u) => u.body.ts === '2.2')!.body)).toContain("Moved to today's checklist")
  })
})
