import { notifyStockLostAfterPayment } from '../stockLostNotification'

const mockIsModuleEnabled = jest.fn((_moduleId: string) => true)
jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  isModuleEnabled: (moduleId: string) => mockIsModuleEnabled(moduleId),
}))

const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => reportError(...args) }),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const HOLD_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const ORDER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const input = { tenantId: TENANT, organizationId: ORG, holdId: HOLD_ID, orderId: ORDER_ID, lostLineCount: 2 }

describe('notifyStockLostAfterPayment', () => {
  const createForFeature = jest.fn()
  const container = { resolve: jest.fn() }

  beforeEach(() => {
    jest.clearAllMocks()
    mockIsModuleEnabled.mockReturnValue(true)
    container.resolve.mockReturnValue({ createForFeature })
  })

  it('notifies the organization staff with the policy feature, linked to the order and grouped per hold', async () => {
    await notifyStockLostAfterPayment(container, input)

    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'availability.stock_lost_after_payment',
        titleKey: 'availability.notifications.stockLostAfterPayment.title',
        bodyKey: 'availability.notifications.stockLostAfterPayment.body',
        bodyVariables: { sellableCount: '2' },
        severity: 'error',
        requiredFeature: 'availability.policies.manage',
        sourceEntityType: 'sales:sales_order',
        sourceEntityId: ORDER_ID,
        linkHref: `/backend/sales/orders/${ORDER_ID}`,
        groupKey: `availability.stock_lost_after_payment:${HOLD_ID}`,
        restrictRecipientsToOrganization: true,
      }),
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(reportError).not.toHaveBeenCalled()
  })

  it('does nothing when the notifications module is disabled or its service is unregistered', async () => {
    mockIsModuleEnabled.mockReturnValue(false)
    await notifyStockLostAfterPayment(container, input)
    expect(container.resolve).not.toHaveBeenCalled()

    mockIsModuleEnabled.mockReturnValue(true)
    container.resolve.mockReturnValue(undefined)
    await notifyStockLostAfterPayment(container, input)
    expect(createForFeature).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
  })

  it('reports a failure to create the notification instead of throwing', async () => {
    const failure = new Error('[internal] notification insert failed')
    createForFeature.mockRejectedValueOnce(failure)

    await expect(notifyStockLostAfterPayment(container, input)).resolves.toBeUndefined()

    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'availability',
      code: 'stock_lost_notification_failed',
      attributes: { holdId: HOLD_ID, orderId: ORDER_ID },
    })
  })

  it('reports a failure to construct the registered service instead of throwing', async () => {
    const failure = new Error('[internal] notification service construction failed')
    container.resolve.mockImplementationOnce(() => {
      throw failure
    })

    await expect(notifyStockLostAfterPayment(container, input)).resolves.toBeUndefined()

    expect(reportError).toHaveBeenCalledWith(failure, expect.objectContaining({ code: 'stock_lost_notification_failed' }))
  })

  it('does not throw when notification delivery and error reporting both fail', async () => {
    createForFeature.mockRejectedValueOnce(new Error('[internal] notification insert failed'))
    reportError.mockImplementationOnce(() => {
      throw new Error('[internal] telemetry provider failed')
    })

    await expect(notifyStockLostAfterPayment(container, input)).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
  })

  it('omits the order link when the sales module is disabled', async () => {
    mockIsModuleEnabled.mockImplementation((moduleId: string) => moduleId !== 'sales')

    await notifyStockLostAfterPayment(container, input)

    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({ linkHref: undefined, sourceEntityId: ORDER_ID }),
      { tenantId: TENANT, organizationId: ORG },
    )
  })
})
