import { randomUUID } from 'crypto'
import { createWriteStream, openAsBlob } from 'fs'
import { mkdir, open, readFile, rm, stat } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { MetaError } from '../creativeTesting/metaBuilder'
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from './meta'
import { Media, mediaOfType } from './modal'
import { stripFile } from './stripMetadata'

// Files uploaded on the dashboard's Upload ads tab (2026-12-21). Each file is
// streamed straight to Kado's disk as it arrives (a 500MB video never sits in
// memory), then read from there at launch: videos stream to Meta from the
// file, images (30MB at most) are read whole. Kept for a few hours, removed
// once the launch is done. The list of uploads is in memory, so a restart
// means uploading again (the launch says so).

export const UPLOAD_TTL_MS = 6 * 60 * 60 * 1000

export interface AdUpload {
  id: string
  clientId: string
  userId: string
  path: string
  filename: string
  ext: string
  media: Media
  size: number
  at: number
}

const uploads = new Map<string, AdUpload>()

/** Where uploads are kept. Tests point it somewhere else. */
export const uploadDir = { path: path.join(tmpdir(), 'kado-ad-uploads') }

export class UploadError extends Error {
  constructor(message: string, public status = 400) {
    super(message)
  }
}

export const extOf = (filename: string) => (filename.split('.').pop() ?? '').toLowerCase()

/** The first bytes of a real MP4/MOV (ftyp, or the old QuickTime atoms), JPG or PNG. */
export function looksLike(media: Media, ext: string, head: Buffer): boolean {
  if (media === 'image') {
    if (ext === 'png') return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
  }
  const atom = head.subarray(4, 8).toString('latin1')
  return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(atom)
}

function sweep(now = Date.now()) {
  for (const [id, u] of uploads) {
    if (now - u.at > UPLOAD_TTL_MS) {
      uploads.delete(id)
      void rm(u.path, { force: true }).catch(() => null)
    }
  }
}

/**
 * Save one uploaded file. `stream` is the multipart file stream; `truncated`
 * says if it went past the size limit (Busboy stops writing there).
 */
export async function saveUpload(a: { clientId: string; userId: string; filename: string; stream: Readable; truncated?: () => boolean; stripMetadata?: boolean }): Promise<AdUpload> {
  sweep()
  const ext = extOf(a.filename)
  const media = mediaOfType(ext)
  if (!media) {
    a.stream.resume()
    throw new UploadError('Upload an MP4 or MOV video, or a JPG or PNG image.')
  }
  const max = media === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES
  await mkdir(uploadDir.path, { recursive: true })
  const id = randomUUID()
  const file = path.join(uploadDir.path, `${id}.${ext}`)
  try {
    await pipeline(a.stream, createWriteStream(file))
  } catch (e) {
    await rm(file, { force: true }).catch(() => null)
    if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw new UploadError(`That ${media} is over ${max / 1024 / 1024}MB.`, 413)
    throw e
  }
  const size = (await stat(file)).size
  const tooBig = a.truncated?.() || size > max
  let head = Buffer.alloc(0)
  if (!tooBig && size > 0) {
    const fh = await open(file, 'r')
    try {
      head = Buffer.alloc(Math.min(12, size))
      await fh.read(head, 0, head.length, 0)
    } finally {
      await fh.close()
    }
  }
  const problem = tooBig
    ? new UploadError(`That ${media} is over ${max / 1024 / 1024}MB.`, 413)
    : size === 0
      ? new UploadError('That file is empty.')
      : !looksLike(media, ext, head)
        ? new UploadError(`That file is not a real ${ext.toUpperCase()} ${media}. Export it again and upload that.`)
        : null
  if (problem) {
    await rm(file, { force: true }).catch(() => null)
    throw problem
  }
  // The client's "Remove metadata" setting (on unless turned off): never keep a copy with it.
  let finalSize = size
  if (a.stripMetadata) {
    try {
      await stripFile(file, media, ext)
      finalSize = (await stat(file)).size
    } catch (e) {
      console.error('[ad-uploads] metadata removal failed', a.filename, e)
      await rm(file, { force: true }).catch(() => null)
      throw new UploadError(`Kado couldn't remove the metadata from this ${media}, so it wasn't uploaded. Export it again and upload that, or turn off "Remove metadata" for this client.`, 422)
    }
  }
  const u: AdUpload = { id, clientId: a.clientId, userId: a.userId, path: file, filename: a.filename, ext, media, size: finalSize, at: Date.now() }
  uploads.set(id, u)
  return u
}

/** An upload of this client's, if Kado still has it. */
export function getUpload(id: string, clientId: string): AdUpload | null {
  const u = uploads.get(id)
  if (!u || u.clientId !== clientId || Date.now() - u.at > UPLOAD_TTL_MS) return null
  return u
}

const lost = (what = 'file') => new MetaError(`Kado no longer has the uploaded ${what} (it restarted, or the upload is over 6 hours old). Upload it again.`, null, false)

/** An image upload's bytes. */
export async function uploadBytes(id: string): Promise<Buffer> {
  const u = uploads.get(id)
  if (!u) throw lost('image')
  return readFile(u.path).catch(() => {
    throw lost('image')
  })
}

/** A video upload as a Blob read from disk while it is sent. */
export async function uploadBlob(id: string): Promise<{ blob: Blob; filename: string }> {
  const u = uploads.get(id)
  if (!u) throw lost('video')
  const blob = await openAsBlob(u.path).catch(() => {
    throw lost('video')
  })
  return { blob, filename: u.filename }
}

/** Remove uploads once their launch is done. */
export async function dropUploads(ids: string[]): Promise<void> {
  for (const id of ids) {
    const u = uploads.get(id)
    if (!u) continue
    uploads.delete(id)
    await rm(u.path, { force: true }).catch(() => null)
  }
}

/** Tests only. */
export function clearUploads() {
  uploads.clear()
}
