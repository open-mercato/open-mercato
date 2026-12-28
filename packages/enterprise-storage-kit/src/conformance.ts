/**
 * Enterprise Storage Driver conformance suite.
 *
 * Re-exports and extends `describeStorageDriverContract` from
 * `@open-mercato/shared/lib/storage/testing` with Enterprise security &
 * operational invariants (tenant-scope isolation, 0600/0700 temp-file cleanup,
 * SSRF endpoint refusal, custody-file refusal, signed URLs, and pending upload
 * cleanup).
 */
import fs from 'node:fs/promises'
import {
  isStorageDriverError,
  type StorageDriverInstance,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  describeStorageDriverContract as baseDescribeStorageDriverContract,
  type StorageDriverConformanceOptions,
} from '@open-mercato/shared/lib/storage/testing'

export type { StorageDriverConformanceOptions }

export interface EnterpriseStorageDriverConformanceOptions extends StorageDriverConformanceOptions {
  /** Foreign tenant object key used to verify fail-closed cross-tenant rejection. */
  readonly foreignTenantStoragePath?: string
  /** When true, asserts `toLocalPath` materializes a `0600` temp file that disappears after `cleanup()`. */
  readonly verifyTempFileCleanup?: boolean
  /** Optional hook expected to fail closed with `StorageDriverError('unsafe_endpoint')`. */
  readonly createWithUnsafeEndpoint?: () => Promise<StorageDriverInstance> | StorageDriverInstance
  /** Optional hook expected to fail closed with `StorageDriverError('custody_permissions_unsafe')`. */
  readonly createWithUnsafeCustodyFile?: () => Promise<StorageDriverInstance> | StorageDriverInstance
}

function describeEnterpriseExtensions(options: EnterpriseStorageDriverConformanceOptions): void {
  const partitionCode = options.partitionCode ?? 'conformance'
  const orgId = options.orgId ?? '11111111-1111-4111-8111-111111111111'
  const tenantId = options.tenantId ?? '22222222-2222-4222-8222-222222222222'

  const hasExtensions =
    Boolean(options.foreignTenantStoragePath) ||
    Boolean(options.verifyTempFileCleanup) ||
    Boolean(options.createWithUnsafeEndpoint) ||
    Boolean(options.createWithUnsafeCustodyFile)

  if (!hasExtensions) return

  describe(`Enterprise StorageDriver security conformance: ${options.name}`, () => {
    let driver: StorageDriverInstance

    beforeEach(async () => {
      driver = await options.createDriver()
    })

    afterEach(async () => {
      await driver?.close?.()
      await options.cleanup?.()
    })

    if (options.foreignTenantStoragePath) {
      it('rejects cross-tenant read and delete with scope_violation', async () => {
        const foreignKey = options.foreignTenantStoragePath!
        let readErr: unknown
        try {
          await driver.read(partitionCode, foreignKey)
        } catch (err) {
          readErr = err
        }
        expect(isStorageDriverError(readErr)).toBe(true)
        if (isStorageDriverError(readErr)) {
          expect(readErr.code).toBe('scope_violation')
        }

        let deleteErr: unknown
        try {
          await driver.deleteStrict(partitionCode, foreignKey)
        } catch (err) {
          deleteErr = err
        }
        expect(isStorageDriverError(deleteErr)).toBe(true)
        if (isStorageDriverError(deleteErr)) {
          expect(deleteErr.code).toBe('scope_violation')
        }
      })
    }

    if (options.verifyTempFileCleanup) {
      it('materializes toLocalPath with 0600 permissions and deletes temp file on cleanup()', async () => {
        const stored = await driver.store({
          partitionCode,
          orgId,
          tenantId,
          fileName: 'custody-temp.txt',
          buffer: Buffer.from('temp-cleanup-check', 'utf8'),
          contentType: 'text/plain',
        })
        const local = await driver.toLocalPath(partitionCode, stored.storagePath)
        try {
          const stat = await fs.lstat(local.filePath)
          expect(stat.isFile()).toBe(true)
          expect(stat.mode & 0o177).toBe(0)
        } finally {
          await local.cleanup()
        }
        await expect(fs.lstat(local.filePath)).rejects.toThrow()
        await driver.deleteStrict(partitionCode, stored.storagePath)
      })
    }

    if (options.createWithUnsafeEndpoint) {
      it('fails closed with unsafe_endpoint for internal/metadata endpoints', async () => {
        let err: unknown
        try {
          await options.createWithUnsafeEndpoint!()
        } catch (caught) {
          err = caught
        }
        expect(isStorageDriverError(err)).toBe(true)
        if (isStorageDriverError(err)) {
          expect(err.code).toBe('unsafe_endpoint')
        }
      })
    }

    if (options.createWithUnsafeCustodyFile) {
      it('fails closed with custody_permissions_unsafe for loose/symlink custody files', async () => {
        let err: unknown
        try {
          await options.createWithUnsafeCustodyFile!()
        } catch (caught) {
          err = caught
        }
        expect(isStorageDriverError(err)).toBe(true)
        if (isStorageDriverError(err)) {
          expect(err.code).toBe('custody_permissions_unsafe')
        }
      })
    }
  })
}

export function describeStorageDriverContract(
  options: EnterpriseStorageDriverConformanceOptions,
): void {
  baseDescribeStorageDriverContract(options)
  describeEnterpriseExtensions(options)
}

export function describeEnterpriseStorageDriverContract(
  options: EnterpriseStorageDriverConformanceOptions,
): void {
  describeStorageDriverContract({
    verifyTempFileCleanup: true,
    ...options,
  })
}
