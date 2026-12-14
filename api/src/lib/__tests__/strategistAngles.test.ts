import { describe, it, expect } from 'vitest'
import { validateAngle, validateEvidence } from '../creativeTesting/store'

const base = { name: 'Homecoming fit', angle_type: 'use_case' as const, core_message: 'The hat that finishes the homecoming outfit.' }

describe('angle source and evidence', () => {
  it('keeps the old shape valid', () => {
    expect(validateAngle(base)).toBeNull()
  })
  it('accepts a proposed angle with evidence', () => {
    expect(validateAngle({ ...base, status: 'proposed', source: 'customer_voice', evidence: [{ kind: 'review', text: '"Fits over my locs" (Tasha R.)', product: 'hampton-bucket-hat', date: '2026-11-02' }] })).toBeNull()
  })
  it('refuses a proposed angle with no evidence', () => {
    expect(validateAngle({ ...base, status: 'proposed' })).toMatch(/needs evidence/)
  })
  it('refuses any other status', () => {
    expect(validateAngle({ ...base, status: 'proven' as any })).toMatch(/status can only be "proposed"/)
  })
  it('refuses an unknown source', () => {
    expect(validateAngle({ ...base, source: 'guess' as any })).toMatch(/source must be one of/)
  })
  it('checks each piece of evidence', () => {
    expect(validateEvidence([{ kind: 'rumor' as any, text: 'x' }], 'e')).toMatch(/kind must be one of/)
    expect(validateEvidence([{ kind: 'kado', text: '' }], 'e')).toMatch(/text required/)
    expect(validateEvidence([{ kind: 'trend', text: 'x', url: 'ftp://a' }], 'e')).toMatch(/web link/)
    expect(validateEvidence([{ kind: 'trend', text: 'x', date: '12/14/2026' }], 'e')).toMatch(/YYYY-MM-DD/)
    expect(validateEvidence(Array(21).fill({ kind: 'kado', text: 'x' }), 'e')).toMatch(/at most 20/)
  })
})
