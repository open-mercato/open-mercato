/** @jest-environment node */
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => null,
}))

import { buildThumbnailCacheKey, readThumbnailCache, writeThumbnailCache } from '../thumbnailCache'

const partitionCode = 'productsMedia'
const attachmentId = '3a5c7e9b-1d2f-4a6b-8c0d-e1f2a3b4c5d6'
const perAttachmentLimit = 32

describe('thumbnail cache', () => {
  let workDir: string
  let cwdSpy: jest.SpyInstance

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-thumb-cache-'))
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(workDir)
  })

  afterEach(async () => {
    cwdSpy.mockRestore()
    await fs.rm(workDir, { recursive: true, force: true })
  })

  async function cachedEntryCount(): Promise<number> {
    const dir = path.join(workDir, 'storage', '.cache', 'thumbnails', partitionCode, attachmentId)
    return (await fs.readdir(dir)).length
  }

  it('AC-1: keeps at most a fixed number of cached sizes per attachment, however many sizes are requested', async () => {
    let lastKey = ''
    for (let width = 1; width <= 200; width += 1) {
      lastKey = buildThumbnailCacheKey(width, 4000 - width, width % 2 === 0 ? 'cover' : 'contain') as string
      await writeThumbnailCache(partitionCode, attachmentId, lastKey, Buffer.from(`rendition-${width}`))
    }

    expect(await cachedEntryCount()).toBeLessThanOrEqual(perAttachmentLimit)
    const newest = await readThumbnailCache(partitionCode, attachmentId, lastKey)
    expect(newest?.toString()).toBe('rendition-200')
  })

  it('AC-2: rewriting an already cached size does not evict other cached sizes', async () => {
    const keys = Array.from({ length: 5 }, (_, index) => buildThumbnailCacheKey(100 + index, 100, 'cover') as string)
    for (const key of keys) {
      await writeThumbnailCache(partitionCode, attachmentId, key, Buffer.from(key))
    }
    await writeThumbnailCache(partitionCode, attachmentId, keys[0], Buffer.from('refreshed'))

    expect(await cachedEntryCount()).toBe(5)
    for (const key of keys.slice(1)) {
      expect((await readThumbnailCache(partitionCode, attachmentId, key))?.toString()).toBe(key)
    }
    expect((await readThumbnailCache(partitionCode, attachmentId, keys[0]))?.toString()).toBe('refreshed')
  })
})
