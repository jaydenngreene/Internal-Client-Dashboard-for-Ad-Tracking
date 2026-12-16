import { describe, it, expect, vi } from 'vitest'

vi.mock('../../db', () => ({ db: { query: vi.fn(), connect: vi.fn() } }))

import { checkJudgeme, fetchAllReviews, normalizeShopDomain, reviewerDisplay, toReviewRow, type JudgemeReview } from '../reviews/judgeme'
import { parseFilters, reviewWhere } from '../reviews/store'

const review = (over: Partial<JudgemeReview> = {}): JudgemeReview => ({
  id: 101,
  title: 'Love it',
  body: '<p>Fits great&nbsp;and the stitching is solid.</p>',
  rating: 5,
  product_external_id: 9999,
  product_title: 'Howard Bucket Hat',
  product_handle: 'howard-bucket-hat',
  reviewer: { name: 'Samantha Thompson' },
  curated: 'ok',
  hidden: false,
  verified: 'buyer',
  verified_buyer: true,
  created_at: '2026-12-01T15:00:00+00:00',
  ...over,
})

const page = (reviews: JudgemeReview[], status = 200) =>
  ({ ok: status < 400, status, json: async () => ({ current_page: 1, per_page: 100, reviews }) }) as unknown as Response

describe('Judge.me shop domain', () => {
  it('accepts the myshopify domain however it is pasted', () => {
    expect(normalizeShopDomain('https://NothingButBuckets.myshopify.com/')).toBe('nothingbutbuckets.myshopify.com')
    expect(normalizeShopDomain(' store-1.myshopify.com ')).toBe('store-1.myshopify.com')
  })
  it('refuses a custom domain or blank', () => {
    expect(normalizeShopDomain('nothingbutbuckets.com')).toBeNull()
    expect(normalizeShopDomain('')).toBeNull()
    expect(normalizeShopDomain(undefined)).toBeNull()
  })
})

describe('reviewer name: first name and last initial only', () => {
  it('shortens full names', () => {
    expect(reviewerDisplay('Samantha Thompson')).toBe('Samantha T.')
    expect(reviewerDisplay('jo ann de la cruz')).toBe('Jo C.')
    expect(reviewerDisplay('Marcus')).toBe('Marcus')
  })
  it('never keeps an email or a blank', () => {
    expect(reviewerDisplay('sam@example.com')).toBeNull()
    expect(reviewerDisplay('  ')).toBeNull()
    expect(reviewerDisplay(null)).toBeNull()
  })
})

describe('review rows', () => {
  it('maps a published, verified review and strips HTML', () => {
    expect(toReviewRow(review())).toMatchObject({
      external_id: '101',
      rating: 5,
      body: 'Fits great and the stitching is solid.',
      reviewer: 'Samantha T.',
      product_external_id: '9999',
      verified_buyer: true,
      published: true,
    })
  })
  it('only curated ok and not archived counts as published', () => {
    expect(toReviewRow(review({ curated: 'spam' }))!.published).toBe(false)
    expect(toReviewRow(review({ curated: 'not-yet' }))!.published).toBe(false)
    expect(toReviewRow(review({ hidden: true }))!.published).toBe(false)
  })
  it('falls back to the verified status when verified_buyer is missing', () => {
    expect(toReviewRow(review({ verified_buyer: undefined, verified: 'confirmed-buyer' }))!.verified_buyer).toBe(true)
    expect(toReviewRow(review({ verified_buyer: undefined, verified: 'nothing' }))!.verified_buyer).toBe(false)
  })
  it('keeps no email, phone or IP', () => {
    const row = toReviewRow(review({ reviewer: { name: 'Sam T', email: 'sam@x.com', phone: '555' } as any, ip_address: '1.2.3.4' } as any))!
    expect(JSON.stringify(row)).not.toMatch(/sam@x\.com|555|1\.2\.3\.4/)
  })
  it('skips broken rows', () => {
    expect(toReviewRow(review({ rating: 0 }))).toBeNull()
    expect(toReviewRow(review({ created_at: '' }))).toBeNull()
  })
})

describe('Judge.me calls', () => {
  it('sends the token as a header, never in the URL', async () => {
    const f = vi.fn(async () => page([]))
    await checkJudgeme({ shop_domain: 'store.myshopify.com', api_token: 'secret-token' }, f as any)
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain('shop_domain=store.myshopify.com')
    expect(url).not.toContain('secret-token')
    expect((init.headers as Record<string, string>)['X-Api-Token']).toBe('secret-token')
  })
  it('says plainly when Judge.me refuses the token', async () => {
    const f = vi.fn(async () => page([], 401))
    await expect(checkJudgeme({ shop_domain: 'store.myshopify.com', api_token: 'bad' }, f as any)).rejects.toThrow(/refused the API token/)
  })
  it('refuses a custom domain before calling Judge.me', async () => {
    const f = vi.fn()
    await expect(checkJudgeme({ shop_domain: 'shop.com', api_token: 't' }, f as any)).rejects.toThrow(/myshopify/)
    expect(f).not.toHaveBeenCalled()
  })
  it('pages until a short page', async () => {
    const full = Array.from({ length: 100 }, (_, i) => review({ id: i + 1 }))
    const f = vi.fn().mockResolvedValueOnce(page(full)).mockResolvedValueOnce(page([review({ id: 500 })]))
    const r = await fetchAllReviews({ shop_domain: 'store.myshopify.com', api_token: 't' }, f as any)
    expect(f).toHaveBeenCalledTimes(2)
    expect(r).toMatchObject({ complete: true })
    expect(r.rows).toHaveLength(101)
  })
})

describe('reviews endpoint filters', () => {
  it('defaults and validation', () => {
    expect(parseFilters({})).toEqual({ filters: expect.objectContaining({ limit: 50, verifiedOnly: false }) })
    expect(parseFilters({ min_rating: '6' })).toEqual({ error: expect.stringMatching(/min_rating/) })
    expect(parseFilters({ since: '12/01/2026' })).toEqual({ error: expect.stringMatching(/since/) })
    expect(parseFilters({ limit: '500' })).toEqual({ error: expect.stringMatching(/limit/) })
  })
  it('builds a parameterized WHERE with published only', () => {
    const { sql, args } = reviewWhere('c1', { minRating: 4, product: 'howard', q: "it's great", since: '2026-11-01', verifiedOnly: true })
    expect(sql).toContain('published')
    expect(sql).toContain('verified_buyer')
    expect(sql).not.toContain("it's great")
    expect(args).toEqual(['c1', 4, 'howard', "it's great", '2026-11-01'])
  })
})
