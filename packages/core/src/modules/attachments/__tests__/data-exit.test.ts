import { asValue, createContainer } from 'awilix'
import * as findMod from '@open-mercato/shared/lib/encryption/find'
import {
  projectGdprReturnRecord,
  validateDataExitDeclaration,
  type DataExitContext,
} from '@open-mercato/shared/modules/data-exit'
import attachmentsDataExit from '../data-exit'
import { register as registerAttachmentsDi } from '../di'
import { DefaultAttachmentService } from '../lib/attachment-service'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

const findWithDecryptionMock = findMod.findWithDecryption as jest.Mock

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ATT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const ATT_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const ATT_FOREIGN_ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const ATT_FOREIGN_TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'
const ATT_GLOBAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5'
const ATT_PARTIAL_NULL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6'
const ATT_DATA_EXIT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa7'

function makeContext(
  scope: { tenantId: string; organizationId: string | null },
  registrations: Record<string, unknown>,
  signal: AbortSignal = new AbortController().signal,
): DataExitContext {
  const container = createContainer()
  for (const [key, value] of Object.entries(registrations)) {
    container.register(key, asValue(value))
  }
  return {
    scope,
    mode: 'plain',
    cursor: null,
    em: {} as DataExitContext['em'],
    container,
    signal,
    readRows: async () => ({ rows: [], cursor: null }),
  }
}

describe('attachments data-exit GDPR return declaration & owner enumeration', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('validates against the shared contract and keeps exact exclusions and entity policies', () => {
    const validated = validateDataExitDeclaration('attachments', attachmentsDataExit)
    expect(Object.keys(validated.exclude ?? {})).toEqual(['attachments:attachment_quota_reservation'])
    expect(Object.keys(validated.gdprReturn?.entities ?? {}).sort()).toEqual([
      'attachments:attachment',
      'attachments:attachment_document_extraction',
      'attachments:attachment_document_section',
      'attachments:attachment_partition',
      'attachments:attachment_privacy_cleanup',
    ])
    expect(validated.gdprReturn?.externalObjects?.map((source) => [source.id, source.kind])).toEqual([
      ['attachments.files', 'attachment'],
    ])
  })

  it('projects allowlisted fields and nested leaves while omitting storage paths, credentials, and opaque blobs', () => {
    const attachmentPolicy = attachmentsDataExit.gdprReturn!.entities!['attachments:attachment']
    const attachmentProjected = projectGdprReturnRecord(
      {
        id: ATT_1,
        tenant_id: TENANT_A,
        organization_id: ORG_A,
        entity_id: 'customers:customer_person',
        record_id: '00000000-0000-4000-8000-000000000001',
        partition_code: 'private',
        file_name: 'invoice.pdf',
        mime_type: 'application/pdf',
        file_size: 4096,
        storage_driver: 's3',
        storage_path: `org_${ORG_A}/tenant_${TENANT_A}/secret-key-invoice.pdf`,
        storage_metadata: {
          tags: ['finance', 'q4'],
          assignments: [{ type: 'sales:order', id: 'ord-1' }],
          providerEndpoint: 'https://s3.internal.local',
        },
        url: 'https://cdn.internal/private/secret-key-invoice.pdf',
        content: 'Invoice total 100 EUR',
        created_at: '2026-12-01T10:00:00.000Z',
      },
      attachmentPolicy,
    )

    expect(attachmentProjected.projected).toEqual({
      id: ATT_1,
      organization_id: ORG_A,
      entity_id: 'customers:customer_person',
      record_id: '00000000-0000-4000-8000-000000000001',
      file_name: 'invoice.pdf',
      mime_type: 'application/pdf',
      file_size: 4096,
      storage_metadata: { tags: ['finance', 'q4'] },
      content: 'Invoice total 100 EUR',
      created_at: '2026-12-01T10:00:00.000Z',
    })
    expect(attachmentProjected.omittedFields).toEqual(
      expect.arrayContaining(['partition_code', 'storage_driver', 'storage_path', 'tenant_id', 'url']),
    )
    expect(attachmentProjected.omittedNestedPaths).toEqual(
      expect.arrayContaining(['storage_metadata.assignments', 'storage_metadata.providerEndpoint']),
    )

    const partitionPolicy = attachmentsDataExit.gdprReturn!.entities!['attachments:attachment_partition']
    const partitionProjected = projectGdprReturnRecord(
      {
        id: ATT_2,
        tenant_id: TENANT_A,
        organization_id: ORG_A,
        code: 'private',
        title: 'Private files',
        description: null,
        storage_driver: 's3',
        config_json: {
          bucket: 'secret-bucket',
          accessKeyId: 'AKIA_SECRET',
          secretAccessKey: 'TOP_SECRET',
          endpoint: 'https://minio.internal',
        },
        access_resolver_requirements: [{ resolver: 'crm.owner' }],
        is_public: false,
        requires_ocr: true,
        ocr_model: 'gpt-4o',
        extract_document_structure: true,
        index_document_sections: false,
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      },
      partitionPolicy,
    )
    expect(partitionProjected.projected).not.toHaveProperty('config_json')
    expect(partitionProjected.projected).not.toHaveProperty('storage_driver')
    expect(partitionProjected.projected).not.toHaveProperty('access_resolver_requirements')
    expect(partitionProjected.projected).not.toHaveProperty('ocr_model')
    expect(JSON.stringify(partitionProjected.projected)).not.toContain('AKIA_SECRET')
    expect(JSON.stringify(partitionProjected.projected)).not.toContain('secret-bucket')

    const cleanupPolicy = attachmentsDataExit.gdprReturn!.entities!['attachments:attachment_privacy_cleanup']
    const cleanupProjected = projectGdprReturnRecord(
      {
        id: ATT_2,
        tenant_id: TENANT_A,
        organization_id: ORG_A,
        partition_code: 'private',
        storage_path: `org_${ORG_A}/tenant_${TENANT_A}/deleted.pdf`,
        indexed_section_ids: ['sec-1'],
      },
      cleanupPolicy,
    )
    expect(cleanupProjected.projected).toEqual({ id: ATT_2, organization_id: ORG_A })
    expect(cleanupProjected.omittedFields).toEqual(
      expect.arrayContaining(['indexed_section_ids', 'partition_code', 'storage_path', 'tenant_id']),
    )

    const extractionPolicy = attachmentsDataExit.gdprReturn!.entities!['attachments:attachment_document_extraction']
    const extractionProjected = projectGdprReturnRecord(
      {
        id: ATT_2,
        tenant_id: TENANT_A,
        organization_id: ORG_A,
        attachment_id: ATT_1,
        partition_code: 'private',
        content_sha256: 'abc',
        engine: 'pdf',
        engine_version: 1,
        status: 'completed',
        normalized_text: 'Decrypted body text',
        stats: { searchIndexed: true, internalHostPath: '/var/tmp/secret' },
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z',
      },
      extractionPolicy,
    )
    expect(extractionProjected.projected).toMatchObject({
      normalized_text: 'Decrypted body text',
      stats: { searchIndexed: true },
    })
    expect(extractionProjected.projected).not.toHaveProperty('partition_code')
    expect(extractionProjected.omittedNestedPaths).toEqual(['stats.internalHostPath'])
  })

  it('enumerates only in-scope attachments via module DI and never exposes raw storage paths or credentials', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: ATT_2,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        partitionCode: 'private',
        mimeType: 'application/pdf',
        fileSize: 2048,
        storagePath: `org_${ORG_A}/tenant_${TENANT_A}/2026_secret_doc.pdf`,
      },
      {
        id: ATT_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        partitionCode: 'private',
        mimeType: 'text/plain',
        fileSize: 128,
        storagePath: `org_${ORG_A}/tenant_${TENANT_A}/notes.txt`,
      },
      {
        id: ATT_FOREIGN_ORG,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        partitionCode: 'private',
        mimeType: 'text/plain',
        fileSize: 99,
        storagePath: `org_${ORG_B}/tenant_${TENANT_A}/foreign.txt`,
      },
      {
        id: ATT_FOREIGN_TENANT,
        tenantId: TENANT_B,
        organizationId: ORG_A,
        partitionCode: 'private',
        mimeType: 'text/plain',
        fileSize: 99,
        storagePath: `org_${ORG_A}/tenant_${TENANT_B}/other-tenant.txt`,
      },
      {
        id: ATT_GLOBAL,
        tenantId: null,
        organizationId: null,
        partitionCode: 'public',
        mimeType: 'image/png',
        fileSize: 55,
        storagePath: 'shared/logo.png',
      },
      {
        id: ATT_PARTIAL_NULL,
        tenantId: TENANT_A,
        organizationId: null,
        partitionCode: 'private',
        mimeType: 'text/plain',
        fileSize: 44,
        storagePath: 'legacy/partial.txt',
      },
      {
        id: ATT_DATA_EXIT,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        partitionCode: 'data_exit',
        mimeType: 'application/zip',
        fileSize: 10000,
        storagePath: `org_${ORG_A}/tenant_${TENANT_A}/part-0001.zip`,
      },
    ])

    const resolveForPartition = jest.fn(async () => ({ read: jest.fn() }))
    const service = new DefaultAttachmentService({} as never, { resolveForPartition } as never)
    const source = attachmentsDataExit.gdprReturn!.externalObjects![0]
    const refs = await source.enumerate(makeContext({ tenantId: TENANT_A, organizationId: ORG_A }, { attachmentService: service }))

    expect(refs).toEqual([
      { id: ATT_1, path: `files/${ATT_1}`, contentType: 'text/plain', sizeBytes: 128 },
      { id: ATT_2, path: `files/${ATT_2}`, contentType: 'application/pdf', sizeBytes: 2048 },
    ])
    expect(JSON.stringify(refs)).not.toContain('2026_secret_doc.pdf')
    expect(JSON.stringify(refs)).not.toContain('private')
    expect(resolveForPartition).toHaveBeenCalledTimes(1)
    expect(resolveForPartition).toHaveBeenCalledWith('private', { tenantId: TENANT_A, organizationId: ORG_A })
  })

  it('supports tenant-wide enumeration across organizations while still excluding global and partial-null rows', async () => {
    findWithDecryptionMock.mockResolvedValue([
      {
        id: ATT_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        partitionCode: 'private',
        mimeType: 'text/plain',
        fileSize: 10,
        storagePath: `org_${ORG_A}/tenant_${TENANT_A}/a.txt`,
      },
      {
        id: ATT_2,
        tenantId: TENANT_A,
        organizationId: ORG_B,
        partitionCode: 'private',
        mimeType: 'text/plain',
        fileSize: 20,
        storagePath: `org_${ORG_B}/tenant_${TENANT_A}/b.txt`,
      },
      {
        id: ATT_PARTIAL_NULL,
        tenantId: TENANT_A,
        organizationId: null,
        partitionCode: 'private',
        mimeType: 'text/plain',
        fileSize: 30,
        storagePath: 'legacy/orphan.txt',
      },
      {
        id: ATT_GLOBAL,
        tenantId: null,
        organizationId: null,
        partitionCode: 'public',
        mimeType: 'image/png',
        fileSize: 40,
        storagePath: 'shared/banner.png',
      },
      {
        id: ATT_FOREIGN_TENANT,
        tenantId: TENANT_B,
        organizationId: ORG_B,
        partitionCode: 'private',
        mimeType: 'text/plain',
        fileSize: 50,
        storagePath: `org_${ORG_B}/tenant_${TENANT_B}/foreign.txt`,
      },
    ])

    const resolveForPartition = jest.fn(async () => ({ read: jest.fn() }))
    const service = new DefaultAttachmentService({} as never, { resolveForPartition } as never)
    const refs = await service.enumerateForDataExit({ tenantId: TENANT_A, organizationId: null })

    expect(refs.map((ref) => ref.id)).toEqual([ATT_1, ATT_2])
    expect(resolveForPartition).toHaveBeenCalledTimes(2)
    expect(resolveForPartition).toHaveBeenCalledWith('private', { tenantId: TENANT_A, organizationId: ORG_A })
    expect(resolveForPartition).toHaveBeenCalledWith('private', { tenantId: TENANT_A, organizationId: ORG_B })
  })

  it('rejects in-scope rows that violate storage path or embedded tenant/org boundaries without leaking raw paths', async () => {
    const resolveForPartition = jest.fn(async () => ({ read: jest.fn() }))
    const service = new DefaultAttachmentService({} as never, { resolveForPartition } as never)

    const invalidPaths = [
      '../../../etc/passwd',
      '/var/lib/secret/file.pdf',
      `org_${ORG_B}/tenant_${TENANT_A}/cross-org.pdf`,
      `org_${ORG_A}/tenant_${TENANT_B}/cross-tenant.pdf`,
      's3://user:pass@bucket/key.pdf',
    ]

    for (const badPath of invalidPaths) {
      findWithDecryptionMock.mockResolvedValueOnce([
        {
          id: ATT_1,
          tenantId: TENANT_A,
          organizationId: ORG_A,
          partitionCode: 'private',
          mimeType: 'application/pdf',
          fileSize: 100,
          storagePath: badPath,
        },
      ])
      let thrown: Error | null = null
      try {
        await service.enumerateForDataExit({ tenantId: TENANT_A, organizationId: ORG_A })
      } catch (error) {
        thrown = error as Error
      }
      expect(thrown?.message).toBe('[internal] attachments_data_exit_storage_boundary_violation')
      expect(thrown?.message).not.toContain(badPath)
    }
    expect(resolveForPartition).not.toHaveBeenCalled()
  })

  it('fails closed on missing DI service and missing or failing storage without leaking credentials', async () => {
    const source = attachmentsDataExit.gdprReturn!.externalObjects![0]
    await expect(
      source.enumerate(makeContext({ tenantId: TENANT_A, organizationId: ORG_A }, {})),
    ).rejects.toThrow('[internal] attachments_data_exit_service_unavailable')

    // Zero in-scope rows returns cleanly without touching storage.
    findWithDecryptionMock.mockResolvedValueOnce([])
    const failingFactory = {
      resolveForPartition: jest.fn(async () => {
        throw new Error('RAW_S3_KEY_AKIA1234567890_MUST_NOT_LEAK')
      }),
    }
    const service = new DefaultAttachmentService({} as never, failingFactory as never)
    expect(await service.enumerateForDataExit({ tenantId: TENANT_A, organizationId: ORG_A })).toEqual([])
    expect(failingFactory.resolveForPartition).not.toHaveBeenCalled()

    // In-scope row with failing storage fails closed with a sanitized error.
    findWithDecryptionMock.mockResolvedValueOnce([
      {
        id: ATT_1,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        partitionCode: 'private',
        mimeType: 'application/pdf',
        fileSize: 256,
        storagePath: `org_${ORG_A}/tenant_${TENANT_A}/doc.pdf`,
      },
    ])
    let storageError: Error | null = null
    try {
      await source.enumerate(makeContext({ tenantId: TENANT_A, organizationId: ORG_A }, { attachmentService: service }))
    } catch (error) {
      storageError = error as Error
    }
    expect(storageError?.message).toBe('[internal] attachments_data_exit_storage_unavailable')
    expect(storageError?.message).not.toContain('AKIA1234567890')
  })

  it('wires attachmentService with enumerateForDataExit through attachments module DI', () => {
    const container = createContainer()
    registerAttachmentsDi(container)
    expect(container.hasRegistration('attachmentService')).toBe(true)
  })
})
