import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { finalizeAbandonedRun, markRetrying } from '../lib/runStore'
import {
  DATA_EXIT_LOST_JOB_AFTER_MS,
  dispatchDueRuns,
  expireRuns,
  runErasureMaintenanceSweep,
  type DispatchPorts,
  type ExpirePorts,
  type SweepRun,
} from '../lib/sweeps'
import { registerDataExitSchedules } from '../setup'

const TENANT = '11111111-1111-4111-8111-111111111111'
const NOW = new Date('2026-12-02T12:00:00Z')

function run(id: string, overrides: Partial<SweepRun> = {}): SweepRun {
  return { id, tenantId: TENANT, organizationId: null, status: 'queued', requestedByUserId: null, attempt: 0, ...overrides }
}

function dispatchPorts(overrides: Partial<DispatchPorts> = {}) {
  return {
    claimDueScheduled: jest.fn(async () => [] as SweepRun[]),
    listLostQueued: jest.fn(async () => [] as SweepRun[]),
    listAbandoned: jest.fn(async () => [] as SweepRun[]),
    enqueue: jest.fn(async () => undefined),
    emitQueued: jest.fn(async () => undefined),
    failAbandoned: jest.fn(async () => undefined),
    ...overrides,
  }
}

describe('dispatchDueRuns', () => {
  it('enqueues due scheduled runs and emits queued for each', async () => {
    const ports = dispatchPorts({ claimDueScheduled: jest.fn(async () => [run('a'), run('b')]) })
    const result = await dispatchDueRuns(ports, NOW)
    expect(ports.claimDueScheduled).toHaveBeenCalledWith(NOW)
    expect(ports.enqueue.mock.calls.map((call) => call[0])).toEqual(['a', 'b'])
    expect(ports.emitQueued).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ dispatched: 2, requeued: 0, failed: 0 })
  })

  it('re-enqueues lost queued and abandoned runs without emitting queued again', async () => {
    const ports = dispatchPorts({
      listLostQueued: jest.fn(async () => [run('lost')]),
      listAbandoned: jest.fn(async () => [run('stale', { status: 'running', attempt: 1 })]),
    })
    const result = await dispatchDueRuns(ports, NOW, { staleHeartbeatMs: 60_000, maxAttempts: 3 })
    expect(ports.listLostQueued).toHaveBeenCalledWith(new Date(NOW.getTime() - DATA_EXIT_LOST_JOB_AFTER_MS))
    expect(ports.listAbandoned).toHaveBeenCalledWith(new Date(NOW.getTime() - 60_000))
    expect(ports.enqueue.mock.calls.map((call) => call[0])).toEqual(['lost', 'stale'])
    expect(ports.emitQueued).not.toHaveBeenCalled()
    expect(result).toEqual({ dispatched: 0, requeued: 2, failed: 0 })
  })

  it('fails abandoned runs that exhausted their attempts instead of retrying forever', async () => {
    const exhausted = run('dead', { status: 'running', attempt: 3 })
    const ports = dispatchPorts({ listAbandoned: jest.fn(async () => [exhausted]) })
    const result = await dispatchDueRuns(ports, NOW, { maxAttempts: 3 })
    expect(ports.failAbandoned).toHaveBeenCalledWith(exhausted)
    expect(ports.enqueue).not.toHaveBeenCalled()
    expect(result.failed).toBe(1)
  })
})

describe('fenced run transitions', () => {
  function transactionWithCurrentRun(attempt: number, lastHeartbeatAt: Date) {
    const current = {
      id: 'run',
      status: 'running',
      leaseId: 'current-lease',
      attempt,
      lastHeartbeatAt,
    }
    const tx = {
      findOne: jest.fn(async () => current),
      flush: jest.fn(async () => undefined),
    }
    const em = {
      fork: () => ({ transactional: (work: (context: typeof tx) => unknown) => work(tx) }),
    } as unknown as EntityManager
    return { current, tx, em }
  }

  it.each([
    { attempt: 3, heartbeatAge: 0 },
    { attempt: 4, heartbeatAge: 120_000 },
  ])('rechecks the heartbeat and the attempt after acquiring the row lock (%o)', async ({ attempt, heartbeatAge }) => {
    const { current, tx, em } = transactionWithCurrentRun(attempt, new Date(NOW.getTime() - heartbeatAge))
    await expect(finalizeAbandonedRun(em, current.id, 3, () => null, NOW)).resolves.toBeNull()
    expect(tx.findOne).toHaveBeenCalledWith(expect.anything(), { id: current.id, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    expect(tx.flush).not.toHaveBeenCalled()
    expect(current).toMatchObject({ status: 'running', leaseId: 'current-lease' })
  })

  it('rejects a stale worker retry after the successor takes the row', async () => {
    const { current, tx, em } = transactionWithCurrentRun(4, NOW)
    await markRetrying(em, current.id, 'retrying', 'previous-lease')
    expect(tx.findOne).toHaveBeenCalledWith(expect.anything(), { id: current.id, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE })
    expect(tx.flush).not.toHaveBeenCalled()
    expect(current).toMatchObject({ status: 'running', leaseId: 'current-lease' })
  })
})

function expirePorts(overrides: Partial<ExpirePorts> = {}) {
  return {
    listExpired: jest.fn(async () => [run('r1', { status: 'completed' })]),
    listLiveParts: jest.fn(async () => [
      { id: 'p1', storageKey: 'k1' },
      { id: 'p2', storageKey: 'k2' },
    ]),
    removeStored: jest.fn(async () => undefined),
    markPartDeleted: jest.fn(async () => undefined),
    claimExpiration: jest.fn(async () => true),
    onError: jest.fn(),
    ...overrides,
  }
}

describe('expireRuns', () => {
  it('claims expiration before deleting stored parts', async () => {
    const ports = expirePorts()
    const result = await expireRuns(ports, NOW)
    expect(ports.removeStored).toHaveBeenCalledWith({ tenantId: TENANT, organizationId: null }, 'k1')
    expect(ports.markPartDeleted.mock.calls.map((call) => call[0])).toEqual(['p1', 'p2'])
    expect(ports.claimExpiration).toHaveBeenCalledWith(run('r1', { status: 'completed' }), NOW)
    expect(ports.claimExpiration.mock.invocationCallOrder[0]).toBeLessThan(ports.removeStored.mock.invocationCallOrder[0])
    expect(result).toEqual({ expired: 1, partsDeleted: 2, failed: 0 })
  })

  it('skips destructive work when the expiry candidate has changed', async () => {
    const ports = expirePorts({ claimExpiration: jest.fn(async () => false) })
    await expect(expireRuns(ports, NOW)).resolves.toEqual({ expired: 0, partsDeleted: 0, failed: 0 })
    expect(ports.listLiveParts).not.toHaveBeenCalled()
    expect(ports.removeStored).not.toHaveBeenCalled()
  })

  it('keeps the run for the next sweep when a part cannot be deleted', async () => {
    const ports = expirePorts({
      removeStored: jest.fn(async (_scope, key: string) => {
        if (key === 'k2') throw new Error('storage down')
      }),
    })
    const result = await expireRuns(ports, NOW)
    expect(ports.markPartDeleted.mock.calls.map((call) => call[0])).toEqual(['p1'])
    expect(ports.onError).toHaveBeenCalledWith(expect.any(Error), 'r1')
    expect(result).toEqual({ expired: 0, partsDeleted: 1, failed: 1 })
  })

  it('characterizes scoped and subject export expiry including pending upload cleanup', async () => {
    const removePendingUploads = jest.fn(async () => undefined)
    const ports = expirePorts({
      listExpired: jest.fn(async () => [
        run('scope-run', { status: 'completed' }),
        run('subject-run', { status: 'completed', organizationId: '22222222-2222-4222-8222-222222222222' }),
      ]),
      listLiveParts: jest.fn(async (runId: string) =>
        runId === 'scope-run'
          ? [{ id: 'sp1', storageKey: 'scope-k1' }]
          : [{ id: 'subp1', storageKey: 'subject-k1' }],
      ),
      removePendingUploads,
    })

    const result = await expireRuns(ports, NOW)
    expect(result).toEqual({ expired: 2, partsDeleted: 2, failed: 0 })
    expect(ports.removeStored).toHaveBeenCalledWith({ tenantId: TENANT, organizationId: null }, 'scope-k1')
    expect(ports.removeStored).toHaveBeenCalledWith(
      { tenantId: TENANT, organizationId: '22222222-2222-4222-8222-222222222222' },
      'subject-k1',
    )
    expect(removePendingUploads).toHaveBeenCalledTimes(2)
  })
})

describe('registerDataExitSchedules', () => {
  it('registers both system schedules when the scheduler is available', async () => {
    const register = jest.fn(async () => undefined)
    const registered = await registerDataExitSchedules({ hasRegistration: () => true, resolve: () => ({ register }) })
    expect(registered).toBe(true)
    expect(register.mock.calls.map((call) => (call as unknown as [{ targetQueue: string }])[0].targetQueue)).toEqual([
      'data-exit-dispatch-due',
      'data-exit-expire',
    ])
  })

  it('is a no-op without the scheduler module', async () => {
    const resolve = jest.fn()
    await expect(registerDataExitSchedules({ hasRegistration: () => false, resolve })).resolves.toBe(false)
    expect(resolve).not.toHaveBeenCalled()
  })
})

describe('runErasureMaintenanceSweep', () => {
  it('expires overdue approvals, scrubs 30-day abandoned incomplete runs, and purges expired reports', async () => {
    const ports = {
      expireOverdueApprovals: jest.fn(async () => 2),
      scrubAbandonedIncompleteErasures: jest.fn(async () => 1),
      purgeExpiredErasureReports: jest.fn(async () => 3),
    }
    const result = await runErasureMaintenanceSweep(ports, NOW)
    expect(ports.expireOverdueApprovals).toHaveBeenCalledWith(NOW)
    expect(ports.scrubAbandonedIncompleteErasures).toHaveBeenCalledWith(
      new Date(NOW.getTime() - 30 * 86_400_000),
      NOW,
    )
    expect(ports.purgeExpiredErasureReports).toHaveBeenCalledWith(NOW)
    expect(result).toEqual({
      approvalsExpired: 2,
      incompleteScrubbed: 1,
      reportsPurged: 3,
    })
  })
})
