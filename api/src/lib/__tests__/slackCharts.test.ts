import { afterEach, describe, expect, it } from 'vitest'
import { chartImage, slackBlocks } from '../slackCharts'

const spec = { k: 'bars' as const, t: 'Last 4 weeks', l: ['Nov 9', 'Nov 16'], series: [{ n: 'Revenue', c: '#1E3A8A', v: [5600.4, 5900.6] }] }

describe('chartImage', () => {
  const prev = process.env.DASHBOARD_URL
  afterEach(() => {
    process.env.DASHBOARD_URL = prev
  })

  it('builds a dashboard chart URL with rounded values', () => {
    process.env.DASHBOARD_URL = 'https://dash.example.com/'
    const img = chartImage(spec, 'alt')
    expect(img?.url.startsWith('https://dash.example.com/api/slack-chart?d=')).toBe(true)
    const d = new URL(img!.url).searchParams.get('d')!
    const decoded = JSON.parse(Buffer.from(d, 'base64url').toString('utf8'))
    expect(decoded.series[0].v).toEqual([5600, 5901])
  })

  it('skips charts without a public https dashboard URL', () => {
    process.env.DASHBOARD_URL = 'http://localhost:3000'
    expect(chartImage(spec, 'alt')).toBeNull()
    delete process.env.DASHBOARD_URL
    expect(chartImage(spec, 'alt')).toBeNull()
  })
})

describe('slackBlocks', () => {
  it('splits long text into sections under 3000 chars and appends images', () => {
    const line = 'x'.repeat(100)
    const text = Array.from({ length: 70 }, () => line).join('\n')
    const blocks = slackBlocks(text, [{ url: 'https://a/b.png', alt: 'chart' }]) as { type: string; text?: { text: string } }[]
    const sections = blocks.filter((b) => b.type === 'section')
    expect(sections.length).toBe(3)
    for (const s of sections) expect(s.text!.text.length).toBeLessThanOrEqual(2900)
    expect(sections.map((s) => s.text!.text).join('\n')).toBe(text)
    expect(blocks[blocks.length - 1]).toEqual({ type: 'image', image_url: 'https://a/b.png', alt_text: 'chart' })
  })
})
