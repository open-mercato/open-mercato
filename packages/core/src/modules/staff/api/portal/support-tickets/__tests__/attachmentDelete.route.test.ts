/** @jest-environment node */

const mockResolveScope = jest.fn()
const mockLoadOwnedTicket = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockRunAfterSuccess = jest.fn()
const mockLoadPortalAttachmentsApi = jest.fn()
const mockEmitAttachmentActivity = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockRelease = jest.fn()
const mockReadTags = jest.fn()

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CUSTOMER_USER_ID = '44444444-4444-4444-8444-444444444444'
const TASK_ID = '55555555-5555-4555-8555-555555555555'
const ATTACHMENT_ID = '77777777-7777-4777-8777-777777777777'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
    t: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => null,
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../../lib/support/portalTickets', () => ({
  PORTAL_SUPPORT_TICKETS_VIEW_FEATURE: 'portal.support_tickets.view',
  PORTAL_SUPPORT_TICKETS_MANAGE_FEATURE: 'portal.support_tickets.manage',
  resolveSupportPortalScope: (...args: unknown[]) => mockResolveScope(...args),
  loadPortalOwnedTicket: (...args: unknown[]) => mockLoadOwnedTicket(...args),
}))

jest.mock('../../../../lib/support/portalRoute', () => {
  const actual = jest.requireActual('../../../../lib/support/portalRoute')
  return { ...actual, checkPortalRateLimit: jest.fn(async () => null) }
})

jest.mock('../../../../lib/support/portalAttachments', () => ({
  loadPortalAttachmentsApi: (...args: unknown[]) => mockLoadPortalAttachmentsApi(...args),
  listCustomerVisibleAttachments: jest.fn(),
  portalAttachmentAuth: jest.fn(),
  readAttachmentTags: (...args: unknown[]) => mockReadTags(...args),
  serializePortalAttachment: jest.fn(),
  portalSupportAttachmentItemSchema: jest.requireActual('zod').z.object({}).passthrough(),
}))

jest.mock('../../../../lib/support/supportActivity', () => ({
  emitSupportAttachmentActivity: (...args: unknown[]) => mockEmitAttachmentActivity(...args),
}))

import { DELETE as deleteAttachment } from '../[id]/attachments/route'

const em = {}
const scope = {
  auth: { sub: CUSTOMER_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  container: {
    resolve: jest.fn((token: string) => {
      if (token === 'attachmentService') return { releaseScoped: mockRelease }
      return undefined
    }),
  },
  em,
}
const attachment = {
  id: ATTACHMENT_ID,
  partitionCode: 'support',
  storageDriver: 'local',
  storagePath: 'support/file.pdf',
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
}

function deleteRequest(): Request {
  return new Request(
    `http://localhost/api/staff/portal/support-tickets/${TASK_ID}/attachments?attachmentId=${ATTACHMENT_ID}`,
    { method: 'DELETE' },
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockReadTags.mockReturnValue(['customer-visible', 'customer-upload:' + CUSTOMER_USER_ID])
  mockRelease.mockResolvedValue(undefined)
  mockResolveScope.mockResolvedValue(scope)
  mockLoadOwnedTicket.mockResolvedValue({ task: { id: TASK_ID }, ticket: { id: 'ticket-1' } })
  mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: mockRunAfterSuccess })
  mockFindOneWithDecryption.mockResolvedValue(attachment)
  mockLoadPortalAttachmentsApi.mockResolvedValue({ Attachment: class {} })
})

describe('portal support ticket attachment delete', () => {
  it('pins the exact owner, visibility and uploader through the scoped removal transaction', async () => {
    const response = await deleteAttachment(deleteRequest())
    expect(response.status).toBe(200)
    expect(mockRelease).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      attachmentId: ATTACHMENT_ID,
      expectedOwner: { entityId: 'staff:staff_time_task', recordId: TASK_ID },
      expectedAssignment: { type: 'staff:staff_time_task', id: TASK_ID },
      expectedPartitionCode: 'support',
      expectedTags: ['customer-visible', 'customer-upload:' + CUSTOMER_USER_ID],
    }, { em })
    expect(mockEmitAttachmentActivity).toHaveBeenCalledWith(
      { id: TASK_ID }, { id: 'ticket-1' }, 'attachment_removed', ATTACHMENT_ID,
    )
  })

  it('refuses another uploader before invoking the service', async () => {
    mockReadTags.mockReturnValue(['customer-visible', 'customer-upload:someone-else'])
    expect((await deleteAttachment(deleteRequest())).status).toBe(403)
    expect(mockRelease).not.toHaveBeenCalled()
  })

  it('answers 404 with no side effects on a concurrent unshare or removal', async () => {
    const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
    mockRelease.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Attachment not found' }))
    const response = await deleteAttachment(deleteRequest())
    expect(response.status).toBe(404)
    expect(mockEmitAttachmentActivity).not.toHaveBeenCalled()
    expect(mockRunAfterSuccess).not.toHaveBeenCalled()
  })

  it('does not report success when the provider fails', async () => {
    mockRelease.mockRejectedValueOnce(new Error('storage service unavailable'))
    expect((await deleteAttachment(deleteRequest())).status).toBe(500)
    expect(mockEmitAttachmentActivity).not.toHaveBeenCalled()
    expect(mockRunAfterSuccess).not.toHaveBeenCalled()
  })

  it('fails closed with 503 on storage configuration errors', async () => {
    const { AttachmentStorageConfigurationError } = await import('@open-mercato/core/modules/attachments')
    mockRelease.mockRejectedValueOnce(new AttachmentStorageConfigurationError('edition_unavailable'))
    const response = await deleteAttachment(deleteRequest())
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Attachment storage configuration is unavailable.',
      code: 'ATTACHMENT_STORAGE_CONFIGURATION_INVALID',
      reason: 'edition_unavailable',
    })
    expect(mockRunAfterSuccess).not.toHaveBeenCalled()
  })
})
