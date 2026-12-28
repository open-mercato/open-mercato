import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { getRecipientUserIdsForFeature } from '@open-mercato/core/modules/notifications/lib/notificationRecipients'
import { notificationTypes } from '../../notifications'
import { createUsageReinstateBlockedNotification } from '../usageAccountingNotifications'

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({ isModuleEnabled: jest.fn(() => true) }))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationRecipients', () => ({
  getRecipientUserIdsForFeature: jest.fn(),
  getRecipientUserIdsForRole: jest.fn(),
  getScopedNotificationRecipientUserIds: jest.fn(),
}))

const getRecipientsMock = getRecipientUserIdsForFeature as jest.MockedFunction<typeof getRecipientUserIdsForFeature>

const TENANT = '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e'
const ORG = '09a2c9be-4a41-47a5-a67c-4ebf6d318024'
const OTHER_ORG = '5d0f2f44-3b8f-4f57-9b2a-3c1a9a6f8e10'
const ORDER_ID = 'b1f0c9a4-6a7e-4a43-8f3e-0a8d2c1e5f77'

const userOrganizations: Record<string, string> = { 'user-same-org': ORG, 'user-other-org': OTHER_ORG }

function buildHarness() {
  const chain: Record<string, unknown> = {}
  chain.select = () => chain
  chain.where = () => chain
  chain.execute = async () => []
  const em = {
    fork: jest.fn(),
    transactional: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: `notification-${String(data.recipientUserId)}`,
      createdAt: new Date('2026-12-14T12:00:00.000Z'),
      status: 'unread',
      ...data,
    })),
    flush: jest.fn().mockResolvedValue(undefined),
    findOne: jest.fn().mockResolvedValue(null),
    getKysely: jest.fn().mockReturnValue({ selectFrom: () => chain }),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (callback: (tx: typeof em) => Promise<unknown>) => callback(em))
  const filterUsersByOrganizationFeatures = jest.fn(
    async (candidates: string[], scope: { tenantId: string; organizationId: string }, features: string[]) =>
      features.includes('promotions.usage.manage')
        ? candidates.filter((userId) => userOrganizations[userId] === scope.organizationId)
        : [],
  )
  const container = {
    resolve: (name: string): unknown => {
      if (name === 'notificationService') return undefined
      if (name === 'em') return em
      if (name === 'eventBus') return { emit: jest.fn().mockResolvedValue(undefined) }
      if (name === 'rbacService') return { filterUsersByOrganizationFeatures }
      throw new Error(`[internal] unexpected DI resolve in test: ${name}`)
    },
  }
  const created = () => em.create.mock.calls.map(([, data]) => data as Record<string, unknown>)
  return { container, created, em, filterUsersByOrganizationFeatures }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(isModuleEnabled).mockReturnValue(true)
  getRecipientsMock.mockResolvedValue(['user-same-org', 'user-other-org'])
})

describe('createUsageReinstateBlockedNotification', () => {
  it('declares the in-app warning type with the cancelled body and no actions', () => {
    expect(notificationTypes).toEqual([
      {
        type: 'promotions.usage.reinstate_blocked',
        module: 'promotions',
        channels: ['in_app'],
        titleKey: 'promotions.notifications.usageReinstateBlocked.title',
        bodyKey: 'promotions.notifications.usageReinstateBlocked.bodyCancelled',
        icon: 'alert-triangle',
        severity: 'warning',
        actions: [],
        expiresAfterHours: 168,
      },
    ])
  })

  it('notifies only holders of promotions.usage.manage in the order organization, not a holder in another organization of the tenant', async () => {
    const { container, created, filterUsersByOrganizationFeatures } = buildHarness()

    await createUsageReinstateBlockedNotification(container, {
      tenantId: TENANT,
      organizationId: ORG,
      orderId: ORDER_ID,
      outcome: 'cancelled',
    })

    expect(getRecipientsMock).toHaveBeenCalledWith(expect.anything(), TENANT, 'promotions.usage.manage')
    expect(filterUsersByOrganizationFeatures).toHaveBeenCalledWith(
      ['user-same-org', 'user-other-org'],
      { tenantId: TENANT, organizationId: ORG },
      ['promotions.usage.manage'],
    )
    expect(created().map((row) => row.recipientUserId)).toEqual(['user-same-org'])
  })

  it('links the cancelled notification to the order and groups it per order', async () => {
    const { container, created } = buildHarness()

    await createUsageReinstateBlockedNotification(container, {
      tenantId: TENANT,
      organizationId: ORG,
      orderId: ORDER_ID,
      outcome: 'cancelled',
    })

    expect(created()[0]).toEqual(
      expect.objectContaining({
        type: 'promotions.usage.reinstate_blocked',
        titleKey: 'promotions.notifications.usageReinstateBlocked.title',
        bodyKey: 'promotions.notifications.usageReinstateBlocked.bodyCancelled',
        bodyVariables: { orderId: ORDER_ID },
        severity: 'warning',
        icon: 'alert-triangle',
        sourceModule: 'promotions',
        sourceEntityType: 'sales:sales_order',
        sourceEntityId: ORDER_ID,
        linkHref: `/backend/sales/orders/${ORDER_ID}`,
        groupKey: `promotions.usage.reinstate_blocked:${ORDER_ID}`,
        tenantId: TENANT,
        organizationId: ORG,
      }),
    )
  })

  it('uses the not-cancelled body and the same per-order group when the order stays live', async () => {
    const { container, created } = buildHarness()

    await createUsageReinstateBlockedNotification(container, {
      tenantId: TENANT,
      organizationId: ORG,
      orderId: ORDER_ID,
      outcome: 'not_cancelled',
    })

    expect(created()[0]).toEqual(
      expect.objectContaining({
        bodyKey: 'promotions.notifications.usageReinstateBlocked.bodyNotCancelled',
        groupKey: `promotions.usage.reinstate_blocked:${ORDER_ID}`,
      }),
    )
  })

  it('uses one group per order for both outcomes, so a later outcome replaces the earlier one', async () => {
    const { container, created, em } = buildHarness()
    em.findOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) =>
      created().find((row) => row.recipientUserId === where.recipientUserId && row.groupKey === where.groupKey) ?? null,
    )
    const scope = { tenantId: TENANT, organizationId: ORG, orderId: ORDER_ID }

    await createUsageReinstateBlockedNotification(container, { ...scope, outcome: 'not_cancelled' })
    const [first] = created()
    first.status = 'read'
    await createUsageReinstateBlockedNotification(container, { ...scope, outcome: 'cancelled' })

    expect(em.findOne).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ groupKey: `promotions.usage.reinstate_blocked:${ORDER_ID}`, type: 'promotions.usage.reinstate_blocked' }),
      expect.anything(),
    )
    expect(created()).toHaveLength(1)
    expect(first).toEqual(
      expect.objectContaining({
        groupKey: `promotions.usage.reinstate_blocked:${ORDER_ID}`,
        bodyKey: 'promotions.notifications.usageReinstateBlocked.bodyCancelled',
        body: 'promotions.notifications.usageReinstateBlocked.bodyCancelled',
        status: 'unread',
      }),
    )
  })

  it('notifies nobody when no holder of the feature belongs to the order organization', async () => {
    const { container, created } = buildHarness()
    getRecipientsMock.mockResolvedValue(['user-other-org'])

    await createUsageReinstateBlockedNotification(container, {
      tenantId: TENANT,
      organizationId: ORG,
      orderId: ORDER_ID,
      outcome: 'cancelled',
    })

    expect(created()).toEqual([])
  })
})

describe('optional notification peers', () => {
  it('does not resolve or create notifications when the module is disabled', async () => {
    jest.mocked(isModuleEnabled).mockImplementation((moduleId) => moduleId !== 'notifications')
    const resolve = jest.fn(() => { throw new Error('[internal] disabled notification peer resolved') })
    await createUsageReinstateBlockedNotification({ resolve }, { tenantId: TENANT, organizationId: ORG, orderId: ORDER_ID, outcome: 'cancelled' })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('omits the order link when sales is disabled while retaining the refusal notice', async () => {
    jest.mocked(isModuleEnabled).mockImplementation((moduleId) => moduleId !== 'sales')
    const { container, created } = buildHarness()
    await createUsageReinstateBlockedNotification(container, { tenantId: TENANT, organizationId: ORG, orderId: ORDER_ID, outcome: 'cancelled' })
    expect(created()).toHaveLength(1)
    expect(created()[0].linkHref).toBeUndefined()
  })
})
