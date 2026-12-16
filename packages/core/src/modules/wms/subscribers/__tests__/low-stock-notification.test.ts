import handle from '../low-stock-notification'

const createForFeatureMock = jest.fn(async () => {})
const resolveNotificationServiceMock = jest.fn(() => ({ createForFeature: createForFeatureMock }))
const buildFeatureNotificationFromTypeMock = jest.fn(() => ({ type: 'wms.inventory.low_stock' }))
const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportErrorMock(...args) }),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: (...args: unknown[]) => resolveNotificationServiceMock(...args),
}))
jest.mock('@open-mercato/core/modules/notifications/lib/notificationBuilder', () => ({
  buildFeatureNotificationFromType: (...args: unknown[]) => buildFeatureNotificationFromTypeMock(...args),
}))
jest.mock('@open-mercato/core/modules/wms/notifications', () => ({
  notificationTypes: [
    { type: 'wms.inventory.low_stock', module: 'wms', titleKey: 'wms.notifications.lowStock.title' },
  ],
}))

describe('wms low-stock-notification subscriber', () => {
  const ctx = { resolve: jest.fn(() => ({ fork: () => ({}) })) }

  const basePayload = {
    catalogVariantId: 'variant-uuid-1',
    availableQuantity: 3,
    reorderPoint: 10,
    safetyStock: 5,
    state: 'below_safety_stock' as const,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('resolves the notification service and creates a notification', async () => {
    await handle(basePayload, ctx)

    expect(resolveNotificationServiceMock).toHaveBeenCalledTimes(1)
    expect(createForFeatureMock).toHaveBeenCalledTimes(1)
    expect(createForFeatureMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'wms.inventory.low_stock' }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('passes correct bodyVariables including safetyStock and state', async () => {
    await handle(basePayload, ctx)

    expect(buildFeatureNotificationFromTypeMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'wms.inventory.low_stock' }),
      expect.objectContaining({
        bodyVariables: {
          availableQuantity: '3',
          reorderPoint: '10',
          safetyStock: '5',
          state: 'below_safety_stock',
        },
        sourceEntityType: 'wms:inventory_balance',
        sourceEntityId: 'variant-uuid-1',
        linkHref: '/backend/wms/sku/variant-uuid-1',
      }),
    )
  })

  it('passes null organizationId through to createForFeature', async () => {
    await handle({ ...basePayload, organizationId: null }, ctx)

    expect(createForFeatureMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-1',
      organizationId: null,
    })
  })

  it('passes correct bodyVariables for below_reorder_point state', async () => {
    await handle({ ...basePayload, state: 'below_reorder_point', availableQuantity: 8 }, ctx)

    expect(buildFeatureNotificationFromTypeMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        bodyVariables: expect.objectContaining({
          availableQuantity: '8',
          state: 'below_reorder_point',
        }),
      }),
    )
  })

  it('reports a notification failure to the error reporter without rethrowing', async () => {
    const failure = new Error('notification service down')
    createForFeatureMock.mockRejectedValueOnce(failure)

    await expect(handle(basePayload, ctx)).resolves.toBeUndefined()

    expect(reportErrorMock).toHaveBeenCalledWith(failure, {
      module: 'wms',
      code: 'wms.low_stock_notification_failed',
      attributes: { subscriber: 'wms:low-stock-notification' },
    })
  })

  it('does not report anything when the notification is created', async () => {
    await handle(basePayload, ctx)

    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('groups notifications by variant and state so repeated events refresh in place instead of piling up', async () => {
    await handle(basePayload, ctx)

    expect(buildFeatureNotificationFromTypeMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupKey: 'wms.inventory.low_stock:variant-uuid-1:below_safety_stock',
      }),
    )

    buildFeatureNotificationFromTypeMock.mockClear()
    await handle({ ...basePayload, state: 'below_reorder_point', availableQuantity: 8 }, ctx)

    expect(buildFeatureNotificationFromTypeMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        groupKey: 'wms.inventory.low_stock:variant-uuid-1:below_reorder_point',
      }),
    )
  })
})
