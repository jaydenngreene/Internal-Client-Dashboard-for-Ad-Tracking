import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ICA_QUESTIONS, ICA_SECTIONS } from '../questions'
import { _test, answersModal, mosaicType } from '../pipeline'
import { clean } from '../pdf'

const dir = path.resolve(__dirname, '..')

describe('ICA system', () => {
  it('has the 33 questionnaire questions in 7 sections with unique ids', () => {
    expect(ICA_SECTIONS).toHaveLength(7)
    expect(ICA_QUESTIONS).toHaveLength(33)
    expect(new Set(ICA_QUESTIONS.map((q) => q.id)).size).toBe(33)
  })

  it('ships the instructions and the full Mosaic handbook extract', () => {
    expect(fs.readFileSync(path.join(dir, 'instructions.md'), 'utf8')).toContain('HAWKINS FRAMEWORK')
    expect(fs.readdirSync(path.join(dir, 'mosaic', 'types')).filter((f) => f.endsWith('.md'))).toHaveLength(71)
    expect(fs.readFileSync(path.join(dir, 'mosaic', 'index.md'), 'utf8').length).toBeLessThan(30000)
    expect(mosaicType('d17')).toContain('D17')
    expect(mosaicType('Z99')).toBeNull()
  })

  it('reads JSON out of a model reply', () => {
    expect(_test.firstJson('Here:\n```json\n{"a":1}\n```')).toEqual({ a: 1 })
    expect(_test.firstJson('{"approved":true}')).toEqual({ approved: true })
    expect(_test.firstJson('no json')).toBeNull()
  })

  it('builds one optional Slack box per clarification question', () => {
    const v = answersModal({ id: 'r1', client_name: 'X', intake: { understood: [], questions: ['One?', 'Two?'] } }, undefined) as { blocks: { block_id: string; optional: boolean }[]; callback_id: string }
    expect(v.callback_id).toBe('ica_answers:r1')
    expect(v.blocks.map((b) => b.block_id)).toEqual(['q0', 'q1'])
    expect(v.blocks.every((b) => b.optional)).toBe(true)
  })

  it('keeps PDF text inside the standard fonts', () => {
    expect(clean('🧠 Step → next ≤ 65 ━━ done')).toBe(' Step -> next <= 65 done')
  })
})
