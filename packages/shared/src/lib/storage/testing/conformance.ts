/**
 * Reusable Jest conformance suite for StorageDriverInstance implementations.
 *
 * Spec: `.ai/specs/2026-12-08-pluggable-storage-providers.md`
 *
 * Exported from `@open-mercato/shared/lib/storage/testing`.
 */
import fs from 'node:fs/promises'
import { Readable } from 'node:stream'
import {
  isStorageDriverError,
  scrubStorageSecrets,
  type StorageDriverDefinition,
  type StorageDriverInstance,
} from '../storage-driver'

type JestMatchers = {
  toBe(expected: unknown): void
  toEqual(expected: unknown): void
  toContain(expected: unknown): void
  toBeGreaterThan(expected: number): void
  toBeDefined(): void
  toBeTruthy(): void
  toThrow(expected?: unknown): void
  resolves: {
    toBeUndefined(): Promise<void>
  }
  rejects: {
    toThrow(expected?: unknown): Promise<void>
  }
  not: JestMatchers
}

declare const describe: (name: string, fn: () => void) => void
declare const it: (name: string, fn: () => void | Promise<void>) => void
declare const beforeEach: (fn: () => void | Promise<void>) => void
declare const afterEach: (fn: () => void | Promise<void>) => void
declare const expect: (actual: unknown) => JestMatchers

export interface StorageDriverConformanceOptions {
  readonly name: string
  readonly createDriver: () => Promise<StorageDriverInstance> | StorageDriverInstance
  readonly cleanup?: () => Promise<void> | void
  readonly partitionCode?: string
  readonly orgId?: string
  readonly tenantId?: string
  readonly definition?: StorageDriverDefinition<unknown, Record<string, unknown>>
  /** Optional hook to test enterprise edition_unavailable gating when OM_ENABLE_ENTERPRISE_MODULES=false */
  readonly createWithEnterpriseDisabled?: () => Promise<StorageDriverInstance> | StorageDriverInstance
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export function describeStorageDriverContract(options: StorageDriverConformanceOptions): void {
  const partitionCode = options.partitionCode ?? 'conformance'
  const orgId = options.orgId ?? '11111111-1111-4111-8111-111111111111'
  const tenantId = options.tenantId ?? '22222222-2222-4222-8222-222222222222'

  describe(`StorageDriver conformance: ${options.name}`, () => {
    let driver: StorageDriverInstance

    beforeEach(async () => {
      driver = await options.createDriver()
    })

    afterEach(async () => {
      await driver?.close?.()
      await options.cleanup?.()
    })

    it('exposes contract key, providerId, and capabilities', () => {
      expect(typeof driver.key).toBe('string')
      expect(driver.key.length).toBeGreaterThan(0)
      expect(typeof driver.providerId).toBe('string')
      expect(driver.providerId).toContain('/')
      expect(typeof driver.capabilities.streamingUpload).toBe('boolean')
      expect(typeof driver.capabilities.streamingDownload).toBe('boolean')
      expect(typeof driver.capabilities.conditionalCreateOnly).toBe('boolean')
      expect(typeof driver.capabilities.signedUrls).toBe('boolean')
      expect(typeof driver.capabilities.listObjects).toBe('boolean')
      expect(typeof driver.capabilities.pendingUploadCleanup).toBe('boolean')
    })

    it('generates distinct tenant+org scoped storage paths', () => {
      const p1 = driver.prepareStoragePath({
        partitionCode,
        orgId,
        tenantId,
        fileName: 'report final (1).pdf',
      })
      const p2 = driver.prepareStoragePath({
        partitionCode,
        orgId,
        tenantId,
        fileName: 'report final (1).pdf',
      })
      expect(p1).not.toBe(p2)
      expect(p1).toContain(`org_${orgId}`)
      expect(p1).toContain(`tenant_${tenantId}`)
    })

    it('stores, reads, provides toLocalPath with cleanup, and deletes strictly', async () => {
      const payload = Buffer.from('hello-storage-conformance', 'utf8')
      const stored = await driver.store({
        partitionCode,
        orgId,
        tenantId,
        fileName: 'sample.txt',
        buffer: payload,
        contentType: 'text/plain',
      })
      expect(stored.storagePath.length).toBeGreaterThan(0)

      const readBack = await driver.read(partitionCode, stored.storagePath)
      expect(readBack.buffer.equals(payload)).toBe(true)

      const local = await driver.toLocalPath(partitionCode, stored.storagePath)
      try {
        const diskBytes = await fs.readFile(local.filePath)
        expect(diskBytes.equals(payload)).toBe(true)
      } finally {
        await local.cleanup()
      }

      await driver.deleteStrict(partitionCode, stored.storagePath)
      await expect(driver.delete(partitionCode, stored.storagePath)).resolves.toBeUndefined()

      let missingError: unknown
      try {
        await driver.read(partitionCode, stored.storagePath)
      } catch (err) {
        missingError = err
      }
      expect(missingError).toBeDefined()
      const errCode = isStorageDriverError(missingError)
        ? missingError.code
        : (missingError as { code?: string; name?: string })?.code ?? (missingError as { name?: string })?.name
      expect(['object_not_found', 'ENOENT', 'NoSuchKey', 'NotFound', 'BlobNotFound']).toContain(errCode)
    })

    it('enforces conditional create-only when supported', async () => {
      if (!driver.capabilities.conditionalCreateOnly) return
      const targetPath = driver.prepareStoragePath({
        partitionCode,
        orgId,
        tenantId,
        fileName: 'collision.txt',
      })
      await driver.store({
        partitionCode,
        orgId,
        tenantId,
        fileName: 'collision.txt',
        storagePath: targetPath,
        buffer: Buffer.from('first'),
      })

      let collisionErr: unknown
      try {
        await driver.store({
          partitionCode,
          orgId,
          tenantId,
          fileName: 'collision.txt',
          storagePath: targetPath,
          buffer: Buffer.from('second'),
        })
      } catch (err) {
        collisionErr = err
      }
      expect(collisionErr).toBeDefined()
      const errCode = isStorageDriverError(collisionErr)
        ? collisionErr.code
        : (collisionErr as { code?: string; name?: string })?.code ?? (collisionErr as { name?: string })?.name
      expect(['object_already_exists', 'EEXIST', 'PreconditionFailed', 'BlobAlreadyExists']).toContain(errCode)

      await driver.deleteStrict(partitionCode, targetPath)
    })

    it('supports storeStream and readStream when advertised', async () => {
      if (!driver.capabilities.streamingUpload || !driver.storeStream) return
      const expected = Buffer.from('streaming-payload-bytes-0123456789', 'utf8')
      const stored = await driver.storeStream({
        partitionCode,
        orgId,
        tenantId,
        fileName: 'stream.bin',
        stream: Readable.from([expected.subarray(0, 10), expected.subarray(10)]),
        contentType: 'application/octet-stream',
      })

      if (driver.capabilities.streamingDownload && driver.readStream) {
        const readStream = await driver.readStream(partitionCode, stored.storagePath)
        const streamed = await readStreamToBuffer(readStream)
        expect(streamed.equals(expected)).toBe(true)
      } else {
        const readBack = await driver.read(partitionCode, stored.storagePath)
        expect(readBack.buffer.equals(expected)).toBe(true)
      }

      await driver.deleteStrict(partitionCode, stored.storagePath)
    })

    it('supports scoped listObjects when advertised', async () => {
      if (!driver.capabilities.listObjects || !driver.listObjects) return
      const stored = await driver.store({
        partitionCode,
        orgId,
        tenantId,
        fileName: 'listed.txt',
        buffer: Buffer.from('listed'),
      })
      const prefix = stored.storagePath.slice(0, stored.storagePath.lastIndexOf('/') + 1)
      const listed = await driver.listObjects({ prefix, maxKeys: 50 })
      expect(listed.files.some((f) => f.key === stored.storagePath)).toBe(true)
      await driver.deleteStrict(partitionCode, stored.storagePath)
    })

    it('rejects path traversal on read/delete', async () => {
      await expect(driver.read(partitionCode, '../../etc/passwd')).rejects.toThrow()
      await expect(driver.deleteStrict(partitionCode, '../outside.txt')).rejects.toThrow()
    })

    it('passes probe when implemented', async () => {
      if (!driver.probe) return
      const result = await driver.probe()
      expect(result.ok).toBe(true)
    })

    it('scrubs secret sentinels from StorageDriverError messages', () => {
      const scrubbed = scrubStorageSecrets(
        'https://user:SENTINEL_PASS@storage.example/blob?sig=SENTINEL_SAS&X-Amz-Signature=SENTINEL_SIG AccountKey=SENTINEL_KEY;',
      )
      expect(scrubbed).not.toContain('SENTINEL_PASS')
      expect(scrubbed).not.toContain('SENTINEL_SAS')
      expect(scrubbed).not.toContain('SENTINEL_SIG')
      expect(scrubbed).not.toContain('SENTINEL_KEY')
    })

    if (options.createWithEnterpriseDisabled) {
      it('fails closed with edition_unavailable when OM_ENABLE_ENTERPRISE_MODULES is false', async () => {
        let err: unknown
        try {
          await options.createWithEnterpriseDisabled!()
        } catch (caught) {
          err = caught
        }
        expect(isStorageDriverError(err)).toBe(true)
        if (isStorageDriverError(err)) {
          expect(err.code).toBe('edition_unavailable')
        }
      })
    }
  })
}
