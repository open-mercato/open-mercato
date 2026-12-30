const createForFeature = jest.fn()
const createBatch = jest.fn()
const createRequestContainer = jest.fn()
const findOneWithDecryption = jest.fn()
const dispatchCheckoutEmailJob = jest.fn()
const getRecipientUserIdsForFeature = jest.fn()
const getScopedNotificationRecipientUserIds = jest.fn()
const filterUsersByOrganizationFeatures = jest.fn()
const resolveCurrencyDecimalPlaces = jest.fn()
const reportError = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({
    createForFeature: (...args: unknown[]) => createForFeature(...args),
    createBatch: (...args: unknown[]) => createBatch(...args),
  }),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationRecipients', () => ({
  getRecipientUserIdsForFeature: (...args: unknown[]) => getRecipientUserIdsForFeature(...args),
  getScopedNotificationRecipientUserIds: (...args: unknown[]) => getScopedNotificationRecipientUserIds(...args),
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
  const mockDb = { __kysely: true }
  const mockForkedEm = { getKysely: jest.fn(() => mockDb) }
  const mockEm = { fork: jest.fn(() => mockForkedEm) }
  const mockContainer = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return mockEm
      if (name === 'rbacService') return { filterUsersByOrganizationFeatures }
      throw new Error(`Unexpected dependency: ${name}`)
    }),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    createRequestContainer.mockResolvedValue(mockContainer)
    resolveCurrencyDecimalPlaces.mockResolvedValue(2)
    createForFeature.mockResolvedValue([{ recipientUserId: 'admin-1' }])
    createBatch.mockResolvedValue([])
    getRecipientUserIdsForFeature.mockResolvedValue(['admin-1', 'employee-1'])
    filterUsersByOrganizationFeatures
      .mockImplementation(async (userIds: string[], _scope: unknown, features: string[]) => {
        if (features.includes('checkout.viewPii')) {
          return userIds.filter((id) => id === 'admin-1')
        }
        return userIds
      })
    getScopedNotificationRecipientUserIds.mockImplementation(async (_db, _tenantId, _orgId, ids: string[]) => ids)
    dispatchCheckoutEmailJob.mockResolvedValue(undefined)
  })

  it('populates customerName and pads amount decimals for PII-authorized staff while sending anonymous copy to view-only staff', async () => {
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

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      mockForkedEm,
      expect.anything(),
      { id: 'txn-1', organizationId: 'org-1', tenantId: 'tenant-1' },
      undefined,
      { organizationId: 'org-1', tenantId: 'tenant-1' },
    )
    expect(createForFeature).toHaveBeenCalledTimes(1)
    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'checkout.transaction.completed',
        bodyKey: 'checkout.notifications.transaction.completed.body',
        requiredFeature: 'checkout.view',
        restrictRecipientsToOrganization: true,
        additionalRequiredFeatures: ['checkout.viewPii'],
        bodyVariables: {
          customerName: 'Anna Test',
          amount: '15.50',
          currency: 'USD',
        },
        sourceEntityType: 'checkout:checkout_transaction',
        sourceEntityId: 'txn-1',
        groupKey: 'txn-1',
        linkHref: '/backend/checkout/transactions/txn-1',
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(createBatch).toHaveBeenCalledTimes(1)
    expect(createBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'checkout.transaction.completed',
        bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
        recipientUserIds: ['employee-1'],
        bodyVariables: {
          amount: '15.50',
          currency: 'USD',
        },
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(dispatchCheckoutEmailJob).toHaveBeenCalledWith({
      type: 'success',
      transactionId: 'txn-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('falls back to email when firstName and lastName are missing and normalizes line breaks', async () => {
    findOneWithDecryption.mockResolvedValueOnce({
      id: 'txn-1',
      firstName: null,
      lastName: null,
      email: '  payer@example.test\r\n ',
      amount: '15',
      currencyCode: 'USD',
      customerData: null,
    })
    getRecipientUserIdsForFeature.mockResolvedValueOnce(['admin-1'])

    await handle({ ...basePayload, amount: 15, amountExact: '15' })

    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        bodyKey: 'checkout.notifications.transaction.completed.body',
        bodyVariables: {
          customerName: 'payer@example.test',
          amount: '15.00',
          currency: 'USD',
        },
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(createBatch).not.toHaveBeenCalled()
  })

  it('uses anonymous bodyKey when the transaction has no payer details', async () => {
    findOneWithDecryption.mockResolvedValueOnce({
      id: 'txn-1',
      firstName: null,
      lastName: null,
      email: null,
      amount: '25.5',
      currencyCode: 'USD',
      customerData: {},
    })

    await handle({ ...basePayload, amount: 25.5, amountExact: '25.5' })

    expect(createForFeature).toHaveBeenCalledTimes(1)
    expect(createForFeature).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'checkout.transaction.completed',
        bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
        requiredFeature: 'checkout.view',
        restrictRecipientsToOrganization: true,
        bodyVariables: {
          amount: '25.50',
          currency: 'USD',
        },
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(createForFeature.mock.calls[0][0]).not.toHaveProperty('additionalRequiredFeatures')
    expect(createBatch).not.toHaveBeenCalled()
  })

  it('respects currency-specific decimal places such as 0 for JPY and 3 for KWD', async () => {
    resolveCurrencyDecimalPlaces.mockResolvedValueOnce(0)
    findOneWithDecryption.mockResolvedValueOnce({
      id: 'txn-jpy',
      firstName: 'Kenji',
      lastName: null,
      email: null,
      amount: '1500',
      currencyCode: 'JPY',
      customerData: null,
    })
    getRecipientUserIdsForFeature.mockResolvedValueOnce(['admin-1'])

    await handle({ ...basePayload, transactionId: 'txn-jpy', amount: 1500, amountExact: '1500', currency: 'JPY' })

    expect(createForFeature).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bodyVariables: {
          customerName: 'Kenji',
          amount: '1500',
          currency: 'JPY',
        },
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )

    resolveCurrencyDecimalPlaces.mockResolvedValueOnce(3)
    findOneWithDecryption.mockResolvedValueOnce({
      id: 'txn-kwd',
      firstName: 'Sara',
      lastName: 'Ali',
      email: null,
      amount: '15.5',
      currencyCode: 'KWD',
      customerData: null,
    })
    getRecipientUserIdsForFeature.mockResolvedValueOnce(['admin-1'])

    await handle({ ...basePayload, transactionId: 'txn-kwd', amount: 15.5, amountExact: '15.5', currency: 'KWD' })

    expect(createForFeature).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bodyVariables: {
          customerName: 'Sara Ali',
          amount: '15.500',
          currency: 'KWD',
        },
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('reports telemetry errors and still dispatches email when notification creation fails', async () => {
    const failure = new Error('db down')
    findOneWithDecryption.mockRejectedValueOnce(failure)

    await handle(basePayload)

    expect(reportError).toHaveBeenCalledWith(failure, {
      module: 'checkout',
      code: 'checkout.transaction_completed_notification_failed',
      attributes: { transactionId: 'txn-1' },
    })
    expect(dispatchCheckoutEmailJob).toHaveBeenCalledTimes(1)
  })

  it('ignores payloads missing required identifiers', async () => {
    await handle({ ...basePayload, transactionId: '' })
    expect(createRequestContainer).not.toHaveBeenCalled()
    expect(dispatchCheckoutEmailJob).not.toHaveBeenCalled()
  })
})
