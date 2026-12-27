import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { AttachmentAccessAction, AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
import {
  SYNC_EXCEL_ATTACHMENT_ENTITY_ID,
  attachmentAccessResolvers,
  protectedAttachmentTargets,
} from '../attachment-access'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const UPLOAD_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'
const resolver = attachmentAccessResolvers[0]

function makeInput(overrides: {
  action?: AttachmentAccessAction
  userFeatures?: string[]
  isSuperAdmin?: boolean
  recordId?: string
  tenantId?: string | null
  organizationId?: string | null
} = {}): AttachmentAccessInput {
  const tenantId = overrides.tenantId !== undefined ? overrides.tenantId : TENANT_ID
  const organizationId = overrides.organizationId !== undefined ? overrides.organizationId : ORG_ID
  const recordId = overrides.recordId ?? UPLOAD_ID
  const em = {} as EntityManager
  const container = { resolve: jest.fn(() => em) } as unknown as AwilixContainer
  return {
    action: overrides.action ?? 'read',
    subject: {
      auth: {
        sub: 'user-1',
        tenantId,
        orgId: organizationId,
        isApiKey: false,
        userId: 'user-1',
        isSuperAdmin: overrides.isSuperAdmin === true,
      },
      tenantId,
      organizationId,
      userFeatures: Object.freeze(overrides.userFeatures ?? ['sync_excel.view']),
      isSuperAdmin: overrides.isSuperAdmin === true,
    },
    attachment: {
      id: 'att-1',
      entityId: SYNC_EXCEL_ATTACHMENT_ENTITY_ID,
      recordId,
      partitionCode: 'privateAttachments',
      tenantId,
      organizationId,
      fileName: 'import.csv',
      mimeType: 'text/csv',
    },
    partition: {
      code: 'privateAttachments',
      isPublic: false,
      tenantId: null,
      organizationId: null,
    },
    targets: Object.freeze([
      Object.freeze({ entityId: SYNC_EXCEL_ATTACHMENT_ENTITY_ID, recordId, origin: 'primary' as const }),
    ]),
    container,
    em,
    cache: new Map(),
    signal: new AbortController().signal,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('sync_excel attachment access resolver', () => {
  it('declares protected target coverage for sync_excel:upload across all partitions', () => {
    expect(protectedAttachmentTargets).toEqual([
      {
        resolverId: 'sync_excel.upload-attachments',
        targetPartition: '*',
        targetEntity: SYNC_EXCEL_ATTACHMENT_ENTITY_ID,
      },
    ])
  })

  it.each(['read', 'render', 'metadata', 'export'] as const)(
    'denies %s when caller has attachments.view but lacks sync_excel.view',
    async (action) => {
      const result = await resolver.resolve(
        makeInput({ action, userFeatures: ['attachments.view'] }),
      )
      expect(result).toEqual({ ok: false, status: 403, reason: 'sync_excel_access_denied' })
      expect(findWithDecryption).not.toHaveBeenCalled()
    },
  )

  it.each(['create', 'delete', 'reassign'] as const)(
    'requires sync_excel.run for %s and denies callers with only sync_excel.view',
    async (action) => {
      const result = await resolver.resolve(
        makeInput({ action, userFeatures: ['attachments.manage', 'sync_excel.view'] }),
      )
      expect(result).toEqual({ ok: false, status: 403, reason: 'sync_excel_access_denied' })
      expect(findWithDecryption).not.toHaveBeenCalled()
    },
  )

  it('allows read when caller holds sync_excel.view and parent upload exists in scope', async () => {
    jest.mocked(findWithDecryption).mockResolvedValueOnce([{ id: UPLOAD_ID }])
    const result = await resolver.resolve(makeInput({ action: 'read', userFeatures: ['sync_excel.view'] }))
    expect(result).toEqual({ ok: true })
    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { id: { $in: [UPLOAD_ID] }, tenantId: TENANT_ID, organizationId: ORG_ID },
      { fields: ['id'] },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('allows superadmin when parent upload exists in scope', async () => {
    jest.mocked(findWithDecryption).mockResolvedValueOnce([{ id: UPLOAD_ID }])
    const result = await resolver.resolve(makeInput({ action: 'delete', userFeatures: [], isSuperAdmin: true }))
    expect(result).toEqual({ ok: true })
  })

  it('returns 404 when parent upload does not exist in caller scope', async () => {
    jest.mocked(findWithDecryption).mockResolvedValueOnce([])
    const result = await resolver.resolve(makeInput({ action: 'read', userFeatures: ['sync_excel.view'] }))
    expect(result).toEqual({ ok: false, status: 404, reason: 'upload_not_found' })
  })

  it('returns 404 for malformed non-UUID upload ids without hitting the database', async () => {
    const result = await resolver.resolve(makeInput({ recordId: 'not-a-uuid', userFeatures: ['sync_excel.view'] }))
    expect(result).toEqual({ ok: false, status: 404, reason: 'upload_not_found' })
    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('batches scoped owners and reuses their results across actions without caching the decision', async () => {
    const missingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const input = makeInput({ userFeatures: ['sync_excel.*'] })
    const targets = [
      ...input.targets,
      { entityId: SYNC_EXCEL_ATTACHMENT_ENTITY_ID, recordId: missingId, origin: 'assignment' as const },
    ]
    jest.mocked(findWithDecryption).mockResolvedValueOnce([{ id: UPLOAD_ID }])

    await expect(resolver.resolve({ ...input, targets })).resolves.toEqual({ ok: true })
    await expect(resolver.resolve({ ...input, targets, action: 'reassign' })).resolves.toMatchObject({ ok: false, status: 404 })
    expect(findWithDecryption).toHaveBeenCalledTimes(1)
    expect(findWithDecryption).toHaveBeenCalledWith(
      input.em, expect.anything(), { id: { $in: [UPLOAD_ID, missingId] }, tenantId: TENANT_ID, organizationId: ORG_ID },
      { fields: ['id'] }, { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })
})
