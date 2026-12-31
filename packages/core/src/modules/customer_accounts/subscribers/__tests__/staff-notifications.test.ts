import { asValue, createContainer } from 'awilix'
import { createEventBus } from '@open-mercato/events/bus'
import { Notification } from '@open-mercato/core/modules/notifications/data/entities'
import { runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitCustomerAccountsEvent } from '../../events'
import notifyDomainActivated, { metadata as activated } from '../notifyDomainActivated'
import notifyDomainDnsFailed, { metadata as dnsFailed } from '../notifyDomainDnsFailed'
import notifyDomainTlsFailed, { metadata as tlsFailed } from '../notifyDomainTlsFailed'
import notifyDomainVerified, { metadata as verified } from '../notifyDomainVerified'
import notifyStaffOnSignup, { metadata as signup } from '../notifyStaffOnSignup'
import notifyStaffOnEmailVerified, { metadata as emailVerifiedSub } from '../notifyStaffOnEmailVerified'

jest.mock('@open-mercato/events/bridge', () => ({
  publishCrossProcessEvent: jest.fn(),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const otherOrganizationId = '33333333-3333-4333-8333-333333333333'
const sourceEntityId = '44444444-4444-4444-8444-444444444444'
const scope = { tenantId, organizationId }
const reason = 'No matching DNS record'
const payload = { ...scope, id: sourceEntityId, email: 'signup@example.com' }
const domainPayload = { ...scope, id: sourceEntityId, hostname: 'portal.example.com', reason }
const domainHref = '/backend/customer_accounts/settings/domain'
const signupHref = `/backend/customer_accounts/users/${sourceEntityId}`
const domainFeature = 'customer_accounts.domain.manage'

const subscribers = [
  { ...signup, handler: notifyStaffOnSignup },
  { ...emailVerifiedSub, handler: notifyStaffOnEmailVerified },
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
    transactional: jest.fn((work: (transaction: unknown) => Promise<void>): Promise<void> => work(em)),
    findOne: jest.fn().mockResolvedValue(null),
    create: createNotification,
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const emit = jest.fn().mockResolvedValue(undefined)
  const emitEvent = jest.fn().mockResolvedValue(undefined)
  const filterUsersByOrganizationFeatures = jest.fn(async (userIds: string[]) =>
    userIds.filter((userId) => userId === 'authorized'))
  const resolve = <T = unknown>(name: string): T => {
    const services: Record<string, unknown> = {
      em,
      eventBus: { emit, emitEvent },
      rbacService: { filterUsersByOrganizationFeatures },
    }
    return services[name] as T
  }
  const bus = createEventBus({ resolve })
  bus.registerModuleSubscribers(subscribers)
  const { dispatchQueued } = bus
  if (!dispatchQueued) throw new Error('[internal] Queued event delivery is unavailable')

  return { bus, dispatchQueued, createNotification, db, emit, emitEvent, filterUsersByOrganizationFeatures }
}

describe('customer account staff notifications', () => {
  it.each([
    { event: 'customer_accounts.user.created', type: 'customer_accounts.user.signup', feature: 'customer_accounts.manage', href: signupHref },
    { event: 'customer_accounts.domain_mapping.verified', type: verified.event, feature: domainFeature, href: domainHref },
    { event: 'customer_accounts.domain_mapping.activated', type: activated.event, feature: domainFeature, href: domainHref },
    { event: 'customer_accounts.domain_mapping.dns_failed', type: dnsFailed.event, feature: domainFeature, href: domainHref },
    { event: 'customer_accounts.domain_mapping.tls_failed', type: tlsFailed.event, feature: domainFeature, href: domainHref },
  ] as const)('delivers $event only to staff authorized in its organization', async ({ event, type, feature, href }) => {
    const { bus, createNotification, emit, emitEvent, filterUsersByOrganizationFeatures } = setup()
    const container = createContainer().register({ eventBus: asValue(bus) })
    const eventPayload = event === signup.event ? payload : domainPayload
    await runWithRequestScopeContainer(container, () => emitCustomerAccountsEvent(event, eventPayload))

    const copyKey = type.replace('customer_accounts.', 'customer_accounts.notifications.')
    expect(filterUsersByOrganizationFeatures.mock.calls).toEqual([
      [['authorized', 'other-organization'], scope, [feature]],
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
      titleKey: `${copyKey}.title`,
      bodyKey: `${copyKey}.body`,
      bodyVariables: type === dnsFailed.event ? { reason } : undefined,
    }))
    expect(emit).toHaveBeenCalledWith('notifications.created', expect.objectContaining({
      ...scope,
      recipientUserId: 'authorized',
      type,
<<<<<<< HEAD
    }))
=======
    }), { ...scope, persistent: true })
>>>>>>> ca0b4bb4f6 (fix(communications): preserve scheduled recipients, inbox progress and notification delivery (#14418) (#14422))
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('skips delivery when the notifications module is disabled', async () => {
    const { dispatchQueued, db, emitEvent } = setup({ enabled: false })

    await expect(dispatchQueued(signup.event, payload, scope)).resolves.toEqual([
      { subscriberId: signup.id, ok: true },
    ])
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it.each([
    { cause: 'no event scope', eventPayload: payload, eventScope: undefined },
    { cause: 'no event organization', eventPayload: payload, eventScope: { tenantId } },
    { cause: 'no payload organization', eventPayload: { ...payload, organizationId: undefined }, eventScope: scope },
    { cause: 'conflicting organizations', eventPayload: { ...payload, organizationId: otherOrganizationId }, eventScope: scope },
    { cause: 'conflicting tenants', eventPayload: { ...payload, tenantId: 'other-tenant' }, eventScope: scope },
  ])('skips delivery with $cause', async ({ eventPayload, eventScope }) => {
    const { dispatchQueued, db, emitEvent } = setup()

    await expect(dispatchQueued(signup.event, eventPayload, eventScope)).resolves.toEqual([
      { subscriberId: signup.id, ok: true },
    ])
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('reports a delivery failure and propagates it to queued dispatch', async () => {
    const { dispatchQueued, db } = setup()
    const error = new Error('Notification recipient query failed')
    const reportError = jest.fn()
    const unregister = registerTelemetryRuntime({
      reportError,
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, work) => work(),
      recordHttpDuration: jest.fn(),
      shutdown: async () => undefined,
    })
    db.execute.mockReset().mockRejectedValue(error)

    try {
      await expect(dispatchQueued(verified.event, domainPayload, scope)).resolves.toEqual([
        { subscriberId: verified.id, ok: false, error },
      ])
      expect(reportError).toHaveBeenCalledWith(error, expect.objectContaining({
        module: 'customer_accounts',
        code: 'customer_accounts.staff_notification_failed',
      }))
    } finally {
      unregister()
    }
  })

  it('skips staff notifications for unverified public signups until email verification', async () => {
    const { dispatchQueued, createNotification, db } = setup()

    await expect(
      dispatchQueued(signup.event, { ...payload, emailVerified: false }, scope),
    ).resolves.toEqual([{ subscriberId: signup.id, ok: true }])
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(createNotification).not.toHaveBeenCalled()

    await expect(
      dispatchQueued(emailVerifiedSub.event, { ...payload, userId: sourceEntityId }, scope),
    ).resolves.toEqual([{ subscriberId: emailVerifiedSub.id, ok: true }])
    expect(createNotification).toHaveBeenCalledTimes(1)
    expect(createNotification).toHaveBeenCalledWith(Notification, expect.objectContaining({
      ...scope,
      recipientUserId: 'authorized',
      type: 'customer_accounts.user.signup',
      sourceEntityId,
    }))
  })
})
