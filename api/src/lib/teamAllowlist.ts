import { db } from '../db'
import { isValidEmail } from './validation'
import {
  checkAlertPhone,
  DEFAULT_GCG_EMAIL_DOMAINS,
  emailOnAllowlist,
  maskPhone,
  normalizeDomain,
  normalizePhone,
  teamEmailRefusal,
} from './teamAllowlistRules'

export * from './teamAllowlistRules'

// Team allowlist, read from app_settings (migration 151). See
// teamAllowlistRules.ts for the rules themselves.

export interface TeamAllowlist {
  domains: string[]
  phones: string[]
}

/** Never throws: if the table can't be read, the GCG default domain applies and the phone list counts as not configured. */
export async function getTeamAllowlist(): Promise<TeamAllowlist> {
  try {
    const { rows } = await db.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM app_settings WHERE key IN ('gcg_email_domains', 'team_alert_phones')`
    )
    const get = (k: string) => rows.find((r) => r.key === k)?.value
    const domains = (Array.isArray(get('gcg_email_domains')) ? (get('gcg_email_domains') as unknown[]) : [])
      .map(normalizeDomain)
      .filter((d): d is string => !!d)
    const phones = (Array.isArray(get('team_alert_phones')) ? (get('team_alert_phones') as unknown[]) : [])
      .map(normalizePhone)
      .filter((p): p is string => !!p)
    return { domains: domains.length ? domains : DEFAULT_GCG_EMAIL_DOMAINS, phones }
  } catch (err) {
    console.error('[allowlist] app_settings read failed, using the default GCG domain:', (err as Error).message)
    return { domains: DEFAULT_GCG_EMAIL_DOMAINS, phones: [] }
  }
}

export async function saveTeamAllowlist(next: { domains?: string[]; phones?: string[] }, userId: string | null): Promise<TeamAllowlist> {
  const write = (key: string, value: string[]) =>
    db.query(
      `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [key, JSON.stringify(value), userId]
    )
  if (next.domains) await write('gcg_email_domains', next.domains)
  if (next.phones) await write('team_alert_phones', next.phones)
  return getTeamAllowlist()
}

/** null = this email may have a Kado login. Otherwise the reason to show. */
export async function teamEmailError(email: string): Promise<string | null> {
  return teamEmailRefusal(email, (await getTeamAllowlist()).domains)
}

/** Thrown by createInvite (lib/invites.ts) as a last line of defense. */
export class NotTeamEmailError extends Error {}

export async function assertTeamEmail(email: string): Promise<void> {
  const err = await teamEmailError(email)
  if (err) throw new NotTeamEmailError(err)
}

/**
 * Checks the alert email and phone on save (routes/clients.ts alerts route).
 * Blank values are fine (they mean "no email / no SMS"). null = OK.
 */
export async function alertTargetsError(fields: { alert_email?: unknown; alert_phone?: unknown }): Promise<string | null> {
  const email = typeof fields.alert_email === 'string' ? fields.alert_email.trim() : ''
  const phone = typeof fields.alert_phone === 'string' ? fields.alert_phone.trim() : ''
  if (!email && !phone) return null
  const list = await getTeamAllowlist()
  if (email) {
    if (!isValidEmail(email)) return 'alert_email must be a valid email'
    if (!emailOnAllowlist(email, list.domains)) return `Alert emails can only go to the GCG team (${list.domains.map((d) => `@${d}`).join(', ')}).`
  }
  if (phone) {
    const c = checkAlertPhone(phone, list.phones)
    if (!c.ok) return c.error
  }
  return null
}

/**
 * The send-time check (lib/alerts.ts), so a value saved before these rules,
 * or a domain taken off the list later, stops at once. Logs every refusal,
 * and every SMS while the team phone list is still empty.
 */
export async function alertDestinations(clientId: string, config: { alert_email?: string; alert_phone?: string }): Promise<{ email: string | null; phone: string | null }> {
  const email = config.alert_email?.trim() || null
  const phone = config.alert_phone?.trim() || null
  if (!email && !phone) return { email: null, phone: null }
  const list = await getTeamAllowlist()
  let okEmail: string | null = null
  let okPhone: string | null = null
  if (email) {
    if (emailOnAllowlist(email, list.domains)) okEmail = email
    else console.warn(`[alerts] email blocked for client ${clientId}: not a GCG team address (domain not on the allowlist).`)
  }
  if (phone) {
    const c = checkAlertPhone(phone, list.phones)
    if (!c.ok) console.warn(`[alerts] SMS blocked for client ${clientId}: ${maskPhone(phone)} is not on the team phone list.`)
    else {
      if (c.unconfigured) console.warn(`[alerts] SMS to ${maskPhone(phone)} for client ${clientId} allowed: the team phone list is not configured yet (Team page).`)
      okPhone = phone
    }
  }
  return { email: okEmail, phone: okPhone }
}
