/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob } from '@open-mercato/queue'

const mockIsDatabaseRuntimeEnabled = jest.fn(() => false)
const mockRunCustomerMaintenanceTenant = jest.fn()
const mockReconcile = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  isDatabaseRuntimeEnabled: () => mockIsDatabaseRuntimeEnabled(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

jest.mock('../../database', () => ({
  runCustomerMaintenanceTenant: (...args: unknown[]) => mockRunCustomerMaintenanceTenant(...args),
}))

jest.mock('../../lib/deletionCleanup', () => ({
  CUSTOMER_ACCOUNTS_DELETION_CLEANUP_QUEUE: 'customer-accounts-deletion-cleanup',
  CUSTOMER_ACCOUNTS_DELETION_CLEANUP_SCHEDULE_KEY: 'customer_accounts:reconcile-deletion-cleanups',
  reconcilePendingUserDeletionCleanups: (...args: unknown[]) => mockReconcile(...args),
}))

import handle, { metadata } from '../reconcileDeletionCleanups'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'

describe('reconcileDeletionCleanups worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockIsDatabaseRuntimeEnabled.mockReturnValue(false)
    mockReconcile.mockResolvedValue({ processed: 1, succeeded: 1, failed: 0 })
  })

  it('declares dedicated queue, worker id, and concurrency=1', () => {
    expect(metadata).toEqual({
      queue: 'customer-accounts-deletion-cleanup',
      id: 'customer_accounts:reconcile-deletion-cleanups',
      concurrency: 1,
    })
  })

  it('skips DB work on invalid non-object payloads', async () => {
    const resolve = jest.fn()
    await handle({ payload: 'invalid' } as unknown as QueuedJob, { resolve } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T })
    expect(resolve).not.toHaveBeenCalled()
    expect(mockReconcile).not.toHaveBeenCalled()
  })

  it('reconciles all tenants directly when database runtime isolation is disabled', async () => {
    const em = { marker: 'em' } as unknown as EntityManager
    const ctx = { resolve: () => em } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }

    await handle({ payload: {} } as QueuedJob, ctx)

    expect(mockReconcile).toHaveBeenCalledWith(em, expect.objectContaining({ allowAllTenants: true, now: expect.any(Date) }))
  })

  it('discovers pending tenants and isolates each tenant via runCustomerMaintenanceTenant, continuing after failure', async () => {
    mockIsDatabaseRuntimeEnabled.mockReturnValue(true)
    const execute = jest.fn(async () => [{ tenant_id: tenantA }, { tenant_id: tenantB }])
    const em = { getConnection: () => ({ execute }) } as unknown as EntityManager
    const tenantEmB = { marker: 'tenant-b-em' } as unknown as EntityManager
    mockRunCustomerMaintenanceTenant
      .mockRejectedValueOnce(new Error('tenant A unavailable'))
      .mockImplementationOnce(async (_scope, _fallback, cb) => cb({ resolve: () => tenantEmB }))

    const ctx = { resolve: () => em } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }
    await handle({ payload: {} } as QueuedJob, ctx)

    expect(execute).toHaveBeenCalledWith(
      'select distinct tenant_id from customer_users where deletion_cleanup_pending_at is not null',
    )
    expect(mockReportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        module: 'customer_accounts',
        code: 'customer_accounts.deletion_cleanup_tenant_failed',
      }),
    )
    expect(mockReconcile).toHaveBeenCalledTimes(1)
    expect(mockReconcile).toHaveBeenCalledWith(
      tenantEmB,
      expect.objectContaining({ tenantId: tenantB, now: expect.any(Date) }),
    )
  })
})
