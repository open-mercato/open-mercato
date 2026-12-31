/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SyncCursor, SyncRun } from '../../data/entities'
import { createSyncRunService, SyncRunOverlapError, SyncRunOwnershipConflictError } from '../sync-run-service'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn().mockResolvedValue([]),
  findAndCountWithDecryption: jest.fn().mockResolvedValue([[], 0]),
}))

const SCOPE = { organizationId: 'org-1', tenantId: 'tenant-1' }

it('checks for an active run only after taking the transaction lock and refuses its side effects', async () => {
  const events: string[] = []
  const tx = {
    execute: jest.fn(async () => { events.push('lock') }),
    create: jest.fn(),
  }
  const em = {
    transactional: jest.fn(async (work: (manager: typeof tx) => Promise<unknown>) => work(tx)),
  }
  jest.mocked(findWithDecryption).mockImplementationOnce(async () => {
    events.push('overlap check')
    return [{ id: 'active-run' }]
  })
  const prepareProgressJob = jest.fn()
  const service = createSyncRunService(em as unknown as EntityManager)

  await expect(service.createRun(
    { integrationId: 'sync_fixture', entityType: 'products', direction: 'import' },
    SCOPE,
    prepareProgressJob,
  )).rejects.toBeInstanceOf(SyncRunOverlapError)
  expect(events).toEqual(['lock', 'overlap check'])
  expect(findWithDecryption).toHaveBeenLastCalledWith(
    tx, SyncRun, {
      ...SCOPE,
      integrationId: 'sync_fixture',
      entityType: 'products',
      direction: 'import',
      status: { $in: ['pending', 'running'] },
      deletedAt: null,
    },
    { limit: 1 },
    SCOPE,
  )
  expect(tx.create).not.toHaveBeenCalled()
  expect(prepareProgressJob).not.toHaveBeenCalled()
})

it('resolves incremental cursor inside the admission transaction after taking the lock and defers after-commit callbacks until commit', async () => {
  const events: string[] = []
  const tx = {
    execute: jest.fn(async () => { events.push('lock') }),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'run-new', ...data })),
    persist: jest.fn(() => ({ flush: jest.fn(async () => { events.push('flush') }) })),
  }
  const em = {
    transactional: jest.fn(async (work: (manager: typeof tx) => Promise<unknown>) => {
      const result = await work(tx)
      events.push('commit')
      return result
    }),
  }
  jest.mocked(findWithDecryption).mockImplementationOnce(async () => {
    events.push('overlap check')
    return []
  })
  jest.mocked(findOneWithDecryption).mockImplementationOnce(async () => {
    events.push('resolve cursor')
    return { cursor: 'committed-cursor-v2' } as unknown as SyncCursor
  })
  const service = createSyncRunService(em as unknown as EntityManager)

  const row = await service.createRun(
    { integrationId: 'sync_fixture', entityType: 'products', direction: 'import', resolveCursorOnAdmission: 'shared' },
    SCOPE,
    async (_tx, deferAfterCommit) => {
      events.push('prepareProgressJob')
      deferAfterCommit(() => { throw new Error('progress event unavailable') })
      deferAfterCommit(() => { events.push('progress.job.created') })
      return 'progress-1'
    },
  )

  expect(row).toMatchObject({ cursor: 'committed-cursor-v2', initialCursor: 'committed-cursor-v2', progressJobId: 'progress-1' })
  expect(events).toEqual(['lock', 'overlap check', 'resolve cursor', 'prepareProgressJob', 'flush', 'commit', 'progress.job.created'])
})

it('does not invoke deferred after-commit callbacks when run persistence fails and rolls back', async () => {
  const afterCommit = jest.fn()
  const tx = {
    execute: jest.fn(async () => undefined),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'run-fail', ...data })),
    persist: jest.fn(() => ({ flush: jest.fn(async () => { throw new Error('insert failed') }) })),
  }
  const em = {
    transactional: jest.fn(async (work: (manager: typeof tx) => Promise<unknown>) => work(tx)),
  }
  jest.mocked(findWithDecryption).mockResolvedValueOnce([])
  const service = createSyncRunService(em as unknown as EntityManager)

  await expect(service.createRun(
    { integrationId: 'sync_fixture', entityType: 'products', direction: 'import' },
    SCOPE,
    async (_tx, deferAfterCommit) => {
      deferAfterCommit(afterCommit)
      return 'progress-1'
    },
  )).rejects.toThrow('insert failed')
  expect(afterCommit).not.toHaveBeenCalled()
})

function buildFakeEm() {
  return {
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    flush: jest.fn().mockResolvedValue(undefined),
    nativeUpdate: jest.fn().mockResolvedValue(1),
    refresh: jest.fn().mockResolvedValue(undefined),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
  }
}

function buildRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    integrationId: 'sync_excel',
    entityType: 'products',
    direction: 'import' as const,
    status: 'running',
    createdCount: 5,
    updatedCount: 1,
    skippedCount: 0,
    failedCount: 0,
    batchesCompleted: 2,
    cursor: 'old-cursor',
    ...overrides,
  }
}

function mockLookups(run: unknown, cursorRow: unknown) {
  ;(findOneWithDecryption as jest.Mock).mockImplementation((_em: unknown, entity: unknown) => {
    if (entity === SyncRun) return Promise.resolve(run)
    if (entity === SyncCursor) return Promise.resolve(cursorRow)
    return Promise.resolve(null)
  })
}

describe('SyncRunService.commitBatchProgress — atomic counter + cursor (issue #2341)', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset()
  })

  it('applies counters and cursor together in a single transaction when a cursor row exists', async () => {
    const em = buildFakeEm()
    const run = buildRun()
    const cursorRow = { cursor: 'old-cursor' }
    mockLookups(run, cursorRow)

    const service = createSyncRunService(em as any)
    const result = await service.commitBatchProgress(
      'run-1',
      { createdCount: 3, updatedCount: 0, skippedCount: 0, failedCount: 0, batchesCompleted: 1 },
      'new-cursor',
      SCOPE,
    )

    expect(em.begin).toHaveBeenCalledTimes(1)
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(em.rollback).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()

    expect(run.createdCount).toBe(8)
    expect(run.batchesCompleted).toBe(3)
    expect(run.cursor).toBe('new-cursor')
    expect(cursorRow.cursor).toBe('new-cursor')
    expect(result).toBe(run)
  })

  it('creates a cursor row when none exists, still within one transaction', async () => {
    const em = buildFakeEm()
    const run = buildRun()
    mockLookups(run, null)

    const service = createSyncRunService(em as any)
    await service.commitBatchProgress('run-1', { updatedCount: 2, batchesCompleted: 1 }, 'c2', SCOPE)

    expect(em.create).toHaveBeenCalledWith(
      SyncCursor,
      expect.objectContaining({
        integrationId: 'sync_excel',
        entityType: 'products',
        direction: 'import',
        cursor: 'c2',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      }),
    )
    expect(run.updatedCount).toBe(3)
    expect(run.cursor).toBe('c2')
    expect(em.commit).toHaveBeenCalledTimes(1)
  })

  it('rolls back without committing when the flush fails (no partial counter/cursor commit)', async () => {
    const em = buildFakeEm()
    em.flush.mockRejectedValueOnce(new Error('flush-failure'))
    const run = buildRun()
    mockLookups(run, { cursor: 'old-cursor' })

    const service = createSyncRunService(em as any)
    await expect(
      service.commitBatchProgress('run-1', { createdCount: 1, batchesCompleted: 1 }, 'c3', SCOPE),
    ).rejects.toThrow('flush-failure')

    expect(em.begin).toHaveBeenCalledTimes(1)
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('returns null and does not open a transaction when the run is missing', async () => {
    const em = buildFakeEm()
    mockLookups(null, null)

    const service = createSyncRunService(em as any)
    const result = await service.commitBatchProgress('missing', { createdCount: 1 }, 'c', SCOPE)

    expect(result).toBeNull()
    expect(em.begin).not.toHaveBeenCalled()
  })
})

describe('SyncRunService.commitBatchProgress — ownership fencing against a concurrent delivery', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset()
  })

  it('guards on the batch count the caller streamed from and on the run still being running', async () => {
    const em = buildFakeEm()
    const run = buildRun()
    mockLookups(run, { cursor: 'old-cursor' })

    const service = createSyncRunService(em as any)
    await service.commitBatchProgress('run-1', { createdCount: 1, batchesCompleted: 1 }, 'new-cursor', SCOPE, { expectedBatchesCompleted: 2 })

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      SyncRun,
      expect.objectContaining({
        id: 'run-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        deletedAt: null,
        status: 'running',
        batchesCompleted: 2,
      }),
      expect.objectContaining({ updatedAt: expect.any(Date) }),
    )
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(run.cursor).toBe('new-cursor')
  })

  it('records committed writes on a cancelled run without reviving it or rewinding the shared cursor', async () => {
    const em = buildFakeEm()
    em.nativeUpdate.mockResolvedValueOnce(0).mockResolvedValueOnce(1)
    const run = buildRun({ status: 'running' })
    const cursorRow = { cursor: 'newer-run-cursor' }
    mockLookups(run, cursorRow)
    const service = createSyncRunService(em as unknown as Parameters<typeof createSyncRunService>[0])

    await service.commitBatchProgress('run-1', { createdCount: 1, batchesCompleted: 1 }, 'safe-checkpoint', SCOPE, {
      expectedBatchesCompleted: 2, allowCancelled: true,
    })

    expect(em.nativeUpdate).toHaveBeenNthCalledWith(2, SyncRun,
      expect.objectContaining({ status: 'cancelled', batchesCompleted: 2, organizationId: SCOPE.organizationId, tenantId: SCOPE.tenantId }),
      expect.anything(),
    )
    expect(run.status).toBe('cancelled')
    expect(run.createdCount).toBe(6)
    expect(run.cursor).toBe('safe-checkpoint')
    expect(cursorRow.cursor).toBe('newer-run-cursor')
    expect(em.commit).toHaveBeenCalledTimes(1)
  })

  it('still mirrors a committed batch cursor while its run remains running', async () => {
    const em = buildFakeEm()
    const run = buildRun({ status: 'running' })
    const cursorRow = { cursor: 'old-cursor' }
    mockLookups(run, cursorRow)
    const service = createSyncRunService(em as unknown as Parameters<typeof createSyncRunService>[0])

    await service.commitBatchProgress('run-1', { batchesCompleted: 1 }, 'new-cursor', SCOPE, {
      expectedBatchesCompleted: 2, allowCancelled: true,
    })

    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(run.status).toBe('running')
    expect(cursorRow.cursor).toBe('new-cursor')
  })

  it.each(['cancelled', 'failed', 'completed'])('rejects a stale or terminal %s run when the ownership fence is lost', async (status) => {
    const em = buildFakeEm()
    em.nativeUpdate.mockResolvedValue(0)
    const run = buildRun({ status })
    mockLookups(run, { cursor: 'newer-run-cursor' })
    const service = createSyncRunService(em as unknown as Parameters<typeof createSyncRunService>[0])

    await expect(service.commitBatchProgress('run-1', { createdCount: 1, batchesCompleted: 1 }, 'unsafe-cursor', SCOPE, {
      expectedBatchesCompleted: 1, allowCancelled: true,
    })).rejects.toBeInstanceOf(SyncRunOwnershipConflictError)
    expect(em.nativeUpdate).toHaveBeenNthCalledWith(2, SyncRun, expect.objectContaining({ status: 'cancelled', batchesCompleted: 1 }), expect.anything())
    expect(run.cursor).toBe('old-cursor')
    expect(run.createdCount).toBe(5)
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('does not admit cancelled status without the explicit option', async () => {
    const em = buildFakeEm()
    em.nativeUpdate.mockResolvedValue(0)
    mockLookups(buildRun({ status: 'cancelled' }), null)
    const service = createSyncRunService(em as unknown as Parameters<typeof createSyncRunService>[0])

    await expect(service.commitBatchProgress('run-1', { batchesCompleted: 1 }, 'cursor', SCOPE, {
      expectedBatchesCompleted: 2,
    })).rejects.toBeInstanceOf(SyncRunOwnershipConflictError)
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate).toHaveBeenCalledWith(SyncRun, expect.objectContaining({ status: 'running' }), expect.anything())
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('requires a batch-count fence when allowing cancelled progress', async () => {
    const em = buildFakeEm()
    mockLookups(buildRun({ status: 'cancelled' }), null)
    const service = createSyncRunService(em as unknown as Parameters<typeof createSyncRunService>[0])

    await expect(service.commitBatchProgress('run-1', { batchesCompleted: 1 }, 'cursor', SCOPE, {
      allowCancelled: true,
    })).rejects.toThrow('requires expectedBatchesCompleted')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('fences the first commit of a run that has completed no batches yet', async () => {
    const em = buildFakeEm()
    const run = buildRun({ cursor: null, batchesCompleted: 0 })
    mockLookups(run, null)

    const service = createSyncRunService(em as any)
    await service.commitBatchProgress('run-1', { batchesCompleted: 1 }, 'first-cursor', SCOPE, { expectedBatchesCompleted: 0 })

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      SyncRun,
      expect.objectContaining({ batchesCompleted: 0, status: 'running' }),
      expect.anything(),
    )
    expect(run.cursor).toBe('first-cursor')
  })

  it('rejects the commit and rolls back when another delivery already advanced the run', async () => {
    const em = buildFakeEm()
    em.nativeUpdate.mockResolvedValueOnce(0)
    const run = buildRun()
    mockLookups(run, { cursor: 'old-cursor' })

    const service = createSyncRunService(em as any)
    await expect(
      service.commitBatchProgress('run-1', { createdCount: 1, batchesCompleted: 1 }, 'new-cursor', SCOPE, { expectedBatchesCompleted: 2 }),
    ).rejects.toBeInstanceOf(SyncRunOwnershipConflictError)

    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(em.commit).not.toHaveBeenCalled()
    expect(run.createdCount).toBe(5)
    expect(run.batchesCompleted).toBe(2)
    expect(run.cursor).toBe('old-cursor')
  })

  it('fences a repeated cursor, which the value-based guard could not', async () => {
    const em = buildFakeEm()
    em.nativeUpdate.mockResolvedValueOnce(0)
    const run = buildRun()
    mockLookups(run, { cursor: 'repeated-cursor' })

    const service = createSyncRunService(em as any)
    await expect(
      service.commitBatchProgress('run-1', { batchesCompleted: 1 }, 'repeated-cursor', SCOPE, { expectedBatchesCompleted: 2 }),
    ).rejects.toBeInstanceOf(SyncRunOwnershipConflictError)

    expect(em.rollback).toHaveBeenCalledTimes(1)
  })

  it('refuses a fenced commit that would not advance the batch count, since it could not fence anything', async () => {
    const em = buildFakeEm()
    const run = buildRun()
    mockLookups(run, { cursor: 'old-cursor' })

    const service = createSyncRunService(em as any)
    await expect(
      service.commitBatchProgress('run-1', { createdCount: 1 }, 'new-cursor', SCOPE, { expectedBatchesCompleted: 2 }),
    ).rejects.toThrow(/must advance batchesCompleted/)

    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
  })

  it('leaves the write unguarded when no expectation is supplied, preserving the legacy behaviour', async () => {
    const em = buildFakeEm()
    const run = buildRun()
    mockLookups(run, { cursor: 'old-cursor' })

    const service = createSyncRunService(em as any)
    await service.commitBatchProgress('run-1', { createdCount: 1, batchesCompleted: 1 }, 'new-cursor', SCOPE)

    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(run.cursor).toBe('new-cursor')
  })
})

describe('SyncRunService.updateCursor — UoW-safe cursor write (issue #2341)', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset()
  })

  it('mutates the run cursor inside a transaction after the cursor-row lookup', async () => {
    const em = buildFakeEm()
    const run = buildRun()
    const cursorRow = { cursor: 'old-cursor' }
    mockLookups(run, cursorRow)

    const service = createSyncRunService(em as any)
    await service.updateCursor('run-1', 'advanced-cursor', SCOPE)

    expect(em.begin).toHaveBeenCalledTimes(1)
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(run.cursor).toBe('advanced-cursor')
    expect(cursorRow.cursor).toBe('advanced-cursor')
  })
})

describe('SyncRunService.markStatus — stalled-job recovery', () => {
  beforeEach(() => {
    ;(findOneWithDecryption as jest.Mock).mockReset()
  })

  it('idempotently reclaims a running run without admitting terminal statuses', async () => {
    const em = buildFakeEm()
    const run = buildRun({ status: 'running' })
    mockLookups(run, null)

    const service = createSyncRunService(em as any)
    const result = await service.markStatus('run-1', 'running', SCOPE)

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      SyncRun,
      expect.objectContaining({
        id: 'run-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        status: { $in: ['pending', 'running'] },
      }),
      expect.objectContaining({ status: 'running' }),
    )
    expect(em.refresh).toHaveBeenCalledWith(run)
    expect(result).toBe(run)
  })

  it('atomically claims a terminal status only from a non-terminal or identical status', async () => {
    const em = buildFakeEm()
    const run = buildRun({ status: 'running' })
    mockLookups(run, null)

    const service = createSyncRunService(em as any)
    const result = await service.markStatus('run-1', 'cancelled', SCOPE)

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      SyncRun,
      expect.objectContaining({
        id: 'run-1',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        status: { $in: ['pending', 'running', 'paused', 'cancelled'] },
      }),
      expect.objectContaining({ status: 'cancelled' }),
    )
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.refresh).toHaveBeenCalledWith(run)
    expect(result).toBe(run)
  })

  it('does not fail an already claimed run after an enqueue error', async () => {
    const em = buildFakeEm()
    em.nativeUpdate.mockResolvedValueOnce(0)
    const service = createSyncRunService(em as unknown as EntityManager)

    const result = await service.markStatus('run-1', 'failed', SCOPE, 'Queue refused the run', { expectedStatus: 'pending' })

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      SyncRun,
      expect.objectContaining({ ...SCOPE, status: { $in: ['pending'] } }),
      expect.objectContaining({ status: 'failed' }),
    )
    expect(result).toBeNull()
    expect(findOneWithDecryption).not.toHaveBeenCalled()
  })

  it('returns the terminal winner when a concurrent transition wins the compare-and-swap', async () => {
    const em = buildFakeEm()
    em.nativeUpdate.mockResolvedValueOnce(0)
    const run = buildRun({ status: 'failed', lastError: 'adapter rejected credentials' })
    mockLookups(run, null)

    const service = createSyncRunService(em as any)
    const result = await service.markStatus('run-1', 'cancelled', SCOPE)

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      SyncRun,
      expect.objectContaining({
        status: { $in: ['pending', 'running', 'paused', 'cancelled'] },
      }),
      expect.objectContaining({ status: 'cancelled' }),
    )
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.refresh).toHaveBeenCalledWith(run)
    expect(result).toBe(run)
    expect(result?.status).toBe('failed')
  })
})
