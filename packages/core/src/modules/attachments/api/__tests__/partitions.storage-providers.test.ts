/** @jest-environment node */

import { z } from 'zod'
import {
  defineStorageDriver,
  defineStorageProviderRegistration,
  registerStorageProviderManifest,
  resetStorageProviderManifestForTests,
} from '@open-mercato/shared/lib/storage/storage-driver'
import { resetStorageHostForTests } from '@open-mercato/shared/lib/storage/storage-host'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

jest.mock('#generated/entities.ids.generated', () => ({
  E: { attachments: { attachment: 'attachments:attachment' } },
}))

class MockAttachment {}
class MockAttachmentPartition {}
class MockAttachmentQuotaReservation {}

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: MockAttachment,
  AttachmentPartition: MockAttachmentPartition,
  AttachmentQuotaReservation: MockAttachmentQuotaReservation,
}))

jest.mock('@open-mercato/core/modules/attachments/lib/partitions', () => ({
  DEFAULT_ATTACHMENT_PARTITIONS: [{ code: 'privateAttachments' }],
  FORM_LOGO_PARTITION_CODE: 'formLogos',
  DATA_EXIT_PARTITION_CODE: 'data_exit',
  RESERVED_SYSTEM_PARTITION_CODES: new Set(['formLogos', 'data_exit']),
  ensureDefaultPartitions: jest.fn(async () => {}),
  sanitizePartitionCode: (input: unknown) => (typeof input === 'string' ? input.trim() : null),
  isPartitionSettingsLocked: () => false,
}))

jest.mock('@open-mercato/core/modules/attachments/lib/partitionEnv', () => ({
  resolvePartitionEnvKey: (code: string) => `ATTACHMENTS_PARTITION_${code.toUpperCase()}_ROOT`,
}))

jest.mock('@open-mercato/core/modules/attachments/lib/ocrConfig', () => ({
  resolveDefaultAttachmentOcrEnabled: () => true,
}))

jest.mock('@open-mercato/core/modules/attachments/lib/documentStructure/queue', () => ({
  enqueueDocumentSectionSearch: jest.fn(async () => 'job-1'),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: jest.fn() }),
}))

type AuthFixture = { sub: string; tenantId: string; orgId: string; isSuperAdmin?: boolean }
let currentAuth: AuthFixture = { sub: 'u1', tenantId: 'tenant-1', orgId: 'org-1', isSuperAdmin: false }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => currentAuth),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => currentAuth.orgId),
}))

type PartitionRow = {
  id: string
  code: string
  title: string
  description: string | null
  storageDriver: string
  configJson: Record<string, unknown> | null
  isPublic: boolean
  requiresOcr: boolean
  ocrModel: string | null
  extractDocumentStructure: boolean
  indexDocumentSections: boolean
  tenantId: string | null
  organizationId: string | null
  createdAt: Date
  updatedAt: Date
}

type AttachmentRow = {
  partitionCode: string
  tenantId: string | null
  organizationId: string | null
  storageDriver: string
}

type ReservationRow = {
  partitionCode: string
  tenantId: string | null
  organizationId: string | null
  storageDriver: string
  status: string
}

const store: {
  partitions: PartitionRow[]
  attachments: AttachmentRow[]
  reservations: ReservationRow[]
} = {
  partitions: [],
  attachments: [],
  reservations: [],
}

function matchesSimpleFilter(row: Record<string, unknown>, filter: Record<string, unknown> | undefined): boolean {
  if (!filter) return true
  for (const [k, expected] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(expected)) {
      if (!expected.some((sub) => matchesSimpleFilter(row, sub as Record<string, unknown>))) return false
      continue
    }
    const actual = row[k]
    if (expected && typeof expected === 'object' && '$ne' in expected) {
      if (actual === (expected as { $ne: unknown }).$ne) return false
    } else if (expected && typeof expected === 'object' && '$nin' in expected) {
      const excluded = (expected as { $nin: unknown[] }).$nin
      if (Array.isArray(excluded) && excluded.includes(actual)) return false
    } else if (expected === null) {
      if (actual !== null && actual !== undefined) return false
    } else if (actual !== expected) {
      return false
    }
  }
  return true
}

const mockEm = {
  find: jest.fn(async (_cls: unknown, filter: Record<string, unknown>) =>
    store.partitions.filter((row) => matchesSimpleFilter(row as unknown as Record<string, unknown>, filter)),
  ),
  findOne: jest.fn(async (_cls: unknown, filter: Record<string, unknown>) =>
    store.partitions.find((row) => matchesSimpleFilter(row as unknown as Record<string, unknown>, filter)) ?? null,
  ),
  count: jest.fn(async (cls: unknown, filter: Record<string, unknown>) => {
    if (cls === MockAttachmentQuotaReservation) {
      return store.reservations.filter((r) => matchesSimpleFilter(r as unknown as Record<string, unknown>, filter)).length
    }
    return store.attachments.filter((r) => matchesSimpleFilter(r as unknown as Record<string, unknown>, filter)).length
  }),
  create: jest.fn((_cls: unknown, data: Partial<PartitionRow>) => {
    const row: PartitionRow = {
      id: data.id ?? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      code: data.code!,
      title: data.title!,
      description: data.description ?? null,
      storageDriver: data.storageDriver ?? 'local',
      configJson: data.configJson ?? null,
      isPublic: data.isPublic ?? false,
      requiresOcr: data.requiresOcr ?? true,
      ocrModel: data.ocrModel ?? null,
      extractDocumentStructure: data.extractDocumentStructure ?? false,
      indexDocumentSections: data.indexDocumentSections ?? false,
      tenantId: data.tenantId ?? null,
      organizationId: data.organizationId ?? null,
      createdAt: new Date('2026-12-14T10:00:00.000Z'),
      updatedAt: new Date('2026-12-14T10:00:00.000Z'),
    }
    store.partitions.push(row)
    return row
  }),
  persist: jest.fn(function persist(this: unknown) {
    return this
  }),
  remove: jest.fn(function remove(this: unknown, row: PartitionRow) {
    store.partitions = store.partitions.filter((p) => p.id !== row.id)
    return this
  }),
  flush: jest.fn(async () => {}),
  execute: jest.fn(async () => []),
  transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(mockEm)),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (k: string) => (k === 'em' ? mockEm : null),
  }),
}))

import { GET, POST, PUT, DELETE } from '../partitions/route'

function makeReq(method: string, body?: unknown, headers: Record<string, string> = {}, search = ''): Request {
  const url = `http://localhost/api/attachments/partitions${search}`
  if (method === 'GET' || method === 'DELETE') {
    return new Request(url, { method, headers })
  }
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

function registerTestProviders() {
  const emptySchema = z.object({}).passthrough()
  const r2ConfigSchema = z
    .object({
      bucket: z.string().min(1).optional(),
      pathPrefix: z.string().optional(),
      credentialsEnvPrefix: z.string().optional(),
    })
    .passthrough()
  const azureConfigSchema = z
    .object({
      container: z.string().min(1).optional(),
      pathPrefix: z.string().optional(),
      credentialsEnvPrefix: z.string().optional(),
    })
    .passthrough()

  const dummyDriver = {
    key: 'local',
    providerId: 'open-mercato/local',
    capabilities: {
      streamingUpload: true,
      streamingDownload: true,
      conditionalCreateOnly: true,
      signedUrls: false,
      listObjects: true,
      pendingUploadCleanup: true,
    },
    prepareStoragePath: () => 'p',
    store: async () => ({ storagePath: 'p' }),
    storeStream: async () => ({ storagePath: 'p' }),
    read: async () => ({ buffer: Buffer.alloc(0) }),
    readStream: async () => { throw new Error('unused') },
    delete: async () => {},
    toLocalPath: async () => ({ filePath: '/tmp/p', cleanup: async () => {} }),
  }

  registerStorageProviderManifest([
    defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/storage-provider-local',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/local',
            driverKey: 'local',
            mode: 'local',
            edition: 'oss',
            capabilities: dummyDriver.capabilities,
          },
        },
      },
      load: async () =>
        defineStorageDriver({
          contractVersion: 1,
          id: 'open-mercato/local',
          driverKey: 'local',
          mode: 'local',
          edition: 'oss',
          capabilities: dummyDriver.capabilities,
          settingsSchema: emptySchema,
          configSchema: emptySchema,
          validateConfig: () => true,
          create: () => dummyDriver,
        }),
    }),
    defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-storage-cloudflare-r2',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/enterprise-r2',
            driverKey: 'cloudflare-r2',
            mode: 'remote',
            edition: 'enterprise',
            capabilities: { ...dummyDriver.capabilities, signedUrls: true },
            configFields: [
              { key: 'bucket', labelKey: 'attachments.partitions.form.bucketLabel', defaultLabel: 'Bucket', type: 'text', required: false },
              {
                key: 'credentialsEnvPrefix',
                labelKey: 'attachments.partitions.form.credentialsEnvPrefixLabel',
                defaultLabel: 'Credentials Env Prefix',
                type: 'text',
                superAdminOrAllowlistedOnly: true,
              },
            ],
          },
        },
      },
      load: async () =>
        defineStorageDriver({
          contractVersion: 1,
          id: 'open-mercato/enterprise-r2',
          driverKey: 'cloudflare-r2',
          mode: 'remote',
          edition: 'enterprise',
          capabilities: { ...dummyDriver.capabilities, signedUrls: true },
          settingsSchema: emptySchema,
          configSchema: r2ConfigSchema,
          validateConfig: () => true,
          create: () => ({ ...dummyDriver, key: 'cloudflare-r2', providerId: 'open-mercato/enterprise-r2' }),
        }),
    }),
    defineStorageProviderRegistration({
      packageMetadata: {
        name: '@open-mercato/enterprise-storage-azure-blob',
        openMercato: {
          storageDriver: {
            contractVersion: 1,
            id: 'open-mercato/azure-blob',
            driverKey: 'azure-blob',
            mode: 'remote',
            edition: 'enterprise',
            capabilities: { ...dummyDriver.capabilities, signedUrls: true },
            configFields: [
              {
                key: 'container',
                labelKey: 'attachments.partitions.form.containerLabel',
                defaultLabel: 'Container',
                type: 'text',
                required: false,
                superAdminOrAllowlistedOnly: true,
              },
              {
                key: 'credentialsEnvPrefix',
                labelKey: 'attachments.partitions.form.credentialsEnvPrefixLabel',
                defaultLabel: 'Credentials Env Prefix',
                type: 'text',
                superAdminOrAllowlistedOnly: true,
              },
            ],
          },
        },
      },
      settings: (env = process.env) => ({
        container: env.OM_STORAGE_AZURE_CONTAINER || 'default-azure-container',
      }),
      load: async () =>
        defineStorageDriver({
          contractVersion: 1,
          id: 'open-mercato/azure-blob',
          driverKey: 'azure-blob',
          mode: 'remote',
          edition: 'enterprise',
          capabilities: { ...dummyDriver.capabilities, signedUrls: true },
          settingsSchema: emptySchema,
          configSchema: azureConfigSchema,
          validateConfig: () => true,
          create: () => ({ ...dummyDriver, key: 'azure-blob', providerId: 'open-mercato/azure-blob' }),
        }),
    }),
  ])
}

describe('Attachment Partitions API — pluggable storage providers & guards', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv, OM_ENABLE_ENTERPRISE_MODULES: 'true' }
    currentAuth = { sub: 'u1', tenantId: 'tenant-1', orgId: 'org-1', isSuperAdmin: false }
    store.partitions = []
    store.attachments = []
    store.reservations = []
    resetStorageHostForTests()
    resetStorageProviderManifestForTests()
    registerTestProviders()
  })

  afterAll(() => {
    process.env = originalEnv
    resetStorageHostForTests()
    resetStorageProviderManifestForTests()
  })

  it('rejects legacyPublic, unregistered providers, raw secrets, and disabled Enterprise providers', async () => {
    const legacyRes = await POST(makeReq('POST', { code: 'p1', title: 'P1', storageDriver: 'legacyPublic' }))
    expect(legacyRes.status).toBe(400)

    const unknownRes = await POST(makeReq('POST', { code: 'p2', title: 'P2', storageDriver: 'unknown-cloud' }))
    expect(unknownRes.status).toBe(400)

    const secretRes = await POST(
      makeReq('POST', {
        code: 'p3',
        title: 'P3',
        storageDriver: 'cloudflare-r2',
        configJson: { bucket: 'b1', secretAccessKey: 'super-secret' },
      }),
    )
    expect(secretRes.status).toBe(400)
    expect((await secretRes.json()).code).toBe('SECRET_FIELD_FORBIDDEN')

    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
    const entRes = await POST(
      makeReq('POST', {
        code: 'p4',
        title: 'P4',
        storageDriver: 'cloudflare-r2',
        configJson: { bucket: 'b1' },
      }),
    )
    expect(entRes.status).toBe(403)
    expect((await entRes.json()).code).toBe('EDITION_UNAVAILABLE')
  })

  it('enforces credentialsEnvPrefix and bucket allowlist / superadmin check for Enterprise providers', async () => {
    // Non-superadmin without allowlist -> 403
    const denied = await POST(
      makeReq('POST', {
        code: 'r2docs',
        title: 'R2 Docs',
        storageDriver: 'cloudflare-r2',
        configJson: { bucket: 'b1', credentialsEnvPrefix: 'TEAM_A_R2' },
      }),
    )
    expect(denied.status).toBe(403)

    // Allowlisted prefix without allowlisted bucket -> still 403
    process.env.OM_STORAGE_CLOUDFLARE_R2_ALLOWED_CREDENTIAL_PREFIXES = 'TEAM_A_R2'
    const bucketDenied = await POST(
      makeReq('POST', {
        code: 'r2docs',
        title: 'R2 Docs',
        storageDriver: 'cloudflare-r2',
        configJson: { bucket: 'b1', credentialsEnvPrefix: 'TEAM_A_R2' },
      }),
    )
    expect(bucketDenied.status).toBe(403)

    // Allowlisted prefix + allowlisted bucket -> 201
    process.env.OM_STORAGE_R2_ALLOWED_BUCKETS = 'b1'
    const allowed = await POST(
      makeReq('POST', {
        code: 'r2docs',
        title: 'R2 Docs',
        storageDriver: 'cloudflare-r2',
        configJson: { bucket: 'b1', credentialsEnvPrefix: 'TEAM_A_R2' },
      }),
    )
    expect(allowed.status).toBe(201)

    // PUT omitting configJson on an existing partition storing restricted keys re-validates persisted configJson and returns 403
    const existingId = '55555555-5555-4555-8555-555555555555'
    store.partitions.push({
      id: existingId,
      code: 'legacy-restricted-r2',
      title: 'Legacy Restricted R2',
      description: null,
      storageDriver: 'cloudflare-r2',
      configJson: { bucket: 'unallowlisted-bucket', credentialsEnvPrefix: 'UNALLOWLISTED_PREFIX' },
      isPublic: false,
      requiresOcr: false,
      ocrModel: null,
      extractDocumentStructure: false,
      indexDocumentSections: false,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      createdAt: new Date('2026-12-14T10:00:00.000Z'),
      updatedAt: new Date('2026-12-14T10:00:00.000Z'),
    })
    const putOmittedConfigRes = await PUT(
      makeReq('PUT', {
        id: existingId,
        code: 'legacy-restricted-r2',
        title: 'Legacy Restricted R2 Renamed',
        storageDriver: 'cloudflare-r2',
      }),
    )
    expect(putOmittedConfigRes.status).toBe(403)
  })

  it('enforces Azure Blob container allowlist / superadmin check on POST and PUT (#14665)', async () => {
    delete process.env.OM_STORAGE_AZURE_ALLOWED_CONTAINERS
    delete process.env.OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS
    process.env.OM_STORAGE_AZURE_CONTAINER = 'default-azure-container'

    // Non-superadmin pointing at another container -> 403 FORBIDDEN_CONFIG_FIELD
    const deniedPost = await POST(
      makeReq('POST', {
        code: 'azother',
        title: 'Azure Other Container',
        storageDriver: 'azure-blob',
        configJson: { container: 'operator-other-container' },
      }),
    )
    expect(deniedPost.status).toBe(403)
    const deniedPostBody = await deniedPost.json()
    expect(deniedPostBody.code).toBe('FORBIDDEN_CONFIG_FIELD')
    expect(deniedPostBody.fieldErrors?.['configJson.container']).toBeTruthy()

    // Non-superadmin using operator default container -> 201
    const defaultPost = await POST(
      makeReq('POST', {
        code: 'azdefault',
        title: 'Azure Default Container',
        storageDriver: 'azure-blob',
        configJson: { container: 'default-azure-container' },
      }),
    )
    expect(defaultPost.status).toBe(201)
    const createdAzure = (await defaultPost.json()).item

    // Non-superadmin cannot escalate container via PUT -> 403 FORBIDDEN_CONFIG_FIELD
    const deniedPut = await PUT(
      makeReq('PUT', {
        id: createdAzure.id,
        code: 'azdefault',
        title: 'Azure Escalated',
        storageDriver: 'azure-blob',
        configJson: { container: 'operator-other-container' },
      }),
    )
    expect(deniedPut.status).toBe(403)
    const deniedPutBody = await deniedPut.json()
    expect(deniedPutBody.code).toBe('FORBIDDEN_CONFIG_FIELD')
    expect(deniedPutBody.fieldErrors?.['configJson.container']).toBeTruthy()

    // Allowlisted container passes POST and PUT for non-superadmin
    process.env.OM_STORAGE_AZURE_ALLOWED_CONTAINERS = 'tenant-approved-container'
    const allowPost = await POST(
      makeReq('POST', {
        code: 'azallow',
        title: 'Azure Allowlisted',
        storageDriver: 'azure-blob',
        configJson: { container: 'tenant-approved-container' },
      }),
    )
    expect(allowPost.status).toBe(201)

    const allowPut = await PUT(
      makeReq('PUT', {
        id: createdAzure.id,
        code: 'azdefault',
        title: 'Azure Switched To Allowlisted',
        storageDriver: 'azure-blob',
        configJson: { container: 'tenant-approved-container' },
      }),
    )
    expect(allowPut.status).toBe(200)

    // Alias env var also allows the container
    delete process.env.OM_STORAGE_AZURE_ALLOWED_CONTAINERS
    process.env.OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS = 'alias-approved-container'
    const aliasPost = await POST(
      makeReq('POST', {
        code: 'azalias',
        title: 'Azure Alias Allowlisted',
        storageDriver: 'azure-blob',
        configJson: { container: 'alias-approved-container' },
      }),
    )
    expect(aliasPost.status).toBe(201)

    // PUT omitting configJson on a persisted partition with unallowlisted container re-validates and returns 403
    delete process.env.OM_STORAGE_AZURE_BLOB_ALLOWED_CONTAINERS
    const legacyAzureId = '66666666-6666-4666-8666-666666666666'
    store.partitions.push({
      id: legacyAzureId,
      code: 'legacy-az-other',
      title: 'Legacy Azure Other',
      description: null,
      storageDriver: 'azure-blob',
      configJson: { container: 'unallowlisted-container' },
      isPublic: false,
      requiresOcr: false,
      ocrModel: null,
      extractDocumentStructure: false,
      indexDocumentSections: false,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      createdAt: new Date('2026-12-14T10:00:00.000Z'),
      updatedAt: new Date('2026-12-14T10:00:00.000Z'),
    })
    const putOmittedAzure = await PUT(
      makeReq('PUT', {
        id: legacyAzureId,
        code: 'legacy-az-other',
        title: 'Legacy Azure Renamed',
        storageDriver: 'azure-blob',
      }),
    )
    expect(putOmittedAzure.status).toBe(403)
    expect((await putOmittedAzure.json()).code).toBe('FORBIDDEN_CONFIG_FIELD')

    // Superadmin can save another container without allowlist
    currentAuth = { sub: 'sa1', tenantId: 'tenant-1', orgId: 'org-1', isSuperAdmin: true }
    const superPost = await POST(
      makeReq('POST', {
        code: 'azsuper',
        title: 'Azure Superadmin Container',
        storageDriver: 'azure-blob',
        configJson: { container: 'operator-other-container' },
      }),
    )
    expect(superPost.status).toBe(201)
  })

  it('canonicalizes provider ID to driverKey and reports hasAttachments in GET', async () => {
    const createRes = await POST(
      makeReq('POST', { code: 'canon', title: 'Canon', storageDriver: 'open-mercato/local' }),
    )
    expect(createRes.status).toBe(201)
    expect((await createRes.json()).item.storageDriver).toBe('local')

    store.attachments.push({
      partitionCode: 'canon',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      storageDriver: 'local',
    })

    const getRes = await GET(makeReq('GET'))
    expect(getRes.status).toBe(200)
    const getBody = await getRes.json()
    expect(getBody.items[0].hasAttachments).toBe(true)
  })

  it('enforces atomic remote binding guard on PUT while allowing metadata edits and local-to-cloud upgrades', async () => {
    process.env.OM_STORAGE_R2_ALLOWED_BUCKETS = 'bucket-a,bucket-b,bucket-c'
    const partId = '11111111-1111-4111-8111-111111111111'
    store.partitions.push({
      id: partId,
      code: 'contracts',
      title: 'Contracts',
      description: null,
      storageDriver: 'cloudflare-r2',
      configJson: { bucket: 'bucket-a' },
      isPublic: false,
      requiresOcr: false,
      ocrModel: null,
      extractDocumentStructure: false,
      indexDocumentSections: false,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      createdAt: new Date('2026-12-14T10:00:00.000Z'),
      updatedAt: new Date('2026-12-14T10:00:00.000Z'),
    })
    store.attachments.push({
      partitionCode: 'contracts',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      storageDriver: 'cloudflare-r2',
    })

    // Metadata-only edit succeeds
    const metaRes = await PUT(
      makeReq('PUT', { id: partId, code: 'contracts', title: 'Contracts Updated' }),
    )
    expect(metaRes.status).toBe(200)

    // Changing remote bucket while populated -> 409 ATTACHMENT_STORAGE_BINDING_IN_USE
    const bucketRes = await PUT(
      makeReq('PUT', {
        id: partId,
        code: 'contracts',
        title: 'Contracts Updated',
        storageDriver: 'cloudflare-r2',
        configJson: { bucket: 'bucket-b' },
      }),
    )
    expect(bucketRes.status).toBe(409)
    const bucketBody = await bucketRes.json()
    expect(bucketBody.code).toBe('ATTACHMENT_STORAGE_BINDING_IN_USE')
    expect(bucketBody.fieldErrors.configJson).toBeTruthy()

    // Switching driver away from populated remote -> 409 with storageDriver fieldError
    const driverRes = await PUT(
      makeReq('PUT', {
        id: partId,
        code: 'contracts',
        title: 'Contracts Updated',
        storageDriver: 'local',
      }),
    )
    expect(driverRes.status).toBe(409)
    expect((await driverRes.json()).fieldErrors.storageDriver).toBeTruthy()

    // Remove attachment, add active upload reservation -> still 409
    store.attachments = []
    store.reservations.push({
      partitionCode: 'contracts',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      storageDriver: 'cloudflare-r2',
      status: 'reserved',
    })
    const resConflict = await PUT(
      makeReq('PUT', {
        id: partId,
        code: 'contracts',
        title: 'Contracts Updated',
        storageDriver: 'local',
      }),
    )
    expect(resConflict.status).toBe(409)

    // Clear reservation -> switch to local succeeds
    store.reservations = []
    const switchOk = await PUT(
      makeReq('PUT', {
        id: partId,
        code: 'contracts',
        title: 'Contracts Updated',
        storageDriver: 'local',
        configJson: null,
      }),
    )
    expect(switchOk.status).toBe(200)

    // Local-to-cloud upgrade with ONLY historical local attachments succeeds
    store.attachments.push({
      partitionCode: 'contracts',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      storageDriver: 'local',
    })
    const upgradeOk = await PUT(
      makeReq('PUT', {
        id: partId,
        code: 'contracts',
        title: 'Contracts Cloud',
        storageDriver: 'cloudflare-r2',
        configJson: { bucket: 'bucket-c' },
      }),
    )
    expect(upgradeOk.status).toBe(200)
  })

  it('enforces optimistic locking on PUT and DELETE', async () => {
    const partId = '22222222-2222-4222-8222-222222222222'
    store.partitions.push({
      id: partId,
      code: 'locked',
      title: 'Locked',
      description: null,
      storageDriver: 'local',
      configJson: null,
      isPublic: false,
      requiresOcr: false,
      ocrModel: null,
      extractDocumentStructure: false,
      indexDocumentSections: false,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      createdAt: new Date('2026-12-14T10:00:00.000Z'),
      updatedAt: new Date('2026-12-14T11:00:00.000Z'),
    })

    const stalePut = await PUT(
      makeReq(
        'PUT',
        { id: partId, code: 'locked', title: 'Stale' },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-14T10:00:00.000Z' },
      ),
    )
    expect(stalePut.status).toBe(409)
    expect((await stalePut.json()).code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)

    const staleDelete = await DELETE(
      makeReq(
        'DELETE',
        undefined,
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-14T10:00:00.000Z' },
        `?id=${partId}`,
      ),
    )
    expect(staleDelete.status).toBe(409)
    expect((await staleDelete.json()).code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)

    const freshDelete = await DELETE(
      makeReq(
        'DELETE',
        undefined,
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-14T11:00:00.000Z' },
        `?id=${partId}`,
      ),
    )
    expect(freshDelete.status).toBe(200)
  })

  it('allows local->cloud upgrade when only historical legacyPublic attachments exist and re-checks optimistic lock inside transaction', async () => {
    process.env.OM_STORAGE_R2_ALLOWED_BUCKETS = 'bucket-legacy'
    const partId = '33333333-3333-4333-8333-333333333333'
    const row: PartitionRow = {
      id: partId,
      code: 'legacyDocs',
      title: 'Legacy Docs',
      description: null,
      storageDriver: 'local',
      configJson: null,
      isPublic: true,
      requiresOcr: false,
      ocrModel: null,
      extractDocumentStructure: false,
      indexDocumentSections: false,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      createdAt: new Date('2026-12-14T10:00:00.000Z'),
      updatedAt: new Date('2026-12-14T11:00:00.000Z'),
    }
    store.partitions.push(row)
    store.attachments.push({
      partitionCode: 'legacyDocs',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      storageDriver: 'legacyPublic',
    })

    // Simulate a concurrent update occurring after the initial read but before lock acquisition inside tx
    mockEm.transactional.mockImplementationOnce(async (run: (tx: unknown) => Promise<unknown>) => {
      row.updatedAt = new Date('2026-12-14T11:05:00.000Z')
      return run(mockEm)
    })
    const racePut = await PUT(
      makeReq(
        'PUT',
        {
          id: partId,
          code: 'legacyDocs',
          title: 'Legacy Docs Cloud',
          storageDriver: 'cloudflare-r2',
          configJson: { bucket: 'bucket-legacy' },
        },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-14T11:00:00.000Z' },
      ),
    )
    expect(racePut.status).toBe(409)
    expect((await racePut.json()).code).toBe(OPTIMISTIC_LOCK_CONFLICT_CODE)

    // With fresh timestamp, local -> cloud upgrade succeeds despite legacyPublic row
    const upgradeOk = await PUT(
      makeReq(
        'PUT',
        {
          id: partId,
          code: 'legacyDocs',
          title: 'Legacy Docs Cloud',
          storageDriver: 'cloudflare-r2',
          configJson: { bucket: 'bucket-legacy' },
        },
        { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-14T11:05:00.000Z' },
      ),
    )
    expect(upgradeOk.status).toBe(200)
    expect((await upgradeOk.json()).item.storageDriver).toBe('cloudflare-r2')
  })

  it('batches hasAttachments lookup in GET when getConnection().execute is available', async () => {
    store.partitions.push(
      {
        id: '44444444-4444-4444-8444-444444444441',
        code: 'usedPart',
        title: 'Used',
        description: null,
        storageDriver: 'local',
        configJson: null,
        isPublic: false,
        requiresOcr: false,
        ocrModel: null,
        extractDocumentStructure: false,
        indexDocumentSections: false,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        createdAt: new Date('2026-12-14T10:00:00.000Z'),
        updatedAt: new Date('2026-12-14T10:00:00.000Z'),
      },
      {
        id: '44444444-4444-4444-8444-444444444442',
        code: 'emptyPart',
        title: 'Empty',
        description: null,
        storageDriver: 'local',
        configJson: null,
        isPublic: false,
        requiresOcr: false,
        ocrModel: null,
        extractDocumentStructure: false,
        indexDocumentSections: false,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        createdAt: new Date('2026-12-14T10:00:00.000Z'),
        updatedAt: new Date('2026-12-14T10:00:00.000Z'),
      },
    )
    const executeSpy = jest.fn(async () => [
      { partition_code: 'usedPart', tenant_id: 'tenant-1', organization_id: 'org-1' },
    ])
    ;(mockEm as unknown as Record<string, unknown>).getConnection = () => ({ execute: executeSpy })
    mockEm.count.mockClear()
    try {
      const res = await GET(makeReq('GET'))
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(executeSpy).toHaveBeenCalledTimes(1)
      expect(mockEm.count).not.toHaveBeenCalled()
      expect(body.items.find((i: { code: string }) => i.code === 'usedPart').hasAttachments).toBe(true)
      expect(body.items.find((i: { code: string }) => i.code === 'emptyPart').hasAttachments).toBe(false)
    } finally {
      delete (mockEm as unknown as Record<string, unknown>).getConnection
    }
  })
})
