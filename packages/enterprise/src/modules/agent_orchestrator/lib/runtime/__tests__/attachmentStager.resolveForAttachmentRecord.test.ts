/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { writeFile } from 'node:fs/promises'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Attachment, AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import { DefaultAttachmentService } from '@open-mercato/core/modules/attachments/lib/attachment-service'
import {
  LocalStorageDriver,
  StorageDriverFactory,
  type StorageDriver,
} from '@open-mercato/core/modules/attachments/lib/drivers'
import { AttachmentStorageConfigurationError } from '@open-mercato/core/modules/attachments/lib/drivers/storageValidation'
import { createAttachmentAccessContext } from '@open-mercato/core/modules/attachments/lib/access-runner'
import { registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
import { stageAttachments } from '../attachmentStager'

jest.mock('node:fs/promises', () => ({ writeFile: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const attachmentId = '11111111-1111-4111-8111-111111111111'

function createHarness(options: {
  attachmentDriver?: string
  partitionDriver?: string
  factoryOverride?: Partial<StorageDriverFactory>
} = {}) {
  const attachment = Object.assign(new Attachment(), {
    id: attachmentId,
    ...scope,
    entityId: 'documents:document',
    recordId: 'doc-1',
    partitionCode: 'private',
    storageDriver: options.attachmentDriver ?? 'local',
    fileName: 'contract.pdf',
    mimeType: 'application/pdf',
    storagePath: 'org_org-1/tenant_tenant-1/contract.pdf',
    content: null,
  })
  const partition = Object.assign(new AttachmentPartition(), {
    code: 'private',
    isPublic: false,
    storageDriver: options.partitionDriver ?? 'gcs',
    configJson: { bucket: 'prod-bucket' },
    accessResolverRequirements: [],
  })

  const em = {
    findOne: jest.fn(async () => partition),
  } as unknown as EntityManager

  const rbac = {
    userHasAllFeatures: jest.fn(async () => true),
    loadAcl: jest.fn(async () => ({ isSuperAdmin: false, organizations: ['org-1'] })),
    getEffectiveFeatures: jest.fn(async () => ['attachments.view']),
  }

  let service!: DefaultAttachmentService
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'rbacService') return rbac
      if (name === 'attachmentService') return service
      throw new Error(`unexpected resolve(${name})`)
    }),
  } as unknown as AwilixContainer

  const factory = (options.factoryOverride ?? new StorageDriverFactory(em)) as StorageDriverFactory
  service = new DefaultAttachmentService(em, factory, null, () => createAttachmentAccessContext(container))

  jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => {
    if (entity === AttachmentPartition) return partition as never
    return attachment as never
  })

  return {
    factory,
    args: {
      container,
      em,
      userId: 'user-1',
      ...scope,
      inDir: '/sandbox/in',
      files: { attachments: [{ attachmentId, ocrText: false }] },
    },
  }
}

describe('attachmentStager resolveForAttachmentRecord routing', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    registerAttachmentAccessResolvers([{
      moduleId: 'documents',
      resolvers: [{
        id: 'documents.test-owner',
        targetPartition: 'private',
        targetEntity: 'documents:document',
        resolve: async () => ({ ok: true }),
      }],
    }])
  })

  afterEach(() => {
    registerAttachmentAccessResolvers([])
  })

  it('rejects a document with no owner resolver before looking up its storage driver', async () => {
    registerAttachmentAccessResolvers([])
    const resolveForAttachmentRecord = jest.fn()
    const { args } = createHarness({ factoryOverride: { resolveForAttachmentRecord } })

    await expect(stageAttachments(args)).rejects.toMatchObject({ status: 403 })
    expect(resolveForAttachmentRecord).not.toHaveBeenCalled()
    expect(writeFile).not.toHaveBeenCalled()
  })

  it('invokes resolveForAttachmentRecord (not resolveForPartition) when present on the factory', async () => {
    const read = jest.fn(async () => ({ buffer: Buffer.from('r2-bytes') }))
    const resolveForAttachmentRecord = jest.fn(async () => ({ key: 'cloudflare-r2', read }))
    const resolveForPartition = jest.fn()

    const { args } = createHarness({
      attachmentDriver: 'cloudflare-r2',
      partitionDriver: 'cloudflare-r2',
      factoryOverride: {
        resolveForAttachmentRecord,
        resolveForPartition,
      } as unknown as StorageDriverFactory,
    })

    const staged = await stageAttachments(args)

    expect(staged).toEqual([{ fileName: 'contract.pdf', hasSidecar: false }])
    expect(resolveForAttachmentRecord).toHaveBeenCalledWith(
      { partitionCode: 'private', storageDriver: 'cloudflare-r2' },
      scope,
    )
    expect(resolveForPartition).not.toHaveBeenCalled()
    expect(writeFile).toHaveBeenCalledWith('/sandbox/in/contract.pdf', Buffer.from('r2-bytes'))
  })

  it('stages historical local attachments cleanly after a partition switches to a remote driver', async () => {
    const { factory, args } = createHarness({
      attachmentDriver: 'local',
      partitionDriver: 'remote-cloud',
    })
    const remoteRead = jest.fn(async () => ({ buffer: Buffer.from('wrong-remote') }))
    factory.registerDriver('remote-cloud', () => ({
      key: 'remote-cloud',
      store: jest.fn(),
      read: remoteRead,
      delete: jest.fn(),
      toLocalPath: jest.fn(),
    } as unknown as StorageDriver))
    const localReadSpy = jest
      .spyOn(LocalStorageDriver.prototype, 'read')
      .mockResolvedValueOnce({ buffer: Buffer.from('historical-local-bytes') })
    try {
      const staged = await stageAttachments(args)
      expect(staged).toEqual([{ fileName: 'contract.pdf', hasSidecar: false }])
      expect(localReadSpy).toHaveBeenCalledWith('private', 'org_org-1/tenant_tenant-1/contract.pdf')
      expect(remoteRead).not.toHaveBeenCalled()
      expect(writeFile).toHaveBeenCalledWith('/sandbox/in/contract.pdf', Buffer.from('historical-local-bytes'))
    } finally {
      localReadSpy.mockRestore()
    }
  })

  it('fails closed without writing files when resolveForAttachmentRecord rejects with edition_unavailable', async () => {
    const resolveForAttachmentRecord = jest.fn(async () => {
      throw new AttachmentStorageConfigurationError('edition_unavailable')
    })

    const { args } = createHarness({
      attachmentDriver: 'gcs',
      partitionDriver: 'gcs',
      factoryOverride: {
        resolveForAttachmentRecord,
        resolveForPartition: jest.fn(),
      } as unknown as StorageDriverFactory,
    })

    await expect(stageAttachments(args)).rejects.toMatchObject({
      status: 503,
      code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID',
      reason: 'edition_unavailable',
    })
    expect(writeFile).not.toHaveBeenCalled()
  })
})
