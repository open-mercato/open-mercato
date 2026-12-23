/** @jest-environment node */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createContainer, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  StorageDriverError,
  defineStorageDriver,
  defineStorageProviderRegistration,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
} from '@open-mercato/shared/lib/storage/storage-driver'
import { resetStorageHostForTests } from '@open-mercato/shared/lib/storage/storage-host'
import {
  STORAGE_PROVIDER_SERVICE_DI_KEY,
  type StorageProviderService,
} from '@open-mercato/shared/lib/storage/storage-service'
import { register } from '../di'

function makeTestLocalRegistration(rootDir: string) {
  const capabilities = {
    streamingUpload: true,
    streamingDownload: true,
    conditionalCreateOnly: true,
    signedUrls: false,
    listObjects: true,
    pendingUploadCleanup: true,
  }
  const definition = defineStorageDriver({
    contractVersion: 1,
    id: 'open-mercato/local',
    driverKey: 'local',
    mode: 'local',
    edition: 'oss',
    capabilities,
    settingsSchema: { safeParse: (v) => ({ success: true, data: v }) },
    configSchema: { safeParse: (v) => ({ success: true, data: (v ?? {}) as Record<string, unknown> }) },
    validateConfig: () => true,
    create: () => ({
      key: 'local',
      providerId: 'open-mercato/local',
      capabilities,
      prepareStoragePath: ({ orgId, tenantId, fileName }) => `org_${orgId}/tenant_${tenantId}/${fileName}`,
      async store({ storagePath, buffer, fileName }) {
        const key = storagePath ?? fileName
        const full = path.join(rootDir, key)
        await fs.mkdir(path.dirname(full), { recursive: true })
        await fs.writeFile(full, buffer, { flag: 'wx' })
        return { storagePath: key }
      },
      async read(_pc, key) {
        try {
          return { buffer: await fs.readFile(path.join(rootDir, key)) }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            throw new StorageDriverError('object_not_found', 'Missing')
          }
          throw err
        }
      },
      async delete(_pc, key) {
        await fs.rm(path.join(rootDir, key), { force: true })
      },
      async deleteStrict(_pc, key) {
        await fs.rm(path.join(rootDir, key), { force: true })
      },
      async toLocalPath(_pc, key) {
        return { filePath: path.join(rootDir, key), cleanup: async () => undefined }
      },
    }),
  })

  return defineStorageProviderRegistration({
    packageMetadata: {
      name: '@open-mercato/storage-provider-local',
      version: '0.11.0',
      openMercato: {
        storageDriver: {
          contractVersion: 1,
          id: 'open-mercato/local',
          driverKey: 'local',
          mode: 'local',
          edition: 'oss',
          credentialModes: ['none'],
          capabilities,
        },
      },
    },
    load: async () => definition,
  })
}

describe('attachments DI storageProviderService registration', () => {
  let tmpRoot: string
  const prevSecret = process.env.STORAGE_PUBLIC_URL_SECRET
  const scope = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
  }

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'om-stg-di-'))
    process.env.STORAGE_PUBLIC_URL_SECRET = 'test-storage-public-secret-key-32-chars'
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
    registerStorageProviderManifest([makeTestLocalRegistration(tmpRoot)])
  })

  afterEach(async () => {
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
    if (prevSecret === undefined) delete process.env.STORAGE_PUBLIC_URL_SECRET
    else process.env.STORAGE_PUBLIC_URL_SECRET = prevSecret
    await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  it('registers storageProviderService in DI and executes scoped put/get/publicUrl/delete with quota hooks', async () => {
    const reserve = jest.fn(async () => ({ id: 'res-1', leaseToken: 'lease-1', expiresAt: new Date() }))
    const beginStorage = jest.fn(async () => undefined)
    const markStored = jest.fn(async () => undefined)
    const completeStandalone = jest.fn(async () => undefined)
    const release = jest.fn(async () => undefined)

    const mockEm = {
      findOne: jest.fn(async () => ({
        code: 'exports',
        storageDriver: 'local',
        configJson: null,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })),
    } as unknown as EntityManager

    const container = createContainer()
    container.register({
      em: asValue(mockEm),
      dataEngine: asValue({}),
      eventBus: asValue({}),
    })
    register(container as never)
    container.register({
      attachmentQuotaService: asValue({
        reserve,
        beginStorage,
        markStored,
        completeStandalone,
        release,
      }),
    })

    const storage = container.resolve<StorageProviderService>(STORAGE_PROVIDER_SERVICE_DI_KEY)
    expect(storage.getDefaultProviderKey()).toBe('local')
    expect(storage.listProviders().some((p) => p.driverKey === 'local' && p.status === 'ready')).toBe(true)

    const client = await storage.forDefault({ scope })
    const uploaded = await client.putObject({
      namespace: 'sales_invoices',
      fileName: 'inv-100.txt',
      buffer: Buffer.from('invoice-body'),
      contentType: 'text/plain',
      visibility: 'public',
    })

    expect(uploaded.providerKey).toBe('local')
    expect(uploaded.publicUrl).toMatch(/^\/api\/storage-providers\/public\/[^/]+\/inv-100\.txt$/)
    expect(reserve).toHaveBeenCalledTimes(1)
    expect(beginStorage).toHaveBeenCalledWith('res-1', 'lease-1')
    expect(markStored).toHaveBeenCalledWith('res-1', 'lease-1')
    expect(completeStandalone).toHaveBeenCalledWith('res-1', 'lease-1', 12)

    const readBack = await client.getObject({ key: uploaded.key })
    expect(readBack.buffer.toString('utf8')).toBe('invoice-body')

    const viaObject = await storage.forObject({ providerKey: 'local', key: uploaded.key }, scope)
    const readViaObject = await viaObject.getObject({ key: uploaded.key })
    expect(readViaObject.buffer.toString('utf8')).toBe('invoice-body')

    const viaPartition = await storage.forPartition('exports', scope)
    expect(viaPartition.providerKey).toBe('local')

    await client.deleteObject({ key: uploaded.key })
  })
})
