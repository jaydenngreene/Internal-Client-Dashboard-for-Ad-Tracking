import { db } from '../db'
import { addDays, etToday, monthEnd, monthStart } from './metrics/etDate'
import { makeWindow } from './metrics/windows'
import { getAdSpend } from './metrics/spend'

// Daily ad budget (2026-12-16, Jayden). The team sets $X/day in Settings; Kado
// works out the month's budget from it and saves that to
// clients.monthly_budget_target, which every headroom, pacing and funding check
// already reads. This month: what was already spent through yesterday (ET),
// plus X for every day left including today. Each new month: X x the days in
// that month (rollDailyBudgets, daily at 12:05 AM ET, so a missed run catches up).
// Every change is logged by the migration 146 trigger (Settings budget history);
// nothing here posts to Slack.

export interface DailyBudgetMath {
  month: string // YYYY-MM
  daily: number
  spentBeforeToday: number
  daysLeft: number // today through the last day of the month
  daysInMonth: number
  monthly: number
}

const round2 = (n: number) => Math.round(n * 100) / 100

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000) + 1
}

/** Pure: the month's budget from $X/day and what was spent before today. */
export function monthlyFromDaily(daily: number, spentBeforeToday: number, today: string): DailyBudgetMath {
  const first = monthStart(today)
  const last = monthEnd(today)
  const daysLeft = daysBetween(today, last)
  const spent = today === first ? 0 : round2(spentBeforeToday)
  return {
    month: today.slice(0, 7),
    daily: round2(daily),
    spentBeforeToday: spent,
    daysLeft,
    daysInMonth: daysBetween(first, last),
    monthly: round2(spent + daily * daysLeft),
  }
}

async function spentBeforeToday(clientId: string, today: string, now: Date): Promise<number> {
  if (today === monthStart(today)) return 0
  return getAdSpend(clientId, makeWindow(monthStart(today), addDays(today, -1), now))
}

/** What Settings shows while someone types: nothing is saved. */
export async function previewDailyBudget(clientId: string, daily: number, now: Date = new Date()): Promise<DailyBudgetMath> {
  const today = etToday(now)
  return monthlyFromDaily(daily, await spentBeforeToday(clientId, today, now), today)
}

export function validDaily(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000_000
}

const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export function explainMonthly(m: DailyBudgetMath): string {
  return m.spentBeforeToday > 0
    ? `${usd(m.daily)}/day: ${usd(m.spentBeforeToday)} already spent this month + ${usd(m.daily)} x ${m.daysLeft} days left = ${usd(m.monthly)}`
    : `${usd(m.daily)}/day x ${m.daysLeft} days = ${usd(m.monthly)}`
}

async function writeBudget(
  clientId: string,
  set: { daily: number | null; month: string | null; monthly?: number },
  by: { label: string; via: string },
  reason: string
): Promise<{ before: number | null; after: number | null }> {
  const conn = await db.connect()
  try {
    await conn.query('BEGIN')
    await conn.query(`SELECT set_config('kado.actor', $1, true), set_config('kado.via', $2, true), set_config('kado.reason', $3, true)`, [by.label, by.via, reason])
    const { rows: cur } = await conn.query<{ before: string | null }>(`SELECT monthly_budget_target AS before FROM clients WHERE id = $1 FOR UPDATE`, [clientId])
    if (!cur[0]) throw new Error('Client not found')
    const { rows } = await conn.query<{ after: string | null }>(
      set.monthly === undefined
        ? `UPDATE clients SET daily_budget_target = $2, daily_budget_month = $3 WHERE id = $1 RETURNING monthly_budget_target AS after`
        : `UPDATE clients SET daily_budget_target = $2, daily_budget_month = $3, monthly_budget_target = $4 WHERE id = $1 RETURNING monthly_budget_target AS after`,
      set.monthly === undefined ? [clientId, set.daily, set.month] : [clientId, set.daily, set.month, set.monthly]
    )
    await conn.query('COMMIT')
    const num = (v: string | null | undefined) => (v === null || v === undefined ? null : Number(v))
    return { before: num(cur[0].before), after: num(rows[0]?.after) }
  } catch (err) {
    await conn.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    conn.release()
  }
}

/** Save $X/day (null turns it off and keeps the monthly figure as it is). */
export async function setDailyBudget(clientId: string, daily: number | null, by: { label: string; via: string }, now: Date = new Date()) {
  if (daily === null) {
    await writeBudget(clientId, { daily: null, month: null }, by, 'Daily ad budget turned off')
    return { math: null }
  }
  const math = await previewDailyBudget(clientId, daily, now)
  const reason = `Daily ad budget ${explainMonthly(math)}`
  await writeBudget(clientId, { daily: math.daily, month: math.month, monthly: math.monthly }, by, reason)
  return { math }
}

/** A raise of the monthly budget from Slack also raises $X/day, so next month keeps it. */
export function dailyAfterRaise(daily: number, add: number, today: string): number {
  return round2(daily + add / daysBetween(today, monthEnd(today)))
}

/** Each new ET month: monthly = $X/day x days in the month, for every client on a daily budget. */
export async function rollDailyBudgets(now: Date = new Date()): Promise<number> {
  const today = etToday(now)
  const month = today.slice(0, 7)
  const { rows } = await db.query<{ id: string; daily: string }>(
    `SELECT id, daily_budget_target AS daily FROM clients
      WHERE daily_budget_target IS NOT NULL AND daily_budget_month IS DISTINCT FROM $1`,
    [month]
  )
  let rolled = 0
  for (const c of rows) {
    const daily = Number(c.daily)
    const days = daysBetween(monthStart(today), monthEnd(today))
    const monthly = round2(daily * days)
    try {
      await writeBudget(c.id, { daily, month, monthly }, { label: 'Kado', via: 'kado' }, `New month: ${usd(daily)}/day x ${days} days = ${usd(monthly)}`)
      rolled++
    } catch (err) {
      console.error(`[daily-budget] roll client=${c.id} failed:`, (err as Error).message)
    }
  }
  return rolled
}
