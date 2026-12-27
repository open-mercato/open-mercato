/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerUser } from '../../data/entities'

const mockEmit = jest.fn()
const mockReportTelemetryError = jest.fn()

jest.mock('../../events', () => ({
  emitCustomerAccountsEvent: (...args: unknown[]) => mockEmit(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

import {
  computeDeletionCleanupBackoffSeconds,
  DELETION_CLEANUP_LEASE_MS,
  DELETION_CLEANUP_MAX_ATTEMPTS,
  dispatchUserDeletionCleanup,
  erasedEmailForCustomerUser,
  reconcilePendingUserDeletionCleanups,
} from '../deletionCleanup'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const staffId = '44444444-4444-4444-8444-444444444444'

describe('customer user deletion cleanup dispatch and reconciliation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmit.mockResolvedValue(undefined)
  })

  it('computes bounded exponential backoff seconds', () => {
    expect(computeDeletionCleanupBackoffSeconds(0)).toBe(5)
    expect(computeDeletionCleanupBackoffSeconds(1)).toBe(10)
    expect(computeDeletionCleanupBackoffSeconds(2)).toBe(20)
    expect(computeDeletionCleanupBackoffSeconds(10)).toBe(300)
  })

  it('emits persistent customer_accounts.user.deleted and clears the pending cleanup marker on success', async () => {
    const nativeUpdate = jest.fn(async () => 1)
    const em = { nativeUpdate } as unknown as EntityManager

    const ok = await dispatchUserDeletionCleanup(em, {
      id: userId,
      email: 'buyer@example.test',
      tenantId,
      organizationId,
      deletedBy: staffId,
    })

    expect(ok).toBe(true)
    expect(mockEmit).toHaveBeenCalledWith(
      'customer_accounts.user.deleted',
      { id: userId, email: 'buyer@example.test', tenantId, organizationId, deletedBy: staffId },
      { tenantId, organizationId, persistent: true },
    )
    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { id: userId, tenantId, organizationId, deletionCleanupPendingAt: { $ne: null } },
      {
        deletionCleanupPendingAt: null,
        deletionCleanupDeletedBy: null,
        deletionCleanupNextAttemptAt: null,
        deletionCleanupAttempts: 0,
      },
    )
  })

  it('records immediate retry readiness, reports telemetry, and rethrows when initial request enqueue fails', async () => {
    const now = new Date('2026-12-22T12:00:00.000Z')
    const enqueueError = new Error('queue unavailable')
    mockEmit.mockRejectedValueOnce(enqueueError)
    const nativeUpdate = jest.fn(async () => 1)
    const em = { nativeUpdate } as unknown as EntityManager

    await expect(
      dispatchUserDeletionCleanup(
        em,
        { id: userId, email: 'buyer@example.test', tenantId, organizationId, deletedBy: staffId },
        { now, rethrowOnError: true },
      ),
    ).rejects.toBe(enqueueError)

    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { id: userId, tenantId, organizationId, deletionCleanupPendingAt: { $ne: null } },
      {
        deletionCleanupAttempts: 1,
        deletionCleanupNextAttemptAt: now,
      },
    )
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      enqueueError,
      expect.objectContaining({
        module: 'customer_accounts',
        code: 'customer_accounts.deletion_cleanup_enqueue_failed',
      }),
    )
  })

  it('applies backoff and dead-letter telemetry when background worker dispatch fails', async () => {
    const now = new Date('2026-12-22T12:00:00.000Z')
    const enqueueError = new Error('redis timeout')
    mockEmit.mockRejectedValueOnce(enqueueError)
    const nativeUpdate = jest.fn(async () => 1)
    const em = { nativeUpdate } as unknown as EntityManager

    const ok = await dispatchUserDeletionCleanup(
      em,
      {
        id: userId,
        email: erasedEmailForCustomerUser(userId),
        tenantId,
        organizationId,
        attempts: DELETION_CLEANUP_MAX_ATTEMPTS - 1,
      },
      { now, rethrowOnError: false },
    )

    expect(ok).toBe(false)
    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { id: userId, tenantId, organizationId, deletionCleanupPendingAt: { $ne: null } },
      {
        deletionCleanupAttempts: DELETION_CLEANUP_MAX_ATTEMPTS,
        deletionCleanupNextAttemptAt: new Date(now.getTime() + 300_000),
      },
    )
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      enqueueError,
      expect.objectContaining({
        module: 'customer_accounts',
        code: 'customer_accounts.deletion_cleanup_dead_lettered',
      }),
    )
  })

  it('requires explicit tenantId or allowAllTenants for reconciliation', async () => {
    const em = {} as EntityManager
    await expect(reconcilePendingUserDeletionCleanups(em)).rejects.toThrow('requires tenantId or explicit allowAllTenants')
  })

  it('claims due rows with skipLocked lease and dispatches persistent cleanup events', async () => {
    const now = new Date('2026-12-22T12:00:00.000Z')
    const selectFilters: unknown[][] = []
    const selectBuilder = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn((...args: unknown[]) => {
        selectFilters.push(args)
        return selectBuilder
      }),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      skipLocked: jest.fn().mockReturnThis(),
      execute: jest.fn(async () => [{ id: userId }]),
    }
    const updateSet = jest.fn()
    const updateBuilder = {
      set: jest.fn((values: unknown) => {
        updateSet(values)
        return updateBuilder
      }),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn(async () => [
        {
          id: userId,
          tenant_id: tenantId,
          organization_id: organizationId,
          deletion_cleanup_deleted_by: staffId,
          deletion_cleanup_attempts: 1,
        },
      ]),
    }
    const trx = {
      selectFrom: jest.fn(() => selectBuilder),
      updateTable: jest.fn(() => updateBuilder),
    }
    const nativeUpdate = jest.fn(async () => 1)
    const em = {
      fork: jest.fn(),
      getKysely: () => ({
        transaction: () => ({
          execute: async (fn: (t: typeof trx) => Promise<unknown>) => fn(trx),
        }),
      }),
      nativeUpdate,
    }
    em.fork.mockReturnValue(em)

    const result = await reconcilePendingUserDeletionCleanups(em as unknown as EntityManager, {
      tenantId,
      now,
    })

    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 })
    expect(selectBuilder.forUpdate).toHaveBeenCalledTimes(1)
    expect(selectBuilder.skipLocked).toHaveBeenCalledTimes(1)
    expect(selectFilters).toContainEqual(['tenant_id', '=', tenantId])
    expect(updateSet).toHaveBeenCalledWith({
      deletion_cleanup_next_attempt_at: new Date(now.getTime() + DELETION_CLEANUP_LEASE_MS),
    })
    expect(mockEmit).toHaveBeenCalledWith(
      'customer_accounts.user.deleted',
      {
        id: userId,
        email: erasedEmailForCustomerUser(userId),
        tenantId,
        organizationId,
        deletedBy: staffId,
      },
      { tenantId, organizationId, persistent: true },
    )
    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUser,
      { id: userId, tenantId, organizationId, deletionCleanupPendingAt: { $ne: null } },
      {
        deletionCleanupPendingAt: null,
        deletionCleanupDeletedBy: null,
        deletionCleanupNextAttemptAt: null,
        deletionCleanupAttempts: 0,
      },
    )
  })
})
