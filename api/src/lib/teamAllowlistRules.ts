// Team allowlist rules (2026-12-14, Agent 2). Pure functions, no database, so
// scripts/create-user.ts can use the exact same checks as the API.
//
// Kado is internal: only GCG people get a login, and alert email / SMS only
// ever go to GCG people. The lists live in app_settings (migration 151):
//   gcg_email_domains  e.g. ["partnerwithgcg.com"]
//   team_alert_phones  e.g. ["+15551234567"]; empty = not yet configured

export const DEFAULT_GCG_EMAIL_DOMAINS = ['partnerwithgcg.com']

const DOMAIN_RE = /^(?=.{3,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/

/** "@PartnerWithGCG.com " -> "partnerwithgcg.com"; null if it isn't a domain. */
export function normalizeDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const d = raw.trim().toLowerCase().replace(/^@/, '')
  return DOMAIN_RE.test(d) ? d : null
}

export function emailDomain(email: string): string | null {
  const at = email.trim().toLowerCase().lastIndexOf('@')
  return at > 0 ? normalizeDomain(email.trim().toLowerCase().slice(at + 1)) : null
}

/** Exact domain match only: "evil-partnerwithgcg.com" and "gcg.partnerwithgcg.com.evil" don't count. */
export function emailOnAllowlist(email: string, domains: string[]): boolean {
  const d = emailDomain(email)
  return !!d && domains.map((x) => normalizeDomain(x)).includes(d)
}

/**
 * Phone numbers compared as digits in E.164 form: "(555) 123-4567" and
 * "+1 555 123 4567" are the same US number. Null if it can't be a phone.
 */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const digits = raw.replace(/\D/g, '')
  if (digits.length === 10) return `+1${digits}`
  if (digits.length >= 11 && digits.length <= 15) return `+${digits}`
  return null
}

export function teamEmailMessage(domains: string[]): string {
  return `Kado logins are for the GCG team only. Use a ${domains.map((d) => `@${d}`).join(' or ')} email.`
}

/** null = fine to give this email a Kado login. */
export function teamEmailRefusal(email: string, domains: string[]): string | null {
  return emailOnAllowlist(email, domains) ? null : teamEmailMessage(domains)
}

export type PhoneCheck = { ok: true; unconfigured: boolean } | { ok: false; error: string }

/**
 * Alert SMS may only go to team phones. An empty list means "not configured
 * yet": allowed (and logged by the caller), so SMS that works today keeps
 * working until the list is filled in.
 */
export function checkAlertPhone(phone: string, teamPhones: string[]): PhoneCheck {
  const p = normalizePhone(phone)
  if (!p) return { ok: false, error: 'Alert phone must be a valid phone number' }
  const list = teamPhones.map(normalizePhone).filter((x): x is string => !!x)
  if (list.length === 0) return { ok: true, unconfigured: true }
  return list.includes(p) ? { ok: true, unconfigured: false } : { ok: false, error: 'Alert SMS can only go to a GCG team phone. Add the number on the Team page first.' }
}

/** Last 4 digits only, for logs. */
export function maskPhone(phone: string): string {
  const d = phone.replace(/\D/g, '')
  return d.length >= 4 ? `***${d.slice(-4)}` : '***'
}

/** Checks a Team page save. Returns cleaned lists or an error. */
export function parseAllowlistInput(body: { domains?: unknown; phones?: unknown }):
  | { ok: true; domains?: string[]; phones?: string[] }
  | { ok: false; error: string } {
  const out: { domains?: string[]; phones?: string[] } = {}
  if (body.domains !== undefined) {
    if (!Array.isArray(body.domains)) return { ok: false, error: 'domains must be a list' }
    const clean: string[] = []
    for (const d of body.domains) {
      const n = normalizeDomain(d)
      if (!n) return { ok: false, error: `"${String(d)}" is not an email domain (like partnerwithgcg.com)` }
      if (!clean.includes(n)) clean.push(n)
    }
    if (clean.length === 0) return { ok: false, error: 'Keep at least one GCG email domain, or nobody new could ever get a login.' }
    out.domains = clean
  }
  if (body.phones !== undefined) {
    if (!Array.isArray(body.phones)) return { ok: false, error: 'phones must be a list' }
    const clean: string[] = []
    for (const p of body.phones) {
      const n = normalizePhone(p)
      if (!n) return { ok: false, error: `"${String(p)}" is not a phone number` }
      if (!clean.includes(n)) clean.push(n)
    }
    out.phones = clean
  }
  return { ok: true, ...out }
}
