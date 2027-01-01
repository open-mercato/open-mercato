import type { AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveStaffProjectAccess } from '../../lib/time-tracking/listProjectAccess'
import { attachmentAccessResolvers, protectedAttachmentTargets } from '../attachment-access'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../../lib/time-tracking/listProjectAccess', () => ({ resolveStaffProjectAccess: jest.fn() }))

const entityId = 'staff:staff_time_task'
const taskId = '55555555-5555-4555-8555-555555555555'
const scope = { tenantId: 'tenant', organizationId: 'org' }
const resolver = attachmentAccessResolvers[0]
const resolve = (overrides = {}) => resolver.resolve({
  subject: { ...scope, auth: { sub: 'employee' }, userFeatures: ['staff.timesheets.tasks.*'] },
  action: 'read', em: {}, signal: new AbortController().signal, container: {},
  targets: [{ entityId, recordId: taskId, origin: 'primary' }],
  ...overrides,
} as unknown as AttachmentAccessInput)

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(resolveStaffProjectAccess).mockResolvedValue({ canManageAll: false, projectIds: ['allowed'], staffMemberId: 'member' })
  jest.mocked(findWithDecryption).mockResolvedValue([])
})

it('requires record access on every partition', () => {
  expect(protectedAttachmentTargets).toEqual([{ resolverId: resolver.id, targetEntity: entityId, targetPartition: '*' }])
})

it.each(['read', 'metadata', 'create', 'delete', 'reassign', 'export', 'render'])('denies %s outside active projects', async action => {
  expect(await resolve({ action })).toMatchObject({ ok: false })
  expect(findWithDecryption).toHaveBeenCalledWith({}, expect.anything(), {
    ...scope, deletedAt: null, id: { $in: [taskId] }, timeProjectId: { $in: ['allowed'] },
  }, expect.anything(), scope)
})

it('allows writes inside the project and rechecks under the commit lock', async () => {
  jest.mocked(findWithDecryption).mockResolvedValue([{ id: taskId }])
  await expect(resolve({ action: 'create', commitBoundary: true })).resolves.toEqual({ ok: true })
  expect(findWithDecryption).toHaveBeenCalledWith({}, expect.anything(), expect.anything(),
    expect.objectContaining({ lockMode: expect.anything(), refresh: true }), scope)
})

it('refuses a second inaccessible task even when the primary is reachable', async () => {
  jest.mocked(findWithDecryption).mockResolvedValue([{ id: taskId }])
  expect(await resolve({ targets: [
    { entityId, recordId: taskId, origin: 'primary' },
    { entityId, recordId: '11111111-1111-4111-8111-111111111111', origin: 'assignment' },
  ] })).toMatchObject({ ok: false })
})

it('refuses writes by viewers even when the task would be reachable', async () => {
  expect(await resolve({ action: 'delete', subject: { ...scope, auth: { sub: 'viewer' }, userFeatures: ['staff.timesheets.tasks.view'] } })).toMatchObject({ ok: false })
  expect(findWithDecryption).not.toHaveBeenCalled()
})
