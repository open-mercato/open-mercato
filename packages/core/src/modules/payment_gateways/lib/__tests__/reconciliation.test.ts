import { createContainer } from 'awilix'
import { reconciliationResolutionSchema } from '../../data/validators'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveReconciliation, RECONCILIATION_KEY } from '../reconciliation'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: jest.fn().mockResolvedValue(undefined),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

describe('resolveReconciliation provider-wide refund receipt uniqueness', () => {
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
  const createdAt = new Date('2026-11-20T09:00:00.000Z')
  const updatedAt = new Date('2026-11-20T09:05:00.000Z')
  const evidence = {
    refundReference: 're_shared_provider_receipt_001',
    refund: { amount: '100', currencyCode: 'USD' },
    confirmedAt: '2026-11-20T09:10:00.000Z',
    confirmed: true as const,
  }

  it('accepts exact decimal strings and strips client-supplied currency precision', () => {
    const refund = { amount: '100.000000000000000001', currencyCode: 'usd', currencyDecimalPlaces: 0 }
    expect(reconciliationResolutionSchema.parse({ ...evidence, refund }).refund).toEqual({
      amount: refund.amount, currencyCode: 'USD',
    })
    for (const amount of [100, '0', '-1', 'not-an-amount']) {
      expect(reconciliationResolutionSchema.safeParse({ ...evidence, refund: { ...refund, amount } }).success).toBe(false)
    }
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('locks and checks duplicate refundReference across all transactions for the same provider and org scope', async () => {
    const operation = {
      id: 'op-2',
      transactionId: 'tx-2',
      providerKey: 'stripe',
      operationType: 'capture',
      status: 'succeeded',
      createdAt,
      updatedAt,
      result: {
        status: 'captured',
        capturedAmount: 100,
        capturedAmountExact: '100.00',
        __settledTransactionStatus: 'cancelled',
      },
    }
    const transaction = {
      id: 'tx-2',
      currencyCode: 'USD',
    }

    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce(operation as never)
      .mockResolvedValueOnce(operation as never)
      .mockResolvedValueOnce(transaction as never)

    const whereCalls: Array<Record<string, unknown>> = []
    const andWhereCalls: Array<[string, unknown[]]> = []
    const qb = {
      where(clause: Record<string, unknown>) {
        whereCalls.push(clause)
        return this
      },
      andWhere(sql: string, params: unknown[]) {
        andWhereCalls.push([sql, params])
        return this
      },
      getCount: jest.fn().mockResolvedValue(1),
    }

    const execute = jest.fn().mockResolvedValue(undefined)
    const flush = jest.fn().mockResolvedValue(undefined)
    const txEm = {
      execute,
      createQueryBuilder: jest.fn().mockReturnValue(qb),
      flush,
    }
    const em = {
      transactional: jest.fn(async (cb: (e: typeof txEm) => Promise<unknown>) => cb(txEm)),
    }

    await expect(
      resolveReconciliation(em as never, {
        id: operation.id,
        evidence,
        actorUserId: 'user-1',
        scope,
        container: createContainer(),
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: expect.objectContaining({ code: 'payment_reconciliation_receiptUsed' }),
    })

    // Advisory lock key MUST be scoped to (tenantId, organizationId, providerKey, refundReference)
    // and MUST NOT include transactionId so concurrent resolutions on different transactions serialize.
    expect(execute).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtextextended(?, 0))',
      [JSON.stringify(['payment-reconciliation', scope.tenantId, scope.organizationId, 'stripe', evidence.refundReference])],
    )

    // Duplicate query MUST scope to (tenantId, organizationId, providerKey, id != current)
    // WITHOUT restricting by transactionId.
    expect(whereCalls).toEqual([
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        providerKey: 'stripe',
        id: { $ne: operation.id },
      },
    ])
    expect(whereCalls[0]).not.toHaveProperty('transactionId')
    expect(andWhereCalls[0]?.[0]).toContain(RECONCILIATION_KEY)
    expect(andWhereCalls[0]?.[1]).toEqual([evidence.refundReference])
    expect(flush).not.toHaveBeenCalled()
  })

  it('throws CrudHttpError 409 with payment_reconciliation_receiptUsed when receipt was already used on another transaction', async () => {
    const operation = {
      id: 'op-b',
      transactionId: 'tx-b',
      providerKey: 'adyen',
      operationType: 'capture',
      status: 'succeeded',
      createdAt,
      updatedAt,
      result: {
        status: 'captured',
        capturedAmount: 100,
        capturedAmountExact: '100.00',
        __settledTransactionStatus: 'failed',
      },
    }
    jest.mocked(findOneWithDecryption)
      .mockResolvedValueOnce(operation as never)
      .mockResolvedValueOnce(operation as never)
      .mockResolvedValueOnce({ id: 'tx-b', currencyCode: 'USD' } as never)

    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getCount: jest.fn().mockResolvedValue(1),
    }
    const txEm = {
      execute: jest.fn().mockResolvedValue(undefined),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
      flush: jest.fn().mockResolvedValue(undefined),
    }
    const em = {
      transactional: jest.fn(async (cb: (e: typeof txEm) => Promise<unknown>) => cb(txEm)),
    }

    let caught: unknown
    try {
      await resolveReconciliation(em as never, {
        id: operation.id,
        evidence,
        actorUserId: 'finance-2',
        scope,
        container: createContainer(),
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(CrudHttpError)
    expect((caught as CrudHttpError).status).toBe(409)
    expect((caught as CrudHttpError).body).toMatchObject({ code: 'payment_reconciliation_receiptUsed' })
  })
})
