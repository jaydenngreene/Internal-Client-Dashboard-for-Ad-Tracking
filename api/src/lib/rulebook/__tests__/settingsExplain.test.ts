import { describe, expect, it } from 'vitest'
import { RULE_DEFAULTS, RULE_SETTINGS_SPEC, RULE_SETTING_KEYS, DW_APPEAL_OVERRIDES, isTestCampaign, isScaleCampaign } from '../defaults'
import { applyPatch, mergeSettings, parseOverrides } from '../settings'
import { explain, formatFact, RULE_NAMES, ruleLine, ruleName, RuleId, sourceLine } from '../explain'
import { judgeAd } from '../rules/ad'
import { ctx, entity, stats } from '../__fixtures__'
import * as fs from 'fs'
import * as path from 'path'

describe('defaults are the spec', () => {
  it('has the spec numbers', () => {
    expect(RULE_DEFAULTS).toMatchObject({
      trackingMinShare: 0.5, settledLagDays: 2, testedCpaMultiple: 2,
      adNoSaleDays: 7, adNoSaleCpaMultiple: 2, adOffOverPct: 0.5, adOffMinSpendCpaMultiple: 3, watchOverPct: 0.2,
      cutOverPct: 0.2, cutStepPct: 0.2, cutMinSpendCpaMultiple: 3, pauseOverPct: 0.2, cutFollowupDays: 3, recentDays: 3,
      holdDefaultRoas: 2.5, holdRecheckDays: 7, holdBlocksRaises: 0, trackingCheckMinMetaPurchases: 3, learningDays: 3, learningKillCpaMultiple: 3,
      winnerMinPurchases: 5, newWinnerMaxDays: 21, scaleLongMultiple: 1.2, scaleRecentMultiple: 1.1, scaleMaxCpaDrift: 0.15,
      raiseOnTargetPct: 0.2, raiseSlowPct: 0.1, raiseWaitBelow: 0.5, raiseWaitMinCpaMultiple: 3, earlyRecentMultiple: 1.2, earlyMinPurchases: 5, earlyRaisePct: 0.1,
      maxChangePct: 0.2, cooldownHours: 72,
      fatigueFrequencyCold: 3, fatigueFrequencyWarm: 5, fatigueCtrDropPct: 0.2, fatigueMinImpressions: 2000, scaleRefreshDays: 21,
      starvedMinDays: 3, starvedSpendShare: 0.1, starvedCpaMultiple: 0.5,
      testWatchMaxPurchases: 2, testMinKillHours: 72,
      newAdsetCpaMultiple: 2, newAdsetTestDays: 7, minAdsPerAdset: 2, consolidateWeeklyPurchases: 50,
    })
  })
  it('every default sits inside its own range', () => {
    for (const k of RULE_SETTING_KEYS) {
      const s = RULE_SETTINGS_SPEC[k]
      expect(s.default, k).toBeGreaterThanOrEqual(s.min)
      expect(s.default, k).toBeLessThanOrEqual(s.max)
    }
  })
  it('SCALE refresh is 14 to 28 days', () => {
    expect(RULE_SETTINGS_SPEC.scaleRefreshDays).toMatchObject({ min: 14, max: 28 })
  })
  it('names TEST_ and SCALE_ campaigns', () => {
    expect(isTestCampaign('TEST_COLD_DWAppeal')).toBe(true)
    expect(isTestCampaign('Prospecting TEST')).toBe(false)
    expect(isScaleCampaign('scale_cold_x')).toBe(true)
  })
  it('migration 135 seeds DW Appeal with the same numbers', () => {
    const sql = fs.readFileSync(path.join(__dirname, '../../../../migrations/135_client_rule_settings.sql'), 'utf8')
    expect(sql).toContain(`"fatigueFrequencyCold": ${DW_APPEAL_OVERRIDES.fatigueFrequencyCold}`)
    expect(sql).toContain(`"fatigueFrequencyWarm": ${DW_APPEAL_OVERRIDES.fatigueFrequencyWarm}`)
    expect(sql).not.toMatch(/CONCURRENTLY/i)
  })
})

describe('settings', () => {
  it('drops unknown keys and bad values from stored overrides', () => {
    expect(parseOverrides({ cooldownHours: 48, nope: 1, watchOverPct: 'x', scaleRefreshDays: 40 })).toEqual({ cooldownHours: 48 })
    expect(parseOverrides(null)).toEqual({})
    expect(parseOverrides([1])).toEqual({})
  })
  it('merges over the defaults', () => {
    expect(mergeSettings({ cooldownHours: 48 }).cooldownHours).toBe(48)
    expect(mergeSettings({}).cooldownHours).toBe(72)
  })
  it('warm frequency is never under cold', () => {
    expect(mergeSettings({ fatigueFrequencyCold: 6 }).fatigueFrequencyWarm).toBe(6)
  })
  it('patch: set, clear with null, and log each change', () => {
    const r = applyPatch({ cooldownHours: 48 }, { overrides: { cooldownHours: null, scaleRefreshDays: 14 } })
    expect('errors' in r).toBe(false)
    if ('errors' in r) return
    expect(r.next).toEqual({ scaleRefreshDays: 14 })
    expect(r.changes).toEqual([
      { key: 'cooldownHours', from: 48, to: null },
      { key: 'scaleRefreshDays', from: null, to: 14 },
    ])
  })
  it('patch: a value equal to the default stores nothing', () => {
    const r = applyPatch({}, { overrides: { cooldownHours: 72 } })
    expect(r).toEqual({ next: {}, changes: [] })
  })
  it('patch: rejects unknown keys, out of range and fractional days, and applies nothing', () => {
    const r = applyPatch({}, { overrides: { nope: 1, scaleRefreshDays: 30, cooldownHours: 72.5, watchOverPct: 0.3 } })
    expect('errors' in r && r.errors).toEqual([
      'Unknown setting: nope',
      'scaleRefreshDays must be between 14 and 28',
      'cooldownHours must be a whole number',
    ])
    expect(applyPatch({}, {})).toEqual({ errors: ['overrides must be an object of { key: number | null }'] })
  })
})

describe('explain: the rule line on every card', () => {
  const v = judgeAd(
    entity({ level: 'ad', name: 'Hoodie', windows: { settled14: stats({ spend: 90, purchases: 2, metaPurchases: 3 }), settled7: stats({ spend: 45, purchases: 1, metaPurchases: 2 }) } }),
    ctx()
  )!
  it('names the rule and shows the numbers', () => {
    expect(ruleLine(v)).toBe(
      'CPA 50%+ over target on 7 and 14 days. 14-day spend $90.00, 14-day purchases 2, 14-day CPA $45.00, 7-day purchases 1, 7-day CPA $45.00, 14-day over target 50%, 7-day over target 50%, target CPA $30.00, target ROAS 3.00.'
    )
  })
  it('shows the other source beside it', () => {
    expect(sourceLine(v)).toBe(
      'Decided on Kado tracked (last paid click, 7 days). Meta: 14-day spend $90.00, 14-day purchases 3, 14-day CPA $30.00, 7-day purchases 2, 7-day CPA $22.50.'
    )
  })
  it('names follow the client settings', () => {
    expect(ruleName('ad_cpa_over', mergeSettings({ adOffOverPct: 0.6 }))).toBe('CPA 60%+ over target on 7 and 14 days')
    expect(ruleName('cooldown')).toBe('Budget changed in the last 72 hours')
  })
  it('0 purchases shows as n/a on CPA', () => {
    expect(formatFact({ key: 'cpa7', label: '7-day CPA', value: null, unit: 'usd' })).toBe('7-day CPA n/a (0 purchases)')
  })
  it('no em dashes in any rule name or line', () => {
    for (const id of Object.keys(RULE_NAMES) as RuleId[]) expect(ruleName(id)).not.toContain('—')
    expect(explain(v)).not.toContain('—')
  })
  it('no em dashes anywhere in the rulebook source', () => {
    const dir = path.join(__dirname, '..')
    const files = [...fs.readdirSync(dir).map((f) => path.join(dir, f)), ...fs.readdirSync(path.join(dir, 'rules')).map((f) => path.join(dir, 'rules', f))]
    for (const f of files.filter((f) => f.endsWith('.ts'))) expect(fs.readFileSync(f, 'utf8'), f).not.toContain('—')
  })
})
