import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { promises as fs } from 'fs'
import path from 'path'

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_')
}

/**
 * Resolves the thumbnail cache root. Uses a dedicated directory under
 * `storage/.cache/thumbnails/<partitionCode>/` that is independent of
 * the partition's storage backend (local or S3).
 */
function resolveCacheRoot(partitionCode: string): string {
  return path.join(process.cwd(), 'storage', '.cache', 'thumbnails', sanitizeSegment(partitionCode))
}

function resolveCachePath(partitionCode: string, attachmentId: string, cacheKey: string): string {
  return path.join(
    resolveCacheRoot(partitionCode),
    sanitizeSegment(attachmentId),
    sanitizeSegment(cacheKey),
  )
}

export function buildThumbnailCacheKey(
  width?: number,
  height?: number,
  cropType?: 'cover' | 'contain',
): string | null {
  if (!width && !height) return null
  const safeWidth = typeof width === 'number' && Number.isFinite(width) ? width : 'auto'
  const safeHeight = typeof height === 'number' && Number.isFinite(height) ? height : 'auto'
  const safeCrop = cropType === 'contain' ? 'contain' : 'cover'
  return `w${safeWidth}-h${safeHeight}-c${safeCrop}`
}

export async function readThumbnailCache(
  partitionCode: string,
  attachmentId: string,
  cacheKey: string,
  options?: { strictInputErrors?: boolean },
): Promise<Buffer | null> {
  const cachePath = resolveCachePath(partitionCode, attachmentId, cacheKey)
  try {
    return await fs.readFile(cachePath)
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    if (options?.strictInputErrors && !missing) throw error
    return null
  }
}

export async function writeThumbnailCache(
  partitionCode: string,
  attachmentId: string,
  cacheKey: string,
  data: Buffer,
): Promise<void> {
  const cachePath = resolveCachePath(partitionCode, attachmentId, cacheKey)
  const cacheDir = path.dirname(cachePath)
  await fs.mkdir(cacheDir, { recursive: true })
  await evictOldestThumbnails(cacheDir, path.basename(cachePath))
  await fs.writeFile(cachePath, data)
}

const MAX_THUMBNAILS_PER_ATTACHMENT = 32

async function readCacheEntries(cacheDir: string): Promise<string[]> {
  try {
    return await fs.readdir(cacheDir)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

async function evictOldestThumbnails(cacheDir: string, incomingEntry: string): Promise<void> {
  const entries = await readCacheEntries(cacheDir)
  if (entries.includes(incomingEntry)) return
  const overflow = entries.length - MAX_THUMBNAILS_PER_ATTACHMENT + 1
  if (overflow <= 0) return
  const stats = await Promise.all(
    entries.map(async (entry) => {
      try {
        return { entry, mtimeMs: (await fs.stat(path.join(cacheDir, entry))).mtimeMs }
      } catch {
        return null
      }
    }),
  )
  const oldest = stats
    .filter((item): item is { entry: string; mtimeMs: number } => item !== null)
    .sort((left, right) => left.mtimeMs - right.mtimeMs)
    .slice(0, overflow)
  await Promise.all(oldest.map(({ entry }) => fs.rm(path.join(cacheDir, entry), { force: true })))
}

export async function clearAttachmentThumbnailCache(
  partitionCode: string,
  attachmentId: string,
  options: { throwOnFailure?: boolean } = {},
): Promise<void> {
  const dir = path.join(resolveCacheRoot(partitionCode), sanitizeSegment(attachmentId))
  try {
    await fs.rm(dir, { recursive: true, force: true })
  } catch (error) {
    if (options.throwOnFailure) throw error
    getTelemetryRuntime()?.reportError(error, {
      module: 'attachments',
      code: 'attachments.thumbnail_cache_cleanup_failed',
    })
  }
}
