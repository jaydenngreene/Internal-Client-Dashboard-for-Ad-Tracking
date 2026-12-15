import { db } from '../../db'
import { ET_TZ } from './etDate'

// Meta ad accounts not on Eastern time (2026-12-14). Meta reports a day in
// the ad account's own time zone, which can't be changed in place, so a
// Pacific account's "day" of spend ends 3 hours after Kado's ET day of
// orders. Kado accepts that and says so wherever spend sits next to orders.

const ZONE_NAMES: Record<string, string> = {
  'America/Los_Angeles': 'Pacific',
  'America/Denver': 'Mountain',
  'America/Phoenix': 'Arizona',
  'America/Chicago': 'Central',
  'America/Anchorage': 'Alaska',
  'Pacific/Honolulu': 'Hawaii',
  'Europe/London': 'UK',
  'Etc/GMT': 'GMT',
  UTC: 'UTC',
}

export interface MetaTimezone {
  /** The non-Eastern zone(s) of the client's Meta ad accounts, empty when all are ET or unknown. */
  zones: string[]
  /** "Meta days are Pacific time, orders are Eastern." or null. */
  note: string | null
}

export function zoneLabel(zone: string): string {
  return ZONE_NAMES[zone] ?? zone
}

export function metaTimezoneNote(zones: Array<string | null | undefined>): MetaTimezone {
  const off = [...new Set(zones.filter((z): z is string => !!z && z !== ET_TZ))].sort()
  if (off.length === 0) return { zones: [], note: null }
  const names = off.map(zoneLabel)
  return { zones: off, note: `Meta days are ${names.join(' and ')} time, orders are Eastern.` }
}

/** From meta_account_info (filled by each ad cost sync). Never throws. */
export async function getMetaTimezone(clientId: string): Promise<MetaTimezone> {
  try {
    const { rows } = await db.query<{ timezone_name: string | null }>(
      `SELECT timezone_name FROM meta_account_info WHERE client_id = $1`,
      [clientId]
    )
    return metaTimezoneNote(rows.map((r) => r.timezone_name))
  } catch {
    return { zones: [], note: null }
  }
}
