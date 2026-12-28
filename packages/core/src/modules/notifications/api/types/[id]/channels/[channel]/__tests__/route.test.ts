/** @jest-environment node */

const TENANT = '11111111-1111-4111-8111-111111111111'
const HOME_ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'

const authState: { auth: { sub: string; tenantId: string; orgId?: string | null } | null } = {
  auth: { sub: USER, tenantId: TENANT, orgId: HOME_ORG },
}

const rbacState = {
  available: true,
  unrestricted: true,
}

const rbacService = {
  resolveFeatureOrganizationAccess: jest.fn(async () => ({
    unrestricted: rbacState.unrestricted,
    filterOrganizationIds: () => [],
  })),
}

const em = {
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  remove: jest.fn(),
  flush: jest.fn(),
  clear: jest.fn(),
  transactional: jest.fn(),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') {
      if (!rbacState.available) throw new Error('rbacService not registered')
      return rbacService
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
  dispose: jest.fn(async () => {}),
}

const runGuardedNotificationWriteMock = jest.fn(
  async (
    _container: unknown,
    _scope: unknown,
    _req: unknown,
    _options: unknown,
    write: () => Promise<unknown>,
  ) => ({ ok: true, result: await write() }),
)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authState.auth),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
  loadDictionary: async () => ({}),
  detectLocale: async () => 'en',
}))

jest.mock('@open-mercato/shared/lib/logger', () => ({
  createLogger: () => ({ child: () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }) }),
}))

const syncNotificationTypesMock = jest.fn(async () => ({ created: 0, updated: 0, deleted: 0 }))

jest.mock('../../../../../../lib/notification-type-registry', () => ({
  syncNotificationTypes: (...args: unknown[]) => syncNotificationTypesMock(...args),
  getNotificationType: (id: string) =>
    id === 'a.builtin' ? { type: 'a.builtin', channels: ['in_app', 'email'] } : undefined,
}))

jest.mock('../../../../../../lib/notification-channel-registry', () => ({
  getNotificationChannels: () => [{ id: 'in_app' }, { id: 'email' }, { id: 'push' }],
}))

jest.mock('../../../../../../lib/deliveryStrategies', () => ({
  getNotificationDeliveryStrategies: () => [{ id: 'in_app' }, { id: 'email' }, { id: 'push' }],
}))

jest.mock('../../../../../../lib/routeHelpers', () => {
  const { isCrudHttpError } = jest.requireActual('@open-mercato/shared/lib/crud/errors')
  return {
    NOTIFICATION_SETTINGS_RESOURCE_KIND: 'notifications.settings',
    notificationCrudErrorResponse: (error: unknown) =>
      isCrudHttpError(error)
        ? Response.json((error as { body: unknown }).body ?? {}, { status: (error as { status: number }).status })
        : null,
    runGuardedNotificationWrite: (...args: never[]) => runGuardedNotificationWriteMock(...args),
  }
})

import { PUT, DELETE } from '../route'
import { NotificationType, NotificationTypeOverride } from '../../../../../../data/entities'

function typeRow() {
  return {
    id: 'a.builtin',
    tenantId: null,
    labelKey: 'a.builtin.label',
    descriptionKey: null,
    category: 'a',
    silent: false,
    nonOptOut: false,
  }
}

function makeRequest(method: 'PUT' | 'DELETE') {
  return new Request('https://example.test/api/notifications/types/a.builtin/channels/push', { method })
}

function makeCtx(id = 'a.builtin', channel = 'push') {
  return { params: Promise.resolve({ id, channel }) }
}

beforeEach(() => {
  jest.clearAllMocks()
  authState.auth = { sub: USER, tenantId: TENANT, orgId: HOME_ORG }
  rbacState.available = true
  rbacState.unrestricted = true
  em.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({ ...data }))
  em.transactional.mockImplementation(async (fn: (tem: typeof em) => Promise<unknown>) => fn(em))
  runGuardedNotificationWriteMock.mockImplementation(
    async (_c: unknown, _s: unknown, _r: unknown, _o: unknown, write: () => Promise<unknown>) => ({
      ok: true,
      result: await write(),
    }),
  )
})

describe('PUT / DELETE /api/notifications/types/[id]/channels/[channel]', () => {
  it.each([
    ['PUT', PUT],
    ['DELETE', DELETE],
  ] as const)('%s 401s without an authenticated tenant', async (method, handler) => {
    authState.auth = null
    const response = await handler(makeRequest(method), makeCtx())
    expect(response.status).toBe(401)
  })

  it.each([
    ['PUT', PUT],
    ['DELETE', DELETE],
  ] as const)('%s 403s an org-restricted admin before syncing or loading types', async (method, handler) => {
    rbacState.unrestricted = false
    const response = await handler(makeRequest(method), makeCtx())
    expect(response.status).toBe(403)
    expect(rbacService.resolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      USER,
      ['notifications.manage'],
      { tenantId: TENANT },
    )
    expect(syncNotificationTypesMock).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    ['PUT', PUT],
    ['DELETE', DELETE],
  ] as const)('%s 403s (fails closed) when rbacService is unavailable', async (method, handler) => {
    rbacState.available = false
    const response = await handler(makeRequest(method), makeCtx())
    expect(response.status).toBe(403)
    expect(syncNotificationTypesMock).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
  })

  it('PUT enables a channel for a tenant-wide admin and passes organizationId: null to the mutation guard', async () => {
    em.findOne.mockImplementation(async (entity: unknown) =>
      entity === NotificationType ? typeRow() : null,
    )
    const response = await PUT(makeRequest('PUT'), makeCtx('a.builtin', 'push'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as { ok: boolean; item: { channels: string[] } }
    expect(body.ok).toBe(true)
    expect(body.item.channels).toEqual(['in_app', 'email', 'push'])
    expect(runGuardedNotificationWriteMock).toHaveBeenCalledTimes(1)
    const [, scope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; userId: string },
    ]
    expect(scope).toEqual({ tenantId: TENANT, organizationId: null, userId: USER })
  })

  it('DELETE disables a channel for a tenant-wide admin and passes organizationId: null to the mutation guard', async () => {
    const existing = {
      id: 'ov-1',
      tenantId: TENANT,
      notificationTypeId: 'a.builtin',
      channels: ['in_app', 'email', 'push'],
      nonOptOut: null,
    }
    em.findOne.mockImplementation(async (entity: unknown) =>
      entity === NotificationType ? typeRow() : entity === NotificationTypeOverride ? existing : null,
    )
    const response = await DELETE(makeRequest('DELETE'), makeCtx('a.builtin', 'push'))
    expect(response.status).toBe(200)
    const body = (await response.json()) as { ok: boolean; item: { channels: string[] } }
    expect(body.ok).toBe(true)
    expect(body.item.channels).toEqual(['in_app', 'email'])
    expect(runGuardedNotificationWriteMock).toHaveBeenCalledTimes(1)
    const [, scope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; userId: string },
    ]
    expect(scope).toEqual({ tenantId: TENANT, organizationId: null, userId: USER })
  })
})
