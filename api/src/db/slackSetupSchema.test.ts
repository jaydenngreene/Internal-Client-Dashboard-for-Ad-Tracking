import { describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'

// run.ts selects and upserts slack_setup_checklists.item_keys. If no migration
// creates the column, the setup_checklist_client job fails in production with
// `column "item_keys" does not exist`.
describe('slack_setup_checklists schema', () => {
  it('has a migration that creates every column run.ts uses', () => {
    const dir = path.join(__dirname, '../../migrations')
    const sql = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
      .join('\n')
    const run = fs.readFileSync(path.join(__dirname, '../lib/setupSlack/run.ts'), 'utf8')
    expect(run).toContain('item_keys')
    expect(sql).toMatch(/ALTER TABLE slack_setup_checklists\s+ADD COLUMN IF NOT EXISTS item_keys\b/i)
  })
})
