import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

// Nothing reaches a client without a click (2026-12-14). These fail if:
//   - anything posts to a client channel outside lib/clientDrafts/send.ts
//   - anything reads the retired auto-send setting (api or dashboard)
//   - a client channel id / webhook is used outside the files allowed below
//     (channel setup and welcome posts, the setup checklist, the video-ad
//     channel gate, the alerts settings route, and slackPost's resolver).

const API_SRC = path.resolve(__dirname, '..')
const DASHBOARD_SRC = path.resolve(__dirname, '../../../dashboard/src')

function files(dir: string, exts: string[]): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '__tests__' || e.name === '.next') continue
      out.push(...files(p, exts))
    } else if (exts.some((x) => e.name.endsWith(x)) && !/\.test\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

const rel = (p: string) => path.relative(API_SRC, p).split(path.sep).join('/')
const apiFiles = files(API_SRC, ['.ts'])

const RETIRED = ['client', 'auto', 'send'].join('_')
const RETIRED_CAMEL = 'client' + 'AutoSend'

const POST_TO_CLIENT = /\b(postSlack|slackSend|postColored|send|uploadFile|uploadFiles)\(\s*(cfg\.|config\.|slack\.)?clientUrl\b/
const CLIENT_KEYS = /slack_client_(webhook_url|channel_id)/

const MAY_SEND = new Set(['lib/clientDrafts/send.ts'])
const MAY_USE_CLIENT_KEYS = new Set([
  'lib/slackPost.ts', // slackUrls: resolves the URL, posts nothing
  'lib/slackChannels.ts', // builds the channels + welcome post (unchanged)
  'lib/slackJoin.ts', // welcome when someone joins (unchanged)
  'lib/setupSlack/run.ts', // setup checklist (unchanged)
  'lib/videoAds/gate.ts', // refuses the client channel
  'routes/clients.ts', // alerts settings
])

describe('client-facing guard', () => {
  it('scans the source', () => {
    expect(apiFiles.length).toBeGreaterThan(100)
    expect(apiFiles.map(rel)).toContain('lib/clientDrafts/send.ts')
  })

  it('only clientDrafts/send.ts posts to a client channel', () => {
    const bad = apiFiles.filter((f) => !MAY_SEND.has(rel(f)) && POST_TO_CLIENT.test(fs.readFileSync(f, 'utf8'))).map(rel)
    expect(bad).toEqual([])
    expect(POST_TO_CLIENT.test(fs.readFileSync(path.join(API_SRC, 'lib/clientDrafts/send.ts'), 'utf8'))).toBe(true)
  })

  it('client channel ids and webhooks are only used where allowed', () => {
    const bad = apiFiles.filter((f) => !MAY_USE_CLIENT_KEYS.has(rel(f)) && CLIENT_KEYS.test(fs.readFileSync(f, 'utf8'))).map(rel)
    expect(bad).toEqual([])
  })

  it('the retired auto-send setting is read nowhere (api or dashboard)', () => {
    const all = [...apiFiles, ...files(DASHBOARD_SRC, ['.ts', '.tsx'])]
    const bad = all.filter((f) => {
      const s = fs.readFileSync(f, 'utf8')
      return s.includes(RETIRED) || s.includes(RETIRED_CAMEL)
    })
    expect(bad.map((f) => path.relative(API_SRC, f))).toEqual([])
  })

  it('the guard catches a client post', () => {
    expect(POST_TO_CLIENT.test('await postSlack(cfg.clientUrl, text)')).toBe(true)
    expect(POST_TO_CLIENT.test('await slackSend(clientUrl, { text })')).toBe(true)
    expect(POST_TO_CLIENT.test('await postSlack(cfg.teamUrl, text)')).toBe(false)
  })
})
