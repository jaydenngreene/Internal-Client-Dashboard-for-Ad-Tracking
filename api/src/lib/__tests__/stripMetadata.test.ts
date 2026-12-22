import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import ffmpegPath from 'ffmpeg-static'
import { stripFile, stripImage, stripJpeg, stripPng } from '../videoAds/stripMetadata'

// Real files, real sharp and the real ffmpeg binary (2026-12-21).
const dir = mkdtempSync(path.join(tmpdir(), 'kado-strip-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const has = (b: Buffer, s: string) => b.includes(Buffer.from(s))
const pixels = async (b: Buffer) => (await sharp(b).raw().toBuffer())

describe('images', () => {
  it('JPG: EXIF, XMP and comments go; the pixels are byte for byte the same', async () => {
    const src = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#2a6' } })
      .jpeg({ quality: 90 }).withExif({ IFD0: { Make: 'Canon', Model: 'EOS R5', Artist: 'Jane Doe', Software: 'Lightroom' } })
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description>GPS 40.7128 -74.0060</rdf:Description></rdf:RDF></x:xmpmeta>')
      .toBuffer()
    expect(has(src, 'EOS R5') && has(src, 'GPS 40.7128')).toBe(true)
    const out = stripJpeg(src)
    for (const s of ['Canon', 'EOS R5', 'Jane Doe', 'Lightroom', 'GPS 40.7128']) expect(has(out, s)).toBe(false)
    const m = await sharp(out).metadata()
    expect(m.exif).toBeUndefined()
    expect(m.xmp).toBeUndefined()
    expect((await pixels(out)).equals(await pixels(src))).toBe(true)
  })

  it('JPG: keeps the color profile', async () => {
    const src = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).withIccProfile('p3').jpeg().withExif({ IFD0: { Model: 'Pixel 9' } }).toBuffer()
    const out = stripJpeg(src)
    expect(has(out, 'Pixel 9')).toBe(false)
    expect((await sharp(out).metadata()).icc).toBeDefined()
  })

  it('JPG turned by EXIF: saved upright, still with no metadata', async () => {
    const src = await sharp({ create: { width: 60, height: 20, channels: 3, background: '#00f' } }).jpeg().withMetadata({ orientation: 6 }).withExif({ IFD0: { Model: 'iPhone 15' } }).toBuffer()
    const out = await stripImage(src, 'jpg')
    const m = await sharp(out).metadata()
    expect([m.width, m.height]).toEqual([20, 60])
    expect(m.orientation ?? 1).toBe(1)
    expect(has(out, 'iPhone 15')).toBe(false)
  })

  it('PNG: text, EXIF and time chunks go; the image is the same', async () => {
    const src = await sharp({ create: { width: 10, height: 10, channels: 4, background: '#f80a' } }).png().withExif({ IFD0: { Artist: 'Jane Doe' } }).withXmp('<x>secret-location</x>').toBuffer()
    expect(has(src, 'Jane Doe')).toBe(true)
    const out = stripPng(src)
    expect(has(out, 'Jane Doe')).toBe(false)
    expect(has(out, 'secret-location')).toBe(false)
    expect((await pixels(out)).equals(await pixels(src))).toBe(true)
  })
})

describe('videos (real ffmpeg)', () => {
  const make = (file: string, extra: string[]) =>
    execFileSync(ffmpegPath!, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1',
      '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', ...extra, file])

  for (const ext of ['mp4', 'mov']) {
    it(`${ext.toUpperCase()}: title, location, dates and encoder go; the video and audio are copied as they are`, async () => {
      const file = path.join(dir, `clip.${ext}`)
      make(file, ['-metadata', 'title=Secret Title', '-metadata', 'location=+40.7128-074.0060/', '-metadata', 'artist=Jane Doe', '-metadata', 'creation_time=2026-12-01T10:00:00Z', '-metadata:s:v', 'handler_name=Phone Camera'])
      const before = readFileSync(file)
      expect(has(before, 'Secret Title') && has(before, 'Jane Doe')).toBe(true)
      await stripFile(file, 'video', ext)
      const after = readFileSync(file)
      for (const s of ['Secret Title', '+40.7128', 'Jane Doe', 'Phone Camera', 'Lavf']) expect(has(after, s)).toBe(false)
      const probe = (() => {
        try {
          execFileSync(ffmpegPath!, ['-hide_banner', '-i', file], { stdio: 'pipe' })
        } catch (e) {
          return String((e as { stderr: Buffer }).stderr)
        }
        return ''
      })()
      expect(probe).toMatch(/Video: mpeg4/)
      expect(probe).toMatch(/Audio: aac/)
      expect(probe).not.toMatch(/creation_time\s*:\s*2026/)
    })
  }

  it('a broken video fails, and the original is left as it was', async () => {
    const file = path.join(dir, 'broken.mp4')
    writeFileSync(file, Buffer.from('not a video'))
    await expect(stripFile(file, 'video', 'mp4')).rejects.toThrow()
    expect(readFileSync(file).toString()).toBe('not a video')
  })
})
