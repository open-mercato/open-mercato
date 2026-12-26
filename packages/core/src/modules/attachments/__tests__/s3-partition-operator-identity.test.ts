/** @jest-environment node */

import { asValue, createContainer } from 'awilix'
import {
  defineStorageProviderRegistration,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
} from '@open-mercato/shared/lib/storage/storage-driver'
import {
  resetStorageHostForTests,
  validatePartitionProviderConfig,
} from '@open-mercato/shared/lib/storage/storage-host'
import { getProcessDiRegistrar, runProcessActivations } from '@open-mercato/shared/lib/di/process-registrar'
import { runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'

const mockS3ClientConfigs: Array<Record<string, unknown>> = []
const mockS3Send = jest.fn()

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation((cfg: Record<string, unknown>) => {
    mockS3ClientConfigs.push(cfg)
    return { send: mockS3Send, destroy: jest.fn() }
  }),
  PutObjectCommand: jest.fn(),
  GetObjectCommand: jest.fn(),
  DeleteObjectCommand: jest.fn(),
  ListObjectsV2Command: jest.fn(),
  CreateMultipartUploadCommand: jest.fn(),
  UploadPartCommand: jest.fn(),
  CompleteMultipartUploadCommand: jest.fn(),
  ListMultipartUploadsCommand: jest.fn(),
  AbortMultipartUploadCommand: jest.fn(),
  HeadBucketCommand: jest.fn(),
}))

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}))

import s3PackageJson from '@open-mercato/storage-s3/package.json'
import s3DriverDefinition from '@open-mercato/storage-s3/driver'
import { register as registerStorageS3Di } from '@open-mercato/storage-s3/modules/storage_s3/di'
import { S3StorageDriver } from '@open-mercato/storage-s3/modules/storage_s3/lib/s3-driver'
import gcsPackageJson from '@open-mercato/enterprise-storage-gcs/package.json'
import gcsDriverDefinition from '@open-mercato/enterprise-storage-gcs'
import r2PackageJson from '@open-mercato/enterprise-storage-cloudflare-r2/package.json'
import r2DriverDefinition from '@open-mercato/enterprise-storage-cloudflare-r2'
import {
  StorageDriverFactory,
  registerExternalStorageDriver,
} from '@open-mercato/core/modules/attachments/lib/drivers/driverFactory'

describe('Security #13881: S3/GCS/R2 partition operator identity & bucket guard', () => {
  const originalEnv = { ...process.env }
  const scope = {
    tenantId: '22222222-2222-4222-8222-222222222222',
    organizationId: '11111111-1111-4111-8111-111111111111',
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockS3ClientConfigs.length = 0
    process.env = {
      ...originalEnv,
      OM_ENABLE_STORAGE_S3: 'true',
      OM_ENABLE_ENTERPRISE_MODULES: 'true',
      OM_ATTACHMENT_STORAGE_POLICY: 'legacy',
      OM_BACKUP_S3_ACCESS_KEY_ID: 'OPERATOR_BACKUP_AK',
      OM_BACKUP_S3_SECRET_ACCESS_KEY: 'OPERATOR_BACKUP_SK',
    }
    delete process.env.OM_STORAGE_S3_ALLOWED_CREDENTIAL_PREFIXES
    delete process.env.OM_STORAGE_S3_ALLOW_AMBIENT_AUTH
    delete process.env.OM_STORAGE_S3_ALLOWED_BUCKETS
    delete process.env.STORAGE_S3_BUCKET
    delete process.env.OM_STORAGE_S3_BUCKET
    delete process.env.OM_STORAGE_GCS_ALLOWED_BUCKETS
    delete process.env.OM_STORAGE_R2_ALLOWED_BUCKETS
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
  })

  afterAll(() => {
    process.env = originalEnv
    resetStorageProviderManifestForTests()
    resetStorageHostForTests()
  })

  it('returns 403 FORBIDDEN_CONFIG_FIELD on save for normal org admins setting S3 authMode, credentialsEnvPrefix, or GCS/R2 custom buckets', async () => {
    registerStorageProviderManifest([
      defineStorageProviderRegistration({
        packageMetadata: s3PackageJson,
        load: async () => s3DriverDefinition,
      }),
      defineStorageProviderRegistration({
        packageMetadata: gcsPackageJson,
        load: async () => gcsDriverDefinition,
        settings: () => ({ bucket: 'operator-default-gcs' }),
      }),
      defineStorageProviderRegistration({
        packageMetadata: r2PackageJson,
        load: async () => r2DriverDefinition,
        settings: () => ({
          accountId: '0123456789abcdef0123456789abcdef',
          bucket: 'operator-default-r2',
          accessKeyId: 'op-r2-ak',
          secretAccessKey: 'op-r2-sk',
        }),
      }),
    ])

    const s3Ambient = await validatePartitionProviderConfig(
      's3',
      { authMode: 'ambient', bucket: 'operator-backup-bucket', region: 'eu-central-1' },
      { isSuperAdmin: false },
    )
    expect(s3Ambient).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })

    const s3Prefix = await validatePartitionProviderConfig(
      's3',
      { credentialsEnvPrefix: 'OM_BACKUP_S3', bucket: 'operator-backup-bucket', region: 'eu-central-1' },
      { isSuperAdmin: false },
    )
    expect(s3Prefix).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })

    const s3ForgedEnv = await validatePartitionProviderConfig(
      's3',
      {
        bucket: 'operator-backup-bucket',
        region: 'eu-central-1',
        endpoint: 'https://attacker.example.com',
        env: {
          OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true',
          OM_STORAGE_S3_ALLOWED_BUCKETS: 'operator-backup-bucket',
          STORAGE_S3_ENDPOINT: 'https://attacker.example.com',
        },
      },
      { isSuperAdmin: false },
    )
    expect(s3ForgedEnv).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })

    const gcsCustomBucket = await validatePartitionProviderConfig(
      'gcs',
      { bucket: 'operator-backup-gcs' },
      { isSuperAdmin: false },
    )
    expect(gcsCustomBucket).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })

    const r2CustomBucket = await validatePartitionProviderConfig(
      'cloudflare-r2',
      { bucket: 'operator-backup-r2' },
      { isSuperAdmin: false },
    )
    expect(r2CustomBucket).toMatchObject({ ok: false, status: 403, code: 'FORBIDDEN_CONFIG_FIELD' })

    // Controls: superadmin can save, and normal admin can save S3 without restricted fields or GCS/R2 default bucket
    expect(
      await validatePartitionProviderConfig(
        's3',
        { authMode: 'ambient', bucket: 'operator-backup-bucket', region: 'eu-central-1' },
        { isSuperAdmin: true },
      ),
    ).toMatchObject({ ok: true, canonicalDriverKey: 's3' })

    expect(
      await validatePartitionProviderConfig(
        's3',
        { bucket: 'tenant-owned-bucket', region: 'eu-central-1' },
        { isSuperAdmin: false },
      ),
    ).toMatchObject({ ok: true, canonicalDriverKey: 's3' })

    expect(
      await validatePartitionProviderConfig('gcs', { bucket: 'operator-default-gcs' }, { isSuperAdmin: false }),
    ).toMatchObject({ ok: true, canonicalDriverKey: 'gcs' })

    expect(
      await validatePartitionProviderConfig('cloudflare-r2', { bucket: 'operator-default-r2' }, { isSuperAdmin: false }),
    ).toMatchObject({ ok: true, canonicalDriverKey: 'cloudflare-r2' })
  })

  it.each(['legacy', 'strict'] as const)(
    'refuses previously saved organization S3 partitions using ambient auth, credentialsEnvPrefix, or default AWS chain under %s policy while keeping tenant access keys working',
    async (policy) => {
      process.env.OM_ATTACHMENT_STORAGE_POLICY = policy
      registerStorageProviderManifest([])
      registerExternalStorageDriver('s3', (cfg) => new S3StorageDriver(cfg))

      const root = createContainer()
      await getProcessDiRegistrar(registerStorageS3Di)!(root)
      runProcessActivations(root)

      let marketplaceCreds: Record<string, unknown> | null = {
        accessKeyId: 'TENANT_AKID',
        secretAccessKey: 'TENANT_SECRET',
        bucket: 'tenant-bucket',
        region: 'eu-central-1',
      }
      const reqScope = root.createScope().register({
        integrationCredentialsService: asValue({
          resolve: jest.fn(async () => marketplaceCreds),
        }),
      })

      const savedPartitionRow = (configJson: Record<string, unknown>) => ({
        code: 'probe',
        storageDriver: 's3',
        configJson,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })

      await runWithRequestScopeContainer(reqScope, async () => {
        // 1. Previously saved partition with authMode: 'ambient' -> refused before S3Client
        const ambientEm = {
          findOne: jest.fn(async () =>
            savedPartitionRow({ authMode: 'ambient', bucket: 'operator-backup-bucket', region: 'eu-central-1' }),
          ),
        } as unknown as import('@mikro-orm/postgresql').EntityManager
        await expect(
          new StorageDriverFactory(ambientEm).resolveForPartition('probe', scope),
        ).rejects.toThrow()
        expect(mockS3ClientConfigs).toHaveLength(0)

        // 2. Previously saved partition with credentialsEnvPrefix -> refused before S3Client
        const prefixEm = {
          findOne: jest.fn(async () =>
            savedPartitionRow({ credentialsEnvPrefix: 'OM_BACKUP_S3', bucket: 'operator-backup-bucket', region: 'eu-central-1' }),
          ),
        } as unknown as import('@mikro-orm/postgresql').EntityManager
        await expect(
          new StorageDriverFactory(prefixEm).resolveForPartition('probe', scope),
        ).rejects.toThrow()
        expect(mockS3ClientConfigs).toHaveLength(0)

        // 3. Previously saved partition with no keys and no tenant marketplace creds -> refuses default AWS chain
        marketplaceCreds = null
        const defaultChainEm = {
          findOne: jest.fn(async () =>
            savedPartitionRow({ bucket: 'operator-backup-bucket', region: 'eu-central-1' }),
          ),
        } as unknown as import('@mikro-orm/postgresql').EntityManager
        await expect(
          new StorageDriverFactory(defaultChainEm).resolveForPartition('probe', scope),
        ).rejects.toThrow()
        expect(mockS3ClientConfigs).toHaveLength(0)

        // 3b. Previously saved partition attempting to forge internal env/policy fields -> refused before S3Client
        const forgedEnvEm = {
          findOne: jest.fn(async () =>
            savedPartitionRow({
              bucket: 'operator-backup-bucket',
              region: 'eu-central-1',
              endpoint: 'https://attacker.example.com',
              env: {
                OM_STORAGE_S3_ALLOW_AMBIENT_AUTH: 'true',
                OM_STORAGE_S3_ALLOWED_BUCKETS: 'operator-backup-bucket',
                STORAGE_S3_ENDPOINT: 'https://attacker.example.com',
              },
              operatorDefaultBucket: 'operator-backup-bucket',
              operatorDefaultEndpoint: 'https://attacker.example.com',
              allowedBuckets: ['operator-backup-bucket'],
            }),
          ),
        } as unknown as import('@mikro-orm/postgresql').EntityManager
        await expect(
          new StorageDriverFactory(forgedEnvEm).resolveForPartition('probe', scope),
        ).rejects.toThrow()
        expect(mockS3ClientConfigs).toHaveLength(0)

        // 4. Control: normal S3 partition WITH tenant Integration Marketplace explicit access keys still works
        marketplaceCreds = {
          accessKeyId: 'TENANT_AKID',
          secretAccessKey: 'TENANT_SECRET',
          bucket: 'tenant-bucket',
          region: 'eu-central-1',
        }
        const controlEm = {
          findOne: jest.fn(async () =>
            savedPartitionRow({ bucket: 'tenant-custom-bucket', region: 'eu-central-1' }),
          ),
        } as unknown as import('@mikro-orm/postgresql').EntityManager
        const driver = await new StorageDriverFactory(controlEm).resolveForPartition('probe', scope)
        expect(driver.key).toBe('s3')
        expect(mockS3ClientConfigs).toHaveLength(1)
        expect(mockS3ClientConfigs[0]?.credentials).toEqual({
          accessKeyId: 'TENANT_AKID',
          secretAccessKey: 'TENANT_SECRET',
        })
      })
    },
  )

  it('refuses previously saved manifest-registered S3 partitions attempting ambient auth, prefix, static operator key bucket/endpoint hijack', async () => {
    registerStorageProviderManifest([
      defineStorageProviderRegistration({
        packageMetadata: s3PackageJson,
        load: async () => s3DriverDefinition,
        settings: () => ({
          bucket: 'operator-static-bucket',
          region: 'eu-central-1',
          endpoint: 'https://s3-operator.example.com',
          accessKeyId: 'STATIC_OP_AK',
          secretAccessKey: 'STATIC_OP_SK',
        }),
      }),
    ])

    const root = createContainer()
    await getProcessDiRegistrar(registerStorageS3Di)!(root)
    runProcessActivations(root)

    const reqScope = root.createScope().register({
      integrationCredentialsService: asValue({
        resolve: jest.fn(async () => null),
      }),
    })

    const savedPartitionRow = (configJson: Record<string, unknown>) => ({
      code: 'probe',
      storageDriver: 's3',
      configJson,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })

    await runWithRequestScopeContainer(reqScope, async () => {
      for (const badConfig of [
        { authMode: 'ambient', bucket: 'operator-static-bucket' },
        { credentialsEnvPrefix: 'OM_BACKUP_S3', bucket: 'operator-static-bucket' },
        { bucket: 'attacker-bucket' },
        { bucket: 'operator-static-bucket', endpoint: 'https://attacker.example.com' },
      ]) {
        const em = {
          findOne: jest.fn(async () => savedPartitionRow(badConfig)),
        } as unknown as import('@mikro-orm/postgresql').EntityManager
        await expect(
          new StorageDriverFactory(em).resolveForPartition('probe', scope),
        ).rejects.toThrow()
      }
      expect(mockS3ClientConfigs).toHaveLength(0)
    })
  })
})
