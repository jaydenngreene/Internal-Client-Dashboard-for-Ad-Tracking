// How creative testing judges each kind of business (2026-12-11, Jayden).
// clients.niche is the business type. Every rule that differs by business
// reads it from here, so info rules only touch info_product clients, local
// service rules only touch call clients, and so on. Testing itself stays the
// same for everyone: static ads, TEST/SCALE, 3 ads per angle.

export type BusinessType = 'ecommerce' | 'info_product' | 'call' | 'lead_gen' | 'saas' | 'other'
export type ConversionEvent = 'purchase' | 'lead' | 'schedule'

export interface TestingProfile {
  type: BusinessType
  label: string
  /** What an ad is judged on by default. */
  conversion: ConversionEvent
  /** Days after launch before any kill (leads and booked calls arrive late). */
  minDaysBeforeKill: number
  /** Hours after a kill that Kado re-checks it for late conversions. */
  recheckHours: number
  /** Judge lead quality (GoHighLevel tag) as well as volume. */
  checksLeadQuality: boolean
}

const PROFILES: Record<BusinessType, Omit<TestingProfile, 'type'>> = {
  // Today's behavior, plus the next-morning late-sale re-check.
  ecommerce: { label: 'Ecommerce', conversion: 'purchase', minDaysBeforeKill: 0, recheckHours: 24, checksLeadQuality: false },
  // Courses, coaching, high-ticket calls: judged on booked calls by default.
  info_product: { label: 'Info product / education', conversion: 'schedule', minDaysBeforeKill: 3, recheckHours: 48, checksLeadQuality: true },
  // Local services (HVAC, roofing...): leads, with a job-booked quality tag.
  call: { label: 'Call based / local service', conversion: 'lead', minDaysBeforeKill: 4, recheckHours: 48, checksLeadQuality: true },
  lead_gen: { label: 'Lead gen', conversion: 'lead', minDaysBeforeKill: 3, recheckHours: 48, checksLeadQuality: true },
  saas: { label: 'SaaS', conversion: 'lead', minDaysBeforeKill: 3, recheckHours: 48, checksLeadQuality: true },
  other: { label: 'Other', conversion: 'purchase', minDaysBeforeKill: 0, recheckHours: 24, checksLeadQuality: false },
}

export function testingProfile(niche: string | null | undefined, override?: ConversionEvent | null): TestingProfile {
  const type = (niche && niche in PROFILES ? niche : 'other') as BusinessType
  const p = PROFILES[type]
  return { type, ...p, conversion: override ?? p.conversion }
}

/** The Meta optimization event for the test ad sets. */
export const META_EVENT: Record<ConversionEvent, 'PURCHASE' | 'LEAD' | 'SCHEDULE'> = { purchase: 'PURCHASE', lead: 'LEAD', schedule: 'SCHEDULE' }

/** The ad_costs column counting this conversion (whitelisted for SQL). */
export const CONVERSION_COLUMN: Record<ConversionEvent, string> = {
  purchase: 'platform_purchases',
  lead: 'platform_leads',
  schedule: 'platform_schedules',
}

export const CONVERSION_WORD: Record<ConversionEvent, [string, string]> = {
  purchase: ['purchase', 'purchases'],
  lead: ['lead', 'leads'],
  schedule: ['booked call', 'booked calls'],
}

/** Leads per ad before quality counts, and how far under the account's rate is "low". */
export const QUALITY_MIN_LEADS = 5
export const QUALITY_LOW_RATIO = 0.5
