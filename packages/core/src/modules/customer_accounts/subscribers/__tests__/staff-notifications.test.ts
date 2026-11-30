import { createEventBus } from '@open-mercato/events'
import { Notification } from '@open-mercato/core/modules/notifications/data/entities'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import notifyDomainActivated, { metadata as activated } from '../notifyDomainActivated'
import notifyDomainDnsFailed, { metadata as dnsFailed } from '../notifyDomainDnsFailed'
import notifyDomainTlsFailed, { metadata as tlsFailed } from '../notifyDomainTlsFailed'
import notifyDomainVerified, { metadata as verified } from '../notifyDomainVerified'
import notifyStaffOnSignup, { metadata as signup } from '../notifyStaffOnSignup'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: jest.fn(),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const otherOrganizationId = '33333333-3333-4333-8333-333333333333'
const sourceEntityId = '44444444-4444-4444-8444-444444444444'
const scope = { tenantId, organizationId }
const reason = 'No matching DNS record'
const payload = { ...scope, id: sourceEntityId, email: 'signup@example.com', hostname: 'portal.example.com', reason }
const domainHref = '/backend/customer_accounts/settings/domain'
const signupHref = `/backend/customer_accounts/users/${sourceEntityId}`
const domainFeature = 'customer_accounts.domain.manage'

const subscribers = [
  { ...signup, handler: notifyStaffOnSignup },
  { ...verified, handler: notifyDomainVerified },
  { ...activated, handler: notifyDomainActivated },
  { ...dnsFailed, handler: notifyDomainDnsFailed },
  { ...tlsFailed, handler: notifyDomainTlsFailed },
]

function setup({ enabled = true } = {}) {
  const createNotification = jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
    ...data,
    id: 'notification-id',
    status: 'unread',
    createdAt: new Date(),
  }))
  const db = {
    selectFrom: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    execute: jest.fn()
      .mockResolvedValueOnce([
        { user_id: 'authorized', features_json: ['customer_accounts.*'], is_super_admin: false },
        { user_id: 'other-organization', features_json: ['customer_accounts.*'], is_super_admin: false },
        { user_id: 'missing-feature', features_json: ['customer_accounts.view'], is_super_admin: false },
      ])
      .mockResolvedValue([]),
    getExecutor: jest.fn(() => ({
      transformQuery: (query: unknown) => query,
      compileQuery: (query: unknown) => query,
      executeQuery: async () => ({ rows: [] }),
    })),
  }
  const em = {
    fork: jest.fn().mockReturnThis(),
    getMetadata: () => ({ find: () => enabled ? { class: Notification } : undefined }),
    getKysely: () => db,
    transactional: jest.fn((work: (transaction: unknown) => Promise<void>) => work(em)),
    findOne: jest.fn().mockResolvedValue(null),
    create: createNotification,
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const emit = jest.fn().mockResolvedValue(undefined)
  const emitEvent = jest.fn().mockResolvedValue(undefined)
  const userHasAllFeatures = jest.fn(async (userId: string) => userId === 'authorized')
  const resolve = <T = unknown>(name: string): T => {
    const services: Record<string, unknown> = {
      em,
      eventBus: { emit, emitEvent },
      rbacService: { userHasAllFeatures },
    }
    return services[name] as T
  }
  const bus = createEventBus({ resolve })
  bus.registerModuleSubscribers(subscribers)

  return { bus, createNotification, db, emit, emitEvent, userHasAllFeatures }
}

describe('customer account staff notifications', () => {
  it.each([
    { ...signup, type: 'customer_accounts.user.signup', feature: 'customer_accounts.manage', href: signupHref },
    { ...verified, type: verified.event, feature: domainFeature, href: domainHref },
    { ...activated, type: activated.event, feature: domainFeature, href: domainHref },
    { ...dnsFailed, type: dnsFailed.event, feature: domainFeature, href: domainHref, bodyVariables: { reason } },
    { ...tlsFailed, type: tlsFailed.event, feature: domainFeature, href: domainHref },
  ])('delivers $event only to staff authorized in its organization', async ({ event, type, feature, href, bodyVariables }) => {
    const { bus, createNotification, emit, emitEvent, userHasAllFeatures } = setup()

    await bus.emit(event, payload, scope)

    expect(userHasAllFeatures.mock.calls).toEqual([
      ['authorized', [feature], scope],
      ['other-organization', [feature], scope],
    ])
    expect(createNotification).toHaveBeenCalledTimes(1)
    expect(createNotification).toHaveBeenCalledWith(Notification, expect.objectContaining({
      ...scope,
      recipientUserId: 'authorized',
      type,
      sourceEntityId,
      sourceModule: 'customer_accounts',
      groupKey: sourceEntityId,
      linkHref: href,
      bodyVariables,
    }))
    expect(emit).toHaveBeenCalledWith('notifications.created', expect.objectContaining({
      ...scope,
      recipientUserId: 'authorized',
      type,
    }))
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('skips delivery when the notifications module is disabled', async () => {
    const { bus, db, emitEvent } = setup({ enabled: false })

    await expect(bus.dispatchQueued(signup.event, payload, scope)).resolves.toEqual([
      { subscriberId: signup.id, ok: true },
    ])
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('does not deliver from an unscoped or mismatched payload', async () => {
    const { bus, db, emitEvent } = setup()

    await bus.dispatchQueued(signup.event, payload)
    await bus.dispatchQueued(signup.event, payload, { tenantId })
    await bus.dispatchQueued(signup.event, { ...payload, organizationId: undefined }, scope)
    await bus.dispatchQueued(signup.event, { ...payload, organizationId: otherOrganizationId }, scope)

    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('reports a delivery failure and propagates it to queued dispatch', async () => {
    const { bus, db } = setup()
    const error = new Error('Notification recipient query failed')
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValue({ reportError } as NonNullable<ReturnType<typeof getTelemetryRuntime>>)
    db.execute.mockReset().mockRejectedValue(error)

    try {
      await expect(bus.dispatchQueued(verified.event, payload, scope)).resolves.toEqual([
        { subscriberId: verified.id, ok: false, error },
      ])
      expect(reportError).toHaveBeenCalledWith(error, expect.objectContaining({
        module: 'customer_accounts',
        code: 'customer_accounts.staff_notification_failed',
      }))
    } finally {
      jest.mocked(getTelemetryRuntime).mockReset()
    }
  })
})
