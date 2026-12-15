import { db } from '../../db'
import { addDays, todayIn } from '../recommendations/performance'
import { CLIENT_ROAS_LABEL } from './clientRoas'
import { getBlendedMer, type BlendedMer } from '../metrics/roas'
import { makeWindow } from '../metrics/windows'
import { testingThemes } from './testingThemes'
import { NET_SALES_NOTE, NET_SALES_NOTE_KEY, needsNetSalesNote } from './revenueBasis'

// Weekly client summary (2026-12-14). Replaces the old client version of the
// Monday update. Goes through the approval gate (lib/clientDrafts), never
// straight to the client. Contents, and nothing else:
//   - ad spend, sales, return on ad spend vs the client's target, new customers
//   - graduated winners only, by angle and format (never an ad name)
//   - what we're testing next: 1 to 2 angle themes
// No profit, no ROI, no per-ad numbers, no budget promises.

export interface Winner {
  angle: string | null
  format: string | null
}

export interface WeeklySummaryData {
  clientName: string
  from: string
  to: string
  mer: BlendedMer
  targetRoas: number | null
  winners: Winner[]
  themes: string[]
  /** One-time lines (e.g. the net sales switch), shown above the footnote. */
  notes?: string[]
}

const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`
const count = (v: number) => Math.round(v).toLocaleString('en-US')

function shortDate(iso: string): string {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`))
}

/** "static_testimonial" -> "static testimonial". */
function plain(v: string | null): string | null {
  const t = (v ?? '').replace(/[_-]+/g, ' ').trim().toLowerCase()
  return t || null
}

export function winnerLine(w: Winner): string | null {
  const format = plain(w.format)
  const angle = (w.angle ?? '').trim()
  if (!format && !angle) return null
  if (format && angle) return `A ${format} ad on the "${angle}" angle`
  return format ? `A ${format} ad` : `An ad on the "${angle}" angle`
}

export function roasVsTarget(mer: number | null, target: number | null): string {
  if (mer === null) return 'n/a (no ad spend this week)'
  const base = `*$${mer.toFixed(2)}* in sales for every $1 spent`
  if (!target || target <= 0) return base
  const word = mer >= target ? 'at or above' : 'below'
  return `${base}, ${word} the $${target.toFixed(2)} target`
}

export function renderWeeklySummary(d: WeeklySummaryData): string {
  const lines: string[] = []
  lines.push(`*${d.clientName}: weekly summary, ${shortDate(d.from)} to ${shortDate(d.to)}*`)
  lines.push(`• Ad spend: *${money(d.mer.adSpend)}*`)
  lines.push(`• Sales: *${money(d.mer.netSales)}*`)
  lines.push(`• ${CLIENT_ROAS_LABEL}: ${roasVsTarget(d.mer.mer, d.targetRoas)}`)
  lines.push(`• New customers: *${count(d.mer.newCustomers)}*`)
  const winners = d.winners.map(winnerLine).filter((l): l is string => !!l)
  if (winners.length) {
    lines.push('', '*New winning ads this week*')
    for (const w of winners) lines.push(`• ${w}`)
  }
  if (d.themes.length) {
    lines.push('', "*What we're testing next*")
    for (const t of d.themes.slice(0, 2)) lines.push(`• ${t}`)
  }
  if (d.notes?.length) lines.push('', ...d.notes.map((n) => `_${n}_`))
  lines.push('', `_Sales = total store sales (refunds excluded). ${CLIENT_ROAS_LABEL} = sales ÷ ad spend._`)
  return lines.join('\n')
}

export async function buildWeeklySummary(clientId: string, todayOverride?: string): Promise<{ text: string; from: string; to: string; notes: string[] }> {
  const today = todayOverride ?? todayIn('America/New_York')
  const to = addDays(today, -1)
  const from = addDays(to, -6)
  const { rows } = await db.query<{ name: string; target_roas: string | null }>(`SELECT name, target_roas FROM clients WHERE id = $1`, [clientId])
  if (!rows[0]) throw new Error('Client not found')
  const [mer, winners, themes, netNote] = await Promise.all([
    getBlendedMer(clientId, makeWindow(from, to)),
    db
      .query<Winner>(
        `SELECT DISTINCT a.name AS angle, c.format
         FROM creative_concepts c LEFT JOIN creative_angles a ON a.id = c.angle_id
         WHERE c.client_id = $1 AND c.graduated_at IS NOT NULL
           AND (c.graduated_at AT TIME ZONE 'America/New_York')::date BETWEEN $2::date AND $3::date`,
        [clientId, from, to]
      )
      .then((r) => r.rows),
    testingThemes(clientId, today),
    needsNetSalesNote(clientId),
  ])
  const target = rows[0].target_roas !== null ? Number(rows[0].target_roas) : null
  return {
    text: renderWeeklySummary({
      clientName: rows[0].name, from, to, mer, targetRoas: target && target > 0 ? target : null, winners, themes,
      notes: netNote ? [NET_SALES_NOTE] : [],
    }),
    from,
    to,
    notes: netNote ? [NET_SALES_NOTE_KEY] : [],
  }
}
