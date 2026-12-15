import { etLabel } from './rulebook/cooldown'
import { getSlackConfig } from './slackUpdates'
import { postColored, SLACK_COLORS } from './slackPost'

// Change log (SOP 2026-12-14): every change to a client's Meta account posts
// one gray line in the team channel (gcg-<brand>), whoever made it. Kado's own
// changes are posted from the change path itself (recordBudgetChange covers
// every budget button; pauses, breakout copies and combines call postChange
// directly). Ads Manager changes come from the 15-minute budget snapshot diff.
// Posting never blocks or fails the change itself.

export type ChangeVia = 'slack' | 'dashboard' | 'ads_manager' | 'kado'

export type ChangeAction = 'budget' | 'pause' | 'turn_on' | 'duplicate' | 'combine' | 'monthly_budget'

export interface ChangeEntry {
  clientId: string
  action: ChangeAction
  level?: 'ad' | 'adset' | 'campaign' | 'account'
  objectId?: string | null
  objectName?: string | null
  /** Daily budgets (or the monthly budget for monthly_budget). */
  before?: number | null
  after?: number | null
  by: { label: string; via: ChangeVia }
  /** Optional reason, e.g. the rule line. */
  note?: string | null
  at?: Date
}

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const VIA_TEXT: Record<ChangeVia, string> = {
  slack: 'in Kado (Slack)',
  dashboard: 'in Kado (dashboard)',
  kado: 'by Kado',
  ads_manager: 'in Meta Ads Manager',
}

const ICON: Record<ChangeAction, string> = {
  budget: ':pencil2:',
  pause: ':no_entry:',
  turn_on: ':arrow_forward:',
  duplicate: ':busts_in_silhouette:',
  combine: ':link:',
  monthly_budget: ':moneybag:',
}

/** One plain line. No em dashes (tested). */
export function formatChange(c: ChangeEntry): string {
  const name = c.objectName || c.objectId || 'the account'
  const what = `\`${esc(name)}\``
  const who = c.by.via === 'ads_manager' ? `${esc(c.by.label)} ${VIA_TEXT.ads_manager}` : c.by.via === 'kado' ? VIA_TEXT.kado : `${esc(c.by.label)} ${VIA_TEXT[c.by.via]}`
  let body: string
  switch (c.action) {
    case 'budget': {
      const b = c.before ?? null
      const a = c.after ?? null
      const pct = b !== null && a !== null && b > 0 ? Math.round((a / b - 1) * 100) : null
      const move = b !== null && a !== null ? `${money(b)} to ${money(a)}/day${pct !== null ? ` (${pct > 0 ? '+' : ''}${pct}%)` : ''}` : a !== null ? `now ${money(a)}/day` : 'changed'
      body = `Budget ${what}: ${move}`
      break
    }
    case 'monthly_budget': {
      const b = c.before ?? null
      const a = c.after ?? null
      body = `Monthly ad budget: ${b !== null ? money(b) : 'not set'} to ${a !== null ? money(a) : 'not set'}`
      break
    }
    case 'pause':
      body = `Turned off ${what}`
      break
    case 'turn_on':
      body = `Turned on ${what}`
      break
    case 'duplicate':
      body = `Duplicated ${what}${c.after != null ? ` at ${money(c.after)}/day` : ''}`
      break
    case 'combine':
      body = `Combined ${what}`
      break
  }
  const when = etLabel(c.at ?? new Date())
  return `${ICON[c.action]} ${body}, by ${who}, ${when}.${c.note ? ` ${esc(c.note)}` : ''}`
}

/** Post one change to the client's team channel. Never throws. */
export async function postChange(c: ChangeEntry): Promise<boolean> {
  try {
    const { teamUrl } = await getSlackConfig(c.clientId)
    if (!teamUrl) return false
    await postColored(teamUrl, { color: SLACK_COLORS.fyi, body: formatChange(c) })
    return true
  } catch (err) {
    console.warn('[change-log] post failed', err instanceof Error ? err.message : err)
    return false
  }
}
