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
        .mockResolvedValueOnce([])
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

      expect(findWithDecryption).toHaveBeenCalledTimes(3)
      expect(findWithDecryption).toHaveBeenNthCalledWith(
        2, mockEm, CheckoutTransaction,
        expect.objectContaining({
          $and: expect.arrayContaining([
            expect.objectContaining(scope),
            { $or: [{ createdAt: { $gt: createdAt } }, { createdAt, id: { $gt: 'txn-2' } }] },
          ]),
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

  describe('dual expiry windows for unpaid reservations vs active processing sessions (#10697)', () => {
    const originalUnpaidMinutes = process.env.CHECKOUT_UNPAID_RESERVATION_EXPIRY_MINUTES
    const originalProcessingMinutes = process.env.CHECKOUT_PROCESSING_EXPIRY_MINUTES

    afterEach(() => {
      jest.restoreAllMocks()
      if (originalUnpaidMinutes === undefined) delete process.env.CHECKOUT_UNPAID_RESERVATION_EXPIRY_MINUTES
      else process.env.CHECKOUT_UNPAID_RESERVATION_EXPIRY_MINUTES = originalUnpaidMinutes
      if (originalProcessingMinutes === undefined) delete process.env.CHECKOUT_PROCESSING_EXPIRY_MINUTES
      else process.env.CHECKOUT_PROCESSING_EXPIRY_MINUTES = originalProcessingMinutes
    })

    it('uses 15-minute default cutoff for unpaid pending reservations and 2-hour default cutoff for active processing sessions', async () => {
      delete process.env.CHECKOUT_UNPAID_RESERVATION_EXPIRY_MINUTES
      delete process.env.CHECKOUT_PROCESSING_EXPIRY_MINUTES
      const fixedNow = new Date('2026-08-01T12:00:00.000Z').getTime()
      jest.spyOn(Date, 'now').mockReturnValue(fixedNow)

      const { default: handle } = await import('../transaction-expiry.worker')
      const scope = { tenantId: 'tenant-456', organizationId: 'org-123' }

      // Simulate an in-memory set of transactions at 20 minutes old:
      // - unpaid pending reservation (20m old) -> should match Pass 1 (15m cutoff)
      // - unpaid anonymous submit session with paymentStatus='pending' (20m old) -> should match Pass 1
      // - active processing session with gateway activity (20m old) -> should NOT match Pass 1 or Pass 2 (2h cutoff)
      const twentyMinutesAgo = new Date(fixedNow - 20 * 60 * 1000)
      const records = [
        { id: 'txn-unpaid-pending', status: 'pending', gatewayTransactionId: null, paymentStatus: null, createdAt: twentyMinutesAgo, ...scope },
        { id: 'txn-unpaid-submit', status: 'processing', gatewayTransactionId: 'gw-unpaid', paymentStatus: 'pending', createdAt: twentyMinutesAgo, ...scope },
        { id: 'txn-active-processing', status: 'processing', gatewayTransactionId: 'gw-active', paymentStatus: 'processing', createdAt: twentyMinutesAgo, ...scope },
      ]

      findWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
        const cutoff = (where.createdAt as { $lt: Date }).$lt
        if (Array.isArray(where.$or) && where.status !== 'processing') {
          return records.filter((row) =>
            row.createdAt < cutoff
            && (row.status === 'pending'
              || (row.status === 'processing' && (row.gatewayTransactionId === null || row.paymentStatus === 'pending'))),
          )
        }
        return records.filter((row) =>
          row.createdAt < cutoff
          && row.status === 'processing'
          && row.gatewayTransactionId !== null
          && (row.paymentStatus === null || row.paymentStatus !== 'pending'),
        )
      })
      mockPaymentGatewayService.getPaymentStatus.mockResolvedValue({ status: 'pending' })
      mockPaymentGatewayService.cancelPayment.mockResolvedValue({ status: 'cancelled' })

      await handle({ ...baseJob, payload: scope } satisfies QueuedJob<CheckoutExpiryJob>, mockContext)

      expect(findWithDecryption).toHaveBeenCalledTimes(2)
      const pass1Where = findWithDecryption.mock.calls[0]?.[2] as Record<string, unknown>
      const pass2Where = findWithDecryption.mock.calls[1]?.[2] as Record<string, unknown>

      expect(pass1Where.createdAt).toEqual({ $lt: new Date(fixedNow - 15 * 60 * 1000) })
      expect(pass1Where.$or).toEqual([
        { status: 'pending' },
        { status: 'processing', gatewayTransactionId: null },
        { status: 'processing', paymentStatus: 'pending' },
      ])
      expect(pass2Where.createdAt).toEqual({ $lt: new Date(fixedNow - 120 * 60 * 1000) })
      expect(pass2Where.status).toBe('processing')
      expect(pass2Where.gatewayTransactionId).toEqual({ $ne: null })

      const expiredIds = mockCommandBus.execute.mock.calls.map((call) => (call[1] as { input: { id: string } }).input.id)
      expect(expiredIds).toEqual(['txn-unpaid-pending', 'txn-unpaid-submit'])
      expect(expiredIds).not.toContain('txn-active-processing')
    })

    it('honors CHECKOUT_UNPAID_RESERVATION_EXPIRY_MINUTES and CHECKOUT_PROCESSING_EXPIRY_MINUTES overrides', async () => {
      process.env.CHECKOUT_UNPAID_RESERVATION_EXPIRY_MINUTES = '5'
      process.env.CHECKOUT_PROCESSING_EXPIRY_MINUTES = '180'
      const fixedNow = new Date('2026-08-01T12:00:00.000Z').getTime()
      jest.spyOn(Date, 'now').mockReturnValue(fixedNow)

      const { default: handle } = await import('../transaction-expiry.worker')
      const scope = { tenantId: 'tenant-456', organizationId: 'org-123' }

      await handle({ ...baseJob, payload: scope } satisfies QueuedJob<CheckoutExpiryJob>, mockContext)

      const pass1Where = findWithDecryption.mock.calls[0]?.[2] as Record<string, unknown>
      const pass2Where = findWithDecryption.mock.calls[1]?.[2] as Record<string, unknown>
      expect(pass1Where.createdAt).toEqual({ $lt: new Date(fixedNow - 5 * 60 * 1000) })
      expect(pass2Where.createdAt).toEqual({ $lt: new Date(fixedNow - 180 * 60 * 1000) })
    })

    it('falls back to default windows when env values are invalid or non-positive', async () => {
      const { resolveExpiryTimeoutMs, DEFAULT_UNPAID_RESERVATION_EXPIRY_MINUTES, DEFAULT_PROCESSING_EXPIRY_MINUTES } = await import('../transaction-expiry.worker')
      expect(resolveExpiryTimeoutMs(undefined, DEFAULT_UNPAID_RESERVATION_EXPIRY_MINUTES)).toBe(15 * 60 * 1000)
      expect(resolveExpiryTimeoutMs('0', DEFAULT_UNPAID_RESERVATION_EXPIRY_MINUTES)).toBe(15 * 60 * 1000)
      expect(resolveExpiryTimeoutMs('-10', DEFAULT_UNPAID_RESERVATION_EXPIRY_MINUTES)).toBe(15 * 60 * 1000)
      expect(resolveExpiryTimeoutMs('not-a-number', DEFAULT_PROCESSING_EXPIRY_MINUTES)).toBe(120 * 60 * 1000)
    })
  })

})
