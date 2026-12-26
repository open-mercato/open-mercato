import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import handleAuthorized from '../gateway-payment-authorized'
import handleCancelled from '../gateway-payment-cancelled'
import handleCaptured from '../gateway-payment-captured'
import handleFailed from '../gateway-payment-failed'
import handleRefunded from '../gateway-payment-refunded'
import handlePartiallyRefunded from '../gateway-payment-partially-refunded'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => ({ unifiedStatus: 'captured', capturedAmount: '100', currencyCode: 'PLN' })),
}))

const executeMock = jest.fn()
const findOneMock = jest.fn()
const refundPaymentMock = jest.fn()
const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: jest.fn((name: string) => {
      if (name === 'em') return { findOne: findOneMock }
      if (name === 'GatewayTransaction') return class GatewayTransaction {}
      if (name === 'paymentGatewayService') return { refundPayment: refundPaymentMock }
      return { execute: executeMock }
    }),
  })),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() }
  logger.child.mockReturnValue(logger)
  return { createLogger: jest.fn(() => logger) }
})

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: jest.fn(() => ({ reportError: reportErrorMock })),
}))

type LoggerMock = Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>
const logger = jest.requireMock<{ createLogger: () => LoggerMock }>('@open-mercato/shared/lib/logger').createLogger()

const payload = {
  paymentId: 'payment-1',
  organizationId: 'untrusted-org',
  tenantId: 'untrusted-tenant',
  transactionId: 'gw-tx-1',
}

const payment = { id: payload.paymentId, currencyCode: 'PLN', amount: '100' }
const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

const subscribers = [
  { name: 'gateway-payment-authorized', handle: handleAuthorized, status: 'completed', conflictingStatus: 'expired', failureCode: 'checkout.gateway_payment_authorized_update_status_failed' },
  { name: 'gateway-payment-captured', handle: handleCaptured, status: 'completed', conflictingStatus: 'expired', failureCode: 'checkout.gateway_payment_captured_update_status_failed' },
  { name: 'gateway-payment-cancelled', handle: handleCancelled, status: 'cancelled', conflictingStatus: 'completed', failureCode: 'checkout.gateway_payment_cancelled_update_status_failed' },
  { name: 'gateway-payment-failed', handle: handleFailed, status: 'failed', conflictingStatus: 'completed', failureCode: 'checkout.gateway_payment_failed_update_status_failed' },
]

describe.each(subscribers)('checkout $name subscriber', ({ handle, status, conflictingStatus, failureCode }) => {
  beforeEach(() => {
    jest.clearAllMocks()
    executeMock.mockReset()
    findOneMock.mockReset()
    findOneMock.mockResolvedValue({ ...payment, status: 'processing' })
    refundPaymentMock.mockResolvedValue({ status: 'refunded' })
  })

  it('reports and rethrows an unexpected status-update failure so the event is redelivered', async () => {
    const failure = new Error('db unavailable')
    executeMock.mockRejectedValueOnce(failure)

    await expect(handle(payload, scope)).rejects.toBe(failure)

    expect(reportErrorMock).toHaveBeenCalledTimes(1)
    expect(reportErrorMock).toHaveBeenCalledWith(failure, expect.objectContaining({
      module: 'checkout',
      code: failureCode,
      attributes: expect.objectContaining({
        paymentId: 'payment-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      }),
    }))
  })

  it('applies the status on the redelivery that follows a transient failure', async () => {
    executeMock.mockRejectedValueOnce(new Error('transient')).mockResolvedValueOnce({ ok: true })

    await expect(handle(payload, scope)).rejects.toThrow('transient')
    await expect(handle(payload, scope)).resolves.toBeUndefined()

    expect(executeMock).toHaveBeenCalledTimes(2)
    expect(executeMock).toHaveBeenLastCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({ id: 'payment-1', status, ...scope }),
    }))
    expect(reportErrorMock).toHaveBeenCalledTimes(1)
  })

  it('rethrows a 5xx from the status update so the event is redelivered', async () => {
    const failure = new CrudHttpError(503, { error: 'Service unavailable' })
    executeMock.mockRejectedValueOnce(failure)

    await expect(handle(payload, scope)).rejects.toBe(failure)

    expect(reportErrorMock).toHaveBeenCalledTimes(1)
    expect(reportErrorMock).toHaveBeenCalledWith(failure, expect.objectContaining({ code: failureCode }))
  })

  it('rethrows a concurrent update that left the transaction in a non-terminal status, because a retry can apply it', async () => {
    const conflict = new CrudHttpError(409, {
      error: '[internal] Transaction status was already updated by a concurrent process',
      code: 'concurrent_status_update',
      expectedStatus: 'pending',
      currentStatus: 'processing',
      requestedStatus: status,
    })
    executeMock.mockRejectedValueOnce(conflict)

    await expect(handle(payload, scope)).rejects.toBe(conflict)

    expect(reportErrorMock).toHaveBeenCalledTimes(1)
    expect(reportErrorMock).toHaveBeenCalledWith(conflict, expect.objectContaining({ code: failureCode }))
  })

  it('reports a refused transition between a paid and an unpaid end state', async () => {
    const refusal = new CrudHttpError(409, {
      error: '[internal] Cannot transition payment',
      code: 'invalid_status_transition',
      currentStatus: conflictingStatus,
      requestedStatus: status,
    })
    executeMock.mockRejectedValueOnce(refusal)

    await expect(handle(payload, scope)).resolves.toBeUndefined()

    expect(reportErrorMock).toHaveBeenCalledTimes(1)
    expect(reportErrorMock).toHaveBeenCalledWith(refusal, expect.objectContaining({
      module: 'checkout',
      code: 'checkout.gateway_status_sync_failed',
      attributes: expect.objectContaining({ currentStatus: conflictingStatus, requestedStatus: status }),
    }))
    expect(reportErrorMock).not.toHaveBeenCalledWith(refusal, expect.objectContaining({ code: failureCode }))
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('reports a concurrent writer whose status contradicts the gateway outcome', async () => {
    const conflict = new CrudHttpError(409, {
      error: '[internal] Transaction status was already updated by a concurrent process',
      code: 'concurrent_status_update',
      expectedStatus: 'processing',
      currentStatus: conflictingStatus,
      requestedStatus: status,
    })
    executeMock.mockRejectedValueOnce(conflict)

    await expect(handle(payload, scope)).resolves.toBeUndefined()

    expect(reportErrorMock).toHaveBeenCalledTimes(1)
    expect(reportErrorMock).toHaveBeenCalledWith(conflict, expect.objectContaining({
      code: 'checkout.gateway_status_sync_failed',
    }))
  })

  it('reports a checkout transaction whose payment link is gone', async () => {
    const missingLink = new CrudHttpError(404, { error: 'Payment link not found' })
    executeMock.mockRejectedValueOnce(missingLink)

    await expect(handle(payload, scope)).resolves.toBeUndefined()

    expect(reportErrorMock).toHaveBeenCalledTimes(1)
    expect(reportErrorMock).toHaveBeenCalledWith(missingLink, expect.objectContaining({
      code: 'checkout.gateway_status_sync_failed',
    }))
  })

  it('stays quiet when the status update reports the checkout transaction as missing', async () => {
    executeMock.mockRejectedValueOnce(new CrudHttpError(404, {
      error: 'Transaction not found',
      code: 'checkout_transaction_not_found',
    }))

    await expect(handle(payload, scope)).resolves.toBeUndefined()

    expect(reportErrorMock).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('stays quiet when the payment does not belong to a checkout transaction', async () => {
    findOneMock.mockResolvedValueOnce(null)
    executeMock.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Transaction not found' }))

    await expect(handle(payload, scope)).resolves.toBeUndefined()

    expect(reportErrorMock).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('stays quiet when a concurrent writer already applied the same status', async () => {
    executeMock.mockRejectedValueOnce(new CrudHttpError(409, {
      error: '[internal] Transaction status was already updated by a concurrent process',
      code: 'concurrent_status_update',
      expectedStatus: 'processing',
      currentStatus: status,
      requestedStatus: status,
    }))

    await expect(handle(payload, scope)).resolves.toBeUndefined()

    expect(reportErrorMock).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('refuses a payment update without trusted scope', async () => {
    await expect(handle(payload, {})).rejects.toThrow('requires trusted event scope')
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('does not report a successful status update', async () => {
    executeMock.mockResolvedValueOnce({ ok: true })

    await expect(handle(payload, scope)).resolves.toBeUndefined()

    expect(executeMock).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({ id: 'payment-1', status, ...scope }),
    }))
    expect(reportErrorMock).not.toHaveBeenCalled()
  })
})

describe('checkout gateway settlement', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    executeMock.mockReset()
    findOneMock.mockReset()
  })

  it('uses the linked, scoped gateway state for a historical capture and ignores the repeated refund', async () => {
    const transaction = { ...payment, status: 'processing', paymentStatus: 'pending', gatewayTransactionId: payload.transactionId }
    findOneMock.mockResolvedValue(transaction)
    jest.mocked(findOneWithDecryption).mockResolvedValue({ unifiedStatus: 'refunded' })
    executeMock.mockImplementation(async (_command, { input }) => Object.assign(transaction, input))

    await handleCaptured(payload, scope)
    await handleRefunded(payload, scope)
    await handleCaptured(payload, scope)
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(), expect.anything(),
      { id: payload.transactionId, paymentId: payload.paymentId, ...scope, deletedAt: null },
      expect.objectContaining({ refresh: true }), scope,
    )
    expect(transaction).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded' })
    expect(executeMock).toHaveBeenCalledTimes(1)
    expect(refundPaymentMock).not.toHaveBeenCalled()
  })

  it.each([
    ['processing', 'partially_refunded', 'processing'],
    ['completed', 'partially_refunded', 'completed'],
    ['completed', 'refunded', 'completed'],
    ['expired', 'refunded', 'expired'],
  ])('keeps %s after %s without another payment operation', async (status, paymentStatus, expectedStatus) => {
    findOneMock.mockResolvedValue({ ...payment, status, gatewayTransactionId: payload.transactionId })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce({ unifiedStatus: paymentStatus })
    const handle = paymentStatus === 'refunded' ? handleRefunded : handlePartiallyRefunded
    await handle(payload, scope)
    expect(executeMock).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({ status: expectedStatus, paymentStatus, ...scope }),
    }))
    expect(refundPaymentMock).not.toHaveBeenCalled()
  })

  it('withholds checkout completion when the provider closes an authorization below the amount due', async () => {
    findOneMock.mockResolvedValue({ ...payment, status: 'processing', gatewayTransactionId: payload.transactionId })
    jest.mocked(findOneWithDecryption).mockResolvedValue({ unifiedStatus: 'captured', capturedAmount: '60', currencyCode: 'PLN' })
    await handleCaptured(payload, scope)
    await handleCaptured(payload, scope)
    expect(executeMock).not.toHaveBeenCalled()
  })

  it('does not complete an unlinked, missing, or unsettled transaction', async () => {
    findOneMock.mockResolvedValueOnce({ ...payment, status: 'processing', gatewayTransactionId: 'other-gateway' })
      .mockResolvedValue({ ...payment, status: 'processing', gatewayTransactionId: payload.transactionId })
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(null).mockResolvedValueOnce({ unifiedStatus: 'pending' })
    await handleCaptured(payload, scope)
    await handleCaptured(payload, scope)
    await handleCaptured(payload, scope)
    expect(executeMock).not.toHaveBeenCalled()
  })

  afterEach(() => {
    jest.mocked(findOneWithDecryption).mockResolvedValue({ unifiedStatus: 'captured', capturedAmount: '100', currencyCode: 'PLN' })
  })
})

describe('checkout gateway-payment-captured subscriber after expiry', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    executeMock.mockReset()
    findOneMock.mockReset()
    refundPaymentMock.mockResolvedValue({ status: 'refunded' })
  })

  it('automatically refunds a capture received for an expired checkout transaction', async () => {
    findOneMock.mockResolvedValueOnce({ ...payment, status: 'expired' })

    await expect(handleCaptured(payload, scope)).resolves.toBeUndefined()

    expect(refundPaymentMock).toHaveBeenCalledWith(
      'gw-tx-1',
      undefined,
      'Checkout transaction expired before payment capture was received',
      scope,
      'checkout-late-capture-payment-1',
    )
    expect(executeMock).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({ id: 'payment-1', status: 'expired', paymentStatus: 'refunded' }),
    }))
  })

  it('refunds when expiration wins the race with the captured-payment update', async () => {
    const conflict = new CrudHttpError(409, {
      error: 'Transaction status changed concurrently',
      code: 'concurrent_status_update',
      currentStatus: 'expired',
      requestedStatus: 'completed',
    })
    findOneMock.mockResolvedValueOnce({ ...payment, status: 'processing' }).mockResolvedValueOnce({ ...payment, status: 'expired' })
    executeMock.mockRejectedValueOnce(conflict)

    await expect(handleCaptured(payload, scope)).resolves.toBeUndefined()

    expect(refundPaymentMock).toHaveBeenCalledTimes(1)
    expect(executeMock).toHaveBeenCalledTimes(2)
    expect(reportErrorMock).not.toHaveBeenCalled()
  })
})

describe.each(subscribers.filter(({ status }) => status !== 'completed'))(
  'checkout $name subscriber on an unpaid transaction',
  ({ handle, status }) => {
    beforeEach(() => jest.clearAllMocks())

    it('stays quiet when the transaction already reached another unpaid end state', async () => {
      executeMock.mockRejectedValueOnce(new CrudHttpError(409, {
        error: '[internal] Cannot transition payment',
        code: 'invalid_status_transition',
        currentStatus: 'expired',
        requestedStatus: status,
      }))

      await expect(handle(payload, scope)).resolves.toBeUndefined()

      expect(reportErrorMock).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()
    })
  },
)
