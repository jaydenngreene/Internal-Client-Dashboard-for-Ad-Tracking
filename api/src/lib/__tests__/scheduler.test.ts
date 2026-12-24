import { readFileSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn(), on: vi.fn(), connect: vi.fn() } }))
const scheduled: Array<{ expr: string; tz?: string }> = []
vi.mock('node-cron', () => ({ default: { schedule: (expr: string, _fn: unknown, opts?: { timezone?: string }) => scheduled.push({ expr, tz: opts?.timezone }) } }))

import { ET_JOBS, RULEBOOK_EVALUATE, scheduleEt } from '../scheduler'

// "M H * * *" -> minutes after midnight, for single-time daily jobs.
function at(name: string): number {
  const job = ET_JOBS.find((j) => j.name === name && /^\d+ \d+ \* \* \*$/.test(j.cron))
  if (!job) throw new Error(`no daily job ${name}`)
  const [m, h] = job.cron.split(' ').map(Number)
  return h * 60 + m
}
const hm = (h: number, m: number) => h * 60 + m

describe('scheduler', () => {
  it('every cron is scheduled on New York time', () => {
    scheduleEt('0 4 * * *', () => {})
    expect(scheduled.at(-1)).toEqual({ expr: '0 4 * * *', tz: 'America/New_York' })
  })

  it('morning times match the plan table', () => {
    expect(at('cost_per_purchase_refresh')).toBe(hm(3, 30))
    expect(at('ltv_refresh')).toBe(hm(3, 30))
    expect(at('shopify_analytics')).toBe(hm(3, 45))
    expect(at('decision_attribution')).toBe(hm(3, 45))
    expect(at('shopify_costs')).toBe(hm(3, 50))
    expect(at('klaviyo_sync')).toBe(hm(3, 55))
    expect(at('ad_cost_sync')).toBe(hm(4, 0))
    expect(at('ad_fatigue_sync')).toBe(hm(4, 20))
    expect(at('rulebook_evaluate')).toBe(hm(4, 45))
    expect(at('pause_candidates')).toBe(hm(4, 50))
    expect(at('budget_reallocation')).toBe(hm(4, 55))
    expect(at('creative_fatigue')).toBe(hm(5, 0))
    expect(at('tracking_health')).toBe(hm(5, 5))
    expect(at('anomaly_detection')).toBe(hm(5, 10))
    expect(at('creative_results')).toBe(hm(5, 15))
    expect(at('rec_followups')).toBe(hm(5, 20))
    expect(at('breakouts')).toBe(hm(5, 25))
    expect(at('meta_rejections')).toBe(hm(6, 10))
    expect(at('funnel_alerts')).toBe(hm(9, 0))
    expect(at('slack_updates')).toBe(hm(8, 0))
    expect(at('spike_flags')).toBe(hm(7, 45))
    expect(at('audience_sync')).toBe(hm(23, 0))
    expect(at('warehouse_export')).toBe(hm(23, 30))
    expect(at('recommendation_outcomes')).toBe(0)
  })

  it('each morning step runs after the data it reads', () => {
    const order = [
      'cost_per_purchase_refresh', 'shopify_analytics', 'shopify_costs', 'klaviyo_sync', 'ad_cost_sync', 'ad_fatigue_sync', 'rulebook_evaluate',
      'pause_candidates', 'budget_reallocation', 'creative_fatigue', 'tracking_health', 'anomaly_detection', 'creative_results',
      'rec_followups', 'breakouts',
    ].map(at)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(new Set(order.slice(4)).size).toBe(order.length - 4)
    // Real costs (unit costs, actual fees) land after Shopify analytics and before the rulebook's break-even.
    expect(at('shopify_analytics')).toBeLessThan(at('shopify_costs'))
    expect(at('shopify_costs')).toBeLessThan(at('rulebook_evaluate'))
    // Fatigue data lands after ad costs and before the rulebook reads it.
    expect(at('ad_cost_sync')).toBeLessThan(at('ad_fatigue_sync'))
    expect(at('ad_fatigue_sync')).toBeLessThan(at('rulebook_evaluate'))
    // SOP cards read this morning's verdicts, after every other card job so the
    // one-card-per-ad-set check sees them.
    expect(at('rec_followups')).toBeGreaterThan(at('budget_reallocation'))
    expect(at('rec_followups')).toBeGreaterThan(at('creative_fatigue'))
    expect(at('breakouts')).toBeGreaterThan(at('rulebook_evaluate'))
    // Cloud tasks: health check 5:30 AM, brief 6:00 AM come after every card job.
    expect(Math.max(...order)).toBeLessThan(hm(5, 30))
    // Spike flags read this morning's ad costs and the rulebook's target, and post before
    // the 8 AM Slack updates (the weekly cpm_jump checks them).
    expect(at('spike_flags')).toBeGreaterThan(at('rulebook_evaluate'))
    expect(at('spike_flags')).toBeLessThan(at('slack_updates'))
  })

  it('rulebook_evaluate is wired at 4:45 AM ET', () => {
    expect(RULEBOOK_EVALUATE.cron).toBe('45 4 * * *')
    expect(RULEBOOK_EVALUATE.run).toBeTypeOf('function')
    expect(ET_JOBS).toContain(RULEBOOK_EVALUATE)
  })

  it('SOP jobs: Meta rules audit Mondays, Ads Manager budget watcher every 15 minutes', () => {
    expect(ET_JOBS.find((j) => j.name === 'meta_rules_audit')?.cron).toBe('30 9 * * 1')
    expect(ET_JOBS.find((j) => j.name === 'budget_snapshots')?.cron).toBe('*/15 * * * *')
  })

  it('intraday refreshes: ad costs, Shopify, Klaviyo', () => {
    const crons = (n: string) => ET_JOBS.filter((j) => j.name === n).map((j) => j.cron)
    expect(crons('ad_cost_sync')).toContain('0 10,16,22 * * *')
    expect(crons('shopify_analytics')).toContain('5 10,16,22 * * *')
    expect(crons('klaviyo_sync')).toContain('10 10,16,22 * * *')
  })

  it('grep guard: no cron.schedule outside scheduleEt', () => {
    const root = join(__dirname, '..', '..')
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f)
        if (statSync(p).isDirectory()) {
          if (f !== '__tests__' && f !== 'node_modules') walk(p)
        } else if (p.endsWith('.ts')) {
          readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
            if (/cron\.schedule\(/.test(line) && !/cron\.schedule\(expr, fn, \{ timezone: ET_TZ \}\)/.test(line)) hits.push(`${p}:${i + 1}`)
          })
        }
      }
    }
    walk(root)
    expect(hits).toEqual([])
  })
})
