const createForFeature = jest.fn()
const createRequestContainer = jest.fn()
const dispatchCheckoutEmailJob = jest.fn()
const resolveCurrencyDecimalPlaces = jest.fn()
const reportError = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({
    createForFeature: (...args: unknown[]) => createForFeature(...args),
  }),
}))

jest.mock('@open-mercato/shared/lib/currencyPrecision', () => ({
  resolveCurrencyDecimalPlaces: (...args: unknown[]) => resolveCurrencyDecimalPlaces(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))

jest.mock('../../lib/emailQueue', () => ({
  dispatchCheckoutEmailJob: (...args: unknown[]) => dispatchCheckoutEmailJob(...args),
}))

import handle from '../transaction-failed-notify'

describe('checkout transaction-failed-notify subscriber', () => {
  const mockContainer = { resolve: jest.fn() }

  beforeEach(() => {
    jest.clearAllMocks()
    createRequestContainer.mockResolvedValue(mockContainer)
    resolveCurrencyDecimalPlaces.mockResolvedValue(2)
    createForFeature.mockResolvedValue([])
    dispatchCheckoutEmailJob.mockResolvedValue(undefined)
  })

  it('pads amount to currency decimal places in failed payment notifications', async () => {
    await handle({
      transactionId: 'txn-fail-1',
      linkId: 'link-1',
      status: 'failed',
      amount: 15.5,
      amountExact: '15.5',
      currency: 'USD',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'checkout.transaction.failed',
        bodyKey: 'checkout.notifications.transaction.failed.body',
        bodyVariables: {
          amount: '15.50',
          currency: 'USD',
        },
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(dispatchCheckoutEmailJob).toHaveBeenCalledWith({
      type: 'error',
      transactionId: 'txn-fail-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('reports telemetry errors and still enqueues error email on notification failure', async () => {
    const failure = new Error('notif failed')
    createForFeature.mockRejectedValueOnce(failure)

    await handle({
      transactionId: 'txn-fail-2',
      linkId: 'link-1',
      status: 'failed',
      amount: 10,
      currency: 'USD',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'checkout',
      code: 'checkout.transaction_failed_notification_failed',
      attributes: { transactionId: 'txn-fail-2' },
    })
    expect(dispatchCheckoutEmailJob).toHaveBeenCalledTimes(1)
  })
})
