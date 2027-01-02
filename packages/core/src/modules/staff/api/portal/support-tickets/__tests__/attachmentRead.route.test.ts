/** @jest-environment node */

const mockResolveScope = jest.fn()
const mockLoadOwnedTicket = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
    t: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../../lib/support/portalTickets', () => ({
  PORTAL_SUPPORT_TICKETS_VIEW_FEATURE: 'portal.support_tickets.view',
  PORTAL_SUPPORT_TICKETS_MANAGE_FEATURE: 'portal.support_tickets.manage',
  resolveSupportPortalScope: (...args: unknown[]) => mockResolveScope(...args),
  loadPortalOwnedTicket: (...args: unknown[]) => mockLoadOwnedTicket(...args),
}))

import { registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
import { getEntityIds, registerEntityIds, type EntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { attachmentAccessResolvers, protectedAttachmentTargets } from '../../../../data/attachment-access'
import { GET } from '../[id]/attachments/route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const customerUserId = '44444444-4444-4444-8444-444444444444'
const taskId = '55555555-5555-4555-8555-555555555555'
const visibleFileId = '77777777-7777-4777-8777-777777777777'
const internalFileId = '88888888-8888-4888-8888-888888888888'

const fileRow = (id: string, fileName: string, tags: string[]) => ({
  id,
  entityId: 'staff:staff_time_task',
  recordId: taskId,
  partitionCode: 'privateAttachments',
  storageDriver: 'local',
  storagePath: `org/${fileName}`,
  storageMetadata: { tags },
  fileName,
  fileSize: 4,
  mimeType: 'text/plain',
  createdAt: new Date('2026-07-01T00:00:00.000Z'),
  tenantId,
  organizationId,
})
const files = [fileRow(visibleFileId, 'visible.txt', ['customer-visible']), fileRow(internalFileId, 'internal.txt', [])]
const partition = { code: 'privateAttachments', isPublic: false, tenantId: null, organizationId: null }
const resolvedServices: string[] = []
const scope = {
  auth: { sub: customerUserId, tenantId, orgId: organizationId, email: 'customer@example.test' },
  tenantId,
  organizationId,
  hasFeature: async () => true,
  container: {
    resolve: (name: string) => {
      resolvedServices.push(name)
      if (name === 'storageDriverFactory') {
        return { resolveForAttachmentRecord: async () => ({ read: async () => ({ buffer: Buffer.from('file') }) }) }
      }
      throw new Error(`not registered: ${name}`)
    },
  },
  em: { find: async () => [partition], findOne: async () => partition },
}

const request = (attachmentId?: string) => new Request(
  `http://localhost/api/staff/portal/support-tickets/${taskId}/attachments${attachmentId ? `?attachmentId=${attachmentId}` : ''}`,
)

let previousEntityIds: EntityIds

beforeEach(() => {
  previousEntityIds = getEntityIds(false)
  registerEntityIds({ attachments: { attachment: 'attachments:attachment' } })
  registerAttachmentAccessResolvers([
    { moduleId: 'staff', resolvers: attachmentAccessResolvers, protectedTargets: protectedAttachmentTargets },
  ])
  resolvedServices.length = 0
  mockResolveScope.mockResolvedValue(scope)
  mockLoadOwnedTicket.mockResolvedValue({ task: { id: taskId }, ticket: { id: 'ticket' } })
  mockFindWithDecryption.mockResolvedValue(files)
  mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: { id: string }) => (
    files.find((file) => file.id === where.id) ?? null
  ))
})
afterEach(() => {
  registerEntityIds(previousEntityIds)
  registerAttachmentAccessResolvers([])
})

describe('portal ticket files while staff files follow project membership', () => {
  it('lists the files shared with the customer who owns the ticket', async () => {
    const response = await GET(request())
    expect(response.status).toBe(200)
    const { items } = await response.json() as { items: { id: string }[] }
    expect(items.map((item) => item.id)).toEqual([visibleFileId])
  })

  it('serves a shared file without asking for a staff membership', async () => {
    const response = await GET(request(visibleFileId))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('file')
    expect(resolvedServices).not.toContain('rbacService')
  })

  it('keeps internal files and tickets of other customers hidden', async () => {
    expect((await GET(request(internalFileId))).status).toBe(404)
    mockLoadOwnedTicket.mockResolvedValue(null)
    expect((await GET(request(visibleFileId))).status).toBe(404)
  })
})
