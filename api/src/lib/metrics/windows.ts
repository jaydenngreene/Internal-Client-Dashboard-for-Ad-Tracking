import { addDays, daysBetween, EtDate, etToday, isEtDate, monthEnd, monthStart } from './etDate'

// Date windows for every decision and report (2026-12-14). All ET days.
//
// settled: the window ends at least 2 days before ET today, so Meta's late
// conversions and Kado's late attributions have landed. Decisions that judge
// an ad on purchases use a settled window; spend-only checks can use
// windowEndingYesterday.

export interface DateWindow {
  from: EtDate
  to: EtDate
  days: number
  settled: boolean
}

export const SETTLE_DAYS = 2

export function makeWindow(from: EtDate, to: EtDate, now: Date = new Date()): DateWindow {
  return { from, to, days: Math.max(0, daysBetween(from, to)), settled: to <= addDays(etToday(now), -SETTLE_DAYS) }
}

/** `days` days ending ET today minus 2. */
export function settledWindow(days: number, now: Date = new Date()): DateWindow {
  const to = addDays(etToday(now), -SETTLE_DAYS)
  return makeWindow(addDays(to, -(days - 1)), to, now)
}

/** `days` days ending ET yesterday (today's spend is still live). */
export function windowEndingYesterday(days: number, now: Date = new Date()): DateWindow {
  const to = addDays(etToday(now), -1)
  return makeWindow(addDays(to, -(days - 1)), to, now)
}

/** The same number of days right before `w`. */
export function priorWindow(w: DateWindow, now: Date = new Date()): DateWindow {
  const to = addDays(w.from, -1)
  return makeWindow(addDays(to, -(w.days - 1)), to, now)
}

/** The 1st of the ET month through ET today (today is partial). */
export function monthToDate(now: Date = new Date()): DateWindow {
  const today = etToday(now)
  return makeWindow(monthStart(today), today, now)
}

/** The whole previous ET calendar month. */
export function previousMonth(now: Date = new Date()): DateWindow {
  const lastOfPrev = addDays(monthStart(etToday(now)), -1)
  return makeWindow(monthStart(lastOfPrev), monthEnd(lastOfPrev), now)
}

export const DEFAULT_REPORT_DAYS = 30

/**
 * A report's range from optional query params. Missing ends default to the
 * last 30 days ending ET yesterday. Throws on a malformed date or from > to.
 */
export function reportRange(from?: string | null, to?: string | null, now: Date = new Date()): DateWindow {
  const end = to ?? addDays(etToday(now), -1)
  if (!isEtDate(end)) throw new Error(`Invalid date: ${end}`)
  const start = from ?? addDays(end, -(DEFAULT_REPORT_DAYS - 1))
  if (!isEtDate(start)) throw new Error(`Invalid date: ${start}`)
  if (start > end) throw new Error(`from (${start}) is after to (${end})`)
  return makeWindow(start, end, now)
}
