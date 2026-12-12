import { describe, expect, it } from 'vitest'
import { readProducts } from '../creativeTesting/store'

const page = 'https://shop.com/products/ali-hoodie'
describe('products on an ad', () => {
  it('a plain name becomes the product the ad lands on', () => {
    expect(readProducts(['Ali Hoodie'], page)).toEqual({ products: [{ handle: 'ali-hoodie', title: 'Ali Hoodie', url: page }], bad: [] })
  })
  it('links and full entries are read as they are', () => {
    const full = { handle: 'cap', title: 'Cap', url: 'https://shop.com/products/cap' }
    expect(readProducts([full, page], 'https://shop.com/').products).toEqual([full, { handle: 'ali-hoodie', title: 'ali-hoodie', url: page }])
  })
  it('names alone can’t be matched when there are several, so they are refused', () => {
    expect(readProducts(['Cap', 'Tee'], page).bad).toEqual(['Cap', 'Tee'])
  })
})
