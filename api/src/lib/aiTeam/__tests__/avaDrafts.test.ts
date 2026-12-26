import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const query = vi.fn()
vi.mock('../../../db', () => ({ db: { query: (...a: unknown[]) => query(...a) } }))

import { runTool, toolDefsFor } from '../tools'
import { AGENTS } from '../roster'
import {
  KLAVIYO_WRITE_TOOLS,
  accountMatches,
  allMessagesDraft,
  campaignDraftPayload,
  flowDraftPayload,
  hasUnsubscribe,
  isDraftPath,
  klaviyoPost,
  imageKind,
} from '../klaviyoDrafts'
import { announcementText, storeGet, trimProduct, STORE_MAX_BYTES } from '../storeRead'

const CID = '11111111-2222-3333-4444-555555555555'
const ctx = { agent: 'ava' as const, channel: 'C', threadTs: '1', askedBy: 'Jayden' }

/** db: client lookup, then the Klaviyo key lookup. */
function mockClient(opts: { name?: string; shop?: Record<string, unknown> | null; key?: string | null } = {}) {
  query.mockImplementation(async (sql: string) => {
    if (/FROM clients c WHERE c\.id/.test(sql)) return { rows: [{ name: opts.name ?? 'Acme Socks', shopify: opts.shop === undefined ? { shop_domain: 'acme-socks.myshopify.com', public_domain: 'acmesocks.com', admin_api_token: 'shpat_secret' } : opts.shop, judgeme: null }] }
    if (/platform = 'klaviyo'/.test(sql)) return { rows: opts.key === null ? [] : [{ config: { api_key: opts.key ?? 'pk_test_123' } }] }
    return { rows: [] }
  })
}

type Call = { url: string; method: string; body: unknown }
let calls: Call[] = []

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const ACCOUNT_OK = { data: [{ id: 'ACC1', attributes: { contact_information: { organization_name: 'Acme Socks', website_url: 'https://www.acmesocks.com', default_sender_email: 'hi@acmesocks.com', default_sender_name: 'Acme Socks' }, timezone: 'America/New_York', test_account: false } }] }
const ACCOUNT_OTHER = { data: [{ id: 'ACC2', attributes: { contact_information: { organization_name: 'Other Brand', website_url: 'https://otherbrand.com', default_sender_email: 'hi@otherbrand.com', default_sender_name: 'Other Brand' }, timezone: 'America/New_York' } }] }

function mockFetch(route: (url: string, method: string, body: unknown) => Response | undefined) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (u: string | URL, init?: RequestInit) => {
      const url = String(u)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      const r = route(url, method, body)
      if (!r) throw new Error(`unexpected fetch ${method} ${url}`)
      return r
    })
  )
}

const klaviyoWrites = () => calls.filter((c) => c.url.includes('a.klaviyo.com') && c.method !== 'GET')

beforeEach(() => {
  query.mockReset()
  calls = []
})
afterEach(() => vi.unstubAllGlobals())

describe('who gets the new tools', () => {
  it('Ava has the draft and store tools; Marcus only reads', async () => {
    const ava = toolDefsFor('ava').map((t) => t.name)
    for (const t of [...KLAVIYO_WRITE_TOOLS, 'store_read', 'klaviyo_account', 'klaviyo_templates', 'klaviyo_audiences', 'klaviyo_report']) expect(ava).toContain(t)
    const marcus = toolDefsFor('marcus').map((t) => t.name)
    for (const t of KLAVIYO_WRITE_TOOLS) expect(marcus).not.toContain(t)
    expect(marcus).toContain('klaviyo_account')
    const r = await runTool('marcus', 'klaviyo_create_campaign_draft', { client_id: CID }, { ...ctx, agent: 'marcus' })
    expect(r.isError).toBe(true)
    expect(query).not.toHaveBeenCalled()
  })
  it("Ava's job says drafts, account check first, and still no send or schedule", () => {
    const job = AGENTS.ava.job.join(' ')
    expect(job).toMatch(/Do, then report/)
    expect(job).toMatch(/klaviyo_account first/)
    expect(job).toMatch(/can't send, schedule, set live/)
    expect(job).not.toMatch(/cannot create/)
  })
})

describe('Klaviyo write guard', () => {
  it('only draft paths are allowed', async () => {
    for (const p of ['images', 'templates', 'campaigns', 'campaign-message-assign-template', 'flows', 'tags', 'tags/abc/relationships/campaigns']) expect(isDraftPath(p)).toBe(true)
    for (const p of ['campaign-send-jobs', 'campaign-send-jobs/1', 'flows/abc', 'campaigns/abc', 'profile-subscription-bulk-create-jobs', 'profile-suppression-bulk-create-jobs', 'tags/abc/relationships/lists', 'lists', 'segments', 'coupons', 'template-clone'])
      expect(isDraftPath(p)).toBe(false)
    mockFetch(() => json({}))
    await expect(klaviyoPost('k', 'campaign-send-jobs', {})).rejects.toThrow(/Drafts only/)
    expect(calls).toHaveLength(0)
  })
})

describe('account check', () => {
  const client = { id: CID, name: 'Acme Socks', hosts: ['acmesocks.com', 'acme-socks.myshopify.com'] }
  it('matches on website, sender domain or name', () => {
    expect(accountMatches(client, { id: 'a', organization_name: null, website_url: 'https://www.acmesocks.com/', default_sender_name: null, default_sender_email: null, timezone: null, test_account: null }).ok).toBe(true)
    expect(accountMatches(client, { id: 'a', organization_name: null, website_url: null, default_sender_name: null, default_sender_email: 'news@mail.acmesocks.com', timezone: null, test_account: null }).ok).toBe(true)
    expect(accountMatches({ ...client, name: 'O.K.O.', hosts: [] }, { id: 'a', organization_name: 'OKO', website_url: null, default_sender_name: null, default_sender_email: null, timezone: null, test_account: null }).ok).toBe(true)
    expect(accountMatches({ ...client, name: 'oko', hosts: ['okonutrition.com'] }, { id: 'a', organization_name: 'OKO Nutrition', website_url: null, default_sender_name: null, default_sender_email: null, timezone: null, test_account: null }).ok).toBe(true)
    expect(accountMatches({ ...client, name: 'oko', hosts: ['okonutrition.com'] }, { id: 'a', organization_name: 'Brooko Supply', website_url: null, default_sender_name: null, default_sender_email: null, timezone: null, test_account: null }).ok).toBe(false)
    expect(accountMatches(client, { id: 'a', organization_name: 'Other Brand', website_url: 'https://otherbrand.com', default_sender_name: 'Other', default_sender_email: 'x@otherbrand.com', timezone: null, test_account: null }).ok).toBe(false)
  })
  it('a mismatched account is refused before any write, for every write tool', async () => {
    const inputs: Record<string, Record<string, unknown>> = {
      klaviyo_upload_image: { client_id: CID, url: 'https://cdn.shopify.com/a.png' },
      klaviyo_create_template: { client_id: CID, name: 'ACME | Email | Test | 2026-12-26', html: '<p>Hi</p>{% unsubscribe %}' },
      klaviyo_create_campaign_draft: { client_id: CID, channel: 'sms', name: 'ACME | SMS | Test | 2026-12-26', included: ['Li1'], body: 'Hi' },
      klaviyo_create_flow_draft: { client_id: CID, name: 'ACME | Flow | Welcome', trigger: { type: 'list', id: 'Li1' }, steps: [{ type: 'sms', body: 'Hi' }] },
    }
    for (const tool of KLAVIYO_WRITE_TOOLS) {
      calls = []
      mockClient()
      mockFetch((url) => (url.endsWith('/api/accounts') ? json(ACCOUNT_OTHER) : json({ data: { id: 'X' } })))
      const r = await runTool('ava', tool, inputs[tool], ctx)
      expect(r.isError, tool).toBe(true)
      expect(r.content).toMatch(/Stopped, nothing was created/)
      expect(r.content).not.toContain('pk_test_123')
      expect(klaviyoWrites(), tool).toHaveLength(0)
    }
  })
  it('a client with no Klaviyo key is refused', async () => {
    mockClient({ key: null })
    mockFetch(() => undefined)
    const r = await runTool('ava', 'klaviyo_account', { client_id: CID }, ctx)
    expect(r.isError).toBe(true)
    expect(r.content).toMatch(/no Klaviyo connected/)
  })
  it('klaviyo_account reports the match and never shows the store token', async () => {
    mockClient()
    mockFetch((url) => (url.endsWith('/api/accounts') ? json(ACCOUNT_OK) : undefined))
    const r = await runTool('ava', 'klaviyo_account', { client_id: CID }, ctx)
    const out = JSON.parse(r.content)
    expect(out.matches_client).toBe(true)
    expect(out.organization_name).toBe('Acme Socks')
    expect(r.content).not.toContain('shpat_secret')
    expect(r.content).not.toContain('pk_test_123')
  })
})

describe('bad client ids', () => {
  it('refuses a made-up client id before the database or any fetch', async () => {
    mockFetch(() => undefined)
    for (const tool of ['store_read', 'klaviyo_account', 'klaviyo_create_template', 'klaviyo_create_campaign_draft']) {
      const r = await runTool('ava', tool, { client_id: 'acme', what: 'products', name: 'A | Email | B | 2026-12-26', html: '{% unsubscribe %}', channel: 'sms', included: ['L1'], body: 'x' }, ctx)
      expect(r.isError, tool).toBe(true)
      expect(r.content).toMatch(/client_id must be a Kado client id/)
    }
    expect(query).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })
  it('refuses an unknown or demo client', async () => {
    query.mockResolvedValue({ rows: [] })
    mockFetch(() => undefined)
    const r = await runTool('ava', 'store_read', { client_id: CID, what: 'products' }, ctx)
    expect(r.content).toMatch(/No such client/)
    expect(calls).toHaveLength(0)
  })
})

describe('templates', () => {
  it('refuses HTML with no unsubscribe tag, and HTML over 100 KB, before calling Klaviyo', async () => {
    mockClient()
    mockFetch(() => json(ACCOUNT_OK))
    const no = await runTool('ava', 'klaviyo_create_template', { client_id: CID, name: 'ACME | Email | Sale | 2026-12-26', html: '<p>Hi</p>' }, ctx)
    expect(no.isError).toBe(true)
    expect(no.content).toMatch(/unsubscribe/)
    const big = await runTool('ava', 'klaviyo_create_template', { client_id: CID, name: 'ACME | Email | Sale | 2026-12-26', html: `${'x'.repeat(100_001)}{% unsubscribe %}` }, ctx)
    expect(big.isError).toBe(true)
    expect(big.content).toMatch(/under 100 KB/)
    expect(calls).toHaveLength(0)
  })
  it('knows the unsubscribe tags', () => {
    expect(hasUnsubscribe('<a href="{% unsubscribe_url %}">x</a>')).toBe(true)
    expect(hasUnsubscribe("{% unsubscribe 'Opt out' %}")).toBe(true)
    expect(hasUnsubscribe('{{ unsubscribe_link }}')).toBe(true)
    expect(hasUnsubscribe('<a href="/unsubscribe">x</a>')).toBe(false)
  })
  it('creates a CODE template after the account check, named with " - Draft"', async () => {
    mockClient()
    mockFetch((url, method) => {
      if (url.endsWith('/api/accounts')) return json(ACCOUNT_OK)
      if (url.endsWith('/api/templates') && method === 'POST') return json({ data: { id: 'TPL1', attributes: { name: 'x' } } }, 201)
    })
    const r = await runTool('ava', 'klaviyo_create_template', { client_id: CID, name: 'sale email', html: '<p>Hi</p>{% unsubscribe %}' }, ctx)
    const out = JSON.parse(r.content)
    expect(out).toMatchObject({ created: true, kind: 'template', id: 'TPL1', status: 'draft' })
    expect(out.name).toBe('sale email - Draft')
    const post = klaviyoWrites()[0]
    expect(post.body).toEqual({ data: { type: 'template', attributes: { name: 'sale email - Draft', editor_type: 'CODE', html: '<p>Hi</p>{% unsubscribe %}' } } })
    expect(calls.findIndex((c) => c.url.endsWith('/api/accounts'))).toBeLessThan(calls.indexOf(post))
  })
})

describe('campaign drafts', () => {
  it('the payload has no send time, send strategy or send job', () => {
    const p = campaignDraftPayload({
      name: 'ACME | Email | Sale | 2026-12-26',
      channel: 'email',
      included: ['L1'],
      excluded: ['S9'],
      email: { subject: 'Hi', preview_text: 'Pre', from_email: 'hi@acmesocks.com', from_label: 'Acme', reply_to_email: null },
      smartSending: true,
    })
    const s = JSON.stringify(p)
    expect(s).not.toMatch(/send_strategy|send_time|scheduled|datetime|send-job/i)
    expect(p.data.attributes.audiences).toEqual({ included: ['L1'], excluded: ['S9'] })
    expect(p.data.attributes['campaign-messages'].data[0].attributes.definition).toEqual({
      channel: 'email',
      label: 'ACME | Email | Sale | 2026-12-26',
      content: { subject: 'Hi', preview_text: 'Pre', from_email: 'hi@acmesocks.com', from_label: 'Acme', reply_to_email: null },
    })
  })
  it('creates an email draft, attaches the template, tags it, and only calls draft endpoints', async () => {
    mockClient()
    mockFetch((url, method) => {
      if (url.endsWith('/api/accounts')) return json(ACCOUNT_OK)
      if (url.endsWith('/api/campaigns') && method === 'POST')
        return json({ data: { id: 'CMP1', attributes: { status: 'Draft' }, relationships: { 'campaign-messages': { data: [{ type: 'campaign-message', id: 'MSG1' }] } } } }, 201)
      if (url.endsWith('/api/campaign-message-assign-template')) return json({ data: { id: 'MSG1' } })
      if (url.includes('/api/tags?')) return json({ data: [] })
      if (url.endsWith('/api/tags') && method === 'POST') return json({ data: { id: 'TAG1' } }, 201)
      if (url.endsWith('/api/tags/TAG1/relationships/campaigns')) return new Response(null, { status: 204 })
    })
    const r = await runTool(
      'ava',
      'klaviyo_create_campaign_draft',
      { client_id: CID, channel: 'email', name: 'ACME | Email | Sale | 2026-12-26', included: ['L1'], excluded: ['S9'], subject: 'Hi', preview_text: 'Pre', from_email: 'hi@acmesocks.com', from_label: 'Acme', template_id: 'TPL1' },
      ctx
    )
    expect(r.isError).toBe(false)
    const out = JSON.parse(r.content)
    expect(out).toMatchObject({ created: true, id: 'CMP1', message_id: 'MSG1', template: 'attached TPL1', tag: 'tagged "Draft"', link: 'https://www.klaviyo.com/campaign/CMP1/wizard' })
    const writes = klaviyoWrites()
    expect(writes.map((w) => w.url.replace('https://a.klaviyo.com/api/', ''))).toEqual(['campaigns', 'campaign-message-assign-template', 'tags', 'tags/TAG1/relationships/campaigns'])
    expect(writes.every((w) => w.method === 'POST')).toBe(true)
    expect(JSON.stringify(writes[0].body)).not.toMatch(/send_strategy|send_time/)
    expect(writes[1].body).toEqual({ data: { type: 'campaign-message', id: 'MSG1', relationships: { template: { data: { type: 'template', id: 'TPL1' } } } } })
  })
  it('an SMS draft carries the body, and bad audience ids are refused', async () => {
    const p = campaignDraftPayload({ name: 'n', channel: 'sms', included: ['L1'], excluded: [], smsBody: 'Hi there', smartSending: true })
    expect(p.data.attributes['campaign-messages'].data[0].attributes.definition).toEqual({ channel: 'sms', content: { body: 'Hi there' } })
    mockClient()
    mockFetch(() => undefined)
    const r = await runTool('ava', 'klaviyo_create_campaign_draft', { client_id: CID, channel: 'sms', name: 'n', included: ['bad id!'], body: 'x' }, ctx)
    expect(r.isError).toBe(true)
    expect(calls).toHaveLength(0)
  })
})

describe('flow drafts', () => {
  const steps = [
    { type: 'email' as const, template_id: 'T1', subject: 'Welcome', preview_text: null, from_email: 'hi@acmesocks.com', from_label: 'Acme', reply_to_email: null, name: '01 Email | welcome | 0' },
    { type: 'delay' as const, value: 2, unit: 'days' as const },
    { type: 'sms' as const, body: 'Hi', name: null },
  ]
  it('every message is Draft, not transactional, chained in a line', () => {
    const p = flowDraftPayload('ACME | Flow | Welcome', { type: 'list', id: 'L1' }, steps)
    const def = p.data.attributes.definition
    expect(allMessagesDraft(def)).toBe(true)
    expect(def.entry_action_id).toBe('step_1')
    expect(def.actions.map((a) => a.links.next)).toEqual(['step_2', 'step_3', null])
    expect(JSON.stringify(def)).not.toMatch(/"status":"(live|manual)"|"transactional":true/)
    expect(allMessagesDraft({ actions: [{ type: 'send-email', data: { status: 'live' } }] })).toBe(false)
  })
  it('creates the flow after the account check and reports every message Draft', async () => {
    mockClient()
    mockFetch((url, method, body) => {
      if (url.endsWith('/api/accounts')) return json(ACCOUNT_OK)
      if (url.endsWith('/api/flows') && method === 'POST') {
        const def = (body as { data: { attributes: { definition: unknown } } }).data.attributes.definition
        return json({ data: { id: 'FL1', attributes: { status: 'draft', definition: def } } }, 201)
      }
      if (url.includes('/api/tags?')) return json({ data: [{ id: 'TAG1' }] })
      if (url.endsWith('/api/tags/TAG1/relationships/flows')) return new Response(null, { status: 204 })
    })
    const r = await runTool('ava', 'klaviyo_create_flow_draft', { client_id: CID, name: 'ACME | Flow | Welcome', trigger: { type: 'list', id: 'L1' }, steps: [{ type: 'sms', body: 'Hi' }, { type: 'delay', value: 1, unit: 'days' }] }, ctx)
    const out = JSON.parse(r.content)
    expect(out).toMatchObject({ created: true, id: 'FL1', every_message_draft: true, link: 'https://www.klaviyo.com/flow/FL1/edit' })
    expect(klaviyoWrites().map((w) => w.url.replace('https://a.klaviyo.com/api/', ''))).toEqual(['flows', 'tags/TAG1/relationships/flows'])
  })
  it('refuses a flow with no message, or a bad step', async () => {
    mockClient()
    mockFetch(() => undefined)
    const a = await runTool('ava', 'klaviyo_create_flow_draft', { client_id: CID, name: 'n', trigger: { type: 'list', id: 'L1' }, steps: [{ type: 'delay', value: 1, unit: 'days' }] }, ctx)
    expect(a.content).toMatch(/at least one email or SMS/)
    const b = await runTool('ava', 'klaviyo_create_flow_draft', { client_id: CID, name: 'n', trigger: { type: 'list', id: 'L1' }, steps: [{ type: 'webhook' }] }, ctx)
    expect(b.content).toMatch(/type must be email, sms or delay/)
    expect(calls).toHaveLength(0)
  })
})

describe('store_read', () => {
  const product = {
    title: 'Crew Sock',
    handle: 'crew-sock',
    product_type: 'Socks',
    body_html: '<p>long description</p>'.repeat(50),
    variants: [
      { title: 'S', price: '12.00', compare_at_price: null, available: false, sku: 'X', inventory_quantity: 3 },
      { title: 'L', price: '15.00', compare_at_price: '20.00', available: true, sku: 'Y' },
    ],
    images: [1, 2, 3, 4, 5].map((i) => ({ src: `https://cdn.shopify.com/s/${i}.jpg`, alt: 'a' })),
  }
  it('trims a product to what a campaign needs', () => {
    const t = trimProduct(product, 'acmesocks.com', 3)
    expect(t).toEqual({
      title: 'Crew Sock',
      handle: 'crew-sock',
      url: 'https://acmesocks.com/products/crew-sock',
      product_type: 'Socks',
      price_min: 12,
      price_max: 15,
      any_in_stock: true,
      variants: [
        { title: 'S', price: 12, compare_at_price: null, available: false },
        { title: 'L', price: 15, compare_at_price: 20, available: true },
      ],
      images: ['https://cdn.shopify.com/s/1.jpg', 'https://cdn.shopify.com/s/2.jpg', 'https://cdn.shopify.com/s/3.jpg'],
    })
  })
  it('reads products from the saved public domain, trimmed', async () => {
    mockClient()
    mockFetch((url) => (url === 'https://acmesocks.com/products.json?limit=50&page=1' ? json({ products: [product] }) : undefined))
    const r = await runTool('ava', 'store_read', { client_id: CID, what: 'products' }, ctx)
    const out = JSON.parse(r.content)
    expect(out.products[0].handle).toBe('crew-sock')
    expect(r.content).not.toContain('long description')
    expect(r.content).not.toContain('inventory_quantity')
    expect(r.content).not.toContain('shpat_secret')
  })
  it('one product by handle; a bad handle is refused', async () => {
    mockClient()
    mockFetch((url) => (url === 'https://acmesocks.com/products/crew-sock.json' ? json({ product }) : undefined))
    const ok = JSON.parse((await runTool('ava', 'store_read', { client_id: CID, what: 'product', handle: 'crew-sock' }, ctx)).content)
    expect(ok.product.images).toHaveLength(5)
    const bad = await runTool('ava', 'store_read', { client_id: CID, what: 'product', handle: '../admin' }, ctx)
    expect(bad.isError).toBe(true)
  })
  it('caps the size of what it reads', async () => {
    mockFetch(() => new Response('x'.repeat(STORE_MAX_BYTES + 10)))
    await expect(storeGet('acmesocks.com', '/products.json')).rejects.toThrow(/too big/)
  })
  it('follows a redirect on the same domain, or myshopify to its own domain once, but no other domain', async () => {
    const redirect = (to: string) => new Response(null, { status: 301, headers: { location: to } })
    mockFetch((url) => {
      if (url === 'https://acmesocks.com/collections.json') return redirect('https://www.acmesocks.com/collections.json')
      if (url === 'https://www.acmesocks.com/collections.json') return json({ collections: [] })
      if (url === 'https://acme-socks.myshopify.com/products.json') return redirect('https://acmesocks.com/products.json')
      if (url === 'https://acmesocks.com/products.json') return redirect('https://evil.example.com/products.json')
      if (url === 'https://other.com/x') return redirect('https://evil.example.com/x')
    })
    expect((await storeGet('acmesocks.com', '/collections.json')).host).toBe('acmesocks.com')
    await expect(storeGet('acme-socks.myshopify.com', '/products.json')).rejects.toThrow(/another domain \(evil\.example\.com\)/)
    await expect(storeGet('other.com', '/x')).rejects.toThrow(/another domain/)
    expect(calls.some((c) => c.url.includes('evil'))).toBe(false)
  })
  it('a client with no store domain gets a plain message', async () => {
    mockClient({ shop: null })
    mockFetch(() => undefined)
    const r = await runTool('ava', 'store_read', { client_id: CID, what: 'collections' }, ctx)
    expect(r.content).toMatch(/no store domain saved/)
  })
  it('pulls the announcement bar text', () => {
    const html = '<div class="announcement-bar"><p>Free shipping over $50 &amp; <a href="/sale">20% off</a></p><script>x()</script></div><main>hi</main>'
    expect(announcementText(html)).toEqual(['Free shipping over $50 & 20% off'])
    expect(announcementText('<main>none</main>')).toEqual([])
  })
})

describe('draft naming (Jayden, Dec 26)', () => {
  it('adds " - Draft" once and strips it for live', async () => {
    const { draftName, liveName, AI_DRAFT_TAG } = await import('../klaviyoDrafts')
    expect(draftName('Welcome Series')).toBe('Welcome Series - Draft')
    expect(draftName('Welcome Series - Draft')).toBe('Welcome Series - Draft')
    expect(draftName('Holiday Drop | 2026-12-28 | draft')).toBe('Holiday Drop | 2026-12-28 - Draft')
    expect(liveName('Holiday Drop | 2026-12-28 - Draft')).toBe('Holiday Drop | 2026-12-28')
    expect(AI_DRAFT_TAG).toBe('Draft')
  })
})

describe('image upload from a file', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)])
  it('knows image types by their bytes', () => {
    expect(imageKind(PNG)?.mime).toBe('image/png')
    expect(imageKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))?.ext).toBe('jpg')
    expect(imageKind(Buffer.from('<svg></svg>'))).toBeNull()
  })
  it('sends the file as multipart to image-upload after the account check', async () => {
    mockClient()
    let sent: RequestInit | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(async (u: string | URL, init?: RequestInit) => {
        const url = String(u)
        calls.push({ url, method: init?.method ?? 'GET', body: undefined })
        if (url.endsWith('/api/accounts')) return json(ACCOUNT_OK)
        if (url.endsWith('/api/image-upload')) {
          sent = init
          return json({ data: { id: 'IMG1', attributes: { image_url: 'https://d3k81ch9hvuctc.cloudfront.net/x.png', name: 'oko hero' } } })
        }
        throw new Error('unexpected ' + url)
      })
    )
    const r = await runTool('ava', 'klaviyo_upload_image', { client_id: CID, file_base64: 'data:image/png;base64,' + PNG.toString('base64'), name: 'oko hero.png' }, ctx)
    expect(r.isError).toBeFalsy()
    expect(JSON.parse(r.content).image_url).toContain('cloudfront')
    expect(sent?.body).toBeInstanceOf(FormData)
    const f = (sent!.body as FormData).get('file') as File
    expect(f.name).toBe('oko hero.png')
    expect(f.type).toBe('image/png')
    expect((sent!.headers as Record<string, string>)['content-type']).toBeUndefined()
  })
  it('refuses bad input before calling Klaviyo', async () => {
    mockClient()
    mockFetch(() => json(ACCOUNT_OK))
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ client_id: CID, file_base64: PNG.toString('base64') }, /name is required/],
      [{ client_id: CID, file_base64: Buffer.from('<svg/>').toString('base64'), name: 'x' }, /not a PNG/],
      [{ client_id: CID, file_base64: 'not base64!!', name: 'x' }, /not valid base64/],
      [{ client_id: CID, file_base64: PNG.toString('base64'), name: 'x', url: 'https://a.com/x.png' }, /not both/],
      [{ client_id: CID }, /Give url/],
      [{ client_id: CID, file_base64: Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]).toString('base64'), name: 'x' }, /up to 5 MB/],
    ]
    for (const [input, msg] of bad) {
      calls = []
      const r = await runTool('ava', 'klaviyo_upload_image', input, ctx)
      expect(r.isError).toBe(true)
      expect(r.content).toMatch(msg)
      expect(klaviyoWrites()).toHaveLength(0)
    }
  })
})
