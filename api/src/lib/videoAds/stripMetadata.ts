import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import { createWriteStream, openAsBlob } from 'fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { promisify } from 'util'
import sharp from 'sharp'
import ffmpegPath from 'ffmpeg-static'
import { db } from '../../db'
import { MetaError } from '../creativeTesting/metaBuilder'
import { Media } from './modal'

// Remove metadata from ad files uploaded on the dashboard (2026-12-21, Jayden):
// camera, phone, GPS location, dates, editing software, author and comments.
// Nothing is re-compressed, so the ad looks exactly the same:
// - JPG: the APP1 to APP15 blocks (EXIF, XMP, Photoshop/IPTC, ...) and comments
//   are cut out. The color profile (ICC) stays so colors don't shift. A photo
//   that relies on its EXIF rotation is turned upright first (the one case
//   that re-saves the image, at quality 95), so it doesn't show sideways.
// - PNG: the text, EXIF and time chunks are cut out.
// - MP4/MOV: copied by ffmpeg without re-encoding, keeping only the video and
//   audio (no metadata or timecode tracks), with no file, track or chapter tags.

const run = promisify(execFile)

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME'])

/** A PNG without its text, EXIF and time chunks. */
export function stripPng(buf: Buffer): Buffer {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('not a PNG')
  const parts: Buffer[] = [PNG_SIG]
  let at = 8
  while (at + 12 <= buf.length) {
    const len = buf.readUInt32BE(at)
    const type = buf.toString('latin1', at + 4, at + 8)
    const end = at + 12 + len
    if (end > buf.length) throw new Error('broken PNG')
    if (!PNG_DROP.has(type)) parts.push(buf.subarray(at, end))
    at = end
    if (type === 'IEND') break
  }
  return Buffer.concat(parts)
}

/** A JPG without EXIF, XMP, IPTC and other app blocks, or comments. Keeps JFIF (APP0) and the ICC color profile. */
export function stripJpeg(buf: Buffer): Buffer {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPG')
  const parts: Buffer[] = [buf.subarray(0, 2)]
  let at = 2
  while (at < buf.length) {
    if (buf[at] !== 0xff) throw new Error('broken JPG')
    const marker = buf[at + 1]
    if (marker === 0xff) {
      at++ // fill byte
      continue
    }
    // Start of scan: the image data runs to the end; nothing after it is metadata we can cut safely.
    if (marker === 0xda) {
      parts.push(buf.subarray(at))
      break
    }
    if (marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      parts.push(buf.subarray(at, at + 2))
      at += 2
      continue
    }
    const len = buf.readUInt16BE(at + 2)
    const end = at + 2 + len
    if (end > buf.length) throw new Error('broken JPG')
    const isApp = marker >= 0xe1 && marker <= 0xef
    const isIcc = marker === 0xe2 && buf.toString('latin1', at + 4, at + 15) === 'ICC_PROFILE'
    const drop = (isApp && !isIcc) || marker === 0xfe
    if (!drop) parts.push(buf.subarray(at, end))
    at = end
  }
  return Buffer.concat(parts)
}

/** An image without metadata, the same pixels and quality. */
export async function stripImage(buf: Buffer, ext: string): Promise<Buffer> {
  if (ext === 'png') return stripPng(buf)
  const { orientation } = await sharp(buf).metadata()
  // Turned by EXIF: bake the rotation in (sharp drops all metadata when it saves).
  if (orientation && orientation !== 1) return sharp(buf).rotate().jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer()
  return stripJpeg(buf)
}

/** ffmpeg's arguments: copy the video and audio as they are, with no metadata. */
export function ffmpegArgs(input: string, output: string, ext: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
    '-map', '0:v', '-map', '0:a?',
    '-map_metadata', '-1', '-map_metadata:s:v', '-1', '-map_metadata:s:a', '-1', '-map_chapters', '-1',
    '-c', 'copy',
    '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
    '-movflags', '+faststart',
    '-f', ext === 'mov' ? 'mov' : 'mp4',
    output,
  ]
}

/** Tests swap the runner. */
export const ffmpeg = {
  run: async (args: string[]) => {
    if (!ffmpegPath) throw new Error('ffmpeg is not available on this server')
    await run(ffmpegPath, args, { timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024 })
  },
}

/** The client's "Remove metadata" setting (Upload ads tab): on unless turned off. Slack /kado-ad uses it too. */
export async function stripEnabled(clientId: string): Promise<boolean> {
  const { rows } = await db.query<{ strip_ad_metadata: boolean | null }>(`SELECT strip_ad_metadata FROM clients WHERE id = $1`, [clientId])
  return rows[0]?.strip_ad_metadata !== false
}

/** An image's bytes without metadata, the type read from its first bytes. */
export async function stripImageBytes(buf: Buffer): Promise<Buffer> {
  try {
    return await stripImage(buf, buf.subarray(0, 8).equals(PNG_SIG) ? 'png' : 'jpg')
  } catch (e) {
    throw new MetaError(`Kado couldn't remove the metadata from the image (${(e as Error).message}), so it wasn't used. Export it again as a JPG or PNG.`, null, false)
  }
}

/**
 * A video from Slack (bytes) or a link, cleaned of metadata on Kado's disk and
 * read from there while it goes to Meta. cleanup() removes the file.
 */
export async function cleanVideo(
  src: { bytes: Buffer; filename: string } | { url: string },
  maxBytes: number
): Promise<{ blob: Blob; filename: string; cleanup: () => Promise<void> }> {
  const dir = path.join(tmpdir(), 'kado-ad-clean')
  await mkdir(dir, { recursive: true })
  const name = 'bytes' in src ? src.filename : decodeURIComponent(new URL(src.url).pathname.split('/').pop() || 'video.mp4')
  const ext = /\.mov$/i.test(name) ? 'mov' : 'mp4'
  const file = path.join(dir, `${randomUUID()}.${ext}`)
  const cleanup = () => rm(file, { force: true }).catch(() => undefined)
  try {
    if ('bytes' in src) await writeFile(file, src.bytes)
    else {
      const res = await fetch(src.url, { redirect: 'follow' }).catch((e) => {
        throw new MetaError(`Kado couldn't download the video from the link (${(e as Error).message}).`, null, true)
      })
      if (!res.ok || !res.body) throw new MetaError(`Kado couldn't download the video from the link (${res.status}).`, null, res.status >= 500)
      if (/text\/html/i.test(res.headers.get('content-type') ?? '')) throw new MetaError('That link opens a web page, not the video file. Use a direct link to the MP4 or MOV, or upload the file.', null, false)
      const size = Number(res.headers.get('content-length') ?? 0)
      if (size > maxBytes) throw new MetaError(`The video is over ${maxBytes / 1024 / 1024}MB.`, null, false)
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(file))
      if ((await stat(file)).size > maxBytes) throw new MetaError(`The video is over ${maxBytes / 1024 / 1024}MB.`, null, false)
    }
    try {
      await stripFile(file, 'video', ext)
    } catch (e) {
      throw new MetaError(`Kado couldn't remove the metadata from the video, so it wasn't used. Export it again as an MP4 or MOV.`, null, false)
    }
    return { blob: await openAsBlob(file), filename: name.replace(/\.[^.]*$/, '') + `.${ext}`, cleanup }
  } catch (e) {
    await cleanup()
    throw e
  }
}

/** Remove the metadata from a file on disk, in place. */
export async function stripFile(file: string, media: Media, ext: string): Promise<void> {
  if (media === 'image') {
    await writeFile(file, await stripImage(await readFile(file), ext))
    return
  }
  const out = `${file}.clean.${ext}`
  try {
    await ffmpeg.run(ffmpegArgs(file, out, ext))
    await rename(out, file)
  } finally {
    await rm(out, { force: true }).catch(() => null)
  }
}
