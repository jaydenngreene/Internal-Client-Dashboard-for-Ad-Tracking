import { beforeEach, describe, expect, it, vi } from 'vitest'

// Pre-launch creative score (2026-12-23): the math on made up test history,
// the Slack line, and the saving step on a fake database. No Meta, no Slack.
const q = vi.hoisted(() => vi.fn())
vi.mock('../../db', () => ({ db: { query: q } }))

import {
  buildHistory, ConceptFeatures, FinishedTest, leaderboard, reasonText, recentKill, scoreBands, scoreConcept, scoreFromRates,
  SCORING, shortReason, slackScoreLine, smoothedRate,
} from '../creativeTesting/scoring'
import { scoreAdsets, scoreAdsetsSafely } from '../creativeTesting/scoringStore'
import { approvalBlocks, ApprovalAdset } from '../creativeTesting/slackApproval'

// Figure, en, em and horizontal bar dashes, built from char codes so this file has none itself.
const DASHES = new RegExp(`[${[0x2012, 0x2013, 0x2014, 0x2015].map((c) => String.fromCharCode(c)).join('')}]`)
const TODAY = '2026-12-23'

let n = 0
function tests(count: number, wins: number, f: Partial<ConceptFeatures> = {}, finished_on: string | null = '2026-06-01'): FinishedTest[] {
  return Array.from({ length: count }, (_, i) => ({
    concept_id: `T_${++n}`,
    angle_id: null, angle: null, angle_type: null, format: 'meme', hook_type: 'pov', elements: [],
    ...f,
    result: i < wins ? 'winner' : 'killed',
    finished_on,
  }))
}
const concept = (f: Partial<ConceptFeatures> = {}): ConceptFeatures => ({ angle_id: null, angle: null, angle_type: null, format: 'meme', hook_type: 'pov', elements: [], ...f })

// 30 finished tests, 6 winners: the account average is 2 of 10.
// Pain angles won 4 of 9; everything else won 2 of 21.
function account(): FinishedTest[] {
  return [
    ...tests(9, 4, { angle_type: 'pain', angle_id: 'a-pain', angle: 'Bloat pain' }),
    ...tests(21, 2, { angle_type: 'desire', angle_id: 'a-desire', angle: 'Confidence' }),
  ]
}

describe('smoothing', () => {
  it('is (wins + prior x base) / (tests + prior), prior 5', () => {
    expect(SCORING.PRIOR_TESTS).toBe(5)
    expect(smoothedRate(4, 9, 0.2)).toBeCloseTo(5 / 14, 10)
    expect(smoothedRate(0, 6, 0.2)).toBeCloseTo(1 / 11, 10)
  })

  it('no tests = the base rate, and lots of tests = close to the raw rate', () => {
    expect(smoothedRate(0, 0, 0.3)).toBeCloseTo(0.3, 10)
    expect(smoothedRate(500, 1000, 0.2)).toBeCloseTo(0.4985, 3)
  })

  it('history: base rate and per feature counts', () => {
    const h = buildHistory(account())
    expect(h.finished).toBe(30)
    expect(h.base).toBeCloseTo(0.2, 10)
    const pain = h.features.get('angle_type:pain')!
    expect([pain.wins, pain.tests, pain.label]).toEqual([4, 9, 'Pain angles'])
    expect(pain.smoothed).toBeCloseTo((4 + 5 * 0.2) / 14, 10)
    expect(h.features.get('format:meme')!.tests).toBe(30)
  })
})

describe('turning rates into a 0 to 100 score', () => {
  it('50 = the account average', () => {
    expect(scoreFromRates(0.2, 0.2)).toBe(50)
    expect(scoreFromRates(0.55, 0.55)).toBe(50)
  })

  it('double the odds is about 74, half the odds about 26', () => {
    // odds 0.25 -> 0.5 (rate 0.2 -> 1/3), and 0.25 -> 0.125 (rate 0.2 -> 1/9)
    expect(scoreFromRates(1 / 3, 0.2)).toBe(74)
    expect(scoreFromRates(1 / 9, 0.2)).toBe(26)
  })

  it('stays inside 0 to 100 at 0% and 100%', () => {
    for (const [e, b] of [[0, 0.5], [1, 0.5], [0, 0], [1, 1], [0.5, 0]]) {
      const s = scoreFromRates(e, b)
      expect(Number.isFinite(s)).toBe(true)
      expect(s).toBeGreaterThanOrEqual(0)
      expect(s).toBeLessThanOrEqual(100)
    }
  })
})

describe('combining the features', () => {
  it('the expected rate is the average of the smoothed rates, elements together as one', () => {
    const hist = [
      ...tests(10, 5, { angle_type: 'pain', format: 'review', hook_type: 'question', elements: ['price'] }),
      ...tests(10, 1, { angle_type: 'desire', format: 'meme', hook_type: 'pov', elements: ['domain'] }),
    ]
    const h = buildHistory(hist)
    const s = (k: string) => h.features.get(k)!.smoothed
    const r = scoreConcept(concept({ angle_type: 'pain', format: 'review', hook_type: 'question', elements: ['price', 'domain'] }), hist, TODAY)
    const expected = (s('angle_type:pain') + s('format:review') + s('hook:question') + (s('element:price') + s('element:domain')) / 2) / 4
    expect(r.expected_rate).toBeCloseTo(expected, 3)
    expect(r.base_rate).toBeCloseTo(0.3, 10)
    expect(r.score).toBe(scoreFromRates(expected, 0.3))
    expect(r.score).toBeGreaterThan(50)
  })

  it('a concept on features that lost scores under 50, and one with nothing known scores 50', () => {
    const hist = account()
    expect(scoreConcept(concept({ angle_type: 'desire', angle_id: 'a-desire', angle: 'Confidence' }), hist, TODAY).score).toBeLessThan(50)
    expect(scoreConcept(concept({ format: null, hook_type: null }), hist, TODAY).score).toBe(50)
    expect(scoreConcept(concept(), [], TODAY).score).toBe(50)
  })

  it('a new feature with no tests counts as average', () => {
    const hist = account()
    const known = scoreConcept(concept({ angle_type: 'pain' }), hist, TODAY)
    const withNew = scoreConcept(concept({ angle_type: 'pain', angle_id: 'brand-new', angle: 'New one' }), hist, TODAY)
    // The new angle sits at the base rate, so it pulls the score toward 50.
    expect(withNew.score).toBeLessThan(known.score)
    expect(withNew.score).toBeGreaterThan(50)
  })
})

describe('confidence', () => {
  it('fewer than 15 finished tests is always low: "Not enough history yet"', () => {
    const hist = tests(14, 7, { angle_type: 'pain' })
    const r = scoreConcept(concept({ angle_type: 'pain' }), hist, TODAY)
    expect(r.confidence).toBe('low')
    expect(r.confidence_note).toBe('Not enough history yet')
    expect(r.reasons[0].text).toBe('Not enough history yet (14 finished tests, 15 needed)')
  })

  it('medium with 2 main features backed by 5+ tests', () => {
    const hist = [...tests(10, 2, { angle_type: 'pain', format: 'review', hook_type: 'question' }), ...tests(10, 2, { format: 'meme', hook_type: 'pov' })]
    const r = scoreConcept(concept({ angle_type: 'pain', format: 'review', hook_type: 'stat' }), hist, TODAY)
    expect(r.confidence).toBe('medium')
    expect(r.confidence_note).toBeNull()
  })

  it('low when the account has history but little of it matches', () => {
    const r = scoreConcept(concept({ angle_type: 'gifting', format: 'listicle', hook_type: 'stat' }), account(), TODAY)
    expect(r.confidence).toBe('low')
    expect(r.confidence_note).toBe('Few finished tests share its angle, format or hook')
  })

  it('high with 40+ finished tests and 3 main features backed', () => {
    const hist = [...tests(20, 6, { angle_type: 'pain', angle_id: 'a1', format: 'review', hook_type: 'question' }), ...tests(20, 4)]
    const r = scoreConcept(concept({ angle_type: 'pain', angle_id: 'a1', format: 'review', hook_type: 'question' }), hist, TODAY)
    expect(r.finished_tests).toBe(40)
    expect(r.confidence).toBe('high')
    // 39 tests: medium at most.
    expect(scoreConcept(concept({ angle_type: 'pain', angle_id: 'a1', format: 'review', hook_type: 'question' }), hist.slice(1), TODAY).confidence).toBe('medium')
  })
})

describe('reasons', () => {
  it('reads like a person wrote it', () => {
    expect(reasonText('angle_type', 'pain', 4, 9, 0.2)).toBe('Pain angles won 4 of 9 tests here (account average 2 of 10)')
    expect(reasonText('angle', 'Bloat pain', 0, 6, 0.2)).toBe('This angle: 0 winners in 6 tries')
    expect(reasonText('format', 'before_after', 0, 1, 0.2)).toBe('Before after ads: 0 winners in 1 try here')
    expect(reasonText('hook', 'bold_claim', 1, 1, 0.2)).toBe('Bold claim hooks won 1 of 1 test here (account average 2 of 10)')
    expect(reasonText('element', 'cta_button', 3, 7, 0.04)).toBe('Ads with cta button won 3 of 7 tests here (account average under 1 of 10)')
  })

  it('the top 2 or 3 lines, the features that move the score most first', () => {
    const hist = [
      ...account(),
      ...tests(6, 0, { angle_id: 'a-dead', angle: 'Dead angle', angle_type: 'desire' }, '2026-01-01'),
    ]
    const r = scoreConcept(concept({ angle_type: 'pain', angle_id: 'a-dead', angle: 'Dead angle' }), hist, TODAY)
    expect(r.reasons.length).toBeLessThanOrEqual(3)
    const texts = r.reasons.map((x) => x.text)
    expect(texts).toContain('This angle: 0 winners in 6 tries')
    expect(texts.some((t) => t.startsWith('Pain angles won 4 of 9 tests here (account average'))).toBe(true)
  })

  it('a feature needs 3 finished tests to be a reason', () => {
    const hist = [...account(), ...tests(2, 2, { hook_type: 'stat' })]
    const r = scoreConcept(concept({ hook_type: 'stat', format: null }), hist, TODAY)
    expect(r.reasons.map((x) => x.kind)).not.toContain('hook')
    expect(r.reasons[0].kind).toBe('none')
  })

  it('never has a dash', () => {
    const hist = [...account(), ...tests(4, 1, { angle_id: 'a-pain', angle: 'Bloat pain', angle_type: 'pain' }, '2026-12-01')]
    const r = scoreConcept(concept({ angle_type: 'pain', angle_id: 'a-pain', angle: 'Bloat pain', elements: ['price'] }), hist, TODAY)
    for (const x of r.reasons) expect(x.text).not.toMatch(DASHES)
    expect(scoreConcept(concept(), tests(3, 1), TODAY).reasons.map((x) => x.text).join(' ')).not.toMatch(DASHES)
  })
})

describe('recent kill flag', () => {
  const angle = { angle_id: 'a-pain', angle: 'Bloat pain', angle_type: 'pain' }

  it('flags this exact angle killed in the last 90 days, first in the reasons', () => {
    const hist = [...account(), ...tests(2, 0, angle, '2026-12-01'), ...tests(1, 0, angle, '2026-10-01')]
    const k = recentKill(concept(angle), hist, TODAY)
    expect(k).toEqual({ count: 3, last_on: '2026-12-01' })
    const r = scoreConcept(concept(angle), hist, TODAY)
    expect(r.recent_kill).toEqual(k)
    expect(r.reasons[0]).toEqual({ kind: 'recent_kill', text: 'This angle was killed 3 times in the last 90 days (last on Tue, Dec 1)' })
  })

  it('"once" for one kill', () => {
    const r = scoreConcept(concept(angle), [...account(), ...tests(1, 0, angle, '2026-11-20')], TODAY)
    expect(r.reasons[0].text).toBe('This angle was killed once in the last 90 days (last on Fri, Nov 20)')
  })

  it('not for kills older than 90 days, winners, other angles, or no angle', () => {
    expect(recentKill(concept(angle), tests(1, 0, angle, '2026-09-23'), TODAY)).toBeNull() // 91 days back
    expect(recentKill(concept(angle), tests(1, 0, angle, '2026-09-24'), TODAY)).not.toBeNull() // 90 days back
    expect(recentKill(concept(angle), tests(1, 1, angle, '2026-12-01'), TODAY)).toBeNull()
    expect(recentKill(concept(angle), tests(1, 0, { angle_id: 'other' }, '2026-12-01'), TODAY)).toBeNull()
    expect(recentKill(concept(), tests(1, 0, angle, '2026-12-01'), TODAY)).toBeNull()
    expect(recentKill(concept(angle), tests(1, 0, angle, null), TODAY)).toBeNull()
  })
})

describe('"How good is the score?" check', () => {
  it('winner rate by score band, only finished ads with a score', () => {
    const bands = scoreBands([
      { score: 10, result: 'killed' }, { score: 39, result: 'winner' }, { score: 20, result: 'killed' }, { score: 30, result: 'killed' },
      { score: 40, result: 'winner' }, { score: 59, result: 'killed' },
      { score: 60, result: 'winner' }, { score: 100, result: 'winner' }, { score: 75, result: 'killed' },
      { score: 80, result: 'watch' }, { score: 80, result: 'unread' }, { score: 80, result: null }, { score: null, result: 'winner' },
    ])
    expect(bands.map((b) => [b.label, b.tests, b.winners, b.rate])).toEqual([
      ['0 to 39', 4, 1, 0.25],
      ['40 to 59', 2, 1, 0.5],
      ['60 to 100', 3, 2, 0.667],
    ])
  })

  it('an empty band has no rate', () => {
    expect(scoreBands([]).every((b) => b.tests === 0 && b.rate === null)).toBe(true)
  })
})

describe('feature leaderboard', () => {
  it('grouped by kind, best smoothed rate first, angles by name', () => {
    const b = leaderboard(account())
    expect(b.base_rate).toBe(0.2)
    expect(b.finished_tests).toBe(30)
    const angles = b.features.filter((f) => f.kind === 'angle')
    expect(angles.map((f) => f.label)).toEqual(['Bloat pain', 'Confidence'])
    expect(angles[0]).toMatchObject({ wins: 4, tests: 9, rate: 0.444, smoothed: 0.357 })
    expect(b.features.map((f) => f.kind)).toEqual(['angle', 'angle', 'angle_type', 'angle_type', 'format', 'hook'])
  })
})

describe('Slack line', () => {
  it('"Score 68 (medium): Pain angles won 4 of 9 here"', () => {
    expect(shortReason('Pain angles won 4 of 9 tests here (account average 2 of 10)')).toBe('Pain angles won 4 of 9 here')
    expect(slackScoreLine({ score: 68, confidence: 'medium', reasons: [{ kind: 'angle_type', text: 'Pain angles won 4 of 9 tests here (account average 2 of 10)' }] }))
      .toBe('Score 68 (medium): Pain angles won 4 of 9 here')
  })

  it('says the angle was killed recently, and skips the history line for a real reason', () => {
    expect(slackScoreLine({
      score: 41, confidence: 'low', reasons: [
        { kind: 'history', text: 'Not enough history yet (8 finished tests, 15 needed)' },
        { kind: 'recent_kill', text: 'This angle was killed once in the last 90 days (last on Tue, Dec 1)' },
      ],
    })).toBe('Score 41 (low): This angle was killed once in the last 90 days')
    expect(slackScoreLine({
      score: 30, confidence: 'medium', reasons: [
        { kind: 'angle', text: 'This angle: 0 winners in 6 tries' },
        { kind: 'recent_kill', text: 'This angle was killed once in the last 90 days (last on Tue, Dec 1)' },
      ],
    })).toBe('Score 30 (medium): This angle: 0 winners in 6 tries (angle killed recently)')
    expect(slackScoreLine({ score: 50, confidence: 'low', reasons: [{ kind: 'history', text: 'Not enough history yet (3 finished tests, 15 needed)' }] }))
      .toBe('Score 50 (low): Not enough history yet')
  })

  it('nothing for an ad with no score', () => {
    expect(slackScoreLine(null)).toBeNull()
    expect(slackScoreLine({ score: null, confidence: null, reasons: null })).toBeNull()
  })

  it('shows on each ad in the approval post with no dashes, buttons unchanged', () => {
    const ad = (i: number, extra: Record<string, unknown> = {}) => ({
      concept_id: `T_AD_${i}`, format: 'meme', hook_type: 'pov', on_image_headline: 'H', primary_text: 'p', ad_headline: 'h', ad_description: 'd',
      landing_url: 'https://shop.example.com/products/x', products: [{ handle: 'x' }], compliance: 'pass', compliance_note: null,
      image_url: 'https://cdn.example.com/a.png', image_url_916: 'https://cdn.example.com/b.png', ...extra,
    })
    const a: ApprovalAdset = {
      id: '11111111-2222-3333-4444-555555555555', client_id: 'c1', client_name: 'Shop', name: 'T_SET', angle: 'Bloat pain', audience: 'COLD',
      launch_date: '2026-12-28', daily_budget: 60, redo_round: 0, status: 'pending_approval',
      ads: [
        ad(1, { score: 68, score_confidence: 'medium', score_reasons: [{ kind: 'angle_type', text: 'Pain angles won 4 of 9 tests here (account average 2 of 10)' }] }),
        ad(2),
      ],
    }
    const blocks = approvalBlocks(a) as { type: string; text?: { text: string }; elements?: { action_id?: string }[] }[]
    const sections = blocks.filter((b) => b.type === 'section' && b.text?.text.includes('*Ad '))
    expect(sections[0].text!.text).toContain('_Score 68 (medium): Pain angles won 4 of 9 here_')
    expect(sections[1].text!.text).not.toContain('Score')
    const scoreLines = sections.map((s) => s.text!.text.split('\n')[1]).filter((l) => l.includes('Score'))
    for (const l of scoreLines) expect(l).not.toMatch(DASHES)
    const buttons = blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements ?? []).map((e) => e.action_id)
    expect(buttons).toEqual([
      'cta:pick_budget:11111111-2222-3333-4444-555555555555', 'cta:pick_day:11111111-2222-3333-4444-555555555555',
      'cta:pick_land:11111111-2222-3333-4444-555555555555', 'cta:approve:11111111-2222-3333-4444-555555555555', 'cta:reject:11111111-2222-3333-4444-555555555555',
    ])
  })
})

describe('saving the score (fake database)', () => {
  beforeEach(() => {
    q.mockReset()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  it('scores each new ad from the finished tests and saves score, confidence and reasons', async () => {
    const finished = account().map((t) => ({ ...t }))
    q.mockImplementation(async (sql: string) => {
      if (sql.includes("c.result IN ('winner', 'killed')")) return { rows: finished }
      if (sql.includes('c.adset_id = ANY')) return { rows: [{ id: 'u1', concept_id: 'NEW_1', angle_id: 'a-pain', angle: 'Bloat pain', angle_type: 'pain', format: 'meme', hook_type: 'pov', elements: [] }] }
      if (sql.startsWith('UPDATE')) return { rows: [], rowCount: 1 }
      throw new Error(`unexpected query ${sql}`)
    })
    expect(await scoreAdsets('c1', ['s1'])).toBe(1)
    const update = q.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE'))!
    expect(String(update[0])).not.toContain('score IS NULL')
    const [id, score, confidence, reasons, client] = update[1] as [string, number, string, string, string]
    expect([id, client]).toEqual(['u1', 'c1'])
    expect(score).toBeGreaterThan(50)
    expect(confidence).toBe('medium')
    expect(JSON.parse(reasons)[0].text).toContain('won 4 of 9 tests here')
  })

  it('onlyUnscored never overwrites a saved score', async () => {
    q.mockImplementation(async (sql: string) => {
      if (sql.includes("c.result IN ('winner', 'killed')")) return { rows: [] }
      if (sql.includes('c.adset_id = ANY')) return { rows: [{ id: 'u1', concept_id: 'NEW_1', angle_id: null, angle: null, angle_type: null, format: 'meme', hook_type: 'pov', elements: null }] }
      return { rows: [], rowCount: 0 }
    })
    expect(await scoreAdsets('c1', ['s1'], { onlyUnscored: true })).toBe(0)
    const select = q.mock.calls.find(([sql]) => String(sql).includes('c.adset_id = ANY'))!
    expect(String(select[0])).toContain('c.score IS NULL')
    const update = q.mock.calls.find(([sql]) => String(sql).startsWith('UPDATE'))!
    expect(String(update[0])).toContain('AND score IS NULL')
  })

  it('no ad sets = no queries, and a failure never reaches the batch', async () => {
    expect(await scoreAdsets('c1', [])).toBe(0)
    expect(q).not.toHaveBeenCalled()
    q.mockRejectedValue(new Error('db down'))
    await expect(scoreAdsetsSafely('c1', ['s1'])).resolves.toBeUndefined()
  })
})
