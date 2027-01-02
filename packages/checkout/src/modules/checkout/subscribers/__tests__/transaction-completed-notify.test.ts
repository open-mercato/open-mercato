const createForFeature = jest.fn()
const createRequestContainer = jest.fn()
const findOneWithDecryption = jest.fn()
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

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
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

import handle from '../transaction-completed-notify'

const basePayload = {
  transactionId: 'txn-1',
  linkId: 'link-1',
  slug: 'spring-gala',
  status: 'completed',
  amount: 15.5,
  amountExact: '15.5',
  currency: 'USD',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

describe('checkout transaction-completed-notify subscriber', () => {
  const mockForkedEm = {}
  const mockEm = { fork: jest.fn(() => mockForkedEm) }
  const mockContainer = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return mockEm
      throw new Error(`Unexpected dependency: ${name}`)
    }),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    createRequestContainer.mockResolvedValue(mockContainer)
    resolveCurrencyDecimalPlaces.mockResolvedValue(2)
    createForFeature.mockResolvedValue([{ recipientUserId: 'admin-1' }])
    dispatchCheckoutEmailJob.mockResolvedValue(undefined)
  })

  it('persists only anonymous notification variables (no payer PII in DB/SSE) with currency decimal formatting', async () => {
    findOneWithDecryption.mockResolvedValueOnce({
      id: 'txn-1',
      firstName: 'Anna',
      lastName: 'Test',
      email: 'anna@example.test',
      amount: '15.5',
      currencyCode: 'USD',
      customerData: null,
    })

    await handle(basePayload)

    expect(createForFeature).toHaveBeenCalledTimes(1)
    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'checkout.transaction.completed',
        bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
        requiredFeature: 'checkout.view',
        restrictRecipientsToOrganization: true,
        sourceEntityType: 'checkout:checkout_transaction',
        sourceEntityId: 'txn-1',
        groupKey: 'txn-1',
        linkHref: '/backend/checkout/transactions/txn-1',
        bodyVariables: {
          amount: '15.50',
          currency: 'USD',
        },
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    const persisted = JSON.stringify(createForFeature.mock.calls[0][0])
    expect(persisted).not.toContain('Anna')
    expect(persisted).not.toContain('anna@example.test')
    expect(persisted).not.toContain('customerName')
    expect(dispatchCheckoutEmailJob).toHaveBeenCalledWith({
      type: 'success',
      transactionId: 'txn-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('falls back to event payload amount and currency when transaction row is missing', async () => {
    findOneWithDecryption.mockResolvedValueOnce(null)
    resolveCurrencyDecimalPlaces.mockResolvedValueOnce(0)

    await handle({
      ...basePayload,
      amount: 1500,
      amountExact: '1500',
      currency: 'JPY',
    })

    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
        bodyVariables: {
          amount: '1500',
          currency: 'JPY',
        },
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('reports notification errors and still enqueues the checkout receipt email', async () => {
    const boom = new Error('notification store down')
    findOneWithDecryption.mockRejectedValueOnce(boom)

    await handle(basePayload)

    expect(reportError).toHaveBeenCalledWith(
      boom,
      expect.objectContaining({
        module: 'checkout',
        code: 'checkout.transaction_completed_notification_failed',
      }),
    )
    expect(dispatchCheckoutEmailJob).toHaveBeenCalledTimes(1)
  })

  it('skips when required scope identifiers are missing', async () => {
    await handle({ ...basePayload, organizationId: '' })
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(dispatchCheckoutEmailJob).not.toHaveBeenCalled()
  })
})
