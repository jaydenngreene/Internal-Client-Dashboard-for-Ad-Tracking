import { beforeEach, describe, expect, it, vi } from 'vitest'

// #gcg-employee-onboarding re-post (2026-12-11): Kado deletes the SOP
// messages and files it posted before, and only those, then posts the new set.

const saved: { id: string; channel_id: string; kind: string; ref: string }[] = []
let seq = 0
vi.mock('../../db', () => ({
  db: {
    query: vi.fn(async (sql: string, p: unknown[] = []) => {
      if (sql.includes('INSERT INTO onboarding_channel_posts')) {
        saved.push({ id: String(++seq), channel_id: p[0] as string, kind: p[1] as string, ref: p[2] as string })
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('SELECT id, kind, ref FROM onboarding_channel_posts')) return { rows: saved.filter((r) => r.channel_id === p[0]), rowCount: 0 }
      if (sql.includes('DELETE FROM onboarding_channel_posts')) {
        const i = saved.findIndex((r) => r.id === p[0])
        if (i >= 0) saved.splice(i, 1)
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    }),
  },
}))

const calls: { method: string; body: Record<string, unknown> }[] = []
let fileSeq = 0
const uploads: string[][] = []
const titles: string[] = []
let msgSeq = 0
let failDelete: string | null = null
vi.mock('../slackChannels', async (orig) => {
  const real = await orig<typeof import('../slackChannels')>()
  return {
    ...real,
    ensureChannel: async (name: string) => (name === 'gcg-sops' ? { status: 'found', id: 'CSOPS', name } : { status: 'found', id: 'CONB', name }),
    teamAndBots: async () => ({ admins: [], gcgOpsBot: null }),
    invite: async () => {},
    uploadFiles: async (_c: string, items: { filename: string; title: string }[]) => {
      uploads.push(items.map((i) => i.filename))
      titles.push(...items.map((i) => i.title))
      return items.map(() => `F${++fileSeq}`)
    },
    slackCall: async (method: string, body: Record<string, unknown>) => {
      calls.push({ method, body })
      if (failDelete && (body.ts === failDelete || body.file === failDelete)) throw new real.SlackError(method, 'cant_delete_message')
      if (method === 'files.delete' && body.file === 'F_GONE') throw new real.SlackError(method, 'file_not_found')
      if (method === 'chat.postMessage') return { ok: true, ts: `9.${++msgSeq}` }
      return { ok: true }
    },
  }
})

import { buildOnboardingChannel, welcomeText } from '../onboardingChannel'

const files = [
  { filename: 'Client_Onboarding_SOP.docx', data: Buffer.from('a') },
  { filename: 'Client_Onboarding_SOP.md', data: Buffer.from('b') },
]

beforeEach(() => {
  saved.length = 0
  calls.length = 0
  failDelete = null
  uploads.length = 0
  titles.length = 0
})

const inCh = (ch: string) => saved.filter((s) => s.channel_id === ch)

describe('SOPs in #gcg-sops, welcome in #gcg-employee-onboarding', () => {
  it('first run: SOP index + files in #gcg-sops, one pinned welcome in onboarding', async () => {
    const r = await buildOnboardingChannel('u1', files)
    expect(r).toMatchObject({ posted: 2, replaced: 0, sops_channel: 'gcg-sops', channel: 'gcg-employee-onboarding' })
    expect(calls.some((c) => c.method === 'chat.delete' || c.method === 'files.delete')).toBe(false)
    expect(inCh('CSOPS').map((s) => s.kind).sort()).toEqual(['file', 'file', 'message'])
    expect(inCh('CONB').map((s) => s.kind)).toEqual(['message'])
    const welcome = calls.find((c) => c.method === 'chat.postMessage' && c.body.channel === 'CONB')!
    expect(String(welcome.body.text)).toContain('<#CSOPS>')
    expect(calls.filter((c) => c.method === 'pins.add').map((c) => c.body.channel).sort()).toEqual(['CONB', 'CSOPS'])
  })

  it('posting again deletes only what Kado saved, before posting the new set', async () => {
    await buildOnboardingChannel('u1', files)
    const before = saved.map((s) => s.ref)
    calls.length = 0
    const r = await buildOnboardingChannel('u1', files)
    expect(r.replaced).toBe(4)
    const deletes = calls.filter((c) => c.method === 'chat.delete' || c.method === 'files.delete')
    expect(deletes.map((d) => d.body.ts ?? d.body.file).sort()).toEqual([...before].sort())
    const firstSopPost = calls.findIndex((c) => c.method === 'chat.postMessage' && c.body.channel === 'CSOPS')
    expect(calls.findIndex((c) => c.method === 'files.delete')).toBeLessThan(firstSopPost)
    expect(saved.some((s) => before.includes(s.ref))).toBe(false)
    expect(saved).toHaveLength(4)
  })

  it('old SOP files Kado posted in onboarding are cleared out', async () => {
    saved.push({ id: 'o1', channel_id: 'CONB', kind: 'file', ref: 'F_OLD' })
    await buildOnboardingChannel('u1', [])
    expect(calls.some((c) => c.method === 'files.delete' && c.body.file === 'F_OLD')).toBe(true)
    expect(inCh('CONB').map((s) => s.kind)).toEqual(['message'])
  })

  it('a post already gone is forgotten; one Slack refuses is kept to retry', async () => {
    saved.push({ id: 'g1', channel_id: 'CSOPS', kind: 'file', ref: 'F_GONE' }, { id: 'g2', channel_id: 'CSOPS', kind: 'message', ref: '1.5' })
    failDelete = '1.5'
    const r = await buildOnboardingChannel('u1', files)
    expect(r.replaced).toBe(1)
    expect(saved.some((s) => s.ref === 'F_GONE')).toBe(false)
    expect(saved.some((s) => s.ref === '1.5')).toBe(true)
  })

  it('with no files picked, the SOPs in #gcg-sops are left alone', async () => {
    saved.push({ id: 'k1', channel_id: 'CSOPS', kind: 'file', ref: 'F1' })
    await buildOnboardingChannel('u1', [])
    expect(inCh('CSOPS')).toHaveLength(1)
  })

  it('each SOP is one message: Word first, its Markdown right under it; index says Markdown is for Claude', async () => {
    await buildOnboardingChannel('u1', [
      { filename: 'Media_Buying_Decision_Rules_SOP.md', data: Buffer.from('m') },
      { filename: 'Client_Onboarding_SOP.md', data: Buffer.from('b') },
      { filename: 'Media_Buying_Decision_Rules_SOP.docx', data: Buffer.from('w') },
      { filename: 'Client_Onboarding_SOP.docx', data: Buffer.from('a') },
    ])
    expect(uploads).toEqual([
      ['Client_Onboarding_SOP.docx', 'Client_Onboarding_SOP.md'],
      ['Media_Buying_Decision_Rules_SOP.docx', 'Media_Buying_Decision_Rules_SOP.md'],
    ])
    expect(titles[1]).toBe('1. Client Onboarding SOP (Markdown, for Claude)')
    const index = calls.find((c) => c.method === 'chat.postMessage' && c.body.channel === 'CSOPS')!
    expect(String(index.body.text)).toMatch(/give it to Claude/)
  })

  it('welcome links Kado when the dashboard URL is known, and has no em dashes', () => {
    const t = welcomeText('CS', 'https://kado.example')
    expect(t).toContain('<https://kado.example|Kado>')
    expect(t).not.toMatch(/\u2014/)
  })
})
