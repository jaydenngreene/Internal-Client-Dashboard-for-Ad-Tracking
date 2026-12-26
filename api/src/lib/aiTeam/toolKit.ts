import type Anthropic from '@anthropic-ai/sdk'
import { db } from '../../db'

// Small helpers shared by the store and Klaviyo draft tools (storeRead.ts,
// klaviyoDrafts.ts). Kept apart from tools.ts so those files stay small.

export type Input = Record<string, unknown>

export interface Spec {
  def: Anthropic.Beta.BetaTool
  run: (input: Input) => Promise<unknown>
}

export class DraftToolError extends Error {}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function text(input: Input, k: string, opts: { required?: boolean; max?: number } = {}): string | null {
  const { required = true, max = 2000 } = opts
  const v = input[k]
  if (typeof v === 'string' && v.trim()) {
    const s = v.trim()
    if (s.length > max) throw new DraftToolError(`${k} is too long (max ${max} characters)`)
    return s
  }
  if (required) throw new DraftToolError(`${k} is required`)
  return null
}

export const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object' as const,
  properties,
  required,
  additionalProperties: false,
})

export const clientProp = { client_id: { type: 'string', description: 'Kado client id, from list_clients' } }

/** "brand.com" from anything a person might paste (https, www, paths). Null if it isn't a hostname. */
export function normHost(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const h = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./, '')
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h) ? h : null
}

export interface ClientRecord {
  id: string
  name: string
  /** Store hosts saved for this client (no www), public domain first, myshopify last. */
  hosts: string[]
}

/** Validates client_id, then loads the client's name and saved store domains. Never returns secrets. */
export async function clientRecord(input: Input): Promise<ClientRecord> {
  const id = text(input, 'client_id', { max: 64 })!
  if (!UUID_RE.test(id)) throw new DraftToolError('client_id must be a Kado client id from list_clients')
  const { rows } = await db.query<{ name: string; shopify: Record<string, unknown> | null; judgeme: Record<string, unknown> | null }>(
    `SELECT c.name,
            (SELECT config FROM client_integrations WHERE client_id = c.id AND platform = 'shopify' LIMIT 1) AS shopify,
            (SELECT config FROM client_integrations WHERE client_id = c.id AND platform = 'judgeme' LIMIT 1) AS judgeme
     FROM clients c WHERE c.id = $1 AND NOT c.is_demo`,
    [id]
  )
  if (!rows.length) throw new DraftToolError('No such client. Use list_clients.')
  const s = rows[0].shopify ?? {}
  const candidates = [s.public_domain, s.store_domain, s.website, s.shop_domain, s.myshopify_domain, rows[0].judgeme?.shop_domain]
  const hosts = [...new Set(candidates.map(normHost).filter((h): h is string => !!h))]
  hosts.sort((a, b) => Number(a.endsWith('.myshopify.com')) - Number(b.endsWith('.myshopify.com')))
  return { id, name: rows[0].name, hosts }
}

/** Lowercase letters and digits only, for loose name matching ("O.K.O." == "oko"). */
export function squash(s: unknown): string {
  return typeof s === 'string' ? s.toLowerCase().replace(/[^a-z0-9]/g, '') : ''
}
