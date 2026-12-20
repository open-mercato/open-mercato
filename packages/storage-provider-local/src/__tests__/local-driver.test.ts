/** @jest-environment node */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  defineStorageProviderRegistration,
  isStorageDriverError,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
  validateStorageDriverPackageMetadata,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  resetStorageHostForTests,
  resolveStorageProvider,
} from '@open-mercato/shared/lib/storage/storage-host'
import { createStorageProviderService } from '@open-mercato/shared/lib/storage/storage-service'
import { describeStorageDriverContract } from '@open-mercato/shared/lib/storage/testing'
import packageMetadata from '../../package.json'
import localStorageDriver, {
  LOCAL_STORAGE_CAPABILITIES,
  LOCAL_STORAGE_DRIVER_KEY,
  LOCAL_STORAGE_PROVIDER_ID,
  LocalStorageDriver,
  resolveContainedPath,
  resolvePartitionEnvKey,
  resolvePartitionRoot,
  resolveStorageRoot,
} from '../index'

const noopLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

let conformanceTempDir: string | null = null

describeStorageDriverContract({
  name: '@open-mercato/storage-provider-local',
  partitionCode: 'conformance',
  definition: localStorageDriver,
  createDriver: async () => {
    conformanceTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-local-storage-conformance-'))
    return localStorageDriver.create(
      {
        settings: { storageRoot: conformanceTempDir },
        config: {},
        rawConfig: {},
      },
      {
        logger: noopLogger,
        env: {},
        partitionCode: 'conformance',
      },
    )
  },
  cleanup: async () => {
    if (conformanceTempDir) {
      await fs.rm(conformanceTempDir, { recursive: true, force: true })
      conformanceTempDir = null
    }
  },
})

describe('@open-mercato/storage-provider-local unit tests', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-local-storage-unit-'))
  })

  afterEach(async () => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  describe('package metadata and driver definition', () => {
    it('passes static openMercato.storageDriver metadata validation', () => {
      const validated = validateStorageDriverPackageMetadata(packageMetadata)
      expect(validated.packageName).toBe('@open-mercato/storage-provider-local')
      expect(validated.driver.contractVersion).toBe(1)
      expect(validated.driver.id).toBe(LOCAL_STORAGE_PROVIDER_ID)
      expect(validated.driver.driverKey).toBe(LOCAL_STORAGE_DRIVER_KEY)
      expect(validated.driver.mode).toBe('local')
      expect(validated.driver.edition).toBe('oss')
      expect(validated.driver.labelKey).toBe('attachments.storageProviders.local.label')
      expect(validated.driver.defaultLabel).toBe('Local filesystem')
      expect(validated.driver.credentialModes).toEqual(['none'])
      expect(validated.driver.capabilities).toEqual(LOCAL_STORAGE_CAPABILITIES)
    })

    it('rejects relative storageRoot in settingsSchema and secret keys in configSchema', () => {
      const badSettings = localStorageDriver.settingsSchema.safeParse({
        storageRoot: 'relative/path',
      })
      expect(badSettings.success).toBe(false)

      const okSettings = localStorageDriver.settingsSchema.safeParse({
        storageRoot: tmpDir,
      })
      expect(okSettings.success).toBe(true)

      const badConfig = localStorageDriver.configSchema.safeParse({
        secretAccessKey: 'should-never-be-accepted',
      })
      expect(badConfig.success).toBe(false)
    })

    it('integrates end-to-end with storage-host and createStorageProviderService', async () => {
      const registration = defineStorageProviderRegistration({
        packageMetadata,
        load: async () => localStorageDriver,
        settings: (env = {}) => ({
          storageRoot: env.STORAGE_LOCAL_ROOT?.trim() || env.ATTACHMENTS_STORAGE_ROOT?.trim() || undefined,
        }),
      })
      registerStorageProviderManifest([registration])

      const env = {
        STORAGE_LOCAL_ROOT: tmpDir,
        STORAGE_PUBLIC_URL_SECRET: 'unit-test-public-url-secret-value-0123456789',
      }

      const resolved = await resolveStorageProvider('open-mercato/local', { env })
      expect(resolved.key).toBe('local')
      expect(resolved.providerId).toBe('open-mercato/local')

      const service = createStorageProviderService({ env })
      const scope = {
        tenantId: '22222222-2222-4222-8222-222222222222',
        organizationId: '11111111-1111-4111-8111-111111111111',
      }
      const client = await service.forDefault({ scope })

      const uploaded = await client.putObject({
        namespace: 'invoices',
        fileName: 'inv-001.pdf',
        buffer: Buffer.from('pdf-bytes'),
        contentType: 'application/pdf',
      })
      expect(uploaded.providerKey).toBe('local')
      expect(uploaded.publicUrl).toBeUndefined()

      const readBack = await client.getObject({ namespace: 'invoices', key: uploaded.key })
      expect(readBack.buffer.toString('utf8')).toBe('pdf-bytes')

      const listed = await client.listObjects({ namespace: 'invoices' })
      expect(listed.files.some((entry) => entry.key === uploaded.key)).toBe(true)

      await expect(
        client.getSignedUrl({ key: uploaded.key, operation: 'download' }),
      ).rejects.toMatchObject({ code: 'capability_unsupported' })

      const publicAsset = await client.putObject({
        namespace: 'banners',
        fileName: 'hero.webp',
        buffer: Buffer.from('webp-bytes'),
        contentType: 'image/webp',
        visibility: 'public',
      })
      expect(publicAsset.publicUrl).toMatch(/^\/api\/storage-providers\/public\//)

      await client.deleteObject({ namespace: 'invoices', key: uploaded.key })
      await expect(
        client.getObject({ namespace: 'invoices', key: uploaded.key }),
      ).rejects.toMatchObject({ code: 'object_not_found' })
    })
  })

  describe('resolveStorageRoot and resolvePartitionRoot', () => {
    it('prefers STORAGE_LOCAL_ROOT over legacy ATTACHMENTS_STORAGE_ROOT', () => {
      const localRoot = path.join(tmpDir, 'new-root')
      const legacyRoot = path.join(tmpDir, 'legacy-root')
      expect(
        resolveStorageRoot({
          env: {
            STORAGE_LOCAL_ROOT: localRoot,
            ATTACHMENTS_STORAGE_ROOT: legacyRoot,
          },
        }),
      ).toBe(path.resolve(localRoot))
    })

    it('falls back to legacy ATTACHMENTS_STORAGE_ROOT when STORAGE_LOCAL_ROOT is unset', () => {
      const legacyRoot = path.join(tmpDir, 'legacy-root')
      expect(
        resolveStorageRoot({
          env: {
            ATTACHMENTS_STORAGE_ROOT: legacyRoot,
          },
        }),
      ).toBe(path.resolve(legacyRoot))
    })

    it('rejects relative STORAGE_LOCAL_ROOT and ATTACHMENTS_STORAGE_ROOT', () => {
      expect(() =>
        resolveStorageRoot({ env: { STORAGE_LOCAL_ROOT: 'relative/dir' } }),
      ).toThrow(/must be an absolute path/)
      expect(() =>
        resolveStorageRoot({ env: { ATTACHMENTS_STORAGE_ROOT: './relative/dir' } }),
      ).toThrow(/must be an absolute path/)
    })

    it('resolves ATTACHMENTS_PARTITION_<UPPER_SNAKE_CODE>_ROOT overrides', () => {
      expect(resolvePartitionEnvKey('productMedia')).toBe('ATTACHMENTS_PARTITION_PRODUCT_MEDIA_ROOT')
      expect(resolvePartitionEnvKey('data-exit')).toBe('ATTACHMENTS_PARTITION_DATA_EXIT_ROOT')

      const overrideDir = path.join(tmpDir, 'custom-media')
      expect(
        resolvePartitionRoot('productMedia', {
          storageRoot: tmpDir,
          env: {
            ATTACHMENTS_PARTITION_PRODUCT_MEDIA_ROOT: overrideDir,
          },
        }),
      ).toBe(path.resolve(overrideDir))
    })

    it('rejects traversal in partitionCode', () => {
      let caught: unknown
      try {
        resolvePartitionRoot('../escape', { storageRoot: tmpDir })
      } catch (error) {
        caught = error
      }
      expect(isStorageDriverError(caught)).toBe(true)
      if (isStorageDriverError(caught)) {
        expect(caught.code).toBe('path_traversal')
      }
    })
  })

  describe('resolveContainedPath', () => {
    it('strips leading slashes for clean relative paths', () => {
      expect(resolveContainedPath(tmpDir, '///org_a/tenant_b/file.txt')).toBe(
        path.join(tmpDir, 'org_a', 'tenant_b', 'file.txt'),
      )
    })

    it.each([
      '../../etc/passwd',
      '../outside.txt',
      'org_a/../../etc/passwd',
      './file.txt',
      '',
      '///',
      'org_a/tenant_b/file\0.txt',
    ])('rejects traversal or invalid path "%s" with path_traversal', (badPath) => {
      let caught: unknown
      try {
        resolveContainedPath(tmpDir, badPath)
      } catch (error) {
        caught = error
      }
      expect(isStorageDriverError(caught)).toBe(true)
      if (isStorageDriverError(caught)) {
        expect(caught.code).toBe('path_traversal')
      }
    })

    it('rejects paths escaping a narrower containmentRoot', () => {
      const publicSubdir = path.join(tmpDir, 'public')
      expect(() =>
        resolveContainedPath(tmpDir, 'private/secret.txt', publicSubdir),
      ).toThrow(/escapes its containment root/)
    })
  })

  describe('error mapping and cleanup semantics', () => {
    it('maps EEXIST to StorageDriverError("object_already_exists") on store and storeStream', async () => {
      const driver = new LocalStorageDriver({ storageRoot: tmpDir, partitionCode: 'docs' })
      const storagePath = driver.prepareStoragePath({
        partitionCode: 'docs',
        orgId: 'org-1',
        tenantId: 'tenant-1',
        fileName: 'dup.txt',
      })

      await driver.store({
        partitionCode: 'docs',
        orgId: 'org-1',
        tenantId: 'tenant-1',
        fileName: 'dup.txt',
        storagePath,
        buffer: Buffer.from('v1'),
      })

      let storeErr: unknown
      try {
        await driver.store({
          partitionCode: 'docs',
          orgId: 'org-1',
          tenantId: 'tenant-1',
          fileName: 'dup.txt',
          storagePath,
          buffer: Buffer.from('v2'),
        })
      } catch (error) {
        storeErr = error
      }
      expect(isStorageDriverError(storeErr)).toBe(true)
      if (isStorageDriverError(storeErr)) {
        expect(storeErr.code).toBe('object_already_exists')
      }

      let streamErr: unknown
      try {
        await driver.storeStream({
          partitionCode: 'docs',
          orgId: 'org-1',
          tenantId: 'tenant-1',
          fileName: 'dup.txt',
          storagePath,
          stream: Readable.from([Buffer.from('v3')]),
        })
      } catch (error) {
        streamErr = error
      }
      expect(isStorageDriverError(streamErr)).toBe(true)
      if (isStorageDriverError(streamErr)) {
        expect(streamErr.code).toBe('object_already_exists')
      }
    })

    it('removes partial file when storeStream source stream errors mid-flight', async () => {
      const driver = new LocalStorageDriver({ storageRoot: tmpDir, partitionCode: 'docs' })
      const storagePath = 'org_org-1/tenant_tenant-1/partial.bin'
      const failingStream = new Readable({
        read() {
          this.push(Buffer.from('partial-chunk'))
          this.destroy(new Error('source aborted'))
        },
      })

      await expect(
        driver.storeStream({
          partitionCode: 'docs',
          orgId: 'org-1',
          tenantId: 'tenant-1',
          fileName: 'partial.bin',
          storagePath,
          stream: failingStream,
        }),
      ).rejects.toThrow()

      await expect(driver.read('docs', storagePath)).rejects.toMatchObject({
        code: 'object_not_found',
      })
    })

    it('maps ENOENT on read and readStream to StorageDriverError("object_not_found")', async () => {
      const driver = new LocalStorageDriver({ storageRoot: tmpDir, partitionCode: 'docs' })

      let readErr: unknown
      try {
        await driver.read('docs', 'org_a/tenant_b/missing.txt')
      } catch (error) {
        readErr = error
      }
      expect(isStorageDriverError(readErr)).toBe(true)
      if (isStorageDriverError(readErr)) {
        expect(readErr.code).toBe('object_not_found')
      }

      let streamErr: unknown
      try {
        await driver.readStream('docs', 'org_a/tenant_b/missing.txt')
      } catch (error) {
        streamErr = error
      }
      expect(isStorageDriverError(streamErr)).toBe(true)
      if (isStorageDriverError(streamErr)) {
        expect(streamErr.code).toBe('object_not_found')
      }
    })

    it('keeps real file intact after toLocalPath().cleanup() and supports deletePendingUpload()', async () => {
      const driver = new LocalStorageDriver({ storageRoot: tmpDir, partitionCode: 'docs' })
      const stored = await driver.store({
        partitionCode: 'docs',
        orgId: 'org-1',
        tenantId: 'tenant-1',
        fileName: 'keep.txt',
        buffer: Buffer.from('keep-me'),
      })

      const local = await driver.toLocalPath('docs', stored.storagePath)
      await local.cleanup()
      const stillThere = await driver.read('docs', stored.storagePath)
      expect(stillThere.buffer.toString('utf8')).toBe('keep-me')

      await driver.deletePendingUpload('docs', stored.storagePath)
      await expect(driver.read('docs', stored.storagePath)).rejects.toMatchObject({
        code: 'object_not_found',
      })
      // Idempotent on already-deleted path
      await expect(driver.deletePendingUpload('docs', stored.storagePath)).resolves.toBeUndefined()
    })

    it('rejects symlink pointing outside containment root on read and readStream', async () => {
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-local-outside-'))
      try {
        const outsideFile = path.join(outsideDir, 'secret.txt')
        await fs.writeFile(outsideFile, 'top-secret')

        const partitionDir = path.join(tmpDir, 'docs', 'org_1', 'tenant_1')
        await fs.mkdir(partitionDir, { recursive: true })
        await fs.symlink(outsideFile, path.join(partitionDir, 'escape-link.txt'))

        const driver = new LocalStorageDriver({ storageRoot: tmpDir, partitionCode: 'docs' })
        await expect(
          driver.read('docs', 'org_1/tenant_1/escape-link.txt'),
        ).rejects.toMatchObject({ code: 'path_traversal' })
        await expect(
          driver.readStream('docs', 'org_1/tenant_1/escape-link.txt'),
        ).rejects.toMatchObject({ code: 'path_traversal' })
      } finally {
        await fs.rm(outsideDir, { recursive: true, force: true })
      }
    })

    it('rejects intermediate symlinked ancestor directories on store, storeStream, read, and deleteStrict', async () => {
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-local-ancestor-outside-'))
      try {
        const outsideVictim = path.join(outsideDir, 'victim.txt')
        await fs.writeFile(outsideVictim, 'must-not-touch')

        const partitionDir = path.join(tmpDir, 'docs', 'org_1')
        await fs.mkdir(partitionDir, { recursive: true })
        await fs.symlink(outsideDir, path.join(partitionDir, 'tenant_1'))

        const driver = new LocalStorageDriver({ storageRoot: tmpDir, partitionCode: 'docs' })
        await expect(
          driver.store({
            partitionCode: 'docs',
            orgId: '1',
            tenantId: '1',
            fileName: 'new.txt',
            storagePath: 'org_1/tenant_1/nested/new.txt',
            buffer: Buffer.from('pwn'),
          }),
        ).rejects.toMatchObject({ code: 'path_traversal' })

        await expect(
          driver.storeStream({
            partitionCode: 'docs',
            orgId: '1',
            tenantId: '1',
            fileName: 'stream.txt',
            storagePath: 'org_1/tenant_1/nested/stream.txt',
            stream: Readable.from([Buffer.from('pwn')]),
          }),
        ).rejects.toMatchObject({ code: 'path_traversal' })

        await expect(
          driver.deleteStrict('docs', 'org_1/tenant_1/victim.txt'),
        ).rejects.toMatchObject({ code: 'path_traversal' })

        // Outside directory and victim file remain completely untouched
        expect(await fs.readFile(outsideVictim, 'utf8')).toBe('must-not-touch')
        await expect(fs.stat(path.join(outsideDir, 'nested'))).rejects.toThrow()
      } finally {
        await fs.rm(outsideDir, { recursive: true, force: true })
      }
    })
  })

  describe('listObjects()', () => {
    it('paginates deterministically and ignores symlinks outside root and broken symlinks', async () => {
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-local-list-outside-'))
      try {
        const outsideFile = path.join(outsideDir, 'outside.txt')
        await fs.writeFile(outsideFile, 'do-not-list')

        const driver = new LocalStorageDriver({ storageRoot: tmpDir, partitionCode: 'docs' })
        const prefix = 'org_org-1/tenant_tenant-1/'

        for (const name of ['a.txt', 'b.txt', 'c.txt']) {
          await driver.store({
            partitionCode: 'docs',
            orgId: 'org-1',
            tenantId: 'tenant-1',
            fileName: name,
            storagePath: `${prefix}${name}`,
            buffer: Buffer.from(`content-${name}`),
          })
        }

        const scopedDir = path.join(tmpDir, 'docs', 'org_org-1', 'tenant_tenant-1')
        await fs.symlink(outsideFile, path.join(scopedDir, 'evil-file-link.txt'))
        await fs.symlink(outsideDir, path.join(scopedDir, 'evil-dir-link'))
        await fs.symlink(path.join(scopedDir, 'does-not-exist.txt'), path.join(scopedDir, 'broken-link.txt'))

        const page1 = await driver.listObjects({ prefix, maxKeys: 2 })
        expect(page1.files.map((f) => f.key)).toEqual([`${prefix}a.txt`, `${prefix}b.txt`])
        expect(page1.truncated).toBe(true)
        expect(page1.nextContinuationToken).toBeDefined()

        const page2 = await driver.listObjects({
          prefix,
          maxKeys: 2,
          continuationToken: page1.nextContinuationToken,
        })
        expect(page2.files.map((f) => f.key)).toEqual([`${prefix}c.txt`])
        expect(page2.truncated).toBe(false)
        expect(page2.nextContinuationToken).toBeUndefined()
      } finally {
        await fs.rm(outsideDir, { recursive: true, force: true })
      }
    })

    it('rejects traversal in listObjects prefix', async () => {
      const driver = new LocalStorageDriver({ storageRoot: tmpDir, partitionCode: 'docs' })
      await expect(driver.listObjects({ prefix: '../etc/' })).rejects.toMatchObject({
        code: 'path_traversal',
      })
      await expect(driver.listObjects({ prefix: '/etc/' })).rejects.toMatchObject({
        code: 'path_traversal',
      })
    })
  })

  describe('probe()', () => {
    it('succeeds on an accessible root without mutating user data or creating missing subdirs', async () => {
      const nonExistentSubdir = path.join(tmpDir, 'not-created-yet')
      const driver = new LocalStorageDriver({ storageRoot: nonExistentSubdir, partitionCode: 'docs' })

      const result = await driver.probe()
      expect(result).toEqual({ ok: true })
      await expect(fs.access(nonExistentSubdir)).rejects.toThrow()
    })

    it('fails cleanly when the configured root is a regular file', async () => {
      const filePath = path.join(tmpDir, 'not-a-dir')
      await fs.writeFile(filePath, 'plain-file')
      const driver = new LocalStorageDriver({ storageRoot: filePath })

      const result = await driver.probe()
      expect(result.ok).toBe(false)
      expect(result.code).toBe('probe_failed')
    })

    it('returns timeout when AbortSignal is already aborted', async () => {
      const driver = new LocalStorageDriver({ storageRoot: tmpDir })
      const controller = new AbortController()
      controller.abort()

      const result = await driver.probe(controller.signal)
      expect(result.ok).toBe(false)
      expect(result.code).toBe('timeout')
    })
  })
})
