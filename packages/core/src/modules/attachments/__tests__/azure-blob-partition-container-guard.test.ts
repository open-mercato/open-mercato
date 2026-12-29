/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import {
  defineStorageProviderRegistration,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  resetStorageHostForTests,
  validatePartitionProviderConfig,
} from '@open-mercato/shared/lib/storage/storage-host'
import azureBlobPackageJson from '@open-mercato/enterprise-storage-azure-blob/package.json'
import azureBlobDriverDefinition, {
  AzureBlobStorageDriver,
  readAzureBlobSettingsFromEnv,
} from '@open-mercato/enterprise-storage-azure-blob'
import { StorageDriverFactory } from '@open-mercato/core/modules/attachments/lib/drivers/driverFactory'
import { AttachmentStorageConfigurationError } from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'

describe('Security #14665: Azure Blob partition container override guard', () => {
  const originalEnv = { ...process.env }
  const testAccountKey = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
  const scope = {
    tenantId: '22222222-2222-4222-8222-222222222222',
    organizationId: '11111111-1111-4111-8111-111111111111',
  }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ATTACHMENT_STORAGE_POLICY: 'legacy',
      OM_STORAGE_AZURE_CONTAINER: 'operator-default-container',
      OM_STORAGE_AZURE_ACCOUNT_NAME: 'operatoracct',
      OM_STORAGE_AZURE_ACCOUNT_KEY: testAccountKey,
    }
    delete process.env.OM_STORAGE_AZURE_ALLOWED_CONTAINERS
    delete process.env.OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS
    delete process.env.OM_STORAGE_AZURE_BLOB_CONTAINER
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()

    registerStorageProviderManifest([
      defineStorageProviderRegistration({
        packageMetadata: azureBlobPackageJson,
        load: async () => azureBlobDriverDefinition,
        settings: (env = process.env) => readAzureBlobSettingsFromEnv(env),
      }),
    ])
  })

  afterAll(() => {
    process.env = originalEnv
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
  })

  it('rejects non-superadmin Azure Blob container overrides at save time while allowing default, allowlisted, and superadmin saves', async () => {
    const denied = await validatePartitionProviderConfig(
      'azure-blob',
      { container: 'operator-other-container' },
      { isSuperAdmin: false },
    )
    expect(denied).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })
    expect(denied.fieldErrors?.['configJson.container']).toBeTruthy()

    const defaultOk = await validatePartitionProviderConfig(
      'azure-blob',
      { container: 'operator-default-container' },
      { isSuperAdmin: false },
    )
    expect(defaultOk).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })

    const omittedOk = await validatePartitionProviderConfig(
      'azure-blob',
      { pathPrefix: 'team-docs' },
      { isSuperAdmin: false },
    )
    expect(omittedOk).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })

    const superOk = await validatePartitionProviderConfig(
      'azure-blob',
      { container: 'operator-other-container' },
      { isSuperAdmin: true },
    )
    expect(superOk).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })

    process.env.OM_STORAGE_AZURE_ALLOWED_CONTAINERS = 'tenant-approved-container'
    const allowOk = await validatePartitionProviderConfig(
      'azure-blob',
      { container: 'tenant-approved-container' },
      { isSuperAdmin: false },
    )
    expect(allowOk).toMatchObject({ ok: true, canonicalDriverKey: 'azure-blob' })
  })

  it.each(['legacy', 'strict'] as const)(
    'refuses persisted Azure Blob partitions targeting unallowlisted containers at runtime under %s policy while allowing default and allowlisted containers',
    async (policy) => {
      process.env.OM_ATTACHMENT_STORAGE_POLICY = policy

      const savedPartitionRow = (configJson: Record<string, unknown> | null) => ({
        code: 'azprobe',
        storageDriver: 'azure-blob',
        configJson,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })

      // 1. Persisted partition targeting another container -> refused at runtime even though driverFactory passes trustedPartitionConfig: true
      const unallowlistedEm = {
        findOne: jest.fn(async () => savedPartitionRow({ container: 'operator-other-container' })),
      } as unknown as EntityManager

      await expect(
        new StorageDriverFactory(unallowlistedEm).resolveForPartition('azprobe', scope),
      ).rejects.toThrow(AttachmentStorageConfigurationError)

      // 2. Persisted partition targeting default container -> resolves cleanly
      const defaultEm = {
        findOne: jest.fn(async () => savedPartitionRow({ container: 'operator-default-container' })),
      } as unknown as EntityManager

      const defaultDriver = await new StorageDriverFactory(defaultEm).resolveForPartition('azprobe', scope)
      expect(defaultDriver).toBeInstanceOf(AzureBlobStorageDriver)
      expect((defaultDriver as AzureBlobStorageDriver).getContainer()).toBe('operator-default-container')

      // 3. Persisted partition omitting container -> resolves with default container
      const omittedEm = {
        findOne: jest.fn(async () => savedPartitionRow(null)),
      } as unknown as EntityManager

      const omittedDriver = await new StorageDriverFactory(omittedEm).resolveForPartition('azprobe', scope)
      expect(omittedDriver).toBeInstanceOf(AzureBlobStorageDriver)
      expect((omittedDriver as AzureBlobStorageDriver).getContainer()).toBe('operator-default-container')

      // 4. Persisted partition targeting allowlisted container -> resolves cleanly
      process.env.OM_STORAGE_AZURE_ALLOWED_CONTAINERS = 'operator-other-container'
      const allowlistedDriver = await new StorageDriverFactory(unallowlistedEm).resolveForPartition(
        'azprobe',
        scope,
      )
      expect(allowlistedDriver).toBeInstanceOf(AzureBlobStorageDriver)
      expect((allowlistedDriver as AzureBlobStorageDriver).getContainer()).toBe('operator-other-container')
    },
  )
})
