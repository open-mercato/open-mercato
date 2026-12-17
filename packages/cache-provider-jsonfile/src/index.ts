import type { CacheStrategy, CacheEntry, CacheGetOptions, CacheSetOptions, CacheValue } from '@open-mercato/cache-provider-kit'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_JSON_FILE_CACHE_PATH } from '@open-mercato/cache-provider-kit/defaults'
import { matchCacheKeyPattern } from '@open-mercato/cache-provider-kit/patterns'
import { withSnapshotLock } from './file-lock'

/**
 * JSON file cache strategy with tag support
 * Persistent across process restarts, stored in JSON files
 * Simple and requires no external dependencies, but not suitable for high-performance scenarios
 */
export function createJsonFileStrategy(filePath?: string, options?: { defaultTtl?: number }): CacheStrategy {
  const defaultTtl = options?.defaultTtl
  const cacheFile = filePath || process.env.CACHE_JSON_FILE_PATH || DEFAULT_JSON_FILE_CACHE_PATH
  const dir = path.dirname(cacheFile)

  type StorageData = {
    entries: Record<string, CacheEntry>
    tagIndex: Record<string, string[]>
  }

  function resolveWritePath(): string {
    let target = cacheFile
    for (let depth = 0; depth < 40; depth++) {
      const parent = fs.realpathSync.native(path.dirname(target))
      target = path.join(parent, path.basename(target))
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) return target
      const link = fs.readlinkSync(target)
      target = path.isAbsolute(link) ? link : `${parent}${path.sep}${link}`
    }
    throw new Error('[internal] Too many symbolic links for the JSON cache file')
  }

  function readData(file: string, strict = false): StorageData {
    try {
      const content = fs.readFileSync(file, 'utf8')
      return JSON.parse(content) as StorageData
    } catch (error) {
      if (strict && !(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { entries: {}, tagIndex: {} }
    }
  }

  function readSnapshot(): StorageData {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    return readData(cacheFile)
  }

  function mutate<Result>(change: (data: StorageData, commit: (next?: StorageData) => void) => Result): Promise<Result> {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const target = resolveWritePath()
    return withSnapshotLock(target, (tempFile) => {
      const data = readData(target, true)
      return change(data, (next = data) => {
        const mode = fs.statSync(target, { throwIfNoEntry: false })?.mode ?? (0o666 & ~process.umask())
        const snapshot = fs.openSync(tempFile, 'r+')
        try {
          fs.writeFileSync(snapshot, JSON.stringify(next, null, 2), 'utf8')
          fs.fchmodSync(snapshot, mode)
        } finally {
          fs.closeSync(snapshot)
        }
        fs.renameSync(tempFile, target)
      })
    })
  }

  function isExpired(entry: CacheEntry): boolean {
    if (entry.expiresAt === null) return false
    return Date.now() > entry.expiresAt
  }

  function addToTagIndex(data: StorageData, key: string, tags: string[]): void {
    for (const tag of tags) {
      if (!data.tagIndex[tag]) {
        data.tagIndex[tag] = []
      }
      if (!data.tagIndex[tag].includes(key)) {
        data.tagIndex[tag].push(key)
      }
    }
  }

  function removeFromTagIndex(data: StorageData, key: string, tags: string[]): void {
    for (const tag of tags) {
      if (data.tagIndex[tag]) {
        data.tagIndex[tag] = data.tagIndex[tag].filter((k) => k !== key)
        if (data.tagIndex[tag].length === 0) {
          delete data.tagIndex[tag]
        }
      }
    }
  }

  function removeEntry(data: StorageData, key: string, entry: CacheEntry): void {
    removeFromTagIndex(data, key, entry.tags)
    delete data.entries[key]
  }

  async function findEntry(key: string, returnExpired = false): Promise<CacheEntry | undefined> {
    const entry = readSnapshot().entries[key]
    if (!entry) return undefined
    if (returnExpired || !isExpired(entry)) return entry

    return mutate((data, commit) => {
      const latest = data.entries[key]
      if (!latest) return undefined
      if (!isExpired(latest)) return latest
      removeEntry(data, key, latest)
      commit()
      return undefined
    })
  }

  const get = async (key: string, options?: CacheGetOptions): Promise<CacheValue | null> => {
    const entry = await findEntry(key, options?.returnExpired)
    return entry ? entry.value : null
  }

  const set = async (key: string, value: CacheValue, options?: CacheSetOptions): Promise<void> => {
    await mutate((data, commit) => {
      const oldEntry = data.entries[key]
      if (oldEntry) {
        removeFromTagIndex(data, key, oldEntry.tags)
      }

      const ttl = options?.ttl ?? defaultTtl
      const tags = options?.tags || []
      const expiresAt = ttl ? Date.now() + ttl : null
      data.entries[key] = { key, value, tags, expiresAt, createdAt: Date.now() }
      addToTagIndex(data, key, tags)
      commit()
    })
  }

  const has = async (key: string): Promise<boolean> => (await findEntry(key)) !== undefined

  const deleteKey = async (key: string): Promise<boolean> => {
    return mutate((data, commit) => {
      const entry = data.entries[key]
      if (!entry) return false
      removeEntry(data, key, entry)
      commit()
      return true
    })
  }

  const deleteByTags = async (tags: string[]): Promise<number> => {
    return mutate((data, commit) => {
      const keysToDelete = new Set<string>()

      for (const tag of tags) {
        const keys = data.tagIndex[tag] || []
        for (const key of keys) {
          keysToDelete.add(key)
        }
      }

      for (const key of keysToDelete) {
        const entry = data.entries[key]
        if (entry) removeEntry(data, key, entry)
      }

      commit()
      return keysToDelete.size
    })
  }

  const clear = async (): Promise<number> => {
    return mutate((data, commit) => {
      const size = Object.keys(data.entries).length
      commit({ entries: {}, tagIndex: {} })
      return size
    })
  }

  const keys = async (pattern?: string): Promise<string[]> => {
    const data = readSnapshot()
    const allKeys = Object.keys(data.entries)

    if (!pattern) return allKeys

    return allKeys.filter((key) => matchCacheKeyPattern(key, pattern))
  }

  const stats = async (): Promise<{ size: number; expired: number }> => {
    const data = readSnapshot()
    const allEntries = Object.values(data.entries)

    let expired = 0
    for (const entry of allEntries) {
      if (isExpired(entry)) {
        expired++
      }
    }

    return { size: allEntries.length, expired }
  }

  const cleanup = async (): Promise<number> => {
    return mutate((data, commit) => {
      let removed = 0
      for (const [key, entry] of Object.entries(data.entries)) {
        if (isExpired(entry)) {
          removeEntry(data, key, entry)
          removed++
        }
      }

      if (removed > 0) commit()
      return removed
    })
  }

  return {
    get,
    set,
    has,
    delete: deleteKey,
    deleteByTags,
    clear,
    keys,
    stats,
    cleanup,
  }
}
