import handle from '../reservation-shortfall-notification'

const createForFeatureMock = jest.fn(async () => {})
const resolveNotificationServiceMock = jest.fn(() => ({ createForFeature: createForFeatureMock }))
const buildFeatureNotificationFromTypeMock = jest.fn(() => ({ type: 'wms.inventory.reservation_shortfall' }))
const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportErrorMock(...args) }),
}))
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => false,
  isModuleEnabled: () => true,
}))
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: (...args: unknown[]) => resolveNotificationServiceMock(...args),
}))
jest.mock('@open-mercato/core/modules/notifications/lib/notificationBuilder', () => ({
  buildFeatureNotificationFromType: (...args: unknown[]) => buildFeatureNotificationFromTypeMock(...args),
}))
jest.mock('#generated/entities.ids.generated', () => ({
  E: { catalog: { catalog_product_variant: 'catalog:catalog_product_variant' } },
}), { virtual: true })
jest.mock('../../notifications', () => ({
  notificationTypes: [
    { type: 'wms.inventory.reservation_shortfall', module: 'wms_sales', titleKey: 'wms.notifications.reservationShortfall.title' },
  ],
}))

describe('wms_sales reservation-shortfall-notification subscriber', () => {
  const queryMock = jest.fn(async () => ({ items: [{ sku: 'SKU-1' }] }))
  const ctx = { resolve: <T = unknown>() => ({ query: queryMock }) as T }

  const payload = {
    orderId: 'order-1',
    orderNumber: 'SO-1',
    shortfalls: [
      { catalogVariantId: 'variant-1', requiredQuantity: 5, reservedQuantity: 2, shortfallQuantity: 3 },
    ],
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('creates the shortfall notification without reporting an error', async () => {
    await handle(payload, ctx)

    expect(createForFeatureMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'wms.inventory.reservation_shortfall' }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('reports a notification failure to the error reporter without rethrowing', async () => {
    const failure = new Error('notification service down')
    createForFeatureMock.mockRejectedValueOnce(failure)

    await expect(handle(payload, ctx)).resolves.toBeUndefined()

    expect(reportErrorMock).toHaveBeenCalledWith(failure, {
      module: 'wms',
      code: 'wms.reservation_shortfall_notification_failed',
      attributes: { subscriber: 'wms:reservation-shortfall-notification' },
    })
  })
})
