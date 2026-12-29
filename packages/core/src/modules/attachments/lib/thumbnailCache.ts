import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { promises as fs } from 'fs'
import path from 'path'

const MAX_THUMBNAIL_CACHE_BYTES = 256 * 1024 * 1024
const MAX_THUMBNAIL_CACHE_FILES = 2048

function thumbnailCacheDirectory(): string {
  return path.join(process.cwd(), 'storage', '.cache', 'thumbnails')
}

function hasFsErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

async function readCacheDirectory(directory: string) {
  try {
    return await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (hasFsErrorCode(error, 'ENOENT')) return []
    throw error
  }
}

async function removeEmptyCacheDirectory(directory: string): Promise<void> {
  try {
    await fs.rmdir(directory)
  } catch (error) {
    if (!hasFsErrorCode(error, 'ENOENT') && !hasFsErrorCode(error, 'ENOTEMPTY')) throw error
  }
}

async function reserveThumbnailCacheSpace(root: string, incomingBytes: number, targetPath: string): Promise<void> {
  const entries: { filename: string; size: number; mtimeMs: number }[] = []
  let totalBytes = incomingBytes
  for (const partition of await readCacheDirectory(root)) {
    if (!partition.isDirectory() || partition.name === '.write-lock') continue
    const partitionDir = path.join(root, partition.name)
    const attachments = await readCacheDirectory(partitionDir)
    for (const attachment of attachments) {
      if (!attachment.isDirectory()) continue
      const attachmentDir = path.join(partitionDir, attachment.name)
      const thumbnails = await readCacheDirectory(attachmentDir)
      for (const thumbnail of thumbnails) {
        if (!thumbnail.isFile()) continue
        const filename = path.join(attachmentDir, thumbnail.name)
        if (filename === targetPath) continue
        try {
          const stats = await fs.lstat(filename)
          if (!stats.isFile()) continue
          totalBytes += stats.size
          entries.push({ filename, size: stats.size, mtimeMs: stats.mtimeMs })
        } catch (error) {
          if (!hasFsErrorCode(error, 'ENOENT')) throw error
        }
      }
      if (thumbnails.length === 0) await removeEmptyCacheDirectory(attachmentDir)
    }
    if (attachments.length === 0) await removeEmptyCacheDirectory(partitionDir)
  }
  let totalFiles = entries.length + 1
  if (totalBytes <= MAX_THUMBNAIL_CACHE_BYTES && totalFiles <= MAX_THUMBNAIL_CACHE_FILES) return

  entries.sort((left, right) => left.mtimeMs - right.mtimeMs)
  for (const entry of entries) {
    await fs.rm(entry.filename, { force: true })
    await removeEmptyCacheDirectory(path.dirname(entry.filename))
    await removeEmptyCacheDirectory(path.dirname(path.dirname(entry.filename)))
    totalBytes -= entry.size
    totalFiles -= 1
    if (totalBytes <= MAX_THUMBNAIL_CACHE_BYTES && totalFiles <= MAX_THUMBNAIL_CACHE_FILES) break
  }
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_')
}

/**
 * Resolves the thumbnail cache root. Uses a dedicated directory under
 * `storage/.cache/thumbnails/<partitionCode>/` that is independent of
 * the partition's storage backend (local or S3).
 */
function resolveCacheRoot(partitionCode: string): string {
  return path.join(thumbnailCacheDirectory(), sanitizeSegment(partitionCode))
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
    const missing = hasFsErrorCode(error, 'ENOENT')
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
  if (data.length > MAX_THUMBNAIL_CACHE_BYTES) return
  const root = thumbnailCacheDirectory()
  const lockDir = path.join(root, '.write-lock')
  const cachePath = resolveCachePath(partitionCode, attachmentId, cacheKey)
  const cacheDir = path.dirname(cachePath)
  await fs.mkdir(root, { recursive: true })
  try {
    await fs.mkdir(lockDir)
  } catch (error) {
    if (hasFsErrorCode(error, 'EEXIST')) return
    throw error
  }
  try {
    await evictOldestThumbnails(cacheDir, path.basename(cachePath))
    await reserveThumbnailCacheSpace(root, data.length, cachePath)
    try {
      await writeReservedThumbnailCache(cacheDir, cachePath, data)
    } catch (error) {
      await fs.rm(cachePath, { force: true })
      throw error
    }
  } finally {
    await fs.rm(lockDir, { recursive: true, force: true })
  }
}

async function writeReservedThumbnailCache(
  cacheDir: string,
  cachePath: string,
  data: Buffer,
): Promise<void> {
  await fs.mkdir(cacheDir, { recursive: true })
  await fs.writeFile(cachePath, data)
}

const MAX_THUMBNAILS_PER_ATTACHMENT = 32

async function readCacheEntries(cacheDir: string): Promise<string[]> {
  try {
    return await fs.readdir(cacheDir)
  } catch (error) {
    if (hasFsErrorCode(error, 'ENOENT')) return []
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
        return { entry, mtimeMs: (await fs.lstat(path.join(cacheDir, entry))).mtimeMs }
      } catch (error) {
        if (hasFsErrorCode(error, 'ENOENT')) return null
        throw error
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
