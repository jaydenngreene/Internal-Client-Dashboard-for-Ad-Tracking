import { db } from '../db'
import { getRuleSettings, getRulebookTarget, type RuleSettings } from './rulebook'
import { etToday } from './metrics/etDate'
import { metaGraph } from './creativeTesting/metaBuilder'
import { getSlackConfig } from './slackUpdates'
import { postColored, SLACK_COLORS } from './slackPost'
import { metaFor } from './sop/meta'
import { weekStart } from './funnel'

// Weekly audit of each client's Meta automated rules (SOP section 8,
// 2026-12-14). READ-ONLY: one GET of adrules_library per ad account; Kado
// never creates, edits or turns off a Meta rule. It flags:
//   - rules that can touch TEST_ campaigns (they fight Kado's own judging)
//   - rules that turn things back on (turning an ad back on is a person's call)
//   - thresholds that don't match the rulebook: budget steps over 20%, budget
//     rules that don't look at the last 3 AND last 7 days, pause rules on a
//     CPA lower than the rulebook's pause line.
// Findings post once a week in gcg-<brand>; every run is stored in
// meta_rule_audits (migration 147).

export interface MetaRuleFilter {
  field?: string
  operator?: string
  value?: unknown
}

export interface MetaRule {
  id: string
  name?: string
  status?: string
  evaluation_spec?: { evaluation_type?: string; filters?: MetaRuleFilter[]; trigger?: MetaRuleFilter & { type?: string } }
  execution_spec?: { execution_type?: string; execution_options?: { field?: string; value?: unknown; operator?: string }[] }
}

export type FindingKind = 'test_campaign' | 'unpause' | 'budget_step' | 'budget_windows' | 'pause_threshold'

export interface RuleFinding {
  ruleId: string
  ruleName: string
  kind: FindingKind
  message: string
}

const str = (v: unknown) => (typeof v === 'string' ? v : Array.isArray(v) ? v.map(String).join(',') : v === null || v === undefined ? '' : String(v))
const lower = (v: unknown) => str(v).toLowerCase()

/** Filters that limit which objects a rule looks at (by name or id). */
const SCOPE_FIELDS = /(^|\.)(name|id)$/

function scopeFilters(r: MetaRule): MetaRuleFilter[] {
  return (r.evaluation_spec?.filters ?? []).filter((f) => SCOPE_FIELDS.test(f.field ?? ''))
}

function timePreset(r: MetaRule): string | null {
  const f = (r.evaluation_spec?.filters ?? []).find((x) => x.field === 'time_preset')
  return f ? str(f.value).toUpperCase() : null
}

/** Money fields in Meta rules are in the account's minor units (cents). */
const MONEY_CPA = /cost_per_(purchase|.*purchase|result|conversion)/i

/**
 * Pure: the findings for one account's rules. `testIds` holds the ids of TEST_
 * campaigns, ad sets and ads Kado knows (so an id-scoped rule is caught too).
 */
export function auditRules(rules: MetaRule[], testIds: Set<string>, s: Pick<RuleSettings, 'maxChangePct' | 'pauseOverPct'>, targetCpa: number | null): RuleFinding[] {
  const out: RuleFinding[] = []
  for (const r of rules) {
    const status = (r.status ?? 'ENABLED').toUpperCase()
    if (status !== 'ENABLED' && status !== 'ACTIVE') continue
    const name = r.name ?? r.id
    const add = (kind: FindingKind, message: string) => out.push({ ruleId: r.id, ruleName: name, kind, message })
    const exec = (r.execution_spec?.execution_type ?? '').toUpperCase()

    // TEST_ campaigns
    const scopes = scopeFilters(r)
    const namesTest = scopes.some((f) => /name$/.test(f.field ?? '') && lower(f.value).includes('test_') && !/not/i.test(f.operator ?? ''))
    const idsTest = scopes.some((f) => /id$/.test(f.field ?? '') && (Array.isArray(f.value) ? f.value : [f.value]).some((v) => testIds.has(str(v))))
    const excludesTest = scopes.some((f) => /name$/.test(f.field ?? '') && lower(f.value).includes('test_') && /not/i.test(f.operator ?? ''))
    if (namesTest || idsTest) add('test_campaign', 'Runs on TEST_ campaigns. Kado judges TEST ads itself, so this rule fights it. Remove it or exclude TEST_.')
    else if (!scopes.length && !excludesTest && exec !== 'NOTIFICATION') add('test_campaign', 'Applies to every active campaign, TEST_ included. Add a filter that leaves out TEST_ campaigns.')

    // Turning things back on
    if (exec === 'UNPAUSE') add('unpause', 'Turns paused ads back on. Turning something back on is a person\'s call: remove this rule.')

    // Budget rules
    if (exec === 'CHANGE_BUDGET' || exec === 'REBALANCE_BUDGET') {
      for (const o of r.execution_spec?.execution_options ?? []) {
        const v = o.value as { amount?: number; unit?: string } | undefined
        if (o.field === 'change_spec' && v && typeof v.amount === 'number' && (v.unit ?? '').toUpperCase().includes('PERCENT') && Math.abs(v.amount) > s.maxChangePct * 100 + 1e-9) {
          add('budget_step', `Changes budget by ${Math.abs(v.amount)}% at once. The rulebook moves budgets ${Math.round(s.maxChangePct * 100)}% at most, 72 hours apart.`)
        }
      }
      const preset = timePreset(r)
      // One rule reads one time window; the SOP wants the last 3 AND last 7 days.
      if (preset) add('budget_windows', `Looks at ${preset.toLowerCase().replace(/_/g, ' ')} only. SCALE budget rules check both the last 3 days and the last 7 days.`)
    }

    // Pause rules on CPA
    if (exec === 'PAUSE' && targetCpa !== null && targetCpa > 0) {
      const line = targetCpa * (1 + s.pauseOverPct)
      for (const f of r.evaluation_spec?.filters ?? []) {
        if (!MONEY_CPA.test(f.field ?? '') || !/GREATER/i.test(f.operator ?? '')) continue
        const cents = Number(f.value)
        if (!Number.isFinite(cents)) continue
        const dollars = cents / 100
        if (dollars < line - 0.005) {
          add('pause_threshold', `Pauses at a CPA over $${dollars.toFixed(2)}. The rulebook pauses only after a cut, at $${line.toFixed(2)} (${Math.round(s.pauseOverPct * 100)}% over the $${targetCpa.toFixed(2)} target).`)
        }
      }
    }
  }
  return out
}

export function auditText(findings: RuleFinding[], ruleCount: number): string {
  const byRule = new Map<string, RuleFinding[]>()
  for (const f of findings) byRule.set(f.ruleName, [...(byRule.get(f.ruleName) ?? []), f])
  const lines = [`Kado read ${ruleCount} active Meta automated rule${ruleCount === 1 ? '' : 's'} (read-only, nothing was changed). ${byRule.size} need${byRule.size === 1 ? 's' : ''} a look:`]
  for (const [name, list] of byRule) {
    lines.push(`• *${name}*`)
    for (const f of list) lines.push(`   ${f.message}`)
  }
  lines.push('Document every live rule in the client context file and here (SOP section 8).')
  return lines.join('\n')
}

/** GET only. Paged. */
async function fetchRules(token: string, account: string): Promise<MetaRule[]> {
  const r = await metaGraph('GET', `${account}/adrules_library`, token, { fields: 'id,name,status,evaluation_spec,execution_spec', limit: 200 })
  return (r.data ?? []) as MetaRule[]
}

async function testObjectIds(clientId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ campaign_id: string | null; adset_id: string | null; ad_id: string | null }>(
    `SELECT DISTINCT campaign_id, adset_id, ad_id FROM ad_costs
     WHERE client_id = $1 AND platform = 'facebook_ads' AND campaign_name ILIKE 'TEST\\_%' AND date > CURRENT_DATE - 60`,
    [clientId]
  )
  const out = new Set<string>()
  for (const r of rows) for (const v of [r.campaign_id, r.adset_id, r.ad_id]) if (v) out.add(v)
  return out
}

/** One client's audit: read, judge, store, and post when something needs a look. */
export async function auditClient(clientId: string, now: Date = new Date(), fetch: typeof fetchRules = fetchRules): Promise<RuleFinding[] | null> {
  const m = await metaFor(clientId)
  if (!m) return null
  const week = weekStart(etToday(now))
  let rules: MetaRule[]
  try {
    rules = await fetch(m.token, m.account)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    await db.query(
      `INSERT INTO meta_rule_audits (client_id, week_of, error) VALUES ($1, $2, $3) ON CONFLICT (client_id, week_of) DO UPDATE SET error = EXCLUDED.error`,
      [clientId, week, msg]
    )
    return null
  }
  const [settings, target, testIds] = await Promise.all([getRuleSettings(clientId), getRulebookTarget(clientId, { now }), testObjectIds(clientId)])
  const findings = auditRules(rules, testIds, settings, target.cpa)
  const active = rules.filter((r) => ['ENABLED', 'ACTIVE'].includes((r.status ?? 'ENABLED').toUpperCase()))
  const { rows } = await db.query<{ posted: boolean }>(
    `INSERT INTO meta_rule_audits (client_id, week_of, rule_count, findings, rules) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (client_id, week_of) DO UPDATE SET rule_count = EXCLUDED.rule_count, findings = EXCLUDED.findings, rules = EXCLUDED.rules, error = NULL
     RETURNING posted`,
    [clientId, week, active.length, JSON.stringify(findings), JSON.stringify(rules)]
  )
  if (findings.length && !rows[0]?.posted) {
    const { teamUrl } = await getSlackConfig(clientId)
    if (teamUrl) {
      await postColored(teamUrl, { color: SLACK_COLORS.followUp, title: 'Meta automated rules: weekly check', body: auditText(findings, active.length) })
      await db.query(`UPDATE meta_rule_audits SET posted = true WHERE client_id = $1 AND week_of = $2`, [clientId, week])
    }
  }
  return findings
}

export async function runMetaRulesAudit(now: Date = new Date()): Promise<number> {
  const { rows } = await db.query<{ client_id: string }>(
    `SELECT DISTINCT ci.client_id FROM client_integrations ci JOIN clients c ON c.id = ci.client_id
     WHERE ci.platform = 'facebook_ads' AND NOT COALESCE(c.is_demo, false)`
  )
  let n = 0
  for (const r of rows) {
    try {
      n += (await auditClient(r.client_id, now))?.length ?? 0
    } catch (err) {
      console.error(`[meta-rules-audit] ${r.client_id} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return n
}
