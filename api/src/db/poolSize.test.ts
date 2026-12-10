import { describe, it, expect } from 'vitest'
import { resolvePoolMax, DEFAULT_POOL_MAX, timeZoneSql } from './index'

describe('resolvePoolMax', () => {
  it('defaults below the pooler session limit of 15 (with room for a deploy overlap)', () => {
    expect(resolvePoolMax(undefined)).toBe(DEFAULT_POOL_MAX)
    expect(DEFAULT_POOL_MAX * 2).toBeLessThanOrEqual(15)
  })
  it('uses DB_POOL_MAX when it is a positive integer', () => {
    expect(resolvePoolMax('5')).toBe(5)
  })
  it('ignores invalid values', () => {
    expect(resolvePoolMax('abc')).toBe(DEFAULT_POOL_MAX)
    expect(resolvePoolMax('0')).toBe(DEFAULT_POOL_MAX)
    expect(resolvePoolMax('-3')).toBe(DEFAULT_POOL_MAX)
  })
})

describe('timeZoneSql', () => {
  it('builds SET TIME ZONE and refuses anything that is not a zone name', () => {
    expect(timeZoneSql('America/New_York')).toBe("SET TIME ZONE 'America/New_York'")
    expect(() => timeZoneSql("UTC'; DROP TABLE x; --")).toThrow()
  })
})
