import { describe, it, expect, vi, beforeEach } from 'vitest'

// Batch intake with iterations (2026-12-11), on a fake database: each query is
// answered by what its SQL asks for.
const state = {
  // The rulebook target CPA getPlan reads for purchase clients (rulebook/target.ts).
  rulebookCpa: 30 as number | null,
  settings: {} as Record<string, unknown>,
  niche: 'ecommerce' as string,
  winners: [] as Record<string, unknown>[],
  scale: [] as Record<string, unknown>[],
  adStats: [] as Record<string, unknown>[],
  log: [] as Record<string, unknown>[],
  redos: [] as Record<string, unknown>[],
  inserts: [] as { sql: string; params: unknown[] }[],
}
vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length })
      if (/^\s*INSERT INTO creative_adsets/.test(sql)) {
        state.inserts.push({ sql, params })
        return rows([{ id: `adset-${state.inserts.length}` }])
      }
      if (/^\s*(INSERT|UPDATE)/.test(sql)) {
        state.inserts.push({ sql, params })
        return rows([])
      }
      if (sql.includes('SELECT * FROM creative_settings')) return rows([state.settings])
      if (sql.includes('AS spend30')) return rows([{ spend30: '0', spend3: '0', conv30: '0', first: null }])
      if (sql.includes('SELECT c.niche')) return rows([{ niche: state.niche, conversion_event: null, quality_tag: null }])
      if (sql.includes('c.scale_ad_id IS NOT NULL')) return rows(state.scale)
      if (sql.includes("c.result = 'winner' AND c.result_at")) return rows(state.winners)
      if (sql.includes('GROUP BY ad_id')) return rows(state.adStats)
      if (sql.includes('FROM creative_angles WHERE client_id')) {
        return rows([
          { id: 'ang-1', name: 'Bloat Pain', status: 'proven', retired_at: null },
          { id: 'ang-2', name: 'Gym Bag', status: 'testing', retired_at: null },
          { id: 'ang-3', name: 'Taste', status: 'untested', retired_at: null },
          { id: 'ang-4', name: 'Value', status: 'untested', retired_at: null },
          { id: 'ang-5', name: 'Routine', status: 'untested', retired_at: null },
        ])
      }
      if (sql.includes('c.offer_framing, c.products, c.iterates_concept_id')) return rows(state.log)
      if (sql.includes("WHERE s.client_id = $1 AND s.status = 'rejected'")) return rows(state.redos)
      return rows([])
    }),
  },
}))
vi.mock('../recommendations/targets', () => ({ getClientTarget: async () => ({ targetCpa: state.rulebookCpa, targetRoas: null, label: 'the rulebook target' }) }))

import { checkBatch, checkRedo, getPlan, getSettings, saveBatch, BatchAdInput, BatchInput } from '../creativeTesting/store'
import { listIterationsDue } from '../creativeTesting/iterate'

const SOURCE = 'T_26W49_COLD_A1_02_Native_UGC_Objection_Flip'
const scaleRow = (o: Record<string, unknown> = {}) => ({
  concept_id: SOURCE, audience: 'COLD', angle: 'Bloat Pain', angle_id: 'ang-1', format: 'native_ugc', hook_type: 'objection_flip',
  presentation: 'in_hand', scene: 'Gym bag on a bench', background_hex: null, on_image_headline: 'Bloat is not the price of gains',
  on_image_extra: [], primary_text: 'Creatine without the bloat.', ad_headline: 'h', ad_description: 'd', image_url: 'https://x/a.jpg',
  image_url_916: 'https://x/b.jpg', product_image_urls: [], products: [{ handle: 'gummies' }], landing_url: 'https://oko.example/p',
  result_reason: 'x', result_at: '2026-11-20', graduated_at: '2026-11-22', scale_ad_id: '999',
  spend: '450', conversions: '15', revenue: '1800', link_clicks: '400', impressions: '25000', ...o,
})

let n = 0
const uniqueAd = (o: Partial<BatchAdInput> = {}): BatchAdInput => {
  n++
  const formats = ['big_headline', 'review', 'comparison', 'stat', 'meme', 'listicle', 'founder_note', 'screenshot'] as const
  const hooks = ['question', 'bold_claim', 'stat', 'callout', 'pov', 'curiosity_gap', 'customer_quote', 'offer_urgency'] as const
  const pres = ['hero_cutout', 'flat_lay', 'macro_texture', 'bundle', 'lifestyle_scene'] as const
  return {
    format: formats[n % formats.length], hook: hooks[(n * 3) % hooks.length], awareness: 'problem_aware', concept: `Concept ${n}`,
    on_image_headline: `Unique headline ${n}`, primary_text: `Text ${n}`, ad_headline: 'Shop', ad_description: 'Now',
    presentation: pres[n % pres.length], background_hex: '#0B1D4F', scene: null, offer_framing: 'none',
    products: [{ handle: `p${n}`, title: 'P', url: 'https://oko.example/p' }], landing_url: 'https://oko.example/p', compliance: 'pass', ...o,
  }
}
const iteration = (k: number, o: Partial<BatchAdInput> = {}): BatchAdInput => ({
  ...uniqueAd(), format: 'native_ugc', hook: k % 2 ? 'question' : 'bold_claim', presentation: 'in_hand', scene: 'Gym bag on a bench', background_hex: null,
  products: [{ handle: 'gummies', title: 'Gummies', url: 'https://oko.example/p' }], on_image_headline: `New hook ${k}`, primary_text: `New text ${k}`,
  iterates_concept_id: SOURCE, ...o,
})
const slot = (s: number, angle: string, count = 3) => ({ slot: s, angle, ads: Array.from({ length: count }, () => uniqueAd()) })

beforeEach(() => {
  state.rulebookCpa = 30
  // $150/day test budget at a $30 target CPA, ecommerce, Monday launches.
  state.settings = { enabled: true, cold_test_budget: 4560, cold_target_cpa: 30, launch_weekday: 1, test_mode: 'standard', target_roas: null, iterate_min_roas: '3.5' }
  state.niche = 'ecommerce'
  state.winners = []
  state.scale = [scaleRow()]
  state.adStats = [
    { spend: '450', conversions: '15', link_clicks: '400', impressions: '25000' },
    { spend: '300', conversions: '5', link_clicks: '300', impressions: '30000' },
  ]
  state.log = [{ concept_id: SOURCE, audience: 'COLD', angle: 'Bloat Pain', format: 'native_ugc', hook_type: 'objection_flip', presentation: 'in_hand', scene: 'Gym bag on a bench', offer_framing: 'none', products: [{ handle: 'gummies' }], iterates_concept_id: null }]
  state.redos = []
  state.inserts = []
})

describe('the iterate list', () => {
  const targets = { targetCpa: { COLD: 30, RT: null }, targetRoas: null, iterateMinRoas: 3.5 }

  it('lists a proven SCALE ad with the numbers it qualified on', async () => {
    const list = await listIterationsDue('c1', targets)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ concept_id: SOURCE, qualified: 'scale_proven', instruction: 'Make 2-3 new hooks on this same image' })
    expect(list[0].reason).toMatch(/^Proven in SCALE over the last 14 days: \$450 spent \(needs \$90\), 15 purchases at \$30 CPA/)
    expect(list[0]).not.toHaveProperty('spend')
  })

  it('test winners come first, and are not listed twice', async () => {
    state.winners = [{ ...scaleRow(), result_reason: '3 purchases at $25.00 CPA' }]
    const list = await listIterationsDue('c1', targets)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ qualified: 'test_winner', reason: 'Test winner: 3 purchases at $25.00 CPA' })
  })

  it('skips SCALE ads that miss the bar, and uses max(iterate_min_roas, target ROAS)', async () => {
    expect(await listIterationsDue('c1', { ...targets, iterateMinRoas: 4.5 })).toHaveLength(0)
    expect(await listIterationsDue('c1', { ...targets, targetRoas: 4.5 })).toHaveLength(0)
    expect(await listIterationsDue('c1', { ...targets, targetCpa: { COLD: 20, RT: null } })).toHaveLength(0) // CPA $30 is over $20
    expect(await listIterationsDue('c1', { ...targets, targetCpa: { COLD: null, RT: null } })).toHaveLength(0) // no target: not checked
  })

  it('lead clients skip ROAS', async () => {
    state.niche = 'lead_gen'
    state.scale = [scaleRow({ revenue: '0' })]
    const list = await listIterationsDue('c1', targets)
    expect(list).toHaveLength(1)
    expect(list[0].reason).toMatch(/15 leads at \$30 CPA/)
    expect(list[0].reason).not.toMatch(/ROAS/)
  })

  it('the 21-day rule is in the query, and only non-rejected iterations count', async () => {
    const { db } = await import('../../db')
    await listIterationsDue('c1', targets)
    const sqls = (db.query as unknown as { mock: { calls: [string][] } }).mock.calls.map((c) => c[0])
    const scaleSql = sqls.filter((s) => s.includes('c.scale_ad_id IS NOT NULL')).pop()!
    expect(scaleSql).toMatch(/i\.created_at >= NOW\(\) - make_interval\(days => 21\)/)
    expect(scaleSql).toMatch(/COALESCE\(s\.status, 'live'\) <> 'rejected'/)
  })
})

describe('the plan with one proven SCALE ad ($150/day, $30 CPA)', () => {
  it('pays for 3 iteration ads first, then 4 angles of 3', async () => {
    const s = await getSettings('c1')
    expect(s.iterate_min_roas).toBe(3.5)
    const p = await getPlan('c1', s, 'COLD')
    expect(p.iterateDue).toBe(1)
    expect(p.plan!.summary).toBe('Iterations: 3 ads, $25.71/day. Unique tests: 4 angles x 3 ads a week, $25.71/day per ad set.')
  })
})

describe("the plan's 30-day actual CPA counts the client's own conversion", () => {
  const planSql = async () => {
    const { db } = await import('../../db')
    const calls = (db.query as unknown as { mock: { calls: [string][] } }).mock.calls.map((c) => c[0])
    return calls.filter((q) => q.includes('AS spend30')).pop()!
  }
  it('purchases for ecommerce, leads for lead gen and local service, booked calls for info products', async () => {
    const want: Record<string, string> = { ecommerce: 'platform_purchases', lead_gen: 'platform_leads', call: 'platform_leads', saas: 'platform_leads', info_product: 'platform_schedules' }
    for (const [niche, col] of Object.entries(want)) {
      state.niche = niche
      await getPlan('c1', await getSettings('c1'), 'COLD')
      const sql = await planSql()
      expect(sql).toContain(`SUM(${col})`)
      for (const other of Object.values(want).filter((c) => c !== col)) expect(sql).not.toContain(`SUM(${other})`)
    }
    state.niche = 'ecommerce'
  })
})

describe('batch intake with iterations', () => {
  const batch = (o: Partial<BatchInput> = {}): BatchInput => ({
    launch_date: '2026-12-14', audience: 'COLD',
    adsets: [slot(1, 'Bloat Pain'), slot(2, 'Gym Bag'), slot(3, 'Taste'), slot(4, 'Value')],
    iterations: [iteration(1), iteration(2), iteration(3)],
    ...o,
  })

  it('puts iterations in their own ITER ad set with I<k> names, apart from the 4 angle slots', async () => {
    const r = await checkBatch('c1', batch())
    expect(r.errors).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.adsets.map((a) => a.name)).toEqual([
      'T_26W51_COLD_A1_Bloat_Pain', 'T_26W51_COLD_A2_Gym_Bag', 'T_26W51_COLD_A3_Taste', 'T_26W51_COLD_A4_Value', 'T_26W51_COLD_ITER',
    ])
    const iter = r.adsets[4]
    expect(iter).toMatchObject({ is_iteration: true, slot: null, angle_id: null, daily_budget: 25.71 })
    expect(iter.ads.map((a) => a.concept_id)).toEqual([
      'T_26W51_COLD_I1_01_Native_UGC_Question', 'T_26W51_COLD_I1_02_Native_UGC_Bold_Claim', 'T_26W51_COLD_I1_03_Native_UGC_Question',
    ])
    // Each iteration keeps its source's angle for the log.
    expect(iter.ads.every((a) => a.angle_id === 'ang-1')).toBe(true)
    expect(r.adsets[0]).toMatchObject({ is_iteration: false, daily_budget: 25.71 })
  })

  it('saves the ITER ad set flagged as an iteration, with no angle status change', async () => {
    const b = batch()
    const r = await checkBatch('c1', b)
    await saveBatch('c1', b, r)
    const sets = state.inserts.filter((i) => /INSERT INTO creative_adsets/.test(i.sql))
    expect(sets).toHaveLength(5)
    // name, audience, slot, angle, launch date, daily budget, is_iteration
    expect(sets[4].params.slice(1)).toEqual(['T_26W51_COLD_ITER', 'COLD', null, null, '2026-12-14', 25.71, true])
    expect(sets[0].params[7]).toBe(false)
    const angleUpdates = state.inserts.filter((i) => /UPDATE creative_angles/.test(i.sql))
    expect(angleUpdates).toHaveLength(4) // the 4 angle slots only
    const concept = state.inserts.filter((i) => /INSERT INTO creative_concepts/.test(i.sql)).pop()!
    expect(concept.params[5]).toBe('ang-1')
    expect(concept.params[28]).toBe(SOURCE)
  })

  it('iterations do not use up unique angle slots, but unique capacity shrinks by their budget', async () => {
    // 16 unique ads fit without iterations; with them, 14.
    const big = [slot(1, 'Bloat Pain', 4), slot(2, 'Gym Bag', 4), slot(3, 'Taste', 4), slot(4, 'Value', 4)]
    expect((await checkBatch('c1', batch({ adsets: big }))).errors.join(' ')).toMatch(/16 unique ads is over this week's capacity of 14/)
    expect((await checkBatch('c1', batch({ adsets: big, iterations: [] }))).errors).toEqual([])
  })

  it('a batch without iterations gets a reminder, not an error', async () => {
    const r = await checkBatch('c1', batch({ iterations: undefined }))
    expect(r.ok).toBe(true)
    expect(r.warnings.join(' ')).toMatch(/1 ad\(s\) are on the iterate list but this batch has no iterations/)
  })

  it('angle slots still cap from the math alone', async () => {
    const r = await checkBatch('c1', batch({ adsets: [...batch().adsets, slot(5, 'Routine')] }))
    expect(r.errors.join(' ')).toMatch(/5 angle slots is over the maximum of 4\. \$124\/day at a \$30 target CPA reads 14 ads a week, so 4 angles of 3 ads\./)
  })

  it('an iteration in an angle slot is refused', async () => {
    const r = await checkBatch('c1', batch({ adsets: [{ slot: 1, angle: 'Bloat Pain', ads: [uniqueAd(), uniqueAd(), iteration(9)] }] }))
    expect(r.errors.join(' ')).toMatch(/Slot A1 ad 3: iterations go in the batch's iterations list/)
  })

  it('iterations need a source on the iterate list', async () => {
    const r = await checkBatch('c1', batch({ iterations: [iteration(1), iteration(2, { iterates_concept_id: 'T_26W49_COLD_A2_01_Meme_POV' })] }))
    expect(r.errors.join(' ')).toMatch(/Iteration 2: T_26W49_COLD_A2_01_Meme_POV is not on this client's iterate list/)
    const missing = await checkBatch('c1', batch({ iterations: [iteration(1), iteration(2, { iterates_concept_id: null })] }))
    expect(missing.errors.join(' ')).toMatch(/Iteration 2: iterates_concept_id required/)
  })

  it('an ad iterated in the last 21 days is off the list, so it is refused', async () => {
    state.scale = [] // what the 21-day query returns once it has a recent iteration
    const r = await checkBatch('c1', batch())
    expect(r.errors.join(' ')).toMatch(/not on this client's iterate list/)
  })

  it('iterations keep the image and change the hook', async () => {
    const r = await checkBatch('c1', batch({ iterations: [iteration(1), iteration(2, { scene: 'Kitchen counter' }), iteration(3, { on_image_headline: 'Bloat is not the price of gains' })] }))
    const e = r.errors.join(' ')
    expect(e).toMatch(/Iteration 2: an iteration keeps .*image/)
    expect(e).toMatch(/Iteration 3: the on-image headline is the same as/)
  })

  it('more iteration ads than the plan funds is an error', async () => {
    const r = await checkBatch('c1', batch({ iterations: [iteration(1), iteration(2), iteration(3), iteration(4)] }))
    expect(r.errors.join(' ')).toMatch(/4 iteration ads is over this week's 3/)
    const one = await checkBatch('c1', batch({ iterations: [iteration(1)] }))
    expect(one.errors.join(' ')).toMatch(/1 iteration ad; the iteration ad set takes 2 to 6/)
  })

  it('iterations wait when the budget cannot cover them', async () => {
    state.settings = { ...state.settings, cold_test_budget: 2200 }
    state.rulebookCpa = 40
    const r = await checkBatch('c1', batch({ adsets: [slot(1, 'Bloat Pain'), slot(2, 'Gym Bag')], iterations: [iteration(1), iteration(2)] }))
    expect(r.errors.join(' ')).toMatch(/Iterations can't run this week\. Iterations wait: 2 iteration ads plus the minimum unique test/)
  })

  it('a batch of only iterations is fine', async () => {
    const r = await checkBatch('c1', batch({ adsets: [] }))
    expect(r.errors).toEqual([])
    expect(r.adsets.map((a) => a.name)).toEqual(['T_26W51_COLD_ITER'])
  })

  it('a rejected iteration ad set is redone as iterations with new hooks', async () => {
    state.redos = [{
      id: 'rej-1', name: 'T_26W51_COLD_ITER_X1', audience: 'COLD', slot: null, is_iteration: true, angle: null, launch_date: '2026-12-14',
      reject_note: 'Hooks too salesy', redo_round: 0,
      rejected_ads: [
        { concept_id: 'T_26W51_COLD_I1_01_Native_UGC_Question_X1', on_image_headline: 'Old hook A', iterates_concept_id: SOURCE },
        { concept_id: 'T_26W51_COLD_I1_02_Native_UGC_Bold_Claim_X1', on_image_headline: 'Old hook B', iterates_concept_id: SOURCE },
      ],
      flag_to_team: false,
    }]
    const ok = await checkRedo('c1', 'rej-1', { ads: [iteration(1), iteration(2)] })
    expect(ok.errors).toEqual([])
    expect(ok.batch?.iterations).toHaveLength(2)
    expect(ok.adsets[0].name).toBe('T_26W51_COLD_ITER')
    const same = await checkRedo('c1', 'rej-1', { ads: [iteration(1, { on_image_headline: 'Old hook A' }), iteration(2)] })
    expect(same.errors.join(' ')).toMatch(/Iteration 1 reuses the rejected hook "Old hook A"/)
  })
})
