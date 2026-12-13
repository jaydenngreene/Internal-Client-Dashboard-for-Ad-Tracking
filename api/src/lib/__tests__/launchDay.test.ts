import { describe, it, expect } from 'vitest'
import { launchDays, typedLaunchDay } from '../creativeTesting/slackApproval'
import { missedLaunch } from '../creativeTesting/toggle'

describe('launch day on an approval', () => {
  const days = launchDays({ launch_date: '2026-12-13', variation_request_id: 'r' }, '2026-12-13')
  it('new versions can start any of the next 7 days, batches stay in their week', () => {
    expect(days[0]).toBe('2026-12-13')
    expect(days).toContain('2026-12-15')
    expect(days).toHaveLength(7)
    expect(launchDays({ launch_date: '2026-12-13', variation_request_id: 'r' }, '2026-12-16')[0]).toBe('2026-12-16')
    expect(launchDays({ launch_date: '2026-12-17', variation_request_id: null }, '2026-12-13')).toEqual(['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'])
  })
  it('reads a typed start day', () => {
    for (const n of ['Tuesday', 'start on tuesday', 'i want it to start on Tues', '12/15', 'Dec 15th', 'Tuesday, December 15', '2026-12-15', 'launch Tuesday 12/15 at 12am ET']) {
      expect(typedLaunchDay(n, days, '2026-12-13'), n).toBe('2026-12-15')
    }
    expect(typedLaunchDay('tomorrow', days, '2026-12-13')).toBe('2026-12-13')
    expect(typedLaunchDay('wednesday', days, '2026-12-13')).toBe('2026-12-16')
    expect(typedLaunchDay('saturday', days, '2026-12-13')).toBe('2026-12-19')
    expect(typedLaunchDay('thursday', days, '2026-12-13')).toBe('2026-12-17')
  })
  it('anything else is not a start day', () => {
    for (const n of ['not tuesday', 'tuesday or wednesday', 'change the headline', 'Tuesday but make it $20', 'Dec 30', 'Tuesday Dec 16', 'go', '']) {
      expect(typedLaunchDay(n, days, '2026-12-13'), n).toBeNull()
    }
  })
  it('turned on after batch night: that launch is skipped, not alerted', () => {
    expect(missedLaunch('2026-12-12', 1)).toBe('2026-12-14')
    expect(missedLaunch('2026-12-14', 1)).toBe('2026-12-14')
    expect(missedLaunch('2026-12-17', 1)).toBeNull()
    expect(missedLaunch('2026-12-15', 1)).toBeNull()
  })
})
