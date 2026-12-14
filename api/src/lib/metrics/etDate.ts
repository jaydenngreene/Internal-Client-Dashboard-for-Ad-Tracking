// Every Kado date is a New York (ET) calendar day (2026-12-14). One module so
// no job computes "today" or "yesterday" from UTC or from clients.timezone.
//
// EtDate is a plain YYYY-MM-DD string. Adding days is done on the calendar
// (noon UTC anchor), so DST changes never skip or repeat a day.

export const ET_TZ = 'America/New_York'

export type EtDate = string

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/

export function isEtDate(s: unknown): s is EtDate {
  if (typeof s !== 'string' || !ISO_RE.test(s)) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: ET_TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: ET_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
})

/** The ET calendar day an instant falls on. */
export function etDateOf(instant: Date): EtDate {
  return dateFmt.format(instant)
}

export function etToday(now: Date = new Date()): EtDate {
  return etDateOf(now)
}

export function etYesterday(now: Date = new Date()): EtDate {
  return addDays(etToday(now), -1)
}

export function addDays(d: EtDate, n: number): EtDate {
  const t = new Date(`${d}T12:00:00Z`)
  t.setUTCDate(t.getUTCDate() + n)
  return t.toISOString().slice(0, 10)
}

/** Inclusive day count from `from` to `to` (same day = 1). */
export function daysBetween(from: EtDate, to: EtDate): number {
  const a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))
  const b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10))
  return Math.round((b - a) / 86_400_000) + 1
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export interface EtClock {
  date: EtDate
  hour: number
  minute: number
  /** 0 = Sunday ... 6 = Saturday */
  weekday: number
}

/** The wall clock in New York right now. */
export function etClock(now: Date = new Date()): EtClock {
  const p: Record<string, string> = {}
  for (const part of partsFmt.formatToParts(now)) p[part.type] = part.value
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    weekday: WEEKDAYS.indexOf(p.weekday),
  }
}

// Minutes New York is ahead of UTC at this instant (negative: -300 EST, -240 EDT).
function offsetMinutes(instant: Date): number {
  const p: Record<string, string> = {}
  for (const part of partsFmt.formatToParts(instant)) p[part.type] = part.value
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, Number(p.hour) % 24, +p.minute, +p.second)
  return Math.round((wall - Math.floor(instant.getTime() / 1000) * 1000) / 60_000)
}

/** The UTC instant of midnight ET at the start of `d`. DST switches at 2 AM, so midnight is never ambiguous. */
export function etMidnightUtc(d: EtDate): Date {
  const wallMidnight = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))
  // First guess with the offset at 5 AM UTC that day (midnight EST), then correct once.
  let guess = wallMidnight - offsetMinutes(new Date(wallMidnight + 5 * 3_600_000)) * 60_000
  guess = wallMidnight - offsetMinutes(new Date(guess)) * 60_000
  return new Date(guess)
}

/**
 * [start, end) in UTC for the ET days from..to inclusive. Use it on timestamptz
 * columns: `ts >= start AND ts < end`.
 */
export function etDayRangeUtc(from: EtDate, to: EtDate): { start: Date; end: Date } {
  return { start: etMidnightUtc(from), end: etMidnightUtc(addDays(to, 1)) }
}

/** First day of the ET month that `d` is in. */
export function monthStart(d: EtDate): EtDate {
  return `${d.slice(0, 7)}-01`
}

/** Last day of the ET month that `d` is in. */
export function monthEnd(d: EtDate): EtDate {
  const [y, m] = [+d.slice(0, 4), +d.slice(5, 7)]
  return new Date(Date.UTC(y, m, 0, 12)).toISOString().slice(0, 10)
}

/** Monday of the ET week that `d` is in. */
export function weekStartMonday(d: EtDate): EtDate {
  const wd = new Date(`${d}T12:00:00Z`).getUTCDay()
  return addDays(d, -((wd + 6) % 7))
}

/** "Mon, Dec 14" style label for people. */
export function formatEtDate(d: EtDate): string {
  return new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
}

/** "4:45 AM ET" for an instant. */
export function formatEtTime(instant: Date): string {
  return `${instant.toLocaleTimeString('en-US', { timeZone: ET_TZ, hour: 'numeric', minute: '2-digit' })} ET`
}
