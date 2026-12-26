import { db } from '../../db'
import { PLACED_ORDER, fetchMetricIds, klaviyoHeaders } from '../../jobs/klaviyoSync/daily'
import { ClientRecord, DraftToolError, Input, Spec, clientProp, clientRecord, normHost, objectSchema, squash, text } from './toolKit'

// Ava's Klaviyo tools (2026-12-26, playbook klaviyo.md sections 1 and 10).
//
// Do freely: read the account, templates, lists and segments, and campaign and
// flow reports. Do, then report: upload images, create templates, create
// campaign drafts (email and SMS), create flows with every message in Draft.
//
// Every write first checks that the Klaviyo account belongs to the client
// (its website, sender domain or name must match the client in Kado) and
// refuses on a mismatch. Writes only go through klaviyoPost, which allows a
// fixed list of draft endpoints. Nothing here sends, schedules, sets
// anything live, edits, deletes, or touches subscriptions or forms. That
// lives in goLive.ts (Jayden's Yes card), not here.

const BASE = 'https://a.klaviyo.com/api/'
export const AI_DRAFT_TAG = 'Draft'

/** Every name Ava creates ends in " - Draft" (Jayden, Dec 26), e.g. "Welcome Series - Draft". */
export function draftName(name: string): string {
  const base = name.trim().replace(/\s*[-|]\s*draft$/i, '').trim()
  return `${base} - Draft`
}
/** The live name: " - Draft" removed. */
export function liveName(name: string): string {
  return name.trim().replace(/\s*[-|]\s*draft$/i, '').trim()
}
export const MAX_TEMPLATE_BYTES = 100_000

/** The only Klaviyo paths these tools may POST to. All create drafts or read. */
export const DRAFT_WRITE_PATHS: RegExp[] = [
  /^images$/,
  /^image-upload$/,
  /^templates$/,
  /^template-render$/,
  /^campaigns$/,
  /^campaign-message-assign-template$/,
  /^flows$/,
  /^tags$/,
  /^tags\/[A-Za-z0-9-]+\/relationships\/(campaigns|flows)$/,
  /^(campaign|flow)-values-reports$/,
]

export function isDraftPath(path: string): boolean {
  return DRAFT_WRITE_PATHS.some((re) => re.test(path))
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function klaviyoError(status: number, body: Record<string, unknown>): Error {
  const errs = (body.errors as Array<{ detail?: string }> | undefined)?.map((e) => e.detail).filter(Boolean).join('; ')
  return new Error(`Klaviyo said ${status}${errs ? `: ${errs}` : ''}`)
}

export async function klaviyoApiKey(cid: string): Promise<string> {
  const { rows } = await db.query<{ config: { api_key?: string } }>(
    `SELECT config FROM client_integrations WHERE client_id = $1 AND platform = 'klaviyo'`,
    [cid]
  )
  const key = rows[0]?.config?.api_key?.trim()
  if (!key) throw new DraftToolError('This client has no Klaviyo connected in Kado.')
  return key
}

export async function klaviyoRead(key: string, pathOrUrl: string): Promise<Record<string, unknown>> {
  const url = pathOrUrl.startsWith(BASE) ? pathOrUrl : `${BASE}${pathOrUrl}`
  const res = await fetch(url, { headers: klaviyoHeaders(key) })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) throw klaviyoError(res.status, body)
  return body
}

type Row = { id: string; attributes?: Record<string, unknown>; relationships?: Record<string, { data?: unknown }> }

/** Follows links.next (only on a.klaviyo.com) up to maxPages. */
export async function klaviyoReadAll(key: string, path: string, maxPages: number): Promise<Row[]> {
  const out: Row[] = []
  let next: string | null = path
  for (let p = 0; next && p < maxPages; p++) {
    const body = await klaviyoRead(key, next)
    out.push(...((body.data as Row[] | undefined) ?? []))
    const n = (body.links as { next?: string | null } | undefined)?.next
    next = typeof n === 'string' && n.startsWith(BASE) ? n : null
  }
  return out
}

/** The one way these tools write to Klaviyo: POST, to an allowed draft path only. */
export async function klaviyoPost(key: string, path: string, payload: unknown): Promise<Record<string, unknown>> {
  if (!isDraftPath(path)) throw new DraftToolError(`Kado won't call Klaviyo ${path} from the AI team. Drafts only.`)
  const res = await fetch(`${BASE}${path}`, { method: 'POST', headers: klaviyoHeaders(key), body: JSON.stringify(payload) })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) throw klaviyoError(res.status, body)
  return body
}

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024

/** The image types Klaviyo takes, sniffed from the first bytes (not the name). */
export function imageKind(bytes: Buffer): { mime: string; ext: string } | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' }
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))) return { mime: 'image/gif', ext: 'gif' }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' }
  return null
}

/** POST /api/image-upload: the file itself, as multipart form data. */
export async function klaviyoUploadFile(key: string, bytes: Buffer, name: string): Promise<Record<string, unknown>> {
  const kind = imageKind(bytes)
  if (!kind) throw new DraftToolError('That file is not a PNG, JPG, GIF or WebP image.')
  if (!isDraftPath('image-upload')) throw new DraftToolError("Kado won't call Klaviyo image-upload from the AI team.")
  const form = new FormData()
  const base = name.replace(/\.[a-z0-9]+$/i, '').replace(/[^A-Za-z0-9 _-]/g, '').trim().slice(0, 150) || 'image'
  form.append('file', new Blob([new Uint8Array(bytes)], { type: kind.mime }), `${base}.${kind.ext}`)
  form.append('name', base)
  form.append('hidden', 'false')
  const { ['content-type']: _ct, ...headers } = klaviyoHeaders(key)
  const res = await fetch(`${BASE}image-upload`, { method: 'POST', headers, body: form })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) throw klaviyoError(res.status, body)
  return body
}

// ------------------------------------------------------------------ account check

export interface KlaviyoAccount {
  id: string | null
  organization_name: string | null
  website_url: string | null
  default_sender_name: string | null
  default_sender_email: string | null
  timezone: string | null
  test_account: boolean | null
}

export async function readAccount(key: string): Promise<KlaviyoAccount> {
  const body = await klaviyoRead(key, 'accounts')
  const a = ((body.data as Row[] | undefined) ?? [])[0]
  const attrs = (a?.attributes ?? {}) as Record<string, unknown>
  const ci = (attrs.contact_information ?? {}) as Record<string, unknown>
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  return {
    id: a?.id ?? null,
    organization_name: s(ci.organization_name),
    website_url: s(ci.website_url),
    default_sender_name: s(ci.default_sender_name),
    default_sender_email: s(ci.default_sender_email),
    timezone: s(attrs.timezone),
    test_account: typeof attrs.test_account === 'boolean' ? attrs.test_account : null,
  }
}

const sameOrSub = (h: string, base: string) => h === base || h.endsWith(`.${base}`)

/** Does this Klaviyo account belong to the client? By website, sender domain, or name. */
export function accountMatches(client: ClientRecord, acct: KlaviyoAccount): { ok: boolean; why: string } {
  const site = normHost(acct.website_url)
  const sender = normHost(acct.default_sender_email?.split('@')[1] ?? null)
  for (const h of client.hosts) {
    if (site && sameOrSub(site, h)) return { ok: true, why: `Klaviyo website ${site} matches the store domain` }
    if (sender && sameOrSub(sender, h)) return { ok: true, why: `Klaviyo sender domain ${sender} matches the store domain` }
  }
  const c = squash(client.name)
  for (const n of [acct.organization_name, acct.default_sender_name]) {
    const k = squash(n)
    if (c.length >= 3 && k.length >= 3 && (k === c || k.startsWith(c) || (Math.min(c.length, k.length) >= 4 && (k.includes(c) || c.includes(k))))) {
      return { ok: true, why: `Klaviyo account name "${n}" matches the client name` }
    }
  }
  return {
    ok: false,
    why: `This Klaviyo account is "${acct.organization_name ?? 'no name'}" (${site ?? 'no website'}), which doesn't match ${client.name} (${client.hosts.join(', ') || 'no store domain saved'}).`,
  }
}

interface Verified {
  client: ClientRecord
  key: string
  account: KlaviyoAccount
}

/** Load the client and key, and refuse unless the account is the client's. Runs before every write. */
export async function verifiedAccount(input: Input): Promise<Verified> {
  const client = await clientRecord(input)
  const key = await klaviyoApiKey(client.id)
  const account = await readAccount(key)
  const m = accountMatches(client, account)
  if (!m.ok) throw new DraftToolError(`Stopped, nothing was created. ${m.why} Tell @Jayden so he can check the Klaviyo key saved for this client in Kado.`)
  return { client, key, account }
}

// ------------------------------------------------------------------ helpers

export const links = {
  campaign: (id: string) => `https://www.klaviyo.com/campaign/${id}/wizard`,
  flow: (id: string) => `https://www.klaviyo.com/flow/${id}/edit`,
  templates: () => 'https://www.klaviyo.com/email-templates',
}

/** Finds or creates the "Draft" tag and puts it on a campaign or flow. Best effort. */
export async function tagAiDraft(key: string, kind: 'campaign' | 'flow', id: string): Promise<string> {
  try {
    const found = await klaviyoRead(key, `tags?filter=${encodeURIComponent(`equals(name,"${AI_DRAFT_TAG}")`)}&fields[tag]=name`)
    let tagId: string | undefined = ((found.data as Row[] | undefined) ?? [])[0]?.id
    if (!tagId) {
      const made = await klaviyoPost(key, 'tags', { data: { type: 'tag', attributes: { name: AI_DRAFT_TAG } } })
      tagId = (made.data as Row | undefined)?.id
    }
    if (!tagId || !ID_RE.test(tagId)) return 'not tagged (no tag id came back)'
    await klaviyoPost(key, `tags/${tagId}/relationships/${kind}s`, { data: [{ type: kind, id }] })
    return `tagged "${AI_DRAFT_TAG}"`
  } catch (e) {
    return `not tagged (${e instanceof Error ? e.message : 'error'})`
  }
}

function idList(input: Input, k: string, required: boolean): string[] {
  const v = input[k]
  if (v === undefined || v === null) {
    if (required) throw new DraftToolError(`${k} needs at least one list or segment id`)
    return []
  }
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !ID_RE.test(x))) throw new DraftToolError(`${k} must be list or segment ids from klaviyo_audiences`)
  if (required && !v.length) throw new DraftToolError(`${k} needs at least one list or segment id`)
  if (v.length > 15) throw new DraftToolError(`${k}: at most 15 ids`)
  return [...new Set(v as string[])]
}

function klaviyoId(input: Input, k: string, required = true): string | null {
  const v = text(input, k, { required, max: 64 })
  if (v !== null && !ID_RE.test(v)) throw new DraftToolError(`${k} must be a Klaviyo id`)
  return v
}

/** Loose check of the naming rule (playbook section 10). Warns, never blocks. Flows: "Welcome Series - Draft". Campaigns and templates: "Name | YYYY-MM-DD - Draft". */
export function nameWarning(name: string, channel: 'Email' | 'SMS' | 'Flow'): string | null {
  if (channel === 'Flow') return null
  return /\d{4}-\d{2}-\d{2}/.test(name) ? null : 'Campaign and template names should include the date, like "Holiday Drop | 2026-12-28 - Draft" (playbook section 10).'
}

const DASHES = new RegExp('[\\u2013\\u2014]')

/** Klaviyo's unsubscribe tags: {% unsubscribe %}, {% unsubscribe 'text' %}, {% unsubscribe_link %}, {% unsubscribe_url %}, {{ unsubscribe_link }}. */
export function hasUnsubscribe(html: string): boolean {
  return /\{%-?\s*unsubscribe(_link|_url)?\b[^%]*-?%\}|\{\{\s*unsubscribe_(link|url)\s*\}\}/i.test(html)
}

const created = (kind: string, extra: Record<string, unknown>) => ({ created: true, kind, status: 'draft', ...extra, reminder: 'Post the ids and links in the thread. Nothing was sent or scheduled.' })

// ------------------------------------------------------------------ payload builders (exported for tests)

export interface CampaignDraftArgs {
  name: string
  channel: 'email' | 'sms'
  included: string[]
  excluded: string[]
  email?: { subject: string; preview_text: string | null; from_email: string; from_label: string; reply_to_email: string | null }
  smsBody?: string
  smartSending: boolean
}

/** POST /api/campaigns body (revision 2025-07-15). No send time and no send job: a plain Draft. */
export function campaignDraftPayload(a: CampaignDraftArgs) {
  const definition =
    a.channel === 'email'
      ? { channel: 'email', label: a.name, content: { ...a.email } }
      : { channel: 'sms', content: { body: a.smsBody } }
  return {
    data: {
      type: 'campaign',
      attributes: {
        name: a.name,
        audiences: { included: a.included, excluded: a.excluded },
        send_options: { use_smart_sending: a.smartSending },
        tracking_options:
          a.channel === 'email' ? { add_tracking_params: true, is_tracking_clicks: true, is_tracking_opens: true } : { add_tracking_params: true },
        'campaign-messages': { data: [{ type: 'campaign-message', attributes: { definition } }] },
      },
    },
  }
}

export type FlowStep =
  | { type: 'email'; template_id: string; subject: string; preview_text: string | null; from_email: string; from_label: string; reply_to_email: string | null; name: string | null }
  | { type: 'sms'; body: string; name: string | null }
  | { type: 'delay'; value: number; unit: 'days' | 'hours' | 'minutes' }

/** POST /api/flows body (revision 2025-07-15): one trigger, steps in a line, every message forced to Draft. */
export function flowDraftPayload(name: string, trigger: { type: 'list' | 'segment' | 'metric'; id: string }, steps: FlowStep[]) {
  const tid = (i: number) => `step_${i + 1}`
  const actions = steps.map((s, i) => {
    const base = { temporary_id: tid(i), links: { next: i + 1 < steps.length ? tid(i + 1) : null } }
    if (s.type === 'delay') return { ...base, type: 'time-delay', data: { unit: s.unit, value: s.value } }
    if (s.type === 'email') {
      return {
        ...base,
        type: 'send-email',
        data: {
          status: 'draft',
          message: {
            name: s.name,
            template_id: s.template_id,
            subject_line: s.subject,
            preview_text: s.preview_text,
            from_email: s.from_email,
            from_label: s.from_label,
            reply_to_email: s.reply_to_email,
            cc_email: null,
            bcc_email: null,
            smart_sending_enabled: true,
            transactional: false,
            add_tracking_params: true,
          },
        },
      }
    }
    return {
      ...base,
      type: 'send-sms',
      data: {
        status: 'draft',
        message: { name: s.name, body: s.body, smart_sending_enabled: true, sms_quiet_hours_enabled: true, transactional: false, add_tracking_params: true },
      },
    }
  })
  return {
    data: {
      type: 'flow',
      attributes: {
        name,
        definition: { triggers: [{ type: trigger.type, id: trigger.id }], profile_filter: null, actions, entry_action_id: actions.length ? tid(0) : null },
      },
    },
  }
}

/** Every send action in a flow definition is Draft. Used before the POST and on Klaviyo's reply. */
export function allMessagesDraft(def: { actions?: Array<{ type?: string; data?: { status?: string } }> } | undefined): boolean {
  return (def?.actions ?? []).filter((a) => a.type?.startsWith('send-')).every((a) => a.data?.status === 'draft')
}

function parseSteps(v: unknown): FlowStep[] {
  if (!Array.isArray(v) || !v.length) throw new DraftToolError('steps needs at least one step')
  if (v.length > 25) throw new DraftToolError('steps: at most 25')
  const steps = v.map((raw, i): FlowStep => {
    if (!raw || typeof raw !== 'object') throw new DraftToolError(`step ${i + 1} must be an object`)
    const s = raw as Input
    if (s.type === 'delay') {
      const value = Math.round(Number(s.value))
      if (!Number.isFinite(value) || value < 1 || value > 365) throw new DraftToolError(`step ${i + 1}: delay value must be 1 to 365`)
      if (s.unit !== 'days' && s.unit !== 'hours' && s.unit !== 'minutes') throw new DraftToolError(`step ${i + 1}: unit must be days, hours or minutes`)
      return { type: 'delay', value, unit: s.unit }
    }
    if (s.type === 'email') {
      return {
        type: 'email',
        template_id: klaviyoId(s, 'template_id')!,
        subject: text(s, 'subject', { max: 200 })!,
        preview_text: text(s, 'preview_text', { required: false, max: 300 }),
        from_email: email(s, 'from_email'),
        from_label: text(s, 'from_label', { max: 100 })!,
        reply_to_email: s.reply_to_email ? email(s, 'reply_to_email') : null,
        name: text(s, 'name', { required: false, max: 200 }),
      }
    }
    if (s.type === 'sms') return { type: 'sms', body: text(s, 'body', { max: 1600 })!, name: text(s, 'name', { required: false, max: 200 }) }
    throw new DraftToolError(`step ${i + 1}: type must be email, sms or delay`)
  })
  if (!steps.some((s) => s.type !== 'delay')) throw new DraftToolError('A flow needs at least one email or SMS step')
  return steps
}

function email(input: Input, k: string): string {
  const v = text(input, k, { max: 254 })!
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v)) throw new DraftToolError(`${k} must be an email address`)
  return v
}

// ------------------------------------------------------------------ tools

const STATS = [
  'recipients',
  'delivered',
  'opens_unique',
  'open_rate',
  'clicks_unique',
  'click_rate',
  'conversions',
  'conversion_value',
  'revenue_per_recipient',
  'unsubscribes',
  'unsubscribe_rate',
  'spam_complaints',
  'bounced',
]
const TIMEFRAMES = ['last_7_days', 'last_30_days', 'last_90_days', 'last_365_days', 'this_month', 'last_month', 'this_year']
const audienceProps = {
  included: { type: 'array', items: { type: 'string' }, description: 'List or segment ids to send to, from klaviyo_audiences' },
  excluded: { type: 'array', items: { type: 'string' }, description: 'List or segment ids to leave out' },
}

export const KLAVIYO_DRAFT_TOOLS: Record<string, Spec> = {
  klaviyo_account: {
    def: {
      name: 'klaviyo_account',
      description:
        "The Klaviyo account connected for a client: business name, website, default sender, timezone, and whether it matches the client in Kado. Check this before any Klaviyo write.",
      input_schema: objectSchema(clientProp, ['client_id']),
    },
    run: async (input) => {
      const client = await clientRecord(input)
      const account = await readAccount(await klaviyoApiKey(client.id))
      const m = accountMatches(client, account)
      return { ...account, matches_client: m.ok, why: m.why, kado_store_domains: client.hosts }
    },
  },

  klaviyo_templates: {
    def: {
      name: 'klaviyo_templates',
      description: "A client's Klaviyo email templates, newest first (up to 50): id, name, editor type, updated (UTC). Read only.",
      input_schema: objectSchema({ ...clientProp, name_equals: { type: 'string', description: 'Optional: only the template with exactly this name' } }, ['client_id']),
    },
    run: async (input) => {
      const client = await clientRecord(input)
      const key = await klaviyoApiKey(client.id)
      const nameEq = text(input, 'name_equals', { required: false, max: 300 })
      const filter = nameEq ? `&filter=${encodeURIComponent(`equals(name,"${nameEq.replace(/"/g, '\\"')}")`)}` : ''
      const rows = await klaviyoReadAll(key, `templates?fields[template]=name,editor_type,updated&sort=-updated${filter}`, 5)
      return { templates: rows.slice(0, 50).map((t) => ({ id: t.id, ...t.attributes })), times_note: 'Times are UTC. Convert to ET before you tell anyone.' }
    },
  },

  klaviyo_audiences: {
    def: {
      name: 'klaviyo_audiences',
      description: "A client's Klaviyo lists and segments (id and name), for campaign and flow audiences. Read only.",
      input_schema: objectSchema(clientProp, ['client_id']),
    },
    run: async (input) => {
      const client = await clientRecord(input)
      const key = await klaviyoApiKey(client.id)
      const [lists, segments] = await Promise.all([
        klaviyoReadAll(key, 'lists?fields[list]=name', 10),
        klaviyoReadAll(key, 'segments?fields[segment]=name,is_active', 10),
      ])
      return {
        lists: lists.map((l) => ({ id: l.id, name: l.attributes?.name ?? null })),
        segments: segments.map((s) => ({ id: s.id, name: s.attributes?.name ?? null, active: s.attributes?.is_active ?? null })),
      }
    },
  },

  klaviyo_report: {
    def: {
      name: 'klaviyo_report',
      description:
        "Klaviyo's own report for one campaign or one flow: recipients, opens, clicks, orders, revenue (Placed Order), unsubscribes, spam, bounces. Klaviyo allows about 2 of these a minute, so ask only for what you need.",
      input_schema: objectSchema(
        {
          ...clientProp,
          kind: { type: 'string', enum: ['campaign', 'flow'] },
          id: { type: 'string', description: 'The campaign or flow id' },
          timeframe: { type: 'string', enum: TIMEFRAMES, description: 'Default last_30_days' },
        },
        ['client_id', 'kind', 'id']
      ),
    },
    run: async (input) => {
      const kind = input.kind
      if (kind !== 'campaign' && kind !== 'flow') throw new DraftToolError('kind must be campaign or flow')
      const id = klaviyoId(input, 'id')!
      const tf = typeof input.timeframe === 'string' && TIMEFRAMES.includes(input.timeframe) ? input.timeframe : 'last_30_days'
      const client = await clientRecord(input)
      const key = await klaviyoApiKey(client.id)
      const metric = (await fetchMetricIds(key)).get(PLACED_ORDER)
      if (!metric) throw new DraftToolError(`This Klaviyo account has no "${PLACED_ORDER}" metric, so there's no revenue to report.`)
      const body = await klaviyoPost(key, `${kind}-values-reports`, {
        data: {
          type: `${kind}-values-report`,
          attributes: { statistics: STATS, timeframe: { key: tf }, conversion_metric_id: metric, filter: `equals(${kind}_id,"${id}")` },
        },
      })
      const results = ((body.data as { attributes?: { results?: unknown[] } } | undefined)?.attributes?.results ?? []).slice(0, 30)
      return { kind, id, timeframe: tf, conversion_metric: PLACED_ORDER, results, note: 'Rates are fractions (0.25 = 25%). This is Klaviyo attribution.' }
    },
  },

  klaviyo_render_template: {
    def: {
      name: 'klaviyo_render_template',
      description: 'Render a Klaviyo template (playbook section 10, step 5): the plain-text version, the HTML size, and whether it has an unsubscribe link. Creates nothing.',
      input_schema: objectSchema({ ...clientProp, template_id: { type: 'string' } }, ['client_id', 'template_id']),
    },
    run: async (input) => {
      const id = klaviyoId(input, 'template_id')!
      const client = await clientRecord(input)
      const key = await klaviyoApiKey(client.id)
      const body = await klaviyoPost(key, 'template-render', { data: { type: 'template', id, attributes: { context: {} } } })
      const attrs = ((body.data as Row | undefined)?.attributes ?? {}) as { html?: string; text?: string; name?: string }
      const html = attrs.html ?? ''
      return {
        template_id: id,
        name: attrs.name ?? null,
        html_bytes: Buffer.byteLength(html, 'utf8'),
        has_unsubscribe_link: /unsubscribe/i.test(html),
        has_dashes: DASHES.test(html) || DASHES.test(attrs.text ?? ''),
        text: (attrs.text ?? '').slice(0, 6000),
      }
    },
  },

  klaviyo_upload_image: {
    def: {
      name: 'klaviyo_upload_image',
      description:
        "Do, then report. Upload one image to the client's Klaviyo image library, after checking the account is the client's. Give either url (a public https link) or file_base64 (the image file itself, PNG, JPG, GIF or WebP, up to 5 MB) with a name. Use file_base64 for images made in a cloud job or kept in the client repo, like oko's before launch. Returns the Klaviyo image link to use in the HTML. Klaviyo allows 100 uploads a day.",
      input_schema: objectSchema(
        {
          ...clientProp,
          url: { type: 'string', description: 'Public https link to the image' },
          file_base64: { type: 'string', description: 'The image file, base64 encoded (no data: prefix needed). Use instead of url.' },
          name: { type: 'string', description: 'Image name. Required with file_base64, e.g. "oko welcome 1 hero".' },
        },
        ['client_id']
      ),
    },
    run: async (input) => {
      const name = text(input, 'name', { required: false, max: 200 })
      const b64 = typeof input.file_base64 === 'string' ? input.file_base64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '') : ''
      const hasUrl = typeof input.url === 'string' && input.url.trim() !== ''
      if (b64 && hasUrl) throw new DraftToolError('Give url or file_base64, not both.')
      if (b64) {
        if (!name) throw new DraftToolError('name is required with file_base64')
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new DraftToolError('file_base64 is not valid base64')
        const bytes = Buffer.from(b64, 'base64')
        if (bytes.length > MAX_IMAGE_BYTES) throw new DraftToolError(`The image is ${(bytes.length / 1024 / 1024).toFixed(1)} MB. Klaviyo takes up to 5 MB; export it smaller (the playbook says under about 250 KB for a hero).`)
        if (!imageKind(bytes)) throw new DraftToolError('That file is not a PNG, JPG, GIF or WebP image.')
        const { key } = await verifiedAccount(input)
        const body = await klaviyoUploadFile(key, bytes, name)
        const img = body.data as Row | undefined
        return created('image', { id: img?.id ?? null, image_url: img?.attributes?.image_url ?? null, name: img?.attributes?.name ?? name })
      }
      if (!hasUrl) throw new DraftToolError('Give url (a public https link) or file_base64 (the image file).')
      const raw = text(input, 'url', { max: 2000 })!
      let u: URL
      try {
        u = new URL(raw)
      } catch {
        throw new DraftToolError('url must be a full https link')
      }
      const h = normHost(u.hostname)
      if (u.protocol !== 'https:' || !h || /^\d+(\.\d+){3}$/.test(h) || h === 'localhost') throw new DraftToolError('url must be a public https link')
      const { key } = await verifiedAccount(input)
      const body = await klaviyoPost(key, 'images', { data: { type: 'image', attributes: { import_from_url: u.toString(), ...(name ? { name } : {}), hidden: false } } })
      const img = body.data as Row | undefined
      return created('image', { id: img?.id ?? null, image_url: img?.attributes?.image_url ?? null, name: img?.attributes?.name ?? name })
    },
  },

  klaviyo_create_template: {
    def: {
      name: 'klaviyo_create_template',
      description:
        'Do, then report. Create a code (HTML) email template in Klaviyo, after checking the account is the client\'s. Name it "CLIENT | Email | Campaign name | YYYY-MM-DD". The HTML must have a Klaviyo unsubscribe tag and be under 100 KB.',
      input_schema: objectSchema(
        { ...clientProp, name: { type: 'string' }, html: { type: 'string' }, text: { type: 'string', description: 'Optional plain-text version' } },
        ['client_id', 'name', 'html']
      ),
    },
    run: async (input) => {
      const name = draftName(text(input, 'name', { max: 300 })!)
      const html = typeof input.html === 'string' ? input.html : ''
      if (!html.trim()) throw new DraftToolError('html is required')
      const bytes = Buffer.byteLength(html, 'utf8')
      if (bytes > MAX_TEMPLATE_BYTES) throw new DraftToolError(`The HTML is ${Math.round(bytes / 1000)} KB. Keep it under ${MAX_TEMPLATE_BYTES / 1000} KB (Gmail clips big emails).`)
      if (!hasUnsubscribe(html)) throw new DraftToolError("The HTML has no Klaviyo unsubscribe tag. Add {% unsubscribe %} (or {% unsubscribe_link %}) to the footer. It's the law (CAN-SPAM).")
      const plain = text(input, 'text', { required: false, max: 100_000 })
      const warnings = [DASHES.test(html) || DASHES.test(plain ?? '') ? 'The HTML has an em or en dash. Replace it.' : null, /src=["']images\//i.test(html) ? 'The HTML still has images/... paths. Upload them and use the Klaviyo links.' : null].filter(Boolean)
      const { key, account } = await verifiedAccount(input)
      const body = await klaviyoPost(key, 'templates', { data: { type: 'template', attributes: { name, editor_type: 'CODE', html, ...(plain ? { text: plain } : {}) } } })
      const t = body.data as Row | undefined
      return created('template', { id: t?.id ?? null, name, account: account.organization_name, link: links.templates(), warnings, next: 'Render it with klaviyo_render_template and check it against the preview.' })
    },
  },

  klaviyo_create_campaign_draft: {
    def: {
      name: 'klaviyo_create_campaign_draft',
      description:
        "Do, then report. Create a Draft campaign in the client's Klaviyo, after checking the account is the client's: audience and exclusions, then for email the subject, preview text, sender and template; for SMS the message text. It has no send time and is not scheduled. Sending or scheduling needs Jayden's Yes on a Kado card.",
      input_schema: objectSchema(
        {
          ...clientProp,
          channel: { type: 'string', enum: ['email', 'sms'] },
          name: { type: 'string', description: '"Campaign name | YYYY-MM-DD", e.g. "Holiday Drop | 2026-12-28". Kado adds " - Draft".' },
          ...audienceProps,
          subject: { type: 'string', description: 'Email only' },
          preview_text: { type: 'string', description: 'Email only' },
          from_email: { type: 'string', description: "Email only: the brand's verified sender address" },
          from_label: { type: 'string', description: 'Email only: sender name' },
          reply_to_email: { type: 'string', description: 'Email only, optional' },
          template_id: { type: 'string', description: 'Email only: a template from klaviyo_create_template' },
          body: { type: 'string', description: 'SMS only: the message text' },
          smart_sending: { type: 'boolean', description: 'Default true. Turn off only for time-critical sends, and say so.' },
        },
        ['client_id', 'channel', 'name', 'included']
      ),
    },
    run: async (input) => {
      const channel = input.channel
      if (channel !== 'email' && channel !== 'sms') throw new DraftToolError('channel must be email or sms')
      const name = draftName(text(input, 'name', { max: 300 })!)
      const included = idList(input, 'included', true)
      const excluded = idList(input, 'excluded', false)
      const args: CampaignDraftArgs = { name, channel, included, excluded, smartSending: input.smart_sending !== false }
      let templateId: string | null = null
      if (channel === 'email') {
        args.email = {
          subject: text(input, 'subject', { max: 200 })!,
          preview_text: text(input, 'preview_text', { required: false, max: 300 }),
          from_email: email(input, 'from_email'),
          from_label: text(input, 'from_label', { max: 100 })!,
          reply_to_email: input.reply_to_email ? email(input, 'reply_to_email') : null,
        }
        templateId = klaviyoId(input, 'template_id', false)
      } else {
        args.smsBody = text(input, 'body', { max: 1600 })!
      }
      const copy = [args.email?.subject, args.email?.preview_text, args.smsBody].join(' ')
      const warnings = [
        nameWarning(name, channel === 'email' ? 'Email' : 'SMS'),
        DASHES.test(copy) ? 'The copy has an em or en dash. Replace it.' : null,
        channel === 'email' && !templateId ? 'No template attached yet. Attach one in Klaviyo or make a new draft with template_id.' : null,
        args.smartSending ? null : 'Smart Sending is off. Say why in the review post.',
      ].filter(Boolean)

      const { key, account } = await verifiedAccount(input)
      const body = await klaviyoPost(key, 'campaigns', campaignDraftPayload(args))
      const c = body.data as Row | undefined
      const campaignId = c?.id
      if (!campaignId) throw new Error('Klaviyo made the campaign but sent back no id. Check Klaviyo before trying again.')
      const msgs = (c?.relationships?.['campaign-messages']?.data as Array<{ id: string }> | undefined) ?? []
      const messageId = msgs[0]?.id ?? null
      let template: string | null = null
      if (templateId && messageId) {
        try {
          await klaviyoPost(key, 'campaign-message-assign-template', {
            data: { type: 'campaign-message', id: messageId, relationships: { template: { data: { type: 'template', id: templateId } } } },
          })
          template = `attached ${templateId}`
        } catch (e) {
          template = `NOT attached (${e instanceof Error ? e.message : 'error'}). Attach it in Klaviyo.`
        }
      } else if (templateId) template = 'NOT attached (Klaviyo sent back no message id). Attach it in Klaviyo.'
      const tag = await tagAiDraft(key, 'campaign', campaignId)
      return created('campaign', {
        id: campaignId,
        message_id: messageId,
        channel,
        name,
        klaviyo_status: c?.attributes?.status ?? null,
        account: account.organization_name,
        link: links.campaign(campaignId),
        template,
        tag,
        warnings,
      })
    },
  },

  klaviyo_create_flow_draft: {
    def: {
      name: 'klaviyo_create_flow_draft',
      description:
        "Do, then report. Create a flow in the client's Klaviyo with every message in Draft, after checking the account is the client's. One trigger (a list, segment or metric id) and steps in a straight line: email (a template id, subject, preview, sender), sms (text) or delay. Each email needs its own template from klaviyo_create_template. Branches, filters and exits are added in Klaviyo by hand. Setting it live needs Jayden's Yes.",
      input_schema: objectSchema(
        {
          ...clientProp,
          name: { type: 'string', description: 'Plain flow name, e.g. "Welcome Series". Kado adds " - Draft".' },
          trigger: {
            type: 'object',
            properties: { type: { type: 'string', enum: ['list', 'segment', 'metric'] }, id: { type: 'string' } },
            required: ['type', 'id'],
          },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['email', 'sms', 'delay'] },
                name: { type: 'string', description: 'email/sms: "01 Email | short description | delay"' },
                template_id: { type: 'string' },
                subject: { type: 'string' },
                preview_text: { type: 'string' },
                from_email: { type: 'string' },
                from_label: { type: 'string' },
                reply_to_email: { type: 'string' },
                body: { type: 'string', description: 'sms only' },
                value: { type: 'integer', description: 'delay only' },
                unit: { type: 'string', enum: ['days', 'hours', 'minutes'] },
              },
              required: ['type'],
            },
          },
        },
        ['client_id', 'name', 'trigger', 'steps']
      ),
    },
    run: async (input) => {
      const name = draftName(text(input, 'name', { max: 300 })!)
      const tr = (input.trigger ?? {}) as Input
      if (tr.type !== 'list' && tr.type !== 'segment' && tr.type !== 'metric') throw new DraftToolError('trigger.type must be list, segment or metric')
      const trigger: { type: 'list' | 'segment' | 'metric'; id: string } = { type: tr.type, id: klaviyoId(tr, 'id')! }
      const steps = parseSteps(input.steps)
      const payload = flowDraftPayload(name, trigger, steps)
      if (!allMessagesDraft(payload.data.attributes.definition)) throw new Error('Refusing: a flow message was not Draft.')
      const copy = steps.map((s) => (s.type === 'email' ? `${s.subject} ${s.preview_text ?? ''}` : s.type === 'sms' ? s.body : '')).join(' ')
      const warnings = [DASHES.test(copy) ? 'The copy has an em or en dash. Replace it.' : null].filter(Boolean)

      const { key, account } = await verifiedAccount(input)
      const body = await klaviyoPost(key, 'flows', payload)
      const f = body.data as Row | undefined
      const flowId = f?.id
      if (!flowId) throw new Error('Klaviyo made the flow but sent back no id. Check Klaviyo before trying again.')
      const def = f?.attributes?.definition as Parameters<typeof allMessagesDraft>[0]
      const draftOk = def ? allMessagesDraft(def) : null
      if (draftOk === false) warnings.push('Klaviyo shows a message that is not Draft. Tell @Jayden right away.')
      const tag = await tagAiDraft(key, 'flow', flowId)
      return created('flow', {
        id: flowId,
        name,
        klaviyo_status: f?.attributes?.status ?? null,
        every_message_draft: draftOk,
        steps: steps.length,
        account: account.organization_name,
        link: links.flow(flowId),
        tag,
        warnings,
      })
    },
  },
}

/** Tools that create something in Klaviyo. Only Ava has them. */
export const KLAVIYO_WRITE_TOOLS = ['klaviyo_upload_image', 'klaviyo_create_template', 'klaviyo_create_campaign_draft', 'klaviyo_create_flow_draft']
