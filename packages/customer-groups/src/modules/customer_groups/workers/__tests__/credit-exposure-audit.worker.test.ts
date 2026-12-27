const mockFindWithDecryption = jest.fn()
const mockCreateNotification = jest.fn()
const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

jest.mock('../../lib/creditNotifications', () => ({
  createCreditLimitExceededNotification: (...args: unknown[]) => mockCreateNotification(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import type { QueuedJob } from '@open-mercato/queue'
import { CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE } from '../../lib/queues'
import handle, {
  CREDIT_EXPOSURE_AUDIT_PAGE_SIZE,
  metadata,
  type CreditExposureAuditPayload,
} from '../credit-exposure-audit.worker'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID }

function accountId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

function account(index: number, limit = '1000.00') {
  return {
    id: accountId(index),
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    customerId: `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`,
    currencyCode: 'EUR',
    creditLimit: { amount: limit, currencyCode: 'EUR', currencyDecimalPlaces: 2 },
  }
}

type LedgerRow = { credit_account_id: string; total: string | null; latest_balances: string[] | null }

function context(ledgerRows: (ids: string[]) => LedgerRow[]) {
  const execute = jest.fn(async (_sql: string, params: unknown[]) => ledgerRows(params.slice(2) as string[]))
  const clear = jest.fn()
  const forked = { execute, clear }
  const em = { fork: jest.fn(() => forked) }
  const resolve = jest.fn((name: string) => {
    if (name === 'em') return em
    throw new Error(`[internal] not registered: ${name}`)
  })
  const ctx = { jobId: 'job-1', attemptNumber: 1, queueName: metadata.queue, resolve } as never
  return { ctx, execute, forked, em }
}

function job(payload: CreditExposureAuditPayload): QueuedJob<CreditExposureAuditPayload> {
  return { id: 'job-1', payload, createdAt: new Date().toISOString() } as QueuedJob<CreditExposureAuditPayload>
}

function rowsFrom(byId: Record<string, Omit<LedgerRow, 'credit_account_id'>>) {
  return (ids: string[]) => ids.filter((id) => id in byId).map((id) => ({ credit_account_id: id, ...byId[id] }))
}

beforeEach(() => {
  mockFindWithDecryption.mockReset()
  mockCreateNotification.mockReset()
  mockReportTelemetryError.mockReset()
})

describe('credit-exposure-audit worker', () => {
  it('declares the audit queue with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE,
      id: 'customer_groups:credit-exposure-audit',
      concurrency: 1,
    })
    expect(CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE).toBe('customer_groups.credit_exposure_audit')
  })

  it('reports nothing when the latest balance equals the recomputed exposure', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([account(1)])
    const { ctx, execute } = context(rowsFrom({ [accountId(1)]: { total: '250.00', latest_balances: ['250.00'] } }))

    await handle(job({ scope: SCOPE }), ctx)

    expect(execute).toHaveBeenCalledTimes(1)
    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain('coalesce(sum(amount_amount), 0)')
    expect(sql).toContain('tenant_id = ? and organization_id = ?')
    expect(params).toEqual([TENANT_ID, ORG_ID, accountId(1)])
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { orderBy: { id: 'asc' }, limit: CREDIT_EXPOSURE_AUDIT_PAGE_SIZE },
      SCOPE,
    )
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('reports a drift under the limit without a notification', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([account(1)])
    const { ctx } = context(rowsFrom({ [accountId(1)]: { total: '250.00', latest_balances: ['240.00'] } }))

    await handle(job({ scope: SCOPE }), ctx)

    expect(mockReportTelemetryError).toHaveBeenCalledTimes(1)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customer_groups',
      code: 'customer_groups.credit_exposure_drift',
      attributes: { tenantId: TENANT_ID, organizationId: ORG_ID, creditAccountId: accountId(1) },
    })
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('reports a drift over the limit and notifies with the audit body', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([account(1)])
    const { ctx, forked } = context(rowsFrom({ [accountId(1)]: { total: '1250.50', latest_balances: ['950.50'] } }))

    await handle(job({ scope: SCOPE }), ctx)

    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'customer_groups.credit_exposure_drift',
    }))
    expect(mockCreateNotification).toHaveBeenCalledWith(ctx, forked, SCOPE, {
      reason: 'audit',
      creditAccountId: accountId(1),
      customerId: account(1).customerId,
      currencyCode: 'EUR',
      exposure: expect.objectContaining({ amount: '1250.5' }),
      creditLimit: expect.objectContaining({ amount: '1000' }),
    })
  })

  it('does not report a tie at the latest created_at when one balance matches', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([account(1)])
    const { ctx } = context(rowsFrom({ [accountId(1)]: { total: '300.00', latest_balances: ['200.00', '300.00'] } }))

    await handle(job({ scope: SCOPE }), ctx)

    expect(mockReportTelemetryError).not.toHaveBeenCalled()
  })

  it('skips an account without ledger entries', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([account(1, '0.00')])
    const { ctx } = context(() => [])

    await handle(job({ scope: SCOPE }), ctx)

    expect(mockReportTelemetryError).not.toHaveBeenCalled()
    expect(mockCreateNotification).not.toHaveBeenCalled()
  })

  it('reports a failing account and keeps auditing the page', async () => {
    mockFindWithDecryption.mockResolvedValueOnce([account(1), account(2)])
    const failure = new Error('[internal] notifications down')
    mockCreateNotification.mockRejectedValueOnce(failure)
    const { ctx } = context(rowsFrom({
      [accountId(1)]: { total: '1500.00', latest_balances: ['10.00'] },
      [accountId(2)]: { total: '1600.00', latest_balances: ['20.00'] },
    }))

    await expect(handle(job({ scope: SCOPE }), ctx)).resolves.toBeUndefined()

    expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'customer_groups',
      code: 'customer_groups.credit_exposure_audit_account_failed',
      attributes: { tenantId: TENANT_ID, organizationId: ORG_ID, creditAccountId: accountId(1) },
    })
    expect(mockCreateNotification).toHaveBeenCalledTimes(2)
    expect(mockCreateNotification.mock.calls[1][3]).toMatchObject({ creditAccountId: accountId(2) })
  })

  it('reports and returns without reading anything when the payload has no scope', async () => {
    const { ctx, em } = context(() => [])

    await handle(job({}), ctx)
    await handle(job({ scope: { tenantId: TENANT_ID } }), ctx)

    expect(em.fork).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).toHaveBeenCalledTimes(2)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      code: 'customer_groups.credit_exposure_audit_invalid_payload',
    }))
  })

  it('pages through accounts with a keyset cursor', async () => {
    const firstPage = Array.from({ length: CREDIT_EXPOSURE_AUDIT_PAGE_SIZE }, (_unused, index) => account(index + 1))
    mockFindWithDecryption.mockResolvedValueOnce(firstPage).mockResolvedValueOnce([account(CREDIT_EXPOSURE_AUDIT_PAGE_SIZE + 1)])
    const { ctx, execute, forked } = context(() => [])

    await handle(job({ scope: SCOPE }), ctx)

    expect(mockFindWithDecryption).toHaveBeenCalledTimes(2)
    expect(mockFindWithDecryption.mock.calls[1][2]).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: null,
      id: { $gt: accountId(CREDIT_EXPOSURE_AUDIT_PAGE_SIZE) },
    })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls[0][1]).toHaveLength(2 + CREDIT_EXPOSURE_AUDIT_PAGE_SIZE)
    expect(forked.clear).toHaveBeenCalledTimes(1)
  })

  it('reports and rethrows a failed page read', async () => {
    const failure = new Error('[internal] database down')
    mockFindWithDecryption.mockRejectedValueOnce(failure)
    const { ctx } = context(() => [])

    await expect(handle(job({ scope: SCOPE }), ctx)).rejects.toThrow(failure)

    expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'customer_groups',
      code: 'customer_groups.credit_exposure_audit_failed',
      attributes: { tenantId: TENANT_ID, organizationId: ORG_ID },
    })
  })
})
