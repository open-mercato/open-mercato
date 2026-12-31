import { createHash } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import {
  registerGatewayAdapter,
  clearGatewayAdapters,
  getGatewayAdapter,
  type GatewayAdapter,
  type UnifiedPaymentStatus,
} from '@open-mercato/shared/modules/payment_gateways/types'
import type { GatewayTransaction } from '../../data/entities'
import { createPaymentGatewayService } from '../gateway-service'

jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createRoutedQueueProducer: () => ({ enqueue: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

const findOneMock = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const PROVIDER_KEY = 'mock-unit'

const scope = { organizationId: 'org_1', tenantId: 'tenant_1' }

function makeTransaction(status: UnifiedPaymentStatus, capturedAmount = '0.0000'): GatewayTransaction {
  return {
    id: 'txn_1',
    paymentId: 'pay_1',
    providerKey: PROVIDER_KEY,
    providerSessionId: 'sess_1',
    unifiedStatus: status,
    amount: '100.0000',
    capturedAmount,
    refundedAmount: '0',
    gatewayMetadata: {},
    gatewayRefundId: null,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  } as unknown as GatewayTransaction
}

type AdapterResults = {
  capture?: { status: UnifiedPaymentStatus; capturedAmount: number }
  refund?: { status: UnifiedPaymentStatus; refundedAmount: number; refundId: string }
  cancel?: { status: UnifiedPaymentStatus }
}

type PaymentOperationRecord = {
  id: string
  operationId: string
  requestHash: string
  status: string
  attemptToken: string
  leaseExpiresAt: Date | null
  result: Record<string, unknown> | null
  organizationId: string
  tenantId: string
  [key: string]: unknown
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

function buildService(transaction: GatewayTransaction, results: AdapterResults) {
  const captureFn = jest.fn(async () => results.capture ?? { status: 'captured' as UnifiedPaymentStatus, capturedAmount: 10 })
  const refundFn = jest.fn(async () => results.refund ?? { status: 'refunded' as UnifiedPaymentStatus, refundedAmount: 10, refundId: 're_1' })
  const cancelFn = jest.fn(async () => results.cancel ?? { status: 'cancelled' as UnifiedPaymentStatus })

  const adapter: GatewayAdapter = {
    providerKey: PROVIDER_KEY,
    createSession: jest.fn(),
    capture: captureFn as never,
    refund: refundFn as never,
    cancel: cancelFn as never,
    getStatus: jest.fn(),
    verifyWebhook: jest.fn(),
    mapStatus: jest.fn(() => 'unknown' as UnifiedPaymentStatus),
  } as unknown as GatewayAdapter
  registerGatewayAdapter(adapter)

  const operations = new Map<string, PaymentOperationRecord>()
  const operationKey = (record: Pick<PaymentOperationRecord, 'operationId' | 'organizationId' | 'tenantId'>) => (
    `${record.operationId}|${record.organizationId}|${record.tenantId}`
  )
  const transactionRecord = transaction as unknown as Record<string, unknown>
  let operationSequence = 0
  const flush = jest.fn(async () => {})
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({
      id: `operation_${++operationSequence}`,
      ...data,
    })),
    persist: jest.fn((record: PaymentOperationRecord) => ({
      flush: async () => {
        const key = operationKey(record)
        if (operations.has(key)) {
          throw Object.assign(new Error('duplicate payment operation'), { code: '23505' })
        }
        operations.set(key, record)
      },
    })),
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, update: Record<string, unknown>) => {
      const candidates = (entity as { name?: string }).name === 'GatewayTransaction'
        ? [transactionRecord]
        : Array.from(operations.values())
      const matched = candidates.find((candidate) => matchesWhere(candidate, where))
      if (!matched) return 0
      Object.assign(matched, update)
      return 1
    }),
    flush,
    transactional: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(em)),
    fork: jest.fn((): unknown => em),
  }
  const credentialsResolve = jest.fn(async () => ({}))
  const integrationCredentialsService = { resolve: credentialsResolve } as never

  findOneMock.mockImplementation(async (_em, entity, where) => {
    if ((entity as { name?: string }).name !== 'GatewayPaymentOperation') return transaction as never
    const operationWhere = where as { operationId?: string; organizationId?: string; tenantId?: string }
    return operations.get(operationKey({
      operationId: operationWhere.operationId ?? '',
      organizationId: operationWhere.organizationId ?? '',
      tenantId: operationWhere.tenantId ?? '',
    })) as never ?? null
  })

  const service = createPaymentGatewayService({ em: em as never, integrationCredentialsService })
  return { service, captureFn, refundFn, cancelFn, flush, em, credentialsResolve }
}

function deferred() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((complete) => { resolve = complete })
  return { promise, resolve }
}

function buildConcurrentService(transaction: GatewayTransaction) {
  const fixture = buildService(transaction, {})
  const originalFind = findOneMock.getMockImplementation()!
  const originalUpdate = fixture.em.nativeUpdate.getMockImplementation()!
  const reservationAttempted = deferred()
  type Manager = typeof fixture.em
  const snapshots = new Map<unknown, GatewayTransaction>()
  let lockOwner: Manager | null = null
  let lockReleased = deferred()

  function makeManager(): Manager {
    let depth = 0
    const manager: Manager = {
      ...fixture.em,
      fork: jest.fn(() => makeManager()),
      flush: jest.fn(async () => {
        const snapshot = snapshots.get(manager)
        if (snapshot) Object.assign(transaction, snapshot)
      }),
      transactional: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
        depth += 1
        try {
          return await callback(manager)
        } finally {
          depth -= 1
          if (depth === 0 && lockOwner === manager) {
            lockOwner = null
            lockReleased.resolve()
          }
        }
      }),
      nativeUpdate: jest.fn(async (entity, where, update) => {
        if ((entity as { name?: string }).name === 'GatewayTransaction') {
          reservationAttempted.resolve()
          while (lockOwner && lockOwner !== manager) await lockReleased.promise
        }
        return originalUpdate(entity, where, update)
      }),
    }
    return manager
  }

  const requestManager = makeManager()
  fixture.em.fork.mockImplementation(() => makeManager())
  fixture.em.transactional.mockImplementation(requestManager.transactional)
  fixture.em.nativeUpdate.mockImplementation(requestManager.nativeUpdate)
  fixture.em.flush.mockImplementation(async () => {
    const snapshot = snapshots.get(fixture.em)
    if (snapshot) Object.assign(transaction, snapshot)
  })
  findOneMock.mockImplementation(async (manager, entity, where, options, encryptionScope) => {
    if ((entity as { name?: string }).name !== 'GatewayTransaction') {
      return originalFind(manager, entity, where, options, encryptionScope)
    }
    if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
      if (typeof where === 'object' && where && 'capturedAmount' in where) reservationAttempted.resolve()
      while (lockOwner && lockOwner !== manager) await lockReleased.promise
      if (lockOwner !== manager) {
        lockOwner = manager as unknown as Manager
        lockReleased = deferred()
      }
    }
    const snapshot = { ...transaction }
    snapshots.set(manager, snapshot)
    return snapshot as never
  })
  return { ...fixture, reservationAttempted }
}

describe('payment gateway cancel/capture concurrency (#8224)', () => {
  beforeAll(() => { setGlobalEventBus({ emit: async () => {} }) })
  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
  })
  afterEach(() => { clearGatewayAdapters() })

  it('rejects a stale capture after an in-flight cancellation commits', async () => {
    const transaction = makeTransaction('authorized')
    const { service, cancelFn, captureFn, reservationAttempted } = buildConcurrentService(transaction)
    const cancelEntered = deferred()
    const finishCancel = deferred()
    cancelFn.mockImplementation(async () => {
      cancelEntered.resolve()
      await finishCancel.promise
      return { status: 'cancelled' }
    })
    const cancelling = service.cancelPayment(transaction.id, undefined, scope, 'cancel-race')
    await cancelEntered.promise
    const capturing = service.capturePayment(transaction.id, 60, scope, 'capture-race')
    const captureOutcome = capturing.then(() => 'captured', () => 'rejected')
    try {
      await reservationAttempted.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(captureFn).not.toHaveBeenCalled()
    } finally {
      finishCancel.resolve()
      await Promise.allSettled([cancelling, capturing])
    }
    await expect(cancelling).resolves.toMatchObject({ status: 'cancelled' })
    expect(await captureOutcome).toBe('rejected')
    await expect(capturing).rejects.toMatchObject({ status: 409 })
    expect(transaction.unifiedStatus).toBe('cancelled')
    expect(transaction.capturedAmount).toBe('0.0000')
  })

  it('refuses cancellation while a capture reservation is reaching the provider', async () => {
    const transaction = makeTransaction('authorized')
    const { service, cancelFn, captureFn } = buildConcurrentService(transaction)
    const captureEntered = deferred()
    const finishCapture = deferred()
    captureFn.mockImplementation(async () => {
      captureEntered.resolve()
      await finishCapture.promise
      return { status: 'captured', capturedAmount: 60 }
    })
    const capturing = service.capturePayment(transaction.id, 60, scope, 'capture-first')
    await captureEntered.promise
    const cancelling = service.cancelPayment(transaction.id, undefined, scope, 'cancel-second')
    const cancelOutcome = cancelling.then(() => 'cancelled', () => 'rejected')
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(cancelFn).not.toHaveBeenCalled()
    } finally {
      finishCapture.resolve()
      await Promise.allSettled([capturing, cancelling])
    }
    expect(await cancelOutcome).toBe('rejected')
    await expect(cancelling).rejects.toMatchObject({ status: 409 })
    await expect(capturing).resolves.toMatchObject({ capturedAmount: 60 })
    expect(transaction.capturedAmount).toBe('60')
  })

  it('releases the cancel lock after provider failure so a waiting capture can proceed', async () => {
    const transaction = makeTransaction('authorized')
    const { service, cancelFn, captureFn, reservationAttempted } = buildConcurrentService(transaction)
    const cancelEntered = deferred()
    const finishCancel = deferred()
    cancelFn.mockImplementation(async () => {
      cancelEntered.resolve()
      await finishCancel.promise
      throw new Error('synthetic cancel failure')
    })
    const cancelling = service.cancelPayment(transaction.id, undefined, scope, 'cancel-fails')
    const cancelOutcome = cancelling.catch((error: unknown) => error)
    await cancelEntered.promise
    const capturing = service.capturePayment(transaction.id, 60, scope, 'capture-after-cancel')
    try {
      await reservationAttempted.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(captureFn).not.toHaveBeenCalled()
    } finally {
      finishCancel.resolve()
      await Promise.allSettled([cancelling, capturing])
    }
    expect(await cancelOutcome).toEqual(new Error('synthetic cancel failure'))
    await expect(capturing).resolves.toMatchObject({ status: 'captured' })
    expect(captureFn).toHaveBeenCalledTimes(1)
  })

  it('retries a failed cancellation and replays its result without another provider call', async () => {
    const transaction = makeTransaction('authorized')
    const { service, cancelFn } = buildConcurrentService(transaction)
    cancelFn.mockRejectedValueOnce(new Error('synthetic cancel failure'))

    await expect(service.cancelPayment(transaction.id, undefined, scope, 'cancel-retry'))
      .rejects.toThrow('synthetic cancel failure')
    const result = await service.cancelPayment(transaction.id, undefined, scope, 'cancel-retry')
    await expect(service.cancelPayment(transaction.id, undefined, scope, 'cancel-retry')).resolves.toEqual(result)

    expect(cancelFn).toHaveBeenCalledTimes(2)
    expect(cancelFn.mock.calls[0]).toEqual(cancelFn.mock.calls[1])
    expect(transaction.unifiedStatus).toBe('cancelled')
  })

  it('retains exact sub-cent capture reservations when checking cancel eligibility', async () => {
    const transaction = makeTransaction('authorized', '0.000000000000000001')
    const { service, cancelFn } = buildConcurrentService(transaction)

    await expect(service.cancelPayment(transaction.id, undefined, scope, 'cancel-exact'))
      .rejects.toMatchObject({ status: 409 })

    expect(cancelFn).not.toHaveBeenCalled()
    expect(transaction.capturedAmount).toBe('0.000000000000000001')
  })
})

function refundWithOperation(
  service: ReturnType<typeof createPaymentGatewayService>,
  transactionId: string,
  amount: number | undefined,
  reason: string | undefined,
  operationId?: string,
) {
  const refund = service.refundPayment as unknown as (
    id: string,
    value: number | undefined,
    why: string | undefined,
    requestScope: typeof scope,
    requestOperationId?: string,
  ) => Promise<{ status: UnifiedPaymentStatus; refundedAmount: number; refundId: string }>
  return refund(transactionId, amount, reason, scope, operationId)
}

describe('payment gateway service — scoped missing transactions', () => {
  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  it.each(['capture', 'refund', 'cancel'] as const)(
    'returns not found for missing and foreign-scope %s without invoking a provider',
    async (action) => {
      const transaction = makeTransaction('authorized')
      const { service, captureFn, refundFn, cancelFn, flush, em } = buildService(transaction, {})
      const lookup = findOneMock.getMockImplementation()
      findOneMock.mockImplementation(async (...args) => {
        const where = args[2] as Record<string, unknown>
        if (where.id !== transaction.id || where.organizationId !== scope.organizationId || where.tenantId !== scope.tenantId) {
          return null
        }
        return lookup ? lookup(...args) : null
      })

      const cases = [
        { transactionId: 'missing', requestScope: scope },
        { transactionId: transaction.id, requestScope: { ...scope, organizationId: 'other-org' } },
        { transactionId: transaction.id, requestScope: { ...scope, tenantId: 'other-tenant' } },
      ]
      for (const { transactionId, requestScope } of cases) {
        const operation = action === 'capture'
          ? service.capturePayment(transactionId, undefined, requestScope)
          : action === 'refund'
            ? service.refundPayment(transactionId, undefined, undefined, requestScope)
            : service.cancelPayment(transactionId, undefined, requestScope)
        await expect(operation).rejects.toMatchObject({
          status: 404,
          body: { error: 'Transaction not found' },
        })
      }

      expect(captureFn).not.toHaveBeenCalled()
      expect(refundFn).not.toHaveBeenCalled()
      expect(cancelFn).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      expect(flush).not.toHaveBeenCalled()
      expect(transaction.unifiedStatus).toBe('authorized')
      expect(transaction.capturedAmount).toBe('0.0000')
    },
  )
})

describe('payment gateway service — status-machine guard (#3271)', () => {
  beforeAll(() => {
    setGlobalEventBus({ emit: async () => {} })
  })

  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  it('rejects a capture on a cancelled (terminal) transaction without touching adapter or status', async () => {
    const transaction = makeTransaction('cancelled')
    const { service, captureFn, flush } = buildService(transaction, {
      capture: { status: 'captured', capturedAmount: 45 },
    })

    await expect(service.capturePayment(transaction.id, undefined, scope)).rejects.toMatchObject({ status: 409 })

    expect(captureFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('cancelled')
    expect(flush).not.toHaveBeenCalled()
  })

  it('rejects a refund on a pending transaction (no valid transition into refunded)', async () => {
    const transaction = makeTransaction('pending')
    const { service, refundFn, flush } = buildService(transaction, {
      refund: { status: 'refunded', refundedAmount: 20, refundId: 're_x' },
    })

    await expect(service.refundPayment(transaction.id, undefined, undefined, scope)).rejects.toMatchObject({ status: 409 })

    expect(refundFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('pending')
    expect(flush).not.toHaveBeenCalled()
  })

  it('rejects a cancel on a refunded (terminal) transaction', async () => {
    const transaction = makeTransaction('refunded')
    const { service, cancelFn, flush } = buildService(transaction, {
      cancel: { status: 'cancelled' },
    })

    await expect(service.cancelPayment(transaction.id, undefined, scope)).rejects.toMatchObject({ status: 409 })

    expect(cancelFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('refunded')
    expect(flush).not.toHaveBeenCalled()
  })

  it('rejects a refund on an already-refunded (terminal) transaction without re-calling the adapter', async () => {
    const transaction = makeTransaction('refunded')
    const { service, refundFn, flush } = buildService(transaction, {
      refund: { status: 'refunded', refundedAmount: 10, refundId: 're_dup' },
    })

    await expect(service.refundPayment(transaction.id, undefined, undefined, scope)).rejects.toMatchObject({ status: 409 })

    expect(refundFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('refunded')
    expect(flush).not.toHaveBeenCalled()
  })

  it('rejects an adapter result that is not a valid transition (permissive adapter returns refunded on capture)', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn, flush } = buildService(transaction, {
      capture: { status: 'refunded' as UnifiedPaymentStatus, capturedAmount: 30 },
    })

    await expect(service.capturePayment(transaction.id, undefined, scope)).rejects.toMatchObject({ status: 409 })

    expect(captureFn).toHaveBeenCalledTimes(1)
    expect(transaction.unifiedStatus).toBe('authorized')
    expect(flush).not.toHaveBeenCalled()
  })

  it('captures a valid authorized -> captured transition and persists', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn, flush } = buildService(transaction, {
      capture: { status: 'captured', capturedAmount: 80 },
    })

    const result = await service.capturePayment(transaction.id, undefined, scope)

    expect(captureFn).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('captured')
    expect(transaction.unifiedStatus).toBe('captured')
    expect(flush).toHaveBeenCalledTimes(2)
  })

  it('rejects a capture above the authorized transaction amount before calling the adapter', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn, flush } = buildService(transaction, {
      capture: { status: 'captured', capturedAmount: 125 },
    })

    await expect(service.capturePayment(transaction.id, 125, scope)).rejects.toMatchObject({ status: 409 })

    expect(captureFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('authorized')
    expect(flush).not.toHaveBeenCalled()
  })

  it('treats a same-status capture as idempotent (double capture stays captured)', async () => {
    const transaction = makeTransaction('captured')
    const { service, captureFn } = buildService(transaction, {
      capture: { status: 'captured', capturedAmount: 80 },
    })

    const result = await service.capturePayment(transaction.id, undefined, scope)

    expect(captureFn).toHaveBeenCalledTimes(1)
    expect(result.status).toBe('captured')
    expect(transaction.unifiedStatus).toBe('captured')
  })

  it('allows only one provider refund while an identical legacy request is in flight', async () => {
    const transaction = makeTransaction('captured')
    const { service, refundFn } = buildService(transaction, {
      refund: { status: 'refunded', refundedAmount: 10, refundId: 're_once' },
    })
    let releaseProvider!: () => void
    const providerBarrier = new Promise<void>((resolve) => { releaseProvider = resolve })
    let providerStarted!: () => void
    const providerStart = new Promise<void>((resolve) => { providerStarted = resolve })
    refundFn.mockImplementation(async () => {
      providerStarted()
      await providerBarrier
      return { status: 'refunded', refundedAmount: 10, refundId: 're_once' }
    })

    const first = refundWithOperation(service, transaction.id, 10, 'duplicate request')
    await providerStart
    const second = refundWithOperation(service, transaction.id, 10, 'duplicate request')
    await Promise.resolve()
    releaseProvider()
    const outcomes = await Promise.allSettled([first, second])

    expect(refundFn).toHaveBeenCalledTimes(1)
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled') as PromiseFulfilledResult<unknown>[]
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected') as PromiseRejectedResult[]
    expect(fulfilled.length).toBeGreaterThanOrEqual(1)
    expect(rejected.every((outcome) => outcome.reason?.status === 409)).toBe(true)
    if (fulfilled.length === 2) expect(fulfilled[1]?.value).toEqual(fulfilled[0]?.value)
  })

  it('reuses a completed refund result for the same operation id', async () => {
    const transaction = makeTransaction('captured')
    const { service, refundFn } = buildService(transaction, {
      refund: { status: 'refunded', refundedAmount: 10, refundId: 're_replay' },
    })

    const first = await refundWithOperation(service, transaction.id, 10, 'return', 'operation-replay')
    const second = await refundWithOperation(service, transaction.id, 10, 'return', 'operation-replay')

    expect(second).toEqual(first)
    expect(refundFn).toHaveBeenCalledTimes(1)
  })

  it('rejects reuse of an operation id with a different refund payload', async () => {
    const transaction = makeTransaction('captured')
    const { service, refundFn } = buildService(transaction, {
      refund: { status: 'partially_refunded', refundedAmount: 10, refundId: 're_partial' },
    })

    await refundWithOperation(service, transaction.id, 10, 'return', 'operation-conflict')
    await expect(refundWithOperation(service, transaction.id, 20, 'return', 'operation-conflict'))
      .rejects.toMatchObject({ status: 409 })

    expect(refundFn).toHaveBeenCalledTimes(1)
  })

  it('retries a failed operation with the same provider idempotency key', async () => {
    const transaction = makeTransaction('captured')
    const { service, refundFn } = buildService(transaction, {
      refund: { status: 'refunded', refundedAmount: 10, refundId: 're_retry' },
    })
    refundFn
      .mockRejectedValueOnce(new Error('provider timeout'))
      .mockResolvedValueOnce({ status: 'refunded', refundedAmount: 10, refundId: 're_retry' })

    await expect(refundWithOperation(service, transaction.id, 10, 'return', 'operation-retry'))
      .rejects.toThrow('provider timeout')
    await refundWithOperation(service, transaction.id, 10, 'return', 'operation-retry')

    const firstKey = (refundFn.mock.calls[0]?.[0] as { idempotencyKey?: string }).idempotencyKey
    const secondKey = (refundFn.mock.calls[1]?.[0] as { idempotencyKey?: string }).idempotencyKey
    expect(firstKey).toEqual(expect.any(String))
    expect(secondKey).toBe(firstKey)
  })

  it('reconciles a retried provider result when a webhook already advanced local status', async () => {
    const transaction = makeTransaction('captured')
    const { service, refundFn } = buildService(transaction, {
      refund: { status: 'partially_refunded', refundedAmount: 10, refundId: 're_reconciled' },
    })
    refundFn
      .mockRejectedValueOnce(new Error('provider timeout'))
      .mockResolvedValueOnce({
        status: 'partially_refunded',
        refundedAmount: 10,
        refundId: 're_reconciled',
      })

    await expect(refundWithOperation(service, transaction.id, 10, 'return', 'operation-reconcile'))
      .rejects.toThrow('provider timeout')
    transaction.unifiedStatus = 'refunded'

    await expect(refundWithOperation(service, transaction.id, 10, 'return', 'operation-reconcile'))
      .resolves.toMatchObject({ status: 'partially_refunded', refundId: 're_reconciled' })
    expect(transaction.unifiedStatus).toBe('refunded')
    expect(refundFn).toHaveBeenCalledTimes(2)
  })

  it('rejects a capture once the transaction is already fully captured', async () => {
    const transaction = makeTransaction('captured', '100.0000')
    const { service, captureFn, flush } = buildService(transaction, {
      capture: { status: 'captured', capturedAmount: 10 },
    })

    await expect(service.capturePayment(transaction.id, 10, scope)).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_capture_ceiling_exceeded' },
    })

    expect(captureFn).not.toHaveBeenCalled()
    expect(transaction.capturedAmount).toBe('100.0000')
    expect(flush).not.toHaveBeenCalled()
  })

  it('allows equal partial refunds when callers provide distinct operation ids', async () => {
    const transaction = makeTransaction('captured')
    const { service, refundFn } = buildService(transaction, {
      refund: { status: 'partially_refunded', refundedAmount: 10, refundId: 're_partial' },
    })

    await refundWithOperation(service, transaction.id, 10, 'return', 'operation-a')
    await refundWithOperation(service, transaction.id, 10, 'return', 'operation-b')

    expect(refundFn).toHaveBeenCalledTimes(2)
    const firstKey = (refundFn.mock.calls[0]?.[0] as { idempotencyKey?: string }).idempotencyKey
    const secondKey = (refundFn.mock.calls[1]?.[0] as { idempotencyKey?: string }).idempotencyKey
    expect(firstKey).toEqual(expect.any(String))
    expect(secondKey).toEqual(expect.any(String))
    expect(secondKey).not.toBe(firstKey)
  })
})

describe('payment gateway service — cumulative refund ceiling (#13996)', () => {
  beforeAll(() => {
    setGlobalEventBus({ emit: async () => {} })
  })

  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  it('rejects a second partial refund that would push the running total past the captured amount', async () => {
    const transaction = makeTransaction('captured', '100.0000')
    const { service, refundFn } = buildService(transaction, {})
    refundFn.mockResolvedValue({ status: 'partially_refunded', refundedAmount: 60, refundId: 're_a' })

    await service.refundPayment(transaction.id, 60, 'return', scope, 'refund-a')
    await expect(service.refundPayment(transaction.id, 61, 'return', scope, 'refund-b')).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_refund_ceiling_exceeded' },
    })

    expect(refundFn).toHaveBeenCalledTimes(1)
    expect(transaction.refundedAmount).toBe('60')
  })

  it('releases the reservation when the provider call fails so the amount stays refundable', async () => {
    const transaction = makeTransaction('captured', '100.0000')
    const { service, refundFn } = buildService(transaction, {})
    refundFn
      .mockRejectedValueOnce(new Error('provider timeout'))
      .mockResolvedValueOnce({ status: 'refunded', refundedAmount: 100, refundId: 're_retry' })

    await expect(service.refundPayment(transaction.id, 60, 'return', scope, 'refund-fails')).rejects.toThrow('provider timeout')
    expect(transaction.refundedAmount).toBe('0')

    await service.refundPayment(transaction.id, 100, 'return', scope, 'refund-retry')
    expect(transaction.refundedAmount).toBe('100')
  })
})

describe('payment gateway service — cumulative capture ceiling (#4487)', () => {
  beforeAll(() => {
    setGlobalEventBus({ emit: async () => {} })
  })

  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  it('allows sequential partial captures while their sum fits the authorized amount', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn
      .mockResolvedValueOnce({ status: 'captured', capturedAmount: 60 })
      .mockResolvedValueOnce({ status: 'captured', capturedAmount: 30 })

    await service.capturePayment(transaction.id, 60, scope, 'capture-a')
    await service.capturePayment(transaction.id, 30, scope, 'capture-b')

    expect(captureFn).toHaveBeenCalledTimes(2)
    expect(transaction.capturedAmount).toBe('90')
  })

  it('rejects a second partial capture that would push the running total past the authorization', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn.mockResolvedValue({ status: 'captured', capturedAmount: 60 })

    await service.capturePayment(transaction.id, 60, scope, 'capture-a')
    await expect(service.capturePayment(transaction.id, 60, scope, 'capture-b')).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_capture_ceiling_exceeded' },
    })

    expect(captureFn).toHaveBeenCalledTimes(1)
    expect(transaction.capturedAmount).toBe('60')
  })

  it('replays a completed capture for a repeated operation id instead of capturing again', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn.mockResolvedValue({ status: 'captured', capturedAmount: 60 })

    const first = await service.capturePayment(transaction.id, 60, scope, 'capture-replay')
    const second = await service.capturePayment(transaction.id, 60, scope, 'capture-replay')

    expect(second).toEqual(first)
    expect(captureFn).toHaveBeenCalledTimes(1)
    expect(transaction.capturedAmount).toBe('60')
  })

  it('asks the provider only for the remaining amount when a later capture omits it', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn
      .mockResolvedValueOnce({ status: 'captured', capturedAmount: 60 })
      .mockResolvedValueOnce({ status: 'captured', capturedAmount: 40 })

    await service.capturePayment(transaction.id, 60, scope, 'capture-a')
    await service.capturePayment(transaction.id, undefined, scope, 'capture-rest')

    expect((captureFn.mock.calls[0]?.[0] as { amount?: number }).amount).toBe(60)
    expect((captureFn.mock.calls[1]?.[0] as { amount?: number }).amount).toBe(40)
    expect(transaction.capturedAmount).toBe('100')
  })

  it('releases the reservation when the provider call fails so the amount stays capturable', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn
      .mockRejectedValueOnce(new Error('provider timeout'))
      .mockResolvedValueOnce({ status: 'captured', capturedAmount: 100 })

    await expect(service.capturePayment(transaction.id, 60, scope, 'capture-fails')).rejects.toThrow('provider timeout')
    expect(transaction.capturedAmount).toBe('0')

    await service.capturePayment(transaction.id, 100, scope, 'capture-retry')
    expect(transaction.capturedAmount).toBe('100')
  })

  it('settles the ledger to what the provider actually captured', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn.mockResolvedValueOnce({ status: 'captured', capturedAmount: 50 })

    await service.capturePayment(transaction.id, 60, scope, 'capture-short')

    expect(transaction.capturedAmount).toBe('50')

    captureFn.mockResolvedValueOnce({ status: 'captured', capturedAmount: 50 })
    await service.capturePayment(transaction.id, 50, scope, 'capture-rest')
    expect(transaction.capturedAmount).toBe('100')
  })

  it('keeps a settled capture settled when the post-completion event emission fails', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn.mockResolvedValue({ status: 'captured', capturedAmount: 60 })
    setGlobalEventBus({ emit: async () => { throw new Error('event bus down') } })

    try {
      await expect(service.capturePayment(transaction.id, 60, scope, 'capture-event-fails'))
        .rejects.toThrow('event bus down')
    } finally {
      setGlobalEventBus({ emit: async () => {} })
    }

    expect(transaction.capturedAmount).toBe('60')

    const replay = await service.capturePayment(transaction.id, 60, scope, 'capture-event-fails')
    expect(replay).toMatchObject({ status: 'captured', capturedAmount: 60 })
    expect(captureFn).toHaveBeenCalledTimes(1)

    await expect(service.capturePayment(transaction.id, 60, scope, 'capture-after-event-failure'))
      .rejects.toMatchObject({ status: 409, body: { code: 'payment_capture_ceiling_exceeded' } })
    expect(transaction.capturedAmount).toBe('60')
  })

  it('keeps the reservation when the provider captured but the completion transaction failed', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn, flush } = buildService(transaction, {})
    captureFn.mockResolvedValue({ status: 'captured', capturedAmount: 60 })
    flush.mockRejectedValueOnce(new Error('database unavailable'))

    await expect(service.capturePayment(transaction.id, 60, scope, 'capture-completion-fails'))
      .rejects.toThrow('database unavailable')

    expect(transaction.capturedAmount).toBe('60')

    await expect(service.capturePayment(transaction.id, 60, scope, 'capture-after-completion-failure'))
      .rejects.toMatchObject({ status: 409, body: { code: 'payment_capture_ceiling_exceeded' } })
    expect(transaction.capturedAmount).toBe('60')
    expect(captureFn).toHaveBeenCalledTimes(1)
  })

  it('records a webhook-confirmed full capture so a later manual capture cannot charge again', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})

    await service.syncTransactionStatus(
      transaction.id,
      { unifiedStatus: 'captured', providerStatus: 'succeeded' },
      scope,
    )

    expect(transaction.capturedAmount).toBe('100')
    await expect(service.capturePayment(transaction.id, 100, scope, 'capture-after-webhook'))
      .rejects.toMatchObject({ status: 409, body: { code: 'payment_capture_ceiling_exceeded' } })
    expect(captureFn).not.toHaveBeenCalled()
  })

  it('leaves the remainder capturable when a webhook only reports a partial capture', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn.mockResolvedValue({ status: 'captured', capturedAmount: 40 })

    await service.syncTransactionStatus(
      transaction.id,
      { unifiedStatus: 'partially_captured', providerStatus: 'partially_succeeded' },
      scope,
    )

    expect(transaction.capturedAmount).toBe('0.0000')
    await service.capturePayment(transaction.id, 40, scope, 'capture-remainder')
    expect(transaction.capturedAmount).toBe('40')
  })

  it('keeps fractional captures exact instead of accumulating floating-point drift', async () => {
    const transaction = makeTransaction('authorized')
    const { service, captureFn } = buildService(transaction, {})
    captureFn.mockResolvedValue({ status: 'captured', capturedAmount: 0.1 })

    for (const operationId of ['a', 'b', 'c']) {
      await service.capturePayment(transaction.id, 0.1, scope, `capture-${operationId}`)
    }

    expect(transaction.capturedAmount).toBe('0.3')
  })

  it('keeps the exact reserved amount when a float-only provider reports the same captured float', async () => {
    const transaction = makeTransaction('authorized')
    transaction.amount = '1234.567890123456789012'
    const { service, captureFn } = buildService(transaction, {})
    captureFn
      .mockResolvedValueOnce({ status: 'captured', capturedAmount: 1000 })
      .mockResolvedValueOnce({ status: 'captured', capturedAmount: Number('234.567890123456789011') })

    const first = await service.capturePayment(transaction.id, '1000.000000000000000001', scope, 'capture-exact-a')

    expect(first).toMatchObject({ capturedAmount: 1000, capturedAmountExact: '1000.000000000000000001' })
    expect(transaction.capturedAmount).toBe('1000.000000000000000001')
    await expect(service.capturePayment(transaction.id, '234.567890123456789012', scope, 'capture-exact-over'))
      .rejects.toMatchObject({ status: 409, body: { code: 'payment_capture_ceiling_exceeded' } })

    const rest = await service.capturePayment(transaction.id, undefined, scope, 'capture-exact-rest')

    expect((captureFn.mock.calls[1]?.[0] as { amountExact?: string }).amountExact).toBe('234.567890123456789011')
    expect(rest).toMatchObject({ capturedAmountExact: '234.567890123456789011' })
    expect(transaction.capturedAmount).toBe('1234.567890123456789012')
  })

  it('falls back to the provider float when it reports a different captured amount', async () => {
    const transaction = makeTransaction('authorized')
    transaction.amount = '1234.567890123456789012'
    const { service, captureFn } = buildService(transaction, {})
    captureFn.mockResolvedValueOnce({ status: 'captured', capturedAmount: 999.5 })

    const result = await service.capturePayment(transaction.id, '1000.000000000000000001', scope, 'capture-short-exact')

    expect(result).toMatchObject({ capturedAmountExact: '999.5' })
    expect(transaction.capturedAmount).toBe('999.5')
  })

  it('returns the exact requested refund amount when a float-only provider echoes its float', async () => {
    const transaction = makeTransaction('captured', '1234.567890123456789012')
    transaction.amount = '1234.567890123456789012'
    const { service, refundFn } = buildService(transaction, {
      refund: { status: 'partially_refunded', refundedAmount: 100, refundId: 're_exact' },
    })

    const result = await service.refundPayment(transaction.id, '100.000000000000000001', 'return', scope, 'refund-exact')

    expect((refundFn.mock.calls[0]?.[0] as { amountExact?: string }).amountExact).toBe('100.000000000000000001')
    expect(result).toMatchObject({ refundedAmount: 100, refundedAmountExact: '100.000000000000000001' })
  })
})

describe('payment gateway service — refund webhook that overtakes the capture', () => {
  const emitted: Array<{ eventId: string; previousStatus: unknown; scope: unknown }> = []
  const deliveryScope = { ...scope, persistent: true, enqueue: { jobId: expect.any(String) } }

  beforeAll(() => {
    setGlobalEventBus({
      emit: async (eventId: string, payload: unknown, options: unknown) => {
        emitted.push({ eventId, previousStatus: (payload as { previousStatus?: unknown }).previousStatus, scope: options })
      },
    } as never)
  })

  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
    emitted.length = 0
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  it.each<[UnifiedPaymentStatus, UnifiedPaymentStatus]>([
    ['pending', 'refunded'],
    ['pending', 'partially_refunded'],
    ['authorized', 'refunded'],
    ['authorized', 'partially_refunded'],
  ])('passes a %s transaction through captured on its way to %s', async (initialStatus, refundStatus) => {
    const transaction = makeTransaction(initialStatus)
    const { service } = buildService(transaction, {})

    await service.syncTransactionStatus(transaction.id, {
      unifiedStatus: refundStatus,
      providerStatus: 'charge.refunded',
      webhookEvent: { eventType: 'charge.refunded', idempotencyKey: 'evt_1', processed: true },
    }, scope)

    expect(transaction.unifiedStatus).toBe(refundStatus)
    expect(transaction.capturedAmount).toBe('100')
    const expectedEvents = [{ eventId: 'payment_gateways.payment.captured', previousStatus: initialStatus, scope: deliveryScope }]
    expectedEvents.push({ eventId: `payment_gateways.payment.${refundStatus}`, previousStatus: 'captured', scope: deliveryScope })
    expect(emitted).toEqual(expectedEvents)
  })

  it('commits the transition under a row lock before acknowledging delivery in a second transaction', async () => {
    const transaction = makeTransaction('captured', '100.0000')
    const { service, em } = buildService(transaction, {})

    await service.syncTransactionStatus(transaction.id, { unifiedStatus: 'refunded' }, scope)

    expect(em.transactional).toHaveBeenCalledTimes(2)
    expect(findOneMock).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({ id: transaction.id, organizationId: scope.organizationId, tenantId: scope.tenantId }),
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      scope,
    )
    expect(transaction.unifiedStatus).toBe('refunded')
  })

  it('refuses the late capture once the refund is recorded', async () => {
    const transaction = makeTransaction('pending')
    const { service } = buildService(transaction, {})

    await service.syncTransactionStatus(transaction.id, { unifiedStatus: 'partially_refunded' }, scope)
    await service.syncTransactionStatus(transaction.id, { unifiedStatus: 'captured' }, scope)

    expect(transaction.unifiedStatus).toBe('partially_refunded')
    expect(emitted.map((entry) => entry.eventId)).toEqual([
      'payment_gateways.payment.captured',
      'payment_gateways.payment.partially_refunded',
    ])
  })

  it('keeps the direct transition for an already captured payment', async () => {
    const transaction = makeTransaction('partially_captured', '40.0000')
    const { service } = buildService(transaction, {})

    await service.syncTransactionStatus(transaction.id, { unifiedStatus: 'refunded' }, scope)

    expect(transaction.unifiedStatus).toBe('refunded')
    expect(transaction.capturedAmount).toBe('40.0000')
    expect(emitted).toEqual([{ eventId: 'payment_gateways.payment.refunded', previousStatus: 'partially_captured', scope: deliveryScope }])
  })

  it.each<UnifiedPaymentStatus>(['cancelled', 'failed', 'expired', 'refunded'])(
    'leaves a %s transaction alone',
    async (terminalStatus) => {
      const transaction = makeTransaction(terminalStatus)
      const { service } = buildService(transaction, {})

      await service.syncTransactionStatus(transaction.id, { unifiedStatus: 'partially_refunded' }, scope)

      expect(transaction.unifiedStatus).toBe(terminalStatus)
      expect(emitted).toEqual([])
    },
  )
})

describe('payment gateway service — partial refund reported by the provider (#14976)', () => {
  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  const refundedTotal = (amount: string, currencyCode = 'USD') => ({ amount, currencyCode, currencyDecimalPlaces: 2 })

  function makeCapturedTransaction() {
    return Object.assign(makeTransaction('captured', '100.0000'), { currencyCode: 'USD' })
  }

  const partialRefund = (amount: string, currencyCode?: string) => ({
    unifiedStatus: 'partially_refunded' as UnifiedPaymentStatus,
    providerStatus: 'charge.refunded',
    refundedTotal: refundedTotal(amount, currencyCode),
  })

  it('records the refunded amount once, however often it is reported', async () => {
    const transaction = makeCapturedTransaction()
    const { service } = buildService(transaction, {})

    await service.syncTransactionStatus(transaction.id, partialRefund('30'), scope)
    expect(transaction.refundedAmount).toBe('30')

    await service.syncTransactionStatus(transaction.id, partialRefund('30'), scope)
    expect(transaction.refundedAmount).toBe('30')
  })

  it('does not add a refund made in the app a second time', async () => {
    const transaction = makeCapturedTransaction()
    const { service } = buildService(transaction, {
      refund: { status: 'partially_refunded', refundedAmount: 30, refundId: 're_app' },
    })

    await service.refundPayment(transaction.id, 30, undefined, scope)
    await service.syncTransactionStatus(transaction.id, partialRefund('30'), scope)

    expect(transaction.refundedAmount).toBe('30')
  })

  it('raises the amount on a further partial refund and never lowers it', async () => {
    const transaction = makeCapturedTransaction()
    const { service } = buildService(transaction, {})

    await service.syncTransactionStatus(transaction.id, partialRefund('30'), scope)
    await service.syncTransactionStatus(transaction.id, partialRefund('50'), scope)
    await service.syncTransactionStatus(transaction.id, partialRefund('30'), scope)

    expect(transaction.refundedAmount).toBe('50')
  })

  it('refuses an app refund larger than what the provider left refundable', async () => {
    const transaction = makeCapturedTransaction()
    const { service, refundFn } = buildService(transaction, {})

    await service.syncTransactionStatus(transaction.id, partialRefund('30'), scope)

    await expect(service.refundPayment(transaction.id, 100, undefined, scope)).rejects.toMatchObject({ status: 409 })
    expect(refundFn).not.toHaveBeenCalled()
  })

  it('leaves the refunded amount alone without a reported total or in another currency', async () => {
    const transaction = makeCapturedTransaction()
    const { service } = buildService(transaction, {})

    await service.syncTransactionStatus(transaction.id, { unifiedStatus: 'partially_refunded' }, scope)
    await service.syncTransactionStatus(transaction.id, partialRefund('30', 'EUR'), scope)

    expect(transaction.refundedAmount).toBe('0')
  })

  it('records the refunded amount reported by a status poll', async () => {
    const transaction = makeCapturedTransaction()
    const { service } = buildService(transaction, {})
    jest.mocked(getGatewayAdapter(PROVIDER_KEY)!.getStatus).mockResolvedValue({
      status: 'partially_refunded',
      amount: 100,
      amountReceived: 100,
      currencyCode: 'USD',
      refundedTotal: refundedTotal('30'),
    })

    await service.getPaymentStatus(transaction.id, scope)
    expect(transaction.refundedAmount).toBe('30')

    jest.mocked(getGatewayAdapter(PROVIDER_KEY)!.getStatus).mockResolvedValue({
      status: 'partially_refunded',
      amount: 100,
      amountReceived: 100,
      currencyCode: 'USD',
      refundedTotal: refundedTotal('45'),
    })
    await service.getPaymentStatus(transaction.id, scope)
    expect(transaction.refundedAmount).toBe('45')
  })
})

describe('payment gateway service — cancel with captured funds', () => {
  beforeAll(() => {
    setGlobalEventBus({ emit: async () => {} })
  })

  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  it('refuses to cancel a partially captured transaction and keeps the captured funds refundable', async () => {
    const transaction = makeTransaction('partially_captured', '40.0000')
    const { service, cancelFn, refundFn } = buildService(transaction, {
      refund: { status: 'refunded', refundedAmount: 40, refundId: 're_captured' },
    })

    await expect(service.cancelPayment(transaction.id, 'buyer cancelled', scope)).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_cancel_captured_funds' },
    })

    expect(cancelFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('partially_captured')
    expect(transaction.capturedAmount).toBe('40.0000')

    await expect(refundWithOperation(service, transaction.id, 40, 'buyer cancelled', 'refund-captured'))
      .resolves.toMatchObject({ status: 'refunded' })
    expect(refundFn).toHaveBeenCalledTimes(1)
    expect(transaction.unifiedStatus).toBe('refunded')
  })

  it('refuses to cancel a partially captured transaction whose ledger has not recorded the capture', async () => {
    const transaction = makeTransaction('partially_captured', '0.0000')
    const { service, cancelFn } = buildService(transaction, {})

    await expect(service.cancelPayment(transaction.id, undefined, scope)).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_cancel_captured_funds' },
    })

    expect(cancelFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('partially_captured')
  })

  it.each([false, true])('refuses a status-only partial capture first observed under the cancel lock (retry: %s)', async (retry) => {
    const transaction = makeTransaction('authorized', '0')
    const { service, cancelFn } = buildService(transaction, {})
    const operationId = 'cancel-late-partial'
    if (retry) {
      cancelFn.mockRejectedValueOnce(new Error('provider unavailable'))
      await expect(service.cancelPayment(transaction.id, undefined, scope, operationId)).rejects.toThrow('provider unavailable')
      cancelFn.mockClear()
    }
    const originalFind = findOneMock.getMockImplementation()!
    let lockedReads = 0
    findOneMock.mockImplementation(async (...args) => {
      if ((args[1] as { name?: string }).name === 'GatewayTransaction' && args[3]?.lockMode === LockMode.PESSIMISTIC_WRITE) {
        lockedReads += 1
        transaction.unifiedStatus = 'partially_captured'
        transaction.capturedAmount = '0'
      }
      return originalFind(...args)
    })

    await expect(service.cancelPayment(transaction.id, undefined, scope, operationId)).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_cancel_captured_funds' },
    })

    expect(lockedReads).toBe(1)
    expect(cancelFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('partially_captured')
    expect(transaction.capturedAmount).toBe('0')
    await expect(service.cancelPayment(transaction.id, undefined, scope, operationId)).rejects.toMatchObject({ status: 409 })
    expect(cancelFn).not.toHaveBeenCalled()
  })

  it.each(['25.0000', '0.000000000000000001'])('refuses to cancel an authorized transaction holding %s in capture reservations', async (capturedAmount) => {
    const transaction = makeTransaction('authorized', capturedAmount)
    const { service, cancelFn } = buildService(transaction, {})

    await expect(service.cancelPayment(transaction.id, undefined, scope)).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_cancel_captured_funds' },
    })

    expect(cancelFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('authorized')
    expect(transaction.capturedAmount).toBe(capturedAmount)
  })

  it.each([
    { retry: false, capturedAmount: '25' },
    { retry: true, capturedAmount: '25' },
    { retry: false, capturedAmount: '0.000000000000000001' },
    { retry: true, capturedAmount: '0.000000000000000001' },
  ])('codes a reservation acquired during credential resolution: %j', async ({ retry, capturedAmount }) => {
    const transaction = makeTransaction('authorized', '0')
    const { service, cancelFn, credentialsResolve } = buildService(transaction, {})
    const operationId = 'cancel-late-reservation'
    if (retry) {
      cancelFn.mockRejectedValueOnce(new Error('provider unavailable'))
      await expect(service.cancelPayment(transaction.id, undefined, scope, operationId)).rejects.toThrow('provider unavailable')
      cancelFn.mockClear()
    }
    credentialsResolve.mockImplementationOnce(async () => {
      transaction.capturedAmount = capturedAmount
      return {}
    })

    await expect(service.cancelPayment(transaction.id, undefined, scope, operationId)).rejects.toMatchObject({
      status: 409,
      body: {
        code: 'payment_cancel_captured_funds',
        error: 'Cannot cancel a payment with captured funds or an outstanding capture reservation.',
      },
    })

    expect(cancelFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('authorized')
    expect(transaction.capturedAmount).toBe(capturedAmount)
  })

  it('refuses the cancel when a capture lands after the transaction was first read', async () => {
    const transaction = makeTransaction('authorized')
    const { service, cancelFn, em } = buildService(transaction, {})
    const forkedEm = { fork: em.fork }
    const committedRow = { ...transaction, unifiedStatus: 'partially_captured', capturedAmount: '30.0000' }
    const sharedLookup = findOneMock.getMockImplementation()
    em.fork.mockImplementation(() => forkedEm)
    findOneMock.mockImplementation(async (...args) => {
      if (args[0] === forkedEm) return committedRow as never
      return sharedLookup ? sharedLookup(...args) : null
    })

    await expect(service.cancelPayment(transaction.id, undefined, scope)).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_cancel_captured_funds' },
    })

    expect(cancelFn).not.toHaveBeenCalled()
    expect(transaction.unifiedStatus).toBe('authorized')
    expect(transaction.capturedAmount).toBe('0.0000')
  })

  it('refuses a retried cancel operation once funds were captured after its failed attempt', async () => {
    const transaction = makeTransaction('authorized')
    const { service, cancelFn } = buildService(transaction, {})
    cancelFn.mockRejectedValueOnce(new Error('provider unavailable'))

    await expect(service.cancelPayment(transaction.id, undefined, scope, 'cancel-retry')).rejects.toThrow('provider unavailable')
    Object.assign(transaction, { unifiedStatus: 'partially_captured', capturedAmount: '40.0000' })

    await expect(service.cancelPayment(transaction.id, undefined, scope, 'cancel-retry')).rejects.toMatchObject({
      status: 409,
      body: { code: 'payment_cancel_captured_funds' },
    })

    expect(cancelFn).toHaveBeenCalledTimes(1)
    expect(transaction.unifiedStatus).toBe('partially_captured')
  })

  it('keeps refusing a repeated cancel without an operation id', async () => {
    const transaction = makeTransaction('partially_captured', '40.0000')
    const { service, cancelFn } = buildService(transaction, {})

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(service.cancelPayment(transaction.id, undefined, scope)).rejects.toMatchObject({
        status: 409,
        body: { code: 'payment_cancel_captured_funds' },
      })
    }

    expect(cancelFn).not.toHaveBeenCalled()
  })

  it('replays a completed cancel for a repeated operation id', async () => {
    const transaction = makeTransaction('authorized')
    const { service, cancelFn } = buildService(transaction, {})

    const first = await service.cancelPayment(transaction.id, undefined, scope, 'cancel-replay')
    const second = await service.cancelPayment(transaction.id, undefined, scope, 'cancel-replay')

    expect(second).toEqual(first)
    expect(cancelFn).toHaveBeenCalledTimes(1)
  })

  it('still cancels an authorized transaction with nothing captured', async () => {
    const transaction = makeTransaction('authorized')
    const { service, cancelFn } = buildService(transaction, {})

    await expect(service.cancelPayment(transaction.id, undefined, scope)).resolves.toMatchObject({ status: 'cancelled' })

    expect(cancelFn).toHaveBeenCalledTimes(1)
    expect(transaction.unifiedStatus).toBe('cancelled')
  })
})

describe('payment gateway service — operations recorded before exact amounts', () => {
  beforeAll(() => {
    setGlobalEventBus({ emit: async () => {} })
  })

  beforeEach(() => {
    clearGatewayAdapters()
    findOneMock.mockReset()
  })

  afterEach(() => {
    clearGatewayAdapters()
  })

  function legacyDigest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex')
  }

  async function seedLegacyOperation(
    em: ReturnType<typeof buildService>['em'],
    transaction: GatewayTransaction,
    action: 'capture' | 'refund',
    payload: Record<string, unknown>,
    result: Record<string, unknown>,
    explicitOperationId?: string,
  ) {
    const requestHash = legacyDigest({
      transactionId: transaction.id,
      providerKey: PROVIDER_KEY,
      action,
      payload,
    })
    const operationId = explicitOperationId ?? `auto_${requestHash}`
    const providerIdempotencyKey = `om-pg-${legacyDigest({
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      transactionId: transaction.id,
      action,
      operationId,
    })}`
    const record = {
      id: `legacy_${action}_${operationId}`,
      operationId,
      transactionId: transaction.id,
      operationType: action,
      providerKey: PROVIDER_KEY,
      requestHash,
      providerIdempotencyKey,
      status: 'succeeded',
      attemptToken: 'legacy-attempt',
      attemptCount: 1,
      result,
      leaseExpiresAt: null,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    }
    await (em.persist as unknown as (entity: typeof record) => { flush: () => Promise<void> })(record).flush()
    return record
  }

  it.each([
    ['an automatic', undefined],
    ['an explicit', 'legacy-capture'],
  ])('replays a pre-upgrade partial capture under %s operation id without capturing again', async (_label, operationId) => {
    const transaction = makeTransaction('partially_captured', '60.0000')
    const { service, captureFn, em } = buildService(transaction, {})
    const legacyResult = { status: 'partially_captured', capturedAmount: 60 }
    await seedLegacyOperation(em, transaction, 'capture', { amount: 60 }, legacyResult, operationId)

    const replayed = await service.capturePayment(transaction.id, '60', scope, operationId)

    expect(replayed).toEqual(legacyResult)
    expect(captureFn).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(transaction.capturedAmount).toBe('60.0000')
  })

  it.each([
    ['an automatic', undefined],
    ['an explicit', 'legacy-refund'],
  ])('replays a pre-upgrade partial refund under %s operation id without refunding again', async (_label, operationId) => {
    const transaction = makeTransaction('partially_refunded', '100.0000')
    const { service, refundFn, em } = buildService(transaction, {})
    const legacyResult = { status: 'partially_refunded', refundedAmount: 10.5, refundId: 're_legacy' }
    await seedLegacyOperation(em, transaction, 'refund', { amount: 10.5, reason: 'damaged' }, legacyResult, operationId)

    const replayed = await refundWithOperation(
      service,
      transaction.id,
      '10.50' as unknown as number,
      'damaged',
      operationId,
    )

    expect(replayed).toEqual(legacyResult)
    expect(refundFn).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
  })

  it('keeps an amount with more digits than a number holds a distinct operation', async () => {
    const transaction = makeTransaction('partially_captured', '60.0000')
    const { service, captureFn, em } = buildService(transaction, {})
    captureFn.mockResolvedValue({ status: 'captured', capturedAmount: 10 })
    await seedLegacyOperation(em, transaction, 'capture', { amount: 10 }, { status: 'partially_captured', capturedAmount: 10 })

    await service.capturePayment(transaction.id, '10.00000000000000000001', scope)

    expect(captureFn).toHaveBeenCalledTimes(1)
    expect(em.create).toHaveBeenCalledTimes(1)
  })
})
