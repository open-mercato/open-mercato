import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import { readThumbnailCache, writeThumbnailCache } from '../thumbnailCache'

const cacheKey = 'w320-hauto-ccover'
const bytes = Buffer.from('cached thumbnail')
const cacheBudgetBytes = 256 * 1024 * 1024
let workDir: string
let root: string

beforeEach(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-thumbnail-budget-'))
  root = path.join(workDir, 'storage', '.cache', 'thumbnails')
  jest.spyOn(process, 'cwd').mockReturnValue(workDir)
})

afterEach(async () => {
  jest.restoreAllMocks()
  await fs.rm(workDir, { recursive: true, force: true })
})

it('evicts the oldest existing thumbnail across partitions to make room for a new attachment', async () => {
  const oldest = path.join(root, 'catalog', 'attachment-a', cacheKey)
  const newest = path.join(root, 'brand', 'attachment-b', cacheKey)
  for (const filename of [oldest, newest]) {
    await fs.mkdir(path.dirname(filename), { recursive: true })
    await fs.writeFile(filename, bytes)
  }
  await fs.utimes(oldest, new Date(0), new Date(0))
  const lstat = fs.lstat.bind(fs)
  jest.spyOn(fs, 'lstat').mockImplementation(async (filename) => {
    const stats = await lstat(filename)
    stats.size = cacheBudgetBytes / 2
    return stats
  })

  await writeThumbnailCache('library', 'attachment-c', cacheKey, bytes)

  await expect(readThumbnailCache('catalog', 'attachment-a', cacheKey)).resolves.toBeNull()
  await expect(readThumbnailCache('brand', 'attachment-b', cacheKey)).resolves.toEqual(bytes)
  await expect(readThumbnailCache('library', 'attachment-c', cacheKey)).resolves.toEqual(bytes)
  await expect(fs.stat(path.dirname(oldest))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('skips an optional cache write while the cache-wide writer is active', async () => {
  const lock = path.join(root, '.write-lock')
  await fs.mkdir(lock, { recursive: true })

  await writeThumbnailCache('catalog', 'attachment-a', cacheKey, bytes)

  await expect(readThumbnailCache('catalog', 'attachment-a', cacheKey)).resolves.toBeNull()
  await expect(fs.stat(lock)).resolves.toBeDefined()

  await fs.rmdir(lock)
  await writeThumbnailCache('catalog', 'attachment-a', cacheKey, bytes)
  await expect(readThumbnailCache('catalog', 'attachment-a', cacheKey)).resolves.toEqual(bytes)
})

it('releases the write lock and discards a partial rendition when the write fails', async () => {
  const writeFile = fs.writeFile.bind(fs)
  const write = jest.spyOn(fs, 'writeFile').mockImplementationOnce(async (filename) => {
    await writeFile(filename, bytes.subarray(0, 3))
    throw new Error('Cache write failed')
  })

  await expect(writeThumbnailCache('catalog', 'attachment-a', cacheKey, bytes)).rejects.toThrow('Cache write failed')
  await expect(readThumbnailCache('catalog', 'attachment-a', cacheKey)).resolves.toBeNull()
  await expect(fs.stat(path.join(root, '.write-lock'))).rejects.toMatchObject({ code: 'ENOENT' })

  write.mockRestore()
  await writeThumbnailCache('catalog', 'attachment-a', cacheKey, bytes)
  await expect(readThumbnailCache('catalog', 'attachment-a', cacheKey)).resolves.toEqual(bytes)
})

it('does not double-count or evict sibling thumbnails when overwriting an existing cache key at capacity', async () => {
  const existing = path.join(root, 'catalog', 'attachment-a', cacheKey)
  const sibling = path.join(root, 'brand', 'attachment-b', cacheKey)
  for (const filename of [existing, sibling]) {
    await fs.mkdir(path.dirname(filename), { recursive: true })
    await fs.writeFile(filename, bytes)
  }
  await fs.utimes(sibling, new Date(0), new Date(0))
  const lstat = fs.lstat.bind(fs)
  jest.spyOn(fs, 'lstat').mockImplementation(async (filename) => {
    const stats = await lstat(filename)
    stats.size = cacheBudgetBytes / 2
    return stats
  })

  const refreshed = Buffer.from('refreshed thumbnail')
  await writeThumbnailCache('catalog', 'attachment-a', cacheKey, refreshed)

  await expect(readThumbnailCache('catalog', 'attachment-a', cacheKey)).resolves.toEqual(refreshed)
  await expect(readThumbnailCache('brand', 'attachment-b', cacheKey)).resolves.toEqual(bytes)
})

it('applies per-attachment eviction before global space reservation', async () => {
  const otherAttachment = path.join(root, 'brand', 'attachment-other', cacheKey)
  await fs.mkdir(path.dirname(otherAttachment), { recursive: true })
  await fs.writeFile(otherAttachment, bytes)
  await fs.utimes(otherAttachment, new Date(100), new Date(100))

  const attachmentDir = path.join(root, 'catalog', 'attachment-full')
  await fs.mkdir(attachmentDir, { recursive: true })
  for (let index = 0; index < 32; index += 1) {
    const filename = path.join(attachmentDir, `w${index + 1}-hauto-ccover`)
    await fs.writeFile(filename, bytes)
    const timestamp = new Date(1000 + index * 100)
    await fs.utimes(filename, timestamp, timestamp)
  }

  const lstat = fs.lstat.bind(fs)
  jest.spyOn(fs, 'lstat').mockImplementation(async (filename) => {
    const stats = await lstat(filename)
    stats.size = Math.floor(cacheBudgetBytes / 32.5)
    return stats
  })

  await writeThumbnailCache('catalog', 'attachment-full', 'w999-hauto-ccover', bytes)

  await expect(readThumbnailCache('catalog', 'attachment-full', 'w1-hauto-ccover')).resolves.toBeNull()
  await expect(readThumbnailCache('catalog', 'attachment-full', 'w999-hauto-ccover')).resolves.toEqual(bytes)
  await expect(readThumbnailCache('brand', 'attachment-other', cacheKey)).resolves.toEqual(bytes)
})
