/** @jest-environment node */

const mockCreateNotification = jest.fn()

jest.mock('@open-mercato/core/modules/notifications/lib/notificationBuilder', () => ({
  buildNotificationFromType: jest.fn((type: { type: string }, input: Record<string, unknown>) => ({ type: type.type, ...input })),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: jest.fn(() => ({ create: mockCreateNotification })),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => true,
  isModuleEnabled: (moduleId: string) => moduleId === 'notifications',
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import handle, { metadata } from '../record-assignment-notification'

const payload = {
  id: 'assignment-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  entityId: 'catalog:catalog_product',
  recordId: 'record-1',
  userId: 'user-2',
  teamId: null,
  relation: 'assignee' as const,
  assignedByUserId: 'user-1',
}

describe('record assignment notification subscriber', () => {
  const ctx = { resolve: jest.fn() as <T = unknown>(name: string) => T }

  beforeEach(() => {
    mockCreateNotification.mockReset()
  })

  test('listens to the persistent record assignment created event', () => {
    expect(metadata).toMatchObject({ event: 'access_scopes.record_assignment.created', persistent: true })
  })

  test('notifies the new assignee tenant-wide so cross-company recipients are reachable', async () => {
    await handle(payload, ctx)
    expect(mockCreateNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'access_scopes.record_assignment.assigned',
        recipientUserId: 'user-2',
        sourceEntityType: 'catalog:catalog_product',
        sourceEntityId: 'record-1',
      }),
      { tenantId: 'tenant-1', organizationId: null },
    )
  })

  test('ignores 404 when the recipient is deactivated or missing, and rethrows other errors', async () => {
    mockCreateNotification.mockRejectedValueOnce(new CrudHttpError(404, { error: 'User not found' }))
    await expect(handle(payload, ctx)).resolves.toBeUndefined()

    const transient = new Error('db unavailable')
    mockCreateNotification.mockRejectedValueOnce(transient)
    await expect(handle(payload, ctx)).rejects.toBe(transient)
  })

  test('skips self-assignments and team assignments', async () => {
    await handle({ ...payload, assignedByUserId: 'user-2' }, ctx)
    await handle({ ...payload, userId: null, teamId: 'team-1' }, ctx)
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })
})
