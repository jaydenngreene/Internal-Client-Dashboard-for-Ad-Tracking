import { describe, it, expect, beforeAll } from 'vitest'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// The rule lives in the dashboard (dashboard/src/lib/break-even.ts), which has no
// test runner; loaded at run time so the API's tsc rootDir stays api/src.
type Status = { status: 'good' | 'bad' | null; note: string }
let breakEvenStatus: (roas: number | null, be: number | null, known: boolean) => Status
beforeAll(async () => {
  const file = resolve(__dirname, '..', '..', '..', '..', 'dashboard', 'src', 'lib', 'break-even.ts')
  breakEvenStatus = (await import(/* @vite-ignore */ pathToFileURL(file).href)).breakEvenStatus
})

describe('Overview break-even color', () => {
  it('green at or above break-even, red below, with the words', () => {
    expect(breakEvenStatus(2.17, 1.38, true)).toEqual({ status: 'good', note: 'Above break-even (1.38x)' })
    expect(breakEvenStatus(1.38, 1.38, true)).toEqual({ status: 'good', note: 'Above break-even (1.38x)' })
    expect(breakEvenStatus(1.2, 1.61, true)).toEqual({ status: 'bad', note: 'Below break-even (1.61x)' })
  })
  it('no color when break-even is unknown or there is no ROAS', () => {
    expect(breakEvenStatus(2, null, false)).toEqual({ status: null, note: 'Break-even unknown: set product costs in Settings' })
    expect(breakEvenStatus(2, 1.5, false).status).toBeNull()
    expect(breakEvenStatus(null, 1.5, true)).toEqual({ status: null, note: 'Break-even 1.50x' })
  })
})
