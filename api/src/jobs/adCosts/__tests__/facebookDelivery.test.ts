import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fetchFacebookAdCosts, fetchFacebookDeliveryStatus, isLearningLimited, targetsWarmAudience, videoViewCount } from '../facebook'

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, statusText: ok ? 'OK' : 'Error', json: async () => body } as Response
}

describe('diagnostic fields from Meta', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('reads 3-second plays from the video_view action, null when absent', async () => {
    expect(videoViewCount([{ action_type: 'video_view', value: '420' }])).toBe(420)
    expect(videoViewCount([{ action_type: 'link_click', value: '5' }])).toBeNull()
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ data: [{ ad_id: 'ad1', date_start: '2026-12-10', impressions: '1000', actions: [{ action_type: 'video_view', value: '300' }] }] })
      )
      .mockResolvedValueOnce(jsonResponse({ creative: null }))
    const rows = await fetchFacebookAdCosts('token', '1', '2026-12-10', '2026-12-10')
    expect(rows[0].video_3s_views).toBe(300)
  })

  it('custom audiences count as warm, lookalikes do not', () => {
    expect(targetsWarmAudience({ custom_audiences: [{ id: '1', name: 'Website visitors 30d' }] })).toBe(true)
    expect(targetsWarmAudience({ custom_audiences: [{ id: '2', name: 'Lookalike (US, 1%) - Purchasers' }] })).toBe(false)
    expect(targetsWarmAudience({ custom_audiences: [{ id: '3', name: 'LAL 3% buyers' }] })).toBe(false)
    expect(targetsWarmAudience(undefined)).toBe(false)
    // Advantage+ audience on: the audiences are only suggestions.
    expect(targetsWarmAudience({ custom_audiences: [{ id: '1', name: 'Website visitors 30d' }], targeting_automation: { advantage_audience: 1 } })).toBe(false)
    expect(targetsWarmAudience({ custom_audiences: [{ id: '1', name: 'Website visitors 30d' }], targeting_relaxation_types: { custom_audience: 1 } })).toBe(false)
    expect(targetsWarmAudience({ custom_audiences: [{ id: '1', name: 'Website visitors 30d' }], targeting_relaxation_types: { custom_audience: 0 } })).toBe(true)
  })

  it('Learning Limited is FAIL', () => {
    expect(isLearningLimited('FAIL')).toBe(true)
    expect(isLearningLimited('LEARNING_LIMITED')).toBe(true)
    expect(isLearningLimited('LEARNING')).toBe(false)
    expect(isLearningLimited(null)).toBe(false)
  })

  it('merges active ad sets with 7-day ad set and campaign insights', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            {
              id: 's1',
              name: 'RT_ATC',
              campaign_id: 'c1',
              campaign: { name: 'WARM_OFFER_BF' },
              effective_status: 'ACTIVE',
              learning_stage_info: { status: 'FAIL' },
              targeting: { custom_audiences: [{ id: 'a', name: 'ATC 14d' }] },
            },
          ],
        })
      )
      .mockResolvedValueOnce(jsonResponse({ data: [{ campaign_id: 'c1', adset_id: 's1', reach: '1000', frequency: '5.6', impressions: '5600' }] }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ campaign_id: 'c1', campaign_name: 'WARM_OFFER_BF', reach: '1200', frequency: '5.1', impressions: '6100' }] }))
    const rows = await fetchFacebookDeliveryStatus('token', '123')
    expect(fetchMock.mock.calls[0][0]).toContain('/act_123/adsets')
    expect(fetchMock.mock.calls[1][0]).toContain('level=adset&date_preset=last_7d')
    expect(rows).toEqual([
      {
        level: 'adset',
        entityId: 's1',
        name: 'RT_ATC',
        campaignId: 'c1',
        campaignName: 'WARM_OFFER_BF',
        effectiveStatus: 'ACTIVE',
        learningStatus: 'FAIL',
        usesCustomAudience: true,
        reach7d: 1000,
        frequency7d: 5.6,
        impressions7d: 5600,
        lastSigEditAt: null,
        createdTime: null,
        dailyBudget: null,
        budgetLevel: null,
        attributionSpec: null,
      },
      {
        level: 'campaign',
        entityId: 'c1',
        name: 'WARM_OFFER_BF',
        campaignId: 'c1',
        campaignName: 'WARM_OFFER_BF',
        effectiveStatus: null,
        learningStatus: null,
        usesCustomAudience: null,
        reach7d: 1200,
        frequency7d: 5.1,
        impressions7d: 6100,
      },
    ])
  })

  it('reads learning inputs and campaign budgets, and keeps paused ad sets that spent', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            { id: 's1', campaign_id: 'c1', effective_status: 'ACTIVE', learning_stage_info: { status: 'LEARNING', last_sig_edit_ts: 1765700000 }, created_time: '2026-12-01T10:00:00-0500', daily_budget: '5000', attribution_spec: [{ event_type: 'CLICK_THROUGH', window_days: 7 }] },
            { id: 's2', campaign_id: 'c2', effective_status: 'PAUSED' },
            { id: 's3', campaign_id: 'c2', effective_status: 'PAUSED' },
          ],
        })
      )
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ data: [] }))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'c2', name: 'CBO', effective_status: 'ACTIVE', daily_budget: '20000' }] }))
    const rows = await fetchFacebookDeliveryStatus('token', '123', new Set(['s2']))
    expect(fetchMock.mock.calls[0][0]).toContain('PAUSED')
    expect(rows.map((r) => r.entityId)).toEqual(['s1', 's2', 'c2'])
    expect(rows[0]).toMatchObject({ dailyBudget: 50, budgetLevel: 'adset', lastSigEditAt: new Date(1765700000 * 1000).toISOString() })
    expect(rows[1]).toMatchObject({ budgetLevel: 'campaign' })
    expect(rows[2]).toMatchObject({ level: 'campaign', dailyBudget: 200, budgetLevel: 'campaign', effectiveStatus: 'ACTIVE' })
  })

  it('asks Meta for 7-day click + 1-day view and stores it on each row', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ ad_id: 'ad1', date_start: '2026-12-10', actions: [{ action_type: 'omni_purchase', value: '9', '7d_click': '3', '1d_view': '1' }], action_values: [{ action_type: 'omni_purchase', value: '900', '7d_click': '300', '1d_view': '100' }] }],
        })
      )
      .mockResolvedValueOnce(jsonResponse({ creative: null }))
    const rows = await fetchFacebookAdCosts('token', '1', '2026-12-10', '2026-12-10')
    expect(decodeURIComponent(fetchMock.mock.calls[0][0])).toContain('action_attribution_windows=["7d_click","1d_view"]')
    expect(rows[0]).toMatchObject({ platform_purchases: 4, platform_purchase_value: 400, platform_attribution: '7d_click,1d_view' })
  })
})
