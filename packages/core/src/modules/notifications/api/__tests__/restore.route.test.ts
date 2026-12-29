import { PUT } from '../[id]/restore/route'

const restoreDismissedMock = jest.fn()
const runGuardedNotificationWriteMock = jest.fn()

jest.mock('../../lib/routeHelpers', () => ({
  NOTIFICATION_RESOURCE_KIND: 'notifications.notification',
  notificationValidationErrorResponse: jest.fn(() => Response.json({ error: 'Invalid' }, { status: 400 })),
  resolveNotificationContext: jest.fn(async () => ({
    service: { restoreDismissed: (...args: unknown[]) => restoreDismissedMock(...args) },
    scope: { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
    ctx: { container: {} },
  })),
  runGuardedNotificationWrite: (...args: unknown[]) => runGuardedNotificationWriteMock(...args),
}))

describe('PUT /api/notifications/[id]/restore', () => {
  beforeEach(() => {
    restoreDismissedMock.mockReset()
    runGuardedNotificationWriteMock.mockReset()
    runGuardedNotificationWriteMock.mockImplementation(
      async (_container: unknown, _scope: unknown, _req: unknown, _opts: unknown, write: () => Promise<unknown>) => ({
        ok: true,
        result: await write(),
      }),
    )
  })

  it('returns the authoritative restored notification status and action metadata (#7556)', async () => {
    const readAt = new Date('2026-12-19T10:00:00.000Z')
    const actionedAt = new Date('2026-12-19T10:00:05.000Z')
    restoreDismissedMock.mockResolvedValue({
      id: 'notif-1',
      status: 'actioned',
      actionTaken: 'approve',
      readAt,
      actionedAt,
    })

    const req = new Request('http://localhost/api/notifications/notif-1/restore', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'unread' }),
    })

    const res = await PUT(req, { params: Promise.resolve({ id: 'notif-1' }) })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      ok: true,
      status: 'actioned',
      actionTaken: 'approve',
      readAt: readAt.toISOString(),
      actionedAt: actionedAt.toISOString(),
    })
  })
})
