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
