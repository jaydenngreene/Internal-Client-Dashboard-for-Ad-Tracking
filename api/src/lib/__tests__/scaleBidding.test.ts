import { describe, expect, it } from 'vitest'
import { chooseScaleBid, costCapReadiness, resolveCap } from '../creativeTesting/scaleBidding'
import { scaleCampaignParams, winnerAdsetParams } from '../creativeTesting/results'

describe('SCALE cost cap', () => {
  it('readiness follows Meta purchases a week', () => {
    expect(costCapReadiness(39)).toBe('ready')
    expect(costCapReadiness(35)).toBe('ready')
    expect(costCapReadiness(27)).toBe('borderline')
    expect(costCapReadiness(20)).toBe('borderline')
    expect(costCapReadiness(2)).toBe('not_ready')
  })

  it('an empty cap is target CPA + 15%; a manual cap wins', () => {
    expect(resolveCap(null, 20)).toBe(23)
    expect(resolveCap(30, 20)).toBe(30)
    expect(resolveCap(null, null)).toBeNull()
  })

  it('cost cap with no cap to use falls back to lowest cost', () => {
    expect(chooseScaleBid('cost_cap', null, 20)).toEqual({ strategy: 'cost_cap', cap: 23, auto: true })
    expect(chooseScaleBid('cost_cap', 25, 20)).toEqual({ strategy: 'cost_cap', cap: 25, auto: false })
    expect(chooseScaleBid('cost_cap', null, null)).toEqual({ strategy: 'lowest_cost' })
    expect(chooseScaleBid('lowest_cost', 25, 20)).toEqual({ strategy: 'lowest_cost' })
  })

  it('the SCALE campaign gets COST_CAP and each WIN_ ad set the cap in cents', () => {
    expect(scaleCampaignParams('SCALE_COLD_NBB', 50, 'PURCHASE', { strategy: 'cost_cap', cap: 23, auto: true }).bid_strategy).toBe('COST_CAP')
    expect(scaleCampaignParams('SCALE_COLD_NBB', 50).bid_strategy).toBe('LOWEST_COST_WITHOUT_CAP')
    const ctx = { pixelId: 'p', metaEvent: 'PURCHASE', countries: ['US'], minAge: 18 } as never
    expect(winnerAdsetParams(ctx, 'WIN_COLD_2612_W4', 'c1', 23.5).bid_amount).toBe(2350)
    expect(winnerAdsetParams(ctx, 'WIN_COLD_2612_W4', 'c1')).not.toHaveProperty('bid_amount')
  })
})
