import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { CheckoutTransaction } from '../../data/entities'
import type { CheckoutExpiryJob } from '../transaction-expiry.worker'

const findWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

describe('checkout transaction-expiry worker', () => {
  const mockCommandBus = {
    execute: jest.fn().mockResolvedValue({ ok: true }),
  }
  const mockPaymentGatewayService = {
    findTransaction: jest.fn<() => Promise<{ unifiedStatus: string } | null>>().mockResolvedValue(null),
    getPaymentStatus: jest.fn().mockResolvedValue({ status: 'cancelled' }),
    cancelPayment: jest.fn().mockResolvedValue({ status: 'cancelled' }),
    refundPayment: jest.fn().mockResolvedValue({ status: 'refunded' }),
  }

  type MockEntityManager = {
    fork: () => MockEntityManager
  }

  const mockEm: MockEntityManager = {
    fork: () => mockEm,
  }

  const resolve = <ResolvedValue = unknown>(name: string): ResolvedValue => {
    if (name === 'em') return mockEm as ResolvedValue
    if (name === 'commandBus') return mockCommandBus as ResolvedValue
    if (name === 'paymentGatewayService') return mockPaymentGatewayService as ResolvedValue
    throw new Error(`[internal] Missing dependency: ${name}`)
  }

  const mockContext: JobContext & { resolve: typeof resolve } = {
    resolve,
    jobId: 'job-1',
    attemptNumber: 1,
    queueName: 'checkout-transaction-expiry',
  }

  const baseJob = {
    id: 'job-1',
    createdAt: '2026-08-01T00:00:00.000Z',
  }

  beforeEach(() => {
    jest.clearAllMocks()
    findWithDecryption.mockReset()
    findWithDecryption.mockResolvedValue([])
    mockPaymentGatewayService.refundPayment.mockReset()
    mockPaymentGatewayService.refundPayment.mockResolvedValue({ status: 'refunded' })
    mockPaymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'cancelled' })
    mockPaymentGatewayService.cancelPayment.mockResolvedValue({ status: 'cancelled' })
  })

  it('throws an error if tenantId or organizationId is missing', async () => {
    const { default: handle } = await import('../transaction-expiry.worker')

    await expect(
      handle(
        {
          ...baseJob,
          payload: { batchSize: 10 },
        } as unknown as QueuedJob<CheckoutExpiryJob>,
        mockContext,
      ),
    ).rejects.toThrow('[internal] tenantId and organizationId are required in CheckoutExpiryJob')

    expect(findWithDecryption).not.toHaveBeenCalled()
  })

  it('queries only transactions matching the payload tenantId and organizationId and passes decryption scope', async () => {
    const { default: handle } = await import('../transaction-expiry.worker')

    const mockTransactions = [
      {
        id: 'txn-1',
        organizationId: 'org-123',
        tenantId: 'tenant-456',
      },
      {
        id: 'txn-2',
        organizationId: 'org-123',
        tenantId: 'tenant-456',
      },
    ]

    findWithDecryption.mockResolvedValueOnce(mockTransactions)

    await handle(
      {
        ...baseJob,
        payload: {
          batchSize: 50,
          tenantId: 'tenant-456',
          organizationId: 'org-123',
        },
      } satisfies QueuedJob<CheckoutExpiryJob>,
      mockContext,
    )

    expect(findWithDecryption).toHaveBeenCalledWith(
      mockEm,
      CheckoutTransaction,
      expect.objectContaining({
        status: 'processing',
        tenantId: 'tenant-456',
        organizationId: 'org-123',
      }),
      expect.objectContaining({
        limit: 50,
      }),
      {
        tenantId: 'tenant-456',
        organizationId: 'org-123',
      },
    )

    expect(mockCommandBus.execute).toHaveBeenCalledTimes(2)
    expect(mockCommandBus.execute).toHaveBeenNthCalledWith(
      1,
      'checkout.transaction.updateStatus',
      expect.objectContaining({
        input: {
          id: 'txn-1',
          status: 'expired',
          paymentStatus: 'expired',
          organizationId: 'org-123',
          tenantId: 'tenant-456',
        },
      }),
    )
  })

  it('cancels the gateway session before expiring the checkout reservation', async () => {
    const { default: handle } = await import('../transaction-expiry.worker')
    mockPaymentGatewayService.getPaymentStatus.mockResolvedValueOnce({ status: 'pending' })
    findWithDecryption.mockResolvedValueOnce([{
      id: 'txn-with-gateway',
      gatewayTransactionId: 'gateway-txn-1',
      organizationId: 'org-123',
      tenantId: 'tenant-456',
    }])

    await handle({
      ...baseJob,
      payload: { tenantId: 'tenant-456', organizationId: 'org-123' },
    } as QueuedJob<CheckoutExpiryJob>, mockContext)

    expect(mockPaymentGatewayService.getPaymentStatus).toHaveBeenCalledWith('gateway-txn-1', {
      organizationId: 'org-123', tenantId: 'tenant-456',
    })
    expect(mockPaymentGatewayService.cancelPayment).toHaveBeenCalledWith(
      'gateway-txn-1',
      'Checkout transaction expired',
      { organizationId: 'org-123', tenantId: 'tenant-456' },
      'checkout-expiry-job-1-txn-with-gateway',
    )
    expect(mockCommandBus.execute).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({ id: 'txn-with-gateway', status: 'expired' }),
    }))
  })

  it('completes a captured gateway payment instead of expiring it', async () => {
    const { default: handle } = await import('../transaction-expiry.worker')
    mockPaymentGatewayService.getPaymentStatus.mockResolvedValueOnce({ status: 'captured' })
    findWithDecryption.mockResolvedValueOnce([{
      id: 'txn-captured',
      gatewayTransactionId: 'gateway-txn-captured',
      organizationId: 'org-123',
      tenantId: 'tenant-456',
    }])

    await handle({
      ...baseJob,
      payload: { tenantId: 'tenant-456', organizationId: 'org-123' },
    } as QueuedJob<CheckoutExpiryJob>, mockContext)

    expect(mockPaymentGatewayService.cancelPayment).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({
        id: 'txn-captured', status: 'completed', paymentStatus: 'captured',
      }),
    }))
  })

  it.each(['refunded', 'partially_refunded'])(
    'honors a recorded %s payment when the gateway poll still reports captured',
    async (unifiedStatus) => {
      const { default: handle } = await import('../transaction-expiry.worker')
      mockPaymentGatewayService.getPaymentStatus.mockResolvedValueOnce({ status: 'captured' })
      mockPaymentGatewayService.findTransaction.mockResolvedValueOnce({ unifiedStatus })
      findWithDecryption.mockResolvedValueOnce([{
        id: 'txn-with-refund',
        gatewayTransactionId: 'gateway-txn-with-refund',
        organizationId: 'org-123',
        tenantId: 'tenant-456',
      }])

      await handle({
        ...baseJob,
        payload: { tenantId: 'tenant-456', organizationId: 'org-123' },
      } satisfies QueuedJob<CheckoutExpiryJob>, mockContext)

      expect(mockPaymentGatewayService.refundPayment)
        .toHaveBeenCalledTimes(unifiedStatus === 'partially_refunded' ? 1 : 0)
      expect(mockCommandBus.execute).toHaveBeenLastCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
        input: expect.objectContaining({ id: 'txn-with-refund', status: 'expired', paymentStatus: 'refunded' }),
      }))
    },
  )

  it('completes a payment captured while the gateway cancellation was in flight', async () => {
    const { default: handle } = await import('../transaction-expiry.worker')
    mockPaymentGatewayService.getPaymentStatus.mockResolvedValueOnce({ status: 'pending' })
    mockPaymentGatewayService.cancelPayment.mockResolvedValueOnce({ status: 'captured' })
    findWithDecryption.mockResolvedValueOnce([{
      id: 'txn-raced-capture',
      gatewayTransactionId: 'gateway-txn-raced',
      organizationId: 'org-123',
      tenantId: 'tenant-456',
    }])

    await handle({
      ...baseJob,
      payload: { tenantId: 'tenant-456', organizationId: 'org-123' },
    } as QueuedJob<CheckoutExpiryJob>, mockContext)

    expect(mockCommandBus.execute).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
      input: expect.objectContaining({
        id: 'txn-raced-capture', status: 'completed', paymentStatus: 'captured',
      }),
    }))
  })

  it('keeps the reservation when the gateway does not confirm cancellation', async () => {
    const { default: handle } = await import('../transaction-expiry.worker')
    mockPaymentGatewayService.getPaymentStatus.mockResolvedValueOnce({ status: 'pending' })
    mockPaymentGatewayService.cancelPayment.mockResolvedValueOnce({ status: 'pending' })
    findWithDecryption.mockResolvedValueOnce([{
      id: 'txn-not-cancelled',
      gatewayTransactionId: 'gateway-txn-pending',
      organizationId: 'org-123',
      tenantId: 'tenant-456',
    }])

    await handle({
      ...baseJob,
      payload: { tenantId: 'tenant-456', organizationId: 'org-123' },
    } as QueuedJob<CheckoutExpiryJob>, mockContext)

    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each(['unavailable', 'partially_captured'])(
    'advances past a full %s page to expire a later row',
    async (gatewayState) => {
      const { default: handle } = await import('../transaction-expiry.worker')
      const createdAt = new Date('2020-01-01T00:00:00.000Z')
      const scope = { tenantId: 'tenant-456', organizationId: 'org-123' }
      findWithDecryption
        .mockResolvedValueOnce([
          { id: 'txn-1', gatewayTransactionId: 'gateway-1', createdAt, ...scope },
          { id: 'txn-2', gatewayTransactionId: 'gateway-2', createdAt, ...scope },
        ])
        .mockResolvedValueOnce([{ id: 'txn-3', createdAt, ...scope }])
      if (gatewayState === 'unavailable') {
        mockPaymentGatewayService.getPaymentStatus
          .mockRejectedValueOnce(new Error('gateway unavailable'))
          .mockRejectedValueOnce(new Error('gateway unavailable'))
      } else {
        mockPaymentGatewayService.getPaymentStatus
          .mockResolvedValueOnce({ status: gatewayState })
          .mockResolvedValueOnce({ status: gatewayState })
      }

      await handle({ ...baseJob, payload: { batchSize: 2, ...scope } } as QueuedJob<CheckoutExpiryJob>, mockContext)

      expect(findWithDecryption).toHaveBeenCalledTimes(2)
      expect(findWithDecryption).toHaveBeenNthCalledWith(
        2, mockEm, CheckoutTransaction,
        expect.objectContaining({
          ...scope,
          status: 'processing',
          $or: [{ createdAt: { $gt: createdAt } }, { createdAt, id: { $gt: 'txn-2' } }],
        }),
        { limit: 2, orderBy: { createdAt: 'ASC', id: 'ASC' } },
        scope,
      )
      expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
      expect(mockCommandBus.execute).toHaveBeenCalledWith('checkout.transaction.updateStatus', expect.objectContaining({
        input: expect.objectContaining({ id: 'txn-3', status: 'expired' }),
      }))
    },
  )

  it.each(['refunded', 'partially_refunded', 'pending', 'error'])(
    'reconciles a partial refund before expiry when compensation returns %s',
    async (refundStatus) => {
      const { default: handle } = await import('../transaction-expiry.worker')
      const scope = { tenantId: 'tenant-456', organizationId: 'org-123' }
      findWithDecryption.mockResolvedValueOnce([{
        id: 'txn-partial-refund', gatewayTransactionId: 'gateway-partial-refund', ...scope,
      }])
      mockPaymentGatewayService.getPaymentStatus.mockResolvedValueOnce({
        status: 'partially_refunded', amount: 100, amountReceived: 60,
        amountExact: '100', amountReceivedExact: '60', currencyCode: 'USD',
      })
      if (refundStatus === 'error') {
        mockPaymentGatewayService.refundPayment.mockRejectedValueOnce(new Error('refund unavailable'))
      } else {
        mockPaymentGatewayService.refundPayment.mockResolvedValueOnce({ status: refundStatus })
      }

      await handle({ ...baseJob, payload: scope } as QueuedJob<CheckoutExpiryJob>, mockContext)

      expect(mockPaymentGatewayService.cancelPayment).not.toHaveBeenCalled()
      expect(mockPaymentGatewayService.refundPayment).toHaveBeenCalledWith(
        'gateway-partial-refund', undefined,
        'Checkout transaction expired with remaining captured funds', scope,
        'checkout-expiry-refund-txn-partial-refund',
      )
      expect(mockCommandBus.execute).toHaveBeenNthCalledWith(1, 'checkout.transaction.updateStatus', expect.objectContaining({
        input: expect.objectContaining({ status: 'processing', paymentStatus: 'partially_refunded' }),
      }))
      if (refundStatus === 'refunded') {
        expect(mockCommandBus.execute).toHaveBeenNthCalledWith(2, 'checkout.transaction.updateStatus', expect.objectContaining({
          input: expect.objectContaining({ status: 'expired', paymentStatus: 'refunded' }),
        }))
        expect(mockPaymentGatewayService.refundPayment.mock.invocationCallOrder[0])
          .toBeLessThan(mockCommandBus.execute.mock.invocationCallOrder[1])
      } else {
        expect(mockCommandBus.execute).toHaveBeenCalledTimes(1)
      }
    },
  )

})
