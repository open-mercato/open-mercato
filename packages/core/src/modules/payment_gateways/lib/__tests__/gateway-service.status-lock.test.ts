import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import {
  registerGatewayAdapter,
  clearGatewayAdapters,
  type GatewayAdapter,
  type UnifiedPaymentStatus,
} from '@open-mercato/shared/modules/payment_gateways/types'
import { createPaymentGatewayService } from '../gateway-service'

const mockReportError = jest.fn()

jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createRoutedQueueProducer: () => ({ enqueue: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const findOneMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const PROVIDER_KEY = 'mock-lock'
const scope = { organizationId: 'org_1', tenantId: 'tenant_1' }

type TransactionRow = {
  id: string
  paymentId: string
  providerKey: string
  providerSessionId: string
  unifiedStatus: UnifiedPaymentStatus
  gatewayStatus: string | null
  amount: string
  currencyCode: string
  capturedAmount: string
  refundedAmount: string
  gatewayMetadata: Record<string, unknown>
  gatewayRefundId: string | null
  webhookLog: unknown[] | null
  lastPolledAt: Date | null
  lastWebhookAt: Date | null
  organizationId: string
  tenantId: string
  updatedAt: Date
  deletedAt: Date | null
  [key: string]: unknown
}

type OperationRecord = {
  id: string
  operationId: string
  organizationId: string
  tenantId: string
  [key: string]: unknown
}

type FindOptions = { lockMode?: LockMode; refresh?: boolean } | undefined

function makeRow(status: UnifiedPaymentStatus, capturedAmount = '0.0000'): TransactionRow {
  return {
    id: 'txn_1',
    paymentId: 'pay_1',
    providerKey: PROVIDER_KEY,
    providerSessionId: 'sess_1',
    unifiedStatus: status,
    gatewayStatus: null,
    amount: '100.0000',
    currencyCode: 'USD',
    capturedAmount,
    refundedAmount: '0',
    gatewayMetadata: {},
    gatewayRefundId: null,
    webhookLog: null,
    lastPolledAt: null,
    lastWebhookAt: null,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    deletedAt: null,
  }
}

function matchesWhere(record: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = record[key]
    if (expected && typeof expected === 'object' && '$lt' in expected) {
      return actual instanceof Date && actual < (expected as { $lt: Date }).$lt
    }
    return actual === expected
  })
}

/**
 * Models the committed row (`committed`) separately from the copy the caller's entity manager
 * loaded earlier (`callerCopy`). A fork reads the committed row directly; the caller's manager
 * returns its stale copy unless asked to lock or refresh, which re-hydrates it.
 */
function buildHarness(input: { committed: TransactionRow; callerCopy: TransactionRow }) {
  const { committed, callerCopy } = input
  let loadedSnapshot: TransactionRow = { ...callerCopy }
  const adapter = {
    providerKey: PROVIDER_KEY,
    createSession: jest.fn(),
    capture: jest.fn(),
    refund: jest.fn(),
    cancel: jest.fn(),
    getStatus: jest.fn(),
    verifyWebhook: jest.fn(),
    mapStatus: jest.fn(() => 'unknown' as UnifiedPaymentStatus),
  }
  registerGatewayAdapter(adapter as unknown as GatewayAdapter)

  const operations = new Map<string, OperationRecord>()
  let operationSequence = 0
  const txFlush = jest.fn(async () => {})
  const forkEm: Record<string, unknown> = { flush: txFlush }
  forkEm.transactional = jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(forkEm))
  const callerFlush = jest.fn(async () => {
    for (const key of Object.keys(callerCopy)) {
      if (callerCopy[key] !== loadedSnapshot[key]) committed[key] = callerCopy[key]
    }
    loadedSnapshot = { ...callerCopy }
  })
  const callerEm: Record<string, unknown> = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: `operation_${++operationSequence}`, ...data })),
    persist: jest.fn((record: OperationRecord) => ({
      flush: async () => {
        operations.set(`${record.operationId}|${record.organizationId}|${record.tenantId}`, record)
      },
    })),
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, update: Record<string, unknown>) => {
      const candidates: Record<string, unknown>[] = (entity as { name?: string }).name === 'GatewayTransaction'
        ? [committed]
        : Array.from(operations.values())
      const matched = candidates.find((candidate) => matchesWhere(candidate, where))
      if (!matched) return 0
      Object.assign(matched, update)
      return 1
    }),
    flush: callerFlush,
    fork: jest.fn(() => forkEm),
  }
  callerEm.transactional = jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(callerEm))

  findOneMock.mockImplementation(async (targetEm, entity, where, options) => {
    if ((entity as { name?: string }).name === 'GatewayPaymentOperation') {
      const criteria = where as { operationId?: string; organizationId?: string; tenantId?: string }
      return (operations.get(`${criteria.operationId}|${criteria.organizationId}|${criteria.tenantId}`) ?? null) as never
    }
    if (targetEm === (forkEm as unknown)) return committed as never
    const findOptions = options as FindOptions
    if (findOptions?.lockMode || findOptions?.refresh) {
      Object.assign(callerCopy, committed)
      loadedSnapshot = { ...callerCopy }
    }
    return callerCopy as never
  })

  const integrationLogService = { write: jest.fn(async () => {}) }
  const service = createPaymentGatewayService({
    em: callerEm as never,
    integrationCredentialsService: { resolve: jest.fn(async () => ({})) } as never,
    integrationLogService: integrationLogService as never,
  })
  return { service, adapter, callerEm, forkEm, txFlush, callerFlush, integrationLogService, operations }
}

function findCallsWith(predicate: (options: FindOptions, targetEm: unknown) => boolean) {
  return findOneMock.mock.calls.filter(([targetEm, entity, , options]) => (
    (entity as { name?: string }).name === 'GatewayTransaction' && predicate(options as FindOptions, targetEm)
  ))
}

describe('payment gateway service — status writers evaluate the locked committed row', () => {
  const emit = jest.fn(async (_id: string, _payload: unknown) => {})

  beforeAll(() => {
    setGlobalEventBus({ emit })
  })

  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
    emit.mockClear()
    mockReportError.mockClear()
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  describe('status poll', () => {
    it.each(['partially_captured', 'authorized'] as const)('retains the %s status when the provider cancels with funds captured or reserved', async (unifiedStatus) => {
      const committed = makeRow(unifiedStatus, '40.0000')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.getStatus.mockResolvedValue({ status: 'cancelled' })

      await expect(harness.service.getPaymentStatus('txn_1', scope)).resolves.toEqual({
        status: unifiedStatus,
      })

      expect(committed).toMatchObject({ unifiedStatus, capturedAmount: '40.0000' })
      expect(harness.callerEm.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        { id: 'txn_1', organizationId: 'org_1', tenantId: 'tenant_1' },
        { lastPolledAt: expect.any(Date) },
      )
      expect(emit).not.toHaveBeenCalled()
    })

    it('re-reads under a pessimistic lock in a fork and does not regress a newer committed status', async () => {
      const committed = makeRow('partially_refunded', '100.0000')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.getStatus.mockResolvedValue({ status: 'captured' })

      await harness.service.getPaymentStatus('txn_1', scope)

      expect(committed.unifiedStatus).toBe('partially_refunded')
      expect(committed.gatewayMetadata).toEqual({})
      expect(harness.txFlush).not.toHaveBeenCalled()
      expect(harness.callerFlush).not.toHaveBeenCalled()
      expect(emit).not.toHaveBeenCalled()
      expect(harness.integrationLogService.write).not.toHaveBeenCalled()
      expect(harness.callerEm.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(harness.callerEm.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        { id: 'txn_1', organizationId: 'org_1', tenantId: 'tenant_1' },
        { lastPolledAt: expect.any(Date) },
      )
      expect(committed.updatedAt).toEqual(new Date('2026-01-01T00:00:00.000Z'))
      expect(findCallsWith((options, targetEm) => (
        options?.lockMode === LockMode.PESSIMISTIC_WRITE && targetEm === harness.forkEm
      ))).toHaveLength(1)
    })

    it('takes the lock-free fast path when the provider repeats the status it was polled with', async () => {
      const committed = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.getStatus.mockResolvedValue({ status: 'authorized' })

      await harness.service.getPaymentStatus('txn_1', scope)

      expect(harness.callerEm.fork).not.toHaveBeenCalled()
      expect(findCallsWith((options) => Boolean(options?.lockMode))).toHaveLength(0)
      expect(harness.callerEm.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(emit).not.toHaveBeenCalled()
    })

    it('records a completed refund of the captured amount on the locked row', async () => {
      const committed = makeRow('partially_refunded', '40.0000')
      committed.refundedAmount = '10'
      const harness = buildHarness({ committed, callerCopy: { ...committed } })
      harness.adapter.getStatus.mockResolvedValue({ status: 'refunded' })

      await harness.service.getPaymentStatus('txn_1', scope)

      expect(committed).toMatchObject({ unifiedStatus: 'refunded', capturedAmount: '40.0000', refundedAmount: '40' })
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.refunded')
    })

    it('applies a transition once, reports the locked previous status and re-hydrates the caller copy', async () => {
      const committed = makeRow('authorized')
      const callerCopy = makeRow('pending')
      const harness = buildHarness({ committed, callerCopy })
      harness.adapter.getStatus.mockResolvedValue({ status: 'captured', providerData: { pollMarker: true } })

      await harness.service.getPaymentStatus('txn_1', scope)

      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.captured')
      expect(emit.mock.calls[0][1]).toEqual(expect.objectContaining({ previousStatus: 'authorized' }))
      expect(committed.unifiedStatus).toBe('captured')
      expect(committed.capturedAmount).toBe('100')
      expect(committed.gatewayMetadata).toEqual({ statusResult: { pollMarker: true } })
      expect(harness.txFlush).toHaveBeenCalledTimes(2)
      expect(harness.callerEm.nativeUpdate).not.toHaveBeenCalled()
      expect(findCallsWith((options, targetEm) => options?.refresh === true && targetEm === (harness.callerEm as unknown))).toHaveLength(1)
      expect(callerCopy.unifiedStatus).toBe('captured')
    })

    it('still announces a committed transition when re-reading the caller copy fails', async () => {
      const committed = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.getStatus.mockResolvedValue({ status: 'captured' })
      const harnessFind = findOneMock.getMockImplementation()
      findOneMock.mockImplementation(async (targetEm, entity, where, options) => {
        if ((options as FindOptions)?.refresh && targetEm === (harness.callerEm as unknown)) {
          throw new Error('[internal] re-read failed')
        }
        return harnessFind!(targetEm, entity, where, options)
      })

      await expect(harness.service.getPaymentStatus('txn_1', scope)).resolves.toEqual({ status: 'captured' })

      expect(committed.unifiedStatus).toBe('captured')
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.captured')
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledWith(
        expect.objectContaining({ message: '[internal] re-read failed' }),
        { module: 'payment_gateways', code: 'payment_gateways.poll_status_reread_failed' },
      )
    })

    it('still announces a committed transition when the error reporter itself throws', async () => {
      const committed = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.getStatus.mockResolvedValue({ status: 'captured' })
      const harnessFind = findOneMock.getMockImplementation()
      findOneMock.mockImplementation(async (targetEm, entity, where, options) => {
        if ((options as FindOptions)?.refresh && targetEm === (harness.callerEm as unknown)) {
          throw new Error('[internal] re-read failed')
        }
        return harnessFind!(targetEm, entity, where, options)
      })
      mockReportError.mockImplementationOnce(() => {
        throw new Error('[internal] telemetry unavailable')
      })

      await expect(harness.service.getPaymentStatus('txn_1', scope)).resolves.toEqual({ status: 'captured' })

      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(committed.unifiedStatus).toBe('captured')
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.captured')
      expect(harness.integrationLogService.write).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Payment status updated by poller' }),
        scope,
      )
    })
  })

  describe('webhook sync', () => {
    it.each([
      ['0.0000', '100'],
      ['40.0000', '40'],
    ])('keeps a partial capture refundable after a cancellation with %s recorded', async (capturedAmount, refundedAmount) => {
      const committed = makeRow('partially_captured', capturedAmount)
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })

      await harness.service.syncTransactionStatus('txn_1', {
        unifiedStatus: 'cancelled',
        providerStatus: 'payment.cancelled',
        webhookEvent: { eventType: 'payment.cancelled', idempotencyKey: 'evt_cancel', processed: true },
      }, scope)

      expect(committed).toMatchObject({
        unifiedStatus: 'partially_captured',
        capturedAmount,
        gatewayStatus: 'payment.cancelled',
      })
      expect(committed.webhookLog).toHaveLength(1)
      expect(emit).not.toHaveBeenCalled()

      await harness.service.syncTransactionStatus('txn_1', { unifiedStatus: 'refunded' }, scope)

      expect(committed).toMatchObject({ unifiedStatus: 'refunded', capturedAmount, refundedAmount })
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.refunded')
    })

    it('recovers a committed notification across a failed dispatch and a partial delivery', async () => {
      const committed = makeRow('pending')
      const deliver = async () => {
        const { service } = buildHarness({ committed, callerCopy: { ...committed } })
        return service.syncTransactionStatus(committed.id, {
          unifiedStatus: 'captured',
          webhookEvent: { eventType: 'captured', idempotencyKey: 'retry-event', processed: true },
        }, scope)
      }
      const firstConsumer = new Set<string>()
      const secondConsumer = new Set<string>()
      let attempts = 0
      emit.mockImplementation(async (_event, payload) => {
        const { deliveryId } = payload as { deliveryId: string }
        expect(committed.unifiedStatus).toBe('captured')
        expect(committed.gatewayMetadata.pendingStatusEvents).toEqual([
          expect.objectContaining({ deliveryId, previousStatus: 'pending', status: 'captured' }),
        ])
        if (++attempts === 1) throw new Error('bus offline')
        firstConsumer.add(deliveryId)
        if (attempts === 2) throw new Error('interrupted after first consumer')
        secondConsumer.add(deliveryId)
      })
      try {
        await expect(deliver()).rejects.toThrow('bus offline')
        await expect(deliver()).rejects.toThrow('interrupted after first consumer')
        await deliver()
        await deliver()
        expect(attempts).toBe(3)
        expect(firstConsumer.size).toBe(1)
        expect(secondConsumer).toEqual(firstConsumer)
        expect(committed.capturedAmount).toBe('100')
        expect(committed.gatewayMetadata.pendingStatusEvents).toBeUndefined()
      } finally {
        emit.mockImplementation(async () => {})
      }
    })

    it('replays only the unacknowledged refund when its implied capture was delivered', async () => {
      const committed = makeRow('pending')
      const { service } = buildHarness({ committed, callerCopy: makeRow('pending') })
      emit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('dispatch failed'))
      const deliver = () => service.syncTransactionStatus(committed.id, { unifiedStatus: 'refunded' }, scope)
      await expect(deliver()).rejects.toThrow('dispatch failed')
      expect(committed.unifiedStatus).toBe('refunded')
      await deliver()
      expect(emit.mock.calls.map(([event]) => event)).toEqual([
        'payment_gateways.payment.captured', 'payment_gateways.payment.refunded', 'payment_gateways.payment.refunded',
      ])
      expect(emit.mock.calls[2][1]).toEqual(emit.mock.calls[1][1])
    })

    it('still cancels an authorization with no captured or reserved funds', async () => {
      const committed = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })

      await harness.service.syncTransactionStatus('txn_1', { unifiedStatus: 'cancelled' }, scope)

      expect(committed.unifiedStatus).toBe('cancelled')
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.cancelled')
    })

    it('evaluates the transition against the locked row instead of the caller copy', async () => {
      const committed = makeRow('captured', '100.0000')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })

      await harness.service.syncTransactionStatus('txn_1', {
        unifiedStatus: 'captured',
        providerStatus: 'succeeded',
        providerData: { eventId: 'evt_1' },
        webhookEvent: { eventType: 'payment.captured', idempotencyKey: 'evt_1', processed: true },
      }, scope)

      expect(emit).not.toHaveBeenCalled()
      expect(committed.unifiedStatus).toBe('captured')
      expect(committed.gatewayMetadata).toEqual({ eventId: 'evt_1' })
      expect(committed.webhookLog).toHaveLength(1)
      expect(harness.txFlush).toHaveBeenCalledTimes(1)
      expect(harness.integrationLogService.write).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          message: 'Webhook received with no status transition',
          payload: expect.objectContaining({ previousStatus: 'captured', nextStatus: 'captured' }),
        }),
        scope,
      )
      expect(findCallsWith((options, targetEm) => (
        options?.lockMode === LockMode.PESSIMISTIC_WRITE && targetEm === harness.forkEm
      ))).toHaveLength(1)
    })

    it('reconciles a provider-confirmed capture from a retryable failure once', async () => {
      const committed = makeRow('failed')
      committed.gatewayStatus = 'payment.attempt_failed'
      committed.gatewayMetadata = { status: 'awaiting_new_method' }
      const harness = buildHarness({ committed, callerCopy: makeRow('failed') })
      harness.adapter.mapStatus.mockReturnValue('pending')

      await harness.service.syncTransactionStatus('txn_1', { unifiedStatus: 'captured' }, scope)
      await harness.service.syncTransactionStatus('txn_1', { unifiedStatus: 'captured' }, scope)

      expect(committed).toMatchObject({ unifiedStatus: 'captured', capturedAmount: '100' })
      expect(harness.adapter.mapStatus).toHaveBeenCalledWith('awaiting_new_method', 'payment.attempt_failed')
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.captured')
      expect(emit.mock.calls[0][1]).toMatchObject({ previousStatus: 'failed' })
    })

    it.each(['failed', 'cancelled', 'expired'] as const)('records a provider-confirmed capture after a %s payment', async (status) => {
      const committed = makeRow(status)
      const harness = buildHarness({ committed, callerCopy: makeRow(status) })
      const update = {
        unifiedStatus: 'captured' as const,
        webhookEvent: { eventType: 'payment.captured', idempotencyKey: 'evt_late', processed: true },
      }

      await harness.service.syncTransactionStatus('txn_1', update, scope)
      await harness.service.syncTransactionStatus('txn_1', update, scope)

      expect(committed.unifiedStatus).toBe('captured')
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.captured')
    })

    it('never persists buyer PII or client_secret in syncTransactionStatus and scrubs legacy PII while preserving clientSession', async () => {
      const committed = makeRow('pending')
      committed.gatewayMetadata = {
        paymentIntentId: 'pi_1',
        clientSession: { type: 'embedded', rendererKey: 'stripe', payload: { clientSecret: 'pi_1_secret' } },
        billing_details: { email: 'legacy@example.com' },
        client_secret: 'pi_1_secret_legacy',
      }
      const harness = buildHarness({ committed, callerCopy: makeRow('pending') })

      await harness.service.syncTransactionStatus('txn_1', {
        unifiedStatus: 'captured',
        providerStatus: 'payment_intent.succeeded',
        providerData: {
          id: 'pi_1',
          object: 'payment_intent',
          status: 'succeeded',
          amount: 10000,
          client_secret: 'pi_1_secret_webhook',
          billing_details: { name: 'Buyer', email: 'buyer@example.com', phone: '+15550100' },
          receipt_email: 'buyer@example.com',
        },
        webhookEvent: { eventType: 'payment_intent.succeeded', idempotencyKey: 'evt_safe', processed: true },
      }, scope)

      expect(committed.gatewayMetadata).toEqual({
        paymentIntentId: 'pi_1',
        clientSession: { type: 'embedded', rendererKey: 'stripe', payload: { clientSecret: 'pi_1_secret' } },
        id: 'pi_1',
        object: 'payment_intent',
        status: 'succeeded',
        amount: 10000,
      })
      expect(committed.gatewayMetadata).not.toHaveProperty('billing_details')
      expect(committed.gatewayMetadata).not.toHaveProperty('receipt_email')
      expect(committed.gatewayMetadata).not.toHaveProperty('client_secret')
    })

    it.each(['failed', 'cancelled', 'expired'] as const)('requires a processed webhook to record a refund from %s', async (status) => {
      const committed = makeRow(status)
      const harness = buildHarness({ committed, callerCopy: makeRow(status) })
      const update = { unifiedStatus: 'refunded' as const }

      await harness.service.syncTransactionStatus('txn_1', update, scope)
      await harness.service.syncTransactionStatus('txn_1', {
        ...update,
        webhookEvent: { eventType: 'payment.refunded', idempotencyKey: 'evt_unprocessed', processed: false },
      }, scope)

      expect(committed.unifiedStatus).toBe(status)
      expect(emit).not.toHaveBeenCalled()
    })

    it.each([
      ['failed', 'error', 'payment_gateways.webhook_capture_not_applied'],
      ['cancelled', 'error', 'payment_gateways.webhook_capture_not_applied'],
      ['expired', 'error', 'payment_gateways.webhook_capture_not_applied'],
      ['partially_refunded', 'warn', undefined],
      ['refunded', 'warn', undefined],
    ] as const)('logs an unapplied capture on a %s payment at %s level', async (status, level, code) => {
      const committed = makeRow(status)
      committed.gatewayStatus = 'payment.failed'
      committed.gatewayMetadata = { status: 'declined' }
      const harness = buildHarness({ committed, callerCopy: makeRow(status) })
      harness.adapter.mapStatus.mockReturnValue('failed')

      await harness.service.syncTransactionStatus('txn_1', { unifiedStatus: 'captured' }, scope)

      expect(committed.unifiedStatus).toBe(status)
      expect(emit).not.toHaveBeenCalled()
      expect(harness.integrationLogService.write).toHaveBeenCalledWith(
        expect.objectContaining({
          level,
          code,
          payload: expect.objectContaining({ previousStatus: status, nextStatus: 'captured' }),
        }),
        scope,
      )
    })
  })

  describe('manual completion', () => {
    it.each(['before', 'after'])('settles a final partial capture when the webhook arrives %s the response', async (order) => {
      const committed = makeRow('authorized')
      const { adapter, service } = buildHarness({ committed, callerCopy: makeRow('authorized') })
      const deliver = () => service.syncTransactionStatus(committed.id, {
        unifiedStatus: 'captured',
        providerData: { currency: 'usd', amountReceived: '60' },
        webhookEvent: { eventType: 'succeeded', idempotencyKey: 'settled', processed: true },
      }, scope)
      adapter.capture.mockImplementation(async () => {
        expect(committed.capturedAmount).toBe('60')
        if (order === 'before') await deliver()
        return {
          status: 'captured', capturedAmount: 60, capturedAmountExact: '60',
          providerData: { finalCapture: true, currencyCode: 'usd' },
        }
      })
      const operation = () => service.capturePayment(committed.id, '60', scope, 'manual-60')
      await operation()
      if (order === 'after') await deliver()
      await deliver()
      adapter.getStatus.mockResolvedValue({
        status: 'captured', amount: 100, amountReceived: 60, amountReceivedExact: '60', currencyCode: 'USD',
      })
      await service.getPaymentStatus(committed.id, scope)
      await expect(operation()).resolves.toMatchObject({ status: 'captured', capturedAmountExact: '60' })
      await expect(service.capturePayment(committed.id, '40', scope, 'manual-40')).rejects.toMatchObject({ status: 409 })
      expect(committed).toMatchObject({ unifiedStatus: 'captured', capturedAmount: '60' })
      expect(adapter.capture).toHaveBeenCalledTimes(1)
      expect(emit).toHaveBeenCalledTimes(1)
    })

    it('preserves the provider-confirmed total across a contradictory poll and reports the discrepancy', async () => {
      const committed = makeRow('authorized')
      const { adapter, service, integrationLogService } = buildHarness({ committed, callerCopy: makeRow('authorized') })
      adapter.getStatus.mockResolvedValueOnce({ status: 'captured', amountReceivedExact: '60', currencyCode: 'USD' })
        .mockResolvedValueOnce({ status: 'captured', amountReceivedExact: '100', currencyCode: 'USD' })
      await service.getPaymentStatus(committed.id, scope)
      await service.getPaymentStatus(committed.id, scope)
      expect(committed.capturedAmount).toBe('60')
      expect(emit).toHaveBeenCalledTimes(1)
      expect(integrationLogService.write).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'payment_gateways.settlement_mismatch' }), scope,
      )
    })

    it('completes without a second captured event when a concurrent poll already captured the payment', async () => {
      const committed = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.capture.mockImplementation(async () => {
        committed.unifiedStatus = 'captured'
        return { status: 'captured', capturedAmount: 100 }
      })

      const result = await harness.service.capturePayment('txn_1', undefined, scope, 'capture-after-poll')

      expect(result.status).toBe('captured')
      expect(emit).not.toHaveBeenCalled()
      expect(committed.unifiedStatus).toBe('captured')
      expect(committed.capturedAmount).toBe('100')
      expect(findCallsWith((options) => (
        options?.lockMode === LockMode.PESSIMISTIC_WRITE && options?.refresh === true
      ))).toHaveLength(2)
    })

    it.each([
      { status: 'captured' as const, currencyCode: 'USD' },
      { status: 'partially_captured' as const, currencyCode: 'usd' },
    ])('records the obligation and identical first/replay references for $status with $currencyCode', async (fixture) => {
      const committed = makeRow('authorized')
      committed.currencyCode = fixture.currencyCode
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.capture.mockImplementation(async () => {
        committed.unifiedStatus = 'cancelled'
        return { status: fixture.status, capturedAmount: 100, providerData: { captureMarker: true } }
      })

      const result = await harness.service.capturePayment('txn_1', undefined, scope, 'capture-after-cancel')

      expect(result.status).toBe(fixture.status)
      expect(result.reconciliation).toEqual({ id: 'operation_1', requiredAtCompletion: true })
      expect(await harness.service.capturePayment('txn_1', undefined, scope, 'capture-after-cancel')).toEqual(result)
      expect(emit).not.toHaveBeenCalled()
      expect(committed.unifiedStatus).toBe('cancelled')
      expect(committed.gatewayMetadata).toEqual({ captureResult: { captureMarker: true } })
      expect(committed.capturedAmount).toBe('100')
      expect(harness.adapter.capture).toHaveBeenCalledTimes(1)
      expect(Array.from(harness.operations.values())).toEqual([
        expect.objectContaining({ operationId: 'capture-after-cancel', status: 'succeeded', result: expect.objectContaining({
          __settledTransactionStatus: 'cancelled',
          __reconciliationRequired: true,
          __paymentReconciliation: expect.objectContaining({ status: 'required', resolution: null }),
        }) }),
      ])
      expect(harness.integrationLogService.write).toHaveBeenCalledTimes(1)
      expect(harness.integrationLogService.write).toHaveBeenCalledWith(
        expect.objectContaining({
          integrationId: `gateway_${PROVIDER_KEY}`,
          scopeEntityType: 'payment_transaction',
          scopeEntityId: 'txn_1',
          level: 'warn',
          code: 'payment_gateways.manual_result_not_applied',
          message: 'Provider payment operation completed. Reconciliation required.',
          payload: {
            operationId: 'capture-after-cancel',
            action: 'capture',
            currentStatus: 'cancelled',
            resultStatus: fixture.status,
          },
        }),
        scope,
      )
      expect(mockReportError).toHaveBeenCalledWith(
        expect.any(Error),
        { module: 'payment_gateways', code: 'payment_gateways.manual_result_not_applied' },
      )
    })

    it('replays a capture completed across a concurrent cancellation without calling the provider again', async () => {
      const committed = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.capture.mockImplementation(async () => {
        committed.unifiedStatus = 'cancelled'
        return { status: 'captured', capturedAmount: 100, providerData: { captureMarker: true } }
      })

      const first = await harness.service.capturePayment('txn_1', undefined, scope, 'capture-replay-after-cancel')
      const replay = await harness.service.capturePayment('txn_1', undefined, scope, 'capture-replay-after-cancel')

      expect(replay).toEqual(first)
      expect(harness.adapter.capture).toHaveBeenCalledTimes(1)
      expect(committed.unifiedStatus).toBe('cancelled')
      expect(emit).not.toHaveBeenCalled()
      expect(harness.integrationLogService.write).toHaveBeenCalledTimes(1)
      expect(mockReportError).toHaveBeenCalledTimes(1)
    })

    it('keeps an already advanced compatible refund out of reconciliation', async () => {
      const committed = makeRow('captured', '100')
      const harness = buildHarness({ committed, callerCopy: makeRow('captured', '100') })
      harness.adapter.refund.mockImplementation(async () => {
        committed.unifiedStatus = 'refunded'
        return { status: 'partially_refunded', refundId: 'ref_1', refundedAmount: 25 }
      })

      const first = await harness.service.refundPayment('txn_1', 25, undefined, scope, 'partial-refund')
      await expect(harness.service.refundPayment('txn_1', 25, undefined, scope, 'partial-refund')).resolves.toEqual(first)

      expect(committed).toMatchObject({ unifiedStatus: 'refunded', gatewayRefundId: 'ref_1' })
      expect(harness.adapter.refund).toHaveBeenCalledTimes(1)
      expect(emit).not.toHaveBeenCalled()
      expect(mockReportError).not.toHaveBeenCalled()
      expect(Array.from(harness.operations.values())).toEqual([
        expect.objectContaining({ result: { ...first, __settledTransactionStatus: 'refunded' } }),
      ])
      expect(harness.integrationLogService.write).toHaveBeenCalledTimes(1)
      expect(harness.integrationLogService.write).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'info', message: 'Payment refunded' }),
        scope,
      )
    })

    it('still refuses to replay a capture once the payment moved on after it completed', async () => {
      const committed = makeRow('authorized')
      const callerCopy = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy })
      harness.adapter.capture.mockResolvedValue({ status: 'captured', capturedAmount: 100 })

      const first = await harness.service.capturePayment('txn_1', undefined, scope, 'capture-replay-moved-on')
      const replay = await harness.service.capturePayment('txn_1', undefined, scope, 'capture-replay-moved-on')
      expect(replay).toEqual(first)
      expect(committed.unifiedStatus).toBe('captured')
      expect(emit).toHaveBeenCalledTimes(1)
      expect(emit.mock.calls[0][0]).toBe('payment_gateways.payment.captured')
      expect(harness.integrationLogService.write).toHaveBeenCalledTimes(1)
      expect(harness.integrationLogService.write).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'info', message: 'Payment captured' }),
        scope,
      )
      expect(Array.from(harness.operations.values())).toEqual([
        expect.objectContaining({ status: 'succeeded', result: first }),
      ])
      committed.unifiedStatus = 'refunded'
      callerCopy.unifiedStatus = 'refunded'

      await expect(harness.service.capturePayment('txn_1', undefined, scope, 'capture-replay-moved-on'))
        .rejects.toMatchObject({ status: 409 })
      expect(harness.adapter.capture).toHaveBeenCalledTimes(1)
    })

    it('completes a capture across a concurrent cancellation when logging and error reporting both throw', async () => {
      const committed = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.capture.mockImplementation(async () => {
        committed.unifiedStatus = 'cancelled'
        return { status: 'captured', capturedAmount: 100 }
      })
      harness.integrationLogService.write.mockRejectedValueOnce(new Error('[internal] log store unavailable'))
      mockReportError.mockImplementationOnce(() => {
        throw new Error('[internal] telemetry unavailable')
      })

      await expect(harness.service.capturePayment('txn_1', undefined, scope, 'capture-telemetry-down'))
        .resolves.toMatchObject({ status: 'captured' })

      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(committed.unifiedStatus).toBe('cancelled')
      expect(Array.from(harness.operations.values())).toEqual([
        expect.objectContaining({
          operationId: 'capture-telemetry-down',
          status: 'succeeded',
          result: expect.objectContaining({ __reconciliationRequired: true }),
        }),
      ])
      expect(harness.integrationLogService.write).toHaveBeenCalledTimes(1)
      expect(harness.integrationLogService.write).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'payment_gateways.manual_result_not_applied' }),
        scope,
      )
    })

    it('still rejects an incompatible provider result when nothing changed concurrently', async () => {
      const committed = makeRow('authorized')
      const harness = buildHarness({ committed, callerCopy: makeRow('authorized') })
      harness.adapter.capture.mockResolvedValue({ status: 'refunded', capturedAmount: 100 })

      await expect(harness.service.capturePayment('txn_1', undefined, scope, 'capture-incompatible'))
        .rejects.toMatchObject({ status: 409 })

      expect(emit).not.toHaveBeenCalled()
      expect(committed.unifiedStatus).toBe('authorized')
      expect(mockReportError).not.toHaveBeenCalled()
    })
  })
})
