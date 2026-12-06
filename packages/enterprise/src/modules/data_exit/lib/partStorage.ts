import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'
import { DATA_EXIT_STORAGE_PARTITION } from './constants'
import { DataExitError } from './tableJsonExporter'
import type { SealedPart } from './zipPartWriter'

export type PartStorageDriver = {
  store(payload: {
    partitionCode: string
    orgId: string | null
    tenantId: string | null
    fileName: string
    buffer: Buffer
  }): Promise<{ storagePath: string }>
  storeStream?(payload: {
    partitionCode: string
    orgId: string | null
    tenantId: string | null
    fileName: string
    stream: Readable
    contentType?: string
  }): Promise<{ storagePath: string }>
  read(partitionCode: string, storagePath: string): Promise<{ buffer: Buffer }>
  readStream?(partitionCode: string, storagePath: string): Promise<Readable>
  deleteStrict?(partitionCode: string, storagePath: string): Promise<void>
  delete(partitionCode: string, storagePath: string): Promise<void>
}

export type PartStorage = {
  upload(runId: string, scope: DataExitScope, part: SealedPart): Promise<string>
  open(scope: DataExitScope, storageKey: string): Promise<Readable>
  remove(scope: DataExitScope, storageKey: string): Promise<void>
}

export type PartStorageDeps = {
  resolveDriver: (scope: DataExitScope) => Promise<PartStorageDriver>
  maxAttempts?: number
  backoffMs?: number
  warn?: (message: string) => void
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function storedPartFileName(runId: string, seq: number, fileName: string): string {
  return `data-exit-${runId}-${seq}-${fileName}`
}

export function createPartStorage(deps: PartStorageDeps): PartStorage {
  const maxAttempts = deps.maxAttempts ?? 3
  const backoffMs = deps.backoffMs ?? 1000
  let warned = false

  async function uploadOnce(runId: string, scope: DataExitScope, part: SealedPart): Promise<string> {
    const driver = await deps.resolveDriver(scope)
    const base = {
      partitionCode: DATA_EXIT_STORAGE_PARTITION,
      orgId: scope.organizationId,
      tenantId: scope.tenantId,
      fileName: storedPartFileName(runId, part.seq, part.fileName),
    }
    if (typeof driver.storeStream === 'function') {
      const stored = await driver.storeStream({ ...base, stream: createReadStream(part.filePath), contentType: 'application/zip' })
      return stored.storagePath
    }
    if (!warned) {
      warned = true
      deps.warn?.('Storage driver has no storeStream; uploading data exit parts from a buffer')
    }
    const stored = await driver.store({ ...base, buffer: await fs.readFile(part.filePath) })
    return stored.storagePath
  }

  return {
    async upload(runId, scope, part) {
      let lastError: unknown = null
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await uploadOnce(runId, scope, part)
        } catch (error) {
          lastError = error
          if (attempt < maxAttempts) await sleep(backoffMs * 2 ** (attempt - 1))
        }
      }
      throw new DataExitError('storage_unavailable', lastError instanceof Error ? `[internal] ${lastError.message}` : undefined)
    },
    async open(scope, storageKey) {
      const driver = await deps.resolveDriver(scope)
      if (typeof driver.readStream === 'function') return driver.readStream(DATA_EXIT_STORAGE_PARTITION, storageKey)
      const { buffer } = await driver.read(DATA_EXIT_STORAGE_PARTITION, storageKey)
      return Readable.from([buffer])
    },
    async remove(scope, storageKey) {
      const driver = await deps.resolveDriver(scope)
      if (typeof driver.deleteStrict === 'function') {
        await driver.deleteStrict(DATA_EXIT_STORAGE_PARTITION, storageKey)
        return
      }
      await driver.delete(DATA_EXIT_STORAGE_PARTITION, storageKey)
    },
  }
}
