import { createProgressService } from '../lib/progressServiceImpl'
import { PROGRESS_EVENTS } from '../lib/events'
import {
  calculateEta,
  calculateProgressPercent,
  PROGRESS_JOB_INTERNAL_META_PREFIX,
  PROGRESS_JOB_NON_RESTARTABLE_META_KEY,
  STALE_PENDING_TIMEOUT_SECONDS,
  STALE_SWEEP_ERROR_PREFIX,
  toClientProgressMeta,
  type ProgressServiceContext,
} from '../lib/progressService'
import type { ProgressJob } from '../data/entities'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
const mockFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

const baseCtx = {
  tenantId: '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e',
  organizationId: null,
  userId: '2d4a4c33-9c4b-4e39-8e15-0a3cd9a7f432',
}

const detached = expect.objectContaining({ disableIdentityMap: true })

// A revive is a start CAS narrowed to rows the stale sweep tagged; `startJob` uses the
// same CAS without the narrowing so a queue retry can restart a genuine failure.
const reviveFilter = expect.objectContaining({
  status: { $in: ['pending', 'failed'] },
  errorMessage: { $like: `${STALE_SWEEP_ERROR_PREFIX}%` },
})
const staleSweptError = `${STALE_SWEEP_ERROR_PREFIX} no heartbeat for 60 seconds`

// Stands in for Postgres on the revive CAS: an update narrowed to sweep-marked rows
// matches nothing when the row carries a real failure message.
const buildStaleAwareNativeUpdate = (job: { errorMessage?: string | null }) =>
  jest.fn((_entity: unknown, filter: Record<string, unknown>) => {
    const like = (filter?.errorMessage as { $like?: string } | undefined)?.$like
    if (!like) return Promise.resolve(1)
    return Promise.resolve(job.errorMessage?.startsWith(like.slice(0, -1)) ? 1 : 0)
  })

const buildEm = () => {
  const flush = jest.fn().mockResolvedValue(undefined)
  const persist = jest.fn((_entity: unknown) => ({ flush }))
  const em = {
    create: jest.fn(),
    persist,
    flush,
    findOne: jest.fn(),
    findOneOrFail: jest.fn(),
    find: jest.fn(),
    nativeUpdate: jest.fn().mockResolvedValue(1),
    fork: jest.fn(),
  }
  return em
}

const buildForkEm = () => ({
  findOne: jest.fn(),
  nativeUpdate: jest.fn().mockResolvedValue(1),
})

describe('progress service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindOneWithDecryption.mockReset()
  })

  it('createJob — creates entity, persists, emits JOB_CREATED', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    em.create.mockImplementation((_entity, data) => ({ id: 'job-1', ...data }))

    const service = createProgressService(em as never, eventBus)

    const input = { jobType: 'import', name: 'Import contacts', totalCount: 100, cancellable: true }
    const job = await service.createJob(input, baseCtx)

    expect(job.id).toBe('job-1')
    expect(job.status).toBe('pending')
    expect(job.jobType).toBe('import')
    expect(job.cancellable).toBe(true)
    expect(em.persist).toHaveBeenCalledWith(job)
    expect(em.flush).toHaveBeenCalled()
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_CREATED,
      expect.objectContaining({
        jobId: 'job-1',
        jobType: 'import',
        name: 'Import contacts',
        tenantId: baseCtx.tenantId,
      }),
      { tenantId: null, organizationId: null }
    )
  })

  it('createJob — rejects an explicit empty organization scope before persistence', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createProgressService(em as never, eventBus)

    await expect(service.createJob(
      { jobType: 'import', name: 'Import contacts' },
      { ...baseCtx, organizationId: 'org-1', organizationIds: [] },
    )).rejects.toThrow('[internal] Progress job creation is outside the allowed organization scope')

    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('createJob — allows a concrete target inside a finite organization scope', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.create.mockImplementation((_entity, data) => ({ id: 'job-finite', ...data }))
    const service = createProgressService(em as never, eventBus)

    await service.createJob(
      { jobType: 'import', name: 'Import contacts' },
      { ...baseCtx, organizationId: 'org-2', organizationIds: ['org-1', 'org-2'] },
    )

    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: baseCtx.tenantId, organizationId: 'org-2' }),
    )
    expect(em.persist).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['outside the finite scope', 'org-3'],
    ['null in a finite scope', null],
    ['missing from a finite scope', undefined],
  ])('createJob — rejects a target %s before persistence', async (_scenario, organizationId) => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createProgressService(em as never, eventBus)

    await expect(service.createJob(
      { jobType: 'import', name: 'Import contacts' },
      { ...baseCtx, organizationId, organizationIds: ['org-1', 'org-2'] },
    )).rejects.toThrow('[internal] Progress job creation is outside the allowed organization scope')

    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('createJob — preserves legacy single-organization behavior when organizationIds is undefined', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.create.mockImplementation((_entity, data) => ({ id: 'job-legacy', ...data }))
    const service = createProgressService(em as never, eventBus)

    await service.createJob(
      { jobType: 'import', name: 'Import contacts' },
      { ...baseCtx, organizationId: 'org-legacy' },
    )

    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-legacy' }),
    )
    expect(em.persist).toHaveBeenCalledTimes(1)
  })

  it('createJob — preserves explicit null unrestricted system behavior', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.create.mockImplementation((_entity, data) => ({ id: 'job-system', ...data }))
    const service = createProgressService(em as never, eventBus)

    await service.createJob(
      { jobType: 'maintenance', name: 'System maintenance' },
      { ...baseCtx, organizationId: 'org-system', organizationIds: null },
    )

    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-system' }),
    )
    expect(em.persist).toHaveBeenCalledTimes(1)
  })

  it('startJob — transitions to running via a status-guarded update, emits JOB_STARTED', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', status: 'pending', jobType: 'import' } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.startJob('job-1', baseCtx)

    expect(result.status).toBe('running')
    expect(result.startedAt).toBeInstanceOf(Date)
    expect(result.heartbeatAt).toBeInstanceOf(Date)
    expect(em.findOneOrFail).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'job-1' }), detached)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', status: { $in: ['pending', 'failed'] } }),
      expect.objectContaining({ status: 'running' })
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_STARTED,
      expect.objectContaining({ jobId: 'job-1', jobType: 'import', tenantId: baseCtx.tenantId }),
      { tenantId: null, organizationId: null }
    )
  })

  it('startJob — does not resurrect a completed job (at-least-once queue redelivery)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', status: 'completed', jobType: 'import' } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.startJob('job-1', baseCtx)

    expect(result.status).toBe('completed')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('startJob — restarts a failed job (queue retry after stale sweep)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', status: 'failed', jobType: 'import', errorMessage: 'Upstream returned 500' } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.startJob('job-1', baseCtx)

    expect(result.status).toBe('running')
    expect(result.errorMessage).toBeNull()
    expect(result.finishedAt).toBeNull()
    // Unlike the revive paths, an explicit start is NOT narrowed to sweep-marked rows —
    // a queue retry restarts the whole unit of work, so a genuine failure is restartable.
    const [, filter] = em.nativeUpdate.mock.calls[0]
    expect(filter.errorMessage).toBeUndefined()
    expect(
      Object.getOwnPropertySymbols(filter).some((sym) => String(sym).includes(PROGRESS_JOB_NON_RESTARTABLE_META_KEY)),
    ).toBe(true)
    expect(eventBus.emit).toHaveBeenCalledWith(PROGRESS_EVENTS.JOB_STARTED, expect.objectContaining({ jobId: 'job-1' }), { tenantId: null, organizationId: null })
  })

  it('startJob — refuses to restart a failed job marked non-restartable (e.g. uncertain enqueue timeout)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      status: 'failed',
      jobType: 'catalog.products.bulk_delete',
      errorMessage: 'Could not confirm the bulk operation was queued in time.',
      meta: { source: 'catalog.bulk-delete', [PROGRESS_JOB_NON_RESTARTABLE_META_KEY]: true, enqueueOutcome: 'uncertain' },
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.startJob('job-1', baseCtx)

    expect(result.status).toBe('failed')
    expect(result.errorMessage).toBe('Could not confirm the bulk operation was queued in time.')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('completeJob — refuses to complete a failed job marked non-restartable', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      status: 'failed',
      jobType: 'catalog.products.bulk_delete',
      meta: { [PROGRESS_JOB_NON_RESTARTABLE_META_KEY]: true },
    } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.completeJob('job-1', { resultSummary: { affectedCount: 0 } }, baseCtx)

    expect(result.status).toBe('failed')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('failJob — records nonRestartable and merges meta without losing existing metadata', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'catalog.products.bulk_delete',
      status: 'pending',
      meta: { source: 'catalog.bulk-delete', scope: 'selected' },
      tenantId: baseCtx.tenantId,
    } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.failJob(
      'job-1',
      {
        errorMessage: 'Enqueue timed out',
        nonRestartable: true,
        meta: { enqueueOutcome: 'uncertain' },
      },
      baseCtx,
    )

    expect(result.status).toBe('failed')
    expect(result.meta).toEqual({
      source: 'catalog.bulk-delete',
      scope: 'selected',
      enqueueOutcome: 'uncertain',
      [PROGRESS_JOB_NON_RESTARTABLE_META_KEY]: true,
    })
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', status: { $in: ['pending', 'running'] } }),
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'Enqueue timed out',
        meta: {
          source: 'catalog.bulk-delete',
          scope: 'selected',
          enqueueOutcome: 'uncertain',
          [PROGRESS_JOB_NON_RESTARTABLE_META_KEY]: true,
        },
      }),
    )
  })

  it('failJob — onlyFromPending leaves an already-running job untouched and guards CAS on pending', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const runningJob = {
      id: 'job-1',
      jobType: 'catalog.products.bulk_delete',
      status: 'running',
      tenantId: baseCtx.tenantId,
    } as unknown as ProgressJob
    em.findOne.mockResolvedValueOnce(runningJob)

    const service = createProgressService(em as never, eventBus)
    const untouched = await service.failJob(
      'job-1',
      { errorMessage: 'Enqueue timed out', nonRestartable: true, onlyFromPending: true },
      baseCtx,
    )
    expect(untouched.status).toBe('running')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()

    const pendingJob = {
      id: 'job-2',
      jobType: 'catalog.products.bulk_delete',
      status: 'pending',
      tenantId: baseCtx.tenantId,
    } as unknown as ProgressJob
    em.findOne.mockResolvedValueOnce(pendingJob).mockResolvedValueOnce({ ...pendingJob, status: 'failed' })
    await service.failJob(
      'job-2',
      { errorMessage: 'Enqueue timed out', nonRestartable: true, onlyFromPending: true },
      baseCtx,
    )
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-2', status: 'pending' }),
      expect.objectContaining({ status: 'failed' }),
    )
  })

  it('startJob — returns the reloaded non-restartable failed row when a concurrent failJob wins the CAS race', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const pendingSnapshot = { id: 'job-1', status: 'pending', jobType: 'catalog.products.bulk_delete' } as ProgressJob
    const failedFresh = {
      id: 'job-1',
      status: 'failed',
      jobType: 'catalog.products.bulk_delete',
      errorMessage: 'Enqueue timed out',
      meta: { [PROGRESS_JOB_NON_RESTARTABLE_META_KEY]: true },
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValueOnce(pendingSnapshot)
    em.nativeUpdate.mockResolvedValueOnce(0)
    em.findOne.mockResolvedValueOnce(failedFresh)

    const service = createProgressService(em as never, eventBus)
    const result = await service.startJob('job-1', baseCtx)

    expect(result.status).toBe('failed')
    expect(result.errorMessage).toBe('Enqueue timed out')
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('markCancelled — refuses to overwrite a non-restartable failed job', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      status: 'failed',
      jobType: 'catalog.products.bulk_delete',
      meta: { [PROGRESS_JOB_NON_RESTARTABLE_META_KEY]: true },
    } as unknown as ProgressJob
    em.findOne.mockResolvedValueOnce(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.markCancelled('job-1', baseCtx)

    expect(result.status).toBe('failed')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('startJob — lost transition race returns the fresh row without emitting', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', status: 'pending', jobType: 'import' } as ProgressJob
    const fresh = { id: 'job-1', status: 'cancelled', jobType: 'import' } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.findOne.mockResolvedValue(fresh)
    em.nativeUpdate.mockResolvedValue(0)

    const service = createProgressService(em as never, eventBus)
    const result = await service.startJob('job-1', baseCtx)

    expect(result.status).toBe('cancelled')
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('startJob — concurrent stale readers produce exactly one transition event', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const databaseJob = { id: 'job-1', status: 'pending', jobType: 'import' } as ProgressJob
    em.findOneOrFail
      .mockResolvedValueOnce({ ...databaseJob } as ProgressJob)
      .mockResolvedValueOnce({ ...databaseJob } as ProgressJob)
    em.findOne.mockImplementation(async () => ({ ...databaseJob }) as ProgressJob)
    em.nativeUpdate.mockImplementation(async (_entity: unknown, where: unknown, data: unknown) => {
      const statusFilter = (where as { status?: { $in?: string[] } }).status?.$in ?? []
      if (!statusFilter.includes(databaseJob.status)) return 0
      databaseJob.status = (data as { status: ProgressJob['status'] }).status
      return 1
    })

    const firstService = createProgressService(em as never, eventBus)
    const secondService = createProgressService(em as never, eventBus)
    const [firstResult, secondResult] = await Promise.all([
      firstService.startJob('job-1', baseCtx),
      secondService.startJob('job-1', baseCtx),
    ])

    expect(firstResult.status).toBe('running')
    expect(secondResult.status).toBe('running')
    expect(eventBus.emit).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_STARTED,
      expect.objectContaining({ jobId: 'job-1' }),
      { tenantId: null, organizationId: null }
    )
  })

  it('updateProgress — auto-calculates progressPercent and ETA, persists via guarded update', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      processedCount: 0,
      totalCount: 100,
      progressPercent: 0,
      startedAt: new Date(Date.now() - 10_000),
      meta: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.updateProgress('job-1', { processedCount: 50 }, baseCtx)

    expect(result.processedCount).toBe(50)
    expect(result.progressPercent).toBe(50)
    expect(result.etaSeconds).toBeGreaterThan(0)
    expect(result.heartbeatAt).toBeInstanceOf(Date)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', status: { $in: ['pending', 'running'] } }),
      expect.objectContaining({ processedCount: 50, progressPercent: 50 })
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_UPDATED,
      expect.objectContaining({ jobId: 'job-1', processedCount: 50, progressPercent: 50 }),
      { tenantId: null, organizationId: null }
    )
  })

  it('updateProgress — uses explicit progressPercent when provided', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      processedCount: 0,
      totalCount: 100,
      progressPercent: 0,
      startedAt: new Date(),
      meta: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.updateProgress('job-1', { processedCount: 50, progressPercent: 75 }, baseCtx)

    expect(result.progressPercent).toBe(75)
  })

  it('updateProgress — merges meta instead of replacing', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      processedCount: 0,
      totalCount: null,
      progressPercent: 0,
      startedAt: null,
      meta: { existing: 'value' },
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    await service.updateProgress('job-1', { meta: { added: 'new' } }, baseCtx)

    expect(job.meta).toEqual({ existing: 'value', added: 'new' })
  })

  it('keeps internal meta on the stored job but never puts it in an emitted event', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const internalKey = `${PROGRESS_JOB_INTERNAL_META_PREFIX}importResume`
    const cursor = { cursor: 'q=from:(alice@example.com OR bob@example.com)' }
    em.create.mockImplementation((_entity, data) => ({ id: 'job-1', ...data }))
    const service = createProgressService(em as never, eventBus)

    const created = await service.createJob(
      { jobType: 'import', name: 'Import', meta: { channelId: 'channel-1', [internalKey]: cursor } },
      baseCtx,
    )
    expect(created.meta).toEqual({ channelId: 'channel-1', [internalKey]: cursor })

    const running = { id: 'job-1', jobType: 'import', status: 'running', processedCount: 0, totalCount: 10, progressPercent: 0, startedAt: null, meta: { channelId: 'channel-1' } } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(running)
    await service.updateProgress('job-1', { processedCount: 5, meta: { [internalKey]: cursor } }, baseCtx)
    expect(running.meta).toEqual({ channelId: 'channel-1', [internalKey]: cursor })

    em.findOne.mockResolvedValue({ ...running, meta: { channelId: 'channel-1', [internalKey]: cursor } })
    await service.failJob('job-1', { errorMessage: 'Paused by the provider daily quota' }, baseCtx)

    const emitted = eventBus.emit.mock.calls.map((call) => call[0])
    expect(emitted).toEqual(expect.arrayContaining([PROGRESS_EVENTS.JOB_CREATED, PROGRESS_EVENTS.JOB_UPDATED, PROGRESS_EVENTS.JOB_FAILED]))
    for (const [, payload] of eventBus.emit.mock.calls) {
      expect(payload.meta).toEqual({ channelId: 'channel-1' })
      expect(JSON.stringify(payload)).not.toContain('alice@example.com')
    }
  })

  it('toClientProgressMeta — drops only internal keys', () => {
    expect(toClientProgressMeta(null)).toBeNull()
    expect(toClientProgressMeta(undefined)).toBeNull()
    expect(toClientProgressMeta({ channelId: 'c', hiddenFromTopBar: true, [`${PROGRESS_JOB_INTERNAL_META_PREFIX}cursor`]: 'x' })).toEqual({
      channelId: 'c',
      hiddenFromTopBar: true,
    })
  })

  it('updateProgress — returns early without writes when the job is already terminal', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', status: 'cancelled', jobType: 'import' } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.updateProgress('job-1', { processedCount: 10 }, baseCtx)

    expect(result.status).toBe('cancelled')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('updateProgress — stops writing once the job went terminal in another process', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      processedCount: 0,
      totalCount: 100,
      progressPercent: 0,
      startedAt: null,
      meta: null,
    } as unknown as ProgressJob
    const fresh = { id: 'job-1', status: 'failed', jobType: 'import' } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.findOne.mockResolvedValue(fresh)
    em.nativeUpdate.mockResolvedValue(0)

    const service = createProgressService(em as never, eventBus)
    const result = await service.updateProgress('job-1', { processedCount: 10 }, baseCtx)

    expect(result.status).toBe('failed')
    expect(eventBus.emit).not.toHaveBeenCalled()

    // The throttle cache was dropped, so the next call re-reads and hits the terminal
    // guard. A `failed` status may be a stale-sweep false positive, so the guard attempts
    // exactly one revive through the start CAS; when it loses, nothing else is written.
    em.findOneOrFail.mockResolvedValue(fresh)
    em.nativeUpdate.mockClear()
    const second = await service.updateProgress('job-1', { processedCount: 11 }, baseCtx)
    expect(second.status).toBe('failed')
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: { $in: ['pending', 'failed'] } }),
      expect.objectContaining({ status: 'running' }),
    )
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('serializes increments and the terminal flush while an earlier delta is in flight', async () => {
    const em = buildEm()
    const job = { ...baseCtx, id: 'job-1', status: 'running', totalCount: 100, processedCount: 0, progressPercent: 0 }
    em.findOneOrFail.mockImplementation(async () => ({ ...job }))
    em.findOne.mockImplementation(async () => ({ ...job }))
    const service = createProgressService(em as never, { emit: jest.fn() })
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const writing = new Promise<void>((resolve) => { started = resolve })
    em.nativeUpdate.mockImplementation(async (_entity, _filter, update) => {
      if (job.processedCount === 1) {
        started()
        await blocked
      }
      if (update.processedCount) job.processedCount += Number(update.processedCount.sql.split(' + ')[1])
      if (update.status) job.status = update.status
      return 1
    })
    await service.incrementProgress(job.id, 1, baseCtx)
    const first = service.incrementProgress(job.id, 1, baseCtx)
    await writing
    const second = service.incrementProgress(job.id, 1, baseCtx)
    const complete = service.completeJob(job.id, undefined, baseCtx)
    release()
    await Promise.all([first, second, complete])
    expect(job).toMatchObject({ processedCount: 3, status: 'completed' })
  })

  it('retains failed increments once but never retries a committed delta after a reload failure', async () => {
    const em = buildEm()
    const job = { ...baseCtx, id: 'job-1', status: 'running', totalCount: 100, processedCount: 0, progressPercent: 0 }
    em.findOneOrFail.mockResolvedValue(job)
    em.nativeUpdate.mockRejectedValueOnce(new Error('write failed'))
    em.findOne.mockRejectedValueOnce(new Error('reload failed'))
    const service = createProgressService(em as never, { emit: jest.fn() })
    await expect(service.incrementProgress(job.id, 1, baseCtx)).rejects.toThrow('write failed')
    await expect(service.incrementProgress(job.id, 1, baseCtx)).rejects.toThrow('reload failed')
    await service.incrementProgress(job.id, 1, baseCtx)
    expect(em.nativeUpdate.mock.calls.map((call) => call[2].processedCount.sql))
      .toEqual(['processed_count + 1', 'processed_count + 2', 'processed_count + 1'])
  })

  it('incrementProgress — adds delta, persists an atomic SQL increment, emits JOB_UPDATED', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      processedCount: 40,
      totalCount: 100,
      progressPercent: 40,
      startedAt: new Date(Date.now() - 10_000),
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.incrementProgress('job-1', 10, baseCtx)

    expect(result.processedCount).toBe(50)
    expect(result.progressPercent).toBe(50)
    expect(result.heartbeatAt).toBeInstanceOf(Date)
    const [, , data] = em.nativeUpdate.mock.calls[0]
    // Deltas must persist as `processed_count + n`, never as an absolute value that
    // could overwrite a concurrent writer's increments.
    expect(typeof data.processedCount).not.toBe('number')
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_UPDATED,
      expect.objectContaining({ jobId: 'job-1', processedCount: 50, progressPercent: 50 }),
      { tenantId: null, organizationId: null }
    )
  })

  it('incrementProgress — returns and emits the shared database aggregate after a stale-snapshot increment', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const localJob = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      processedCount: 98,
      totalCount: 100,
      progressPercent: 98,
      startedAt: new Date(Date.now() - 10_000),
    } as unknown as ProgressJob
    const databaseJob = { ...localJob, processedCount: 99, progressPercent: 99 }
    em.findOneOrFail.mockResolvedValue(localJob)
    em.nativeUpdate.mockImplementation(async () => {
      databaseJob.processedCount += 1
      databaseJob.progressPercent = 100
      return 1
    })
    em.findOne.mockImplementation(async () => ({ ...databaseJob }) as ProgressJob)

    const service = createProgressService(em as never, eventBus)
    const result = await service.incrementProgress('job-1', 1, baseCtx)

    expect(result.processedCount).toBe(100)
    expect(result.progressPercent).toBe(100)
    const [, , data] = em.nativeUpdate.mock.calls[0]
    expect(typeof data.processedCount).not.toBe('number')
    expect(typeof data.progressPercent).not.toBe('number')
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_UPDATED,
      expect.objectContaining({ jobId: 'job-1', processedCount: 100, progressPercent: 100 }),
      { tenantId: null, organizationId: null }
    )
  })

  it('completeJob — guarded transition to completed, emits JOB_COMPLETED after the write', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      progressPercent: 80,
      etaSeconds: 5,
      tenantId: baseCtx.tenantId,
    } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.completeJob('job-1', { resultSummary: { imported: 100 } }, baseCtx)

    expect(result.status).toBe('completed')
    expect(result.progressPercent).toBe(100)
    expect(result.etaSeconds).toBe(0)
    expect(result.finishedAt).toBeInstanceOf(Date)
    expect(result.resultSummary).toEqual({ imported: 100 })
    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: baseCtx.tenantId }),
      detached
    )
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', status: { $in: ['pending', 'running', 'failed'] } }),
      expect.objectContaining({ status: 'completed', progressPercent: 100 })
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_COMPLETED,
      expect.objectContaining({ jobId: 'job-1', jobType: 'import', tenantId: baseCtx.tenantId }),
      { tenantId: null, organizationId: null }
    )
  })

  it('completeJob — recovers a job wrongly swept as stale (failed → completed)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', jobType: 'import', status: 'failed', tenantId: baseCtx.tenantId } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.completeJob('job-1', undefined, baseCtx)

    expect(result.status).toBe('completed')
    expect(eventBus.emit).toHaveBeenCalledWith(PROGRESS_EVENTS.JOB_COMPLETED, expect.objectContaining({ jobId: 'job-1' }), { tenantId: null, organizationId: null })
  })

  it('completeJob — never overwrites a cancelled job and stays idempotent when already completed', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const cancelled = { id: 'job-1', jobType: 'import', status: 'cancelled' } as ProgressJob
    em.findOne.mockResolvedValue(cancelled)

    const service = createProgressService(em as never, eventBus)
    const result = await service.completeJob('job-1', undefined, baseCtx)

    expect(result.status).toBe('cancelled')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()

    const completed = { id: 'job-2', jobType: 'import', status: 'completed' } as ProgressJob
    em.findOne.mockResolvedValue(completed)
    const second = await service.completeJob('job-2', undefined, baseCtx)
    expect(second.status).toBe('completed')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('completeJob — lost transition race returns the fresh row without emitting', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', jobType: 'import', status: 'running' } as ProgressJob
    const fresh = { id: 'job-1', jobType: 'import', status: 'cancelled' } as ProgressJob
    em.findOne.mockResolvedValueOnce(job).mockResolvedValueOnce(fresh)
    em.nativeUpdate.mockResolvedValue(0)

    const service = createProgressService(em as never, eventBus)
    const result = await service.completeJob('job-1', undefined, baseCtx)

    expect(result.status).toBe('cancelled')
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('failJob — guarded transition to failed, records error, emits JOB_FAILED', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      tenantId: baseCtx.tenantId,
    } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const resultSummary = { affectedCount: 0, failedCount: 2 }
    const result = await service.failJob(
      'job-1',
      { errorMessage: 'Network error', errorStack: 'stack...', resultSummary },
      baseCtx,
    )

    expect(result.status).toBe('failed')
    expect(result.finishedAt).toBeInstanceOf(Date)
    expect(result.errorMessage).toBe('Network error')
    expect(result.errorStack).toBe('stack...')
    expect(result.resultSummary).toEqual(resultSummary)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', status: { $in: ['pending', 'running'] } }),
      expect.objectContaining({ status: 'failed', errorMessage: 'Network error', resultSummary })
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_FAILED,
      expect.objectContaining({ jobId: 'job-1', errorMessage: 'Network error', tenantId: baseCtx.tenantId }),
      { tenantId: null, organizationId: null }
    )
  })

  it('failJobGuarded — runs the transaction guard first and writes the failure in the same transaction', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const job = { id: 'job-1', jobType: 'import', status: 'running', tenantId: baseCtx.tenantId } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)
    const transaction = { nativeUpdate: jest.fn().mockResolvedValue(1) }
    const forked = { transactional: jest.fn(async (work: (trx: unknown) => Promise<unknown>) => work(transaction)) }
    em.fork.mockReturnValue(forked)
    const guard = jest.fn(async () => undefined)

    const service = createProgressService(em as never, eventBus)
    const result = await service.failJobGuarded!('job-1', { errorMessage: 'provider error' }, baseCtx, guard)

    expect(result.status).toBe('failed')
    expect(em.fork).toHaveBeenCalledWith({ clear: true })
    expect(guard).toHaveBeenCalledWith(transaction)
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(transaction.nativeUpdate.mock.invocationCallOrder[0])
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('failJobGuarded — writes nothing and rethrows when the transaction guard throws', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.findOne.mockResolvedValue({ id: 'job-1', jobType: 'import', status: 'running', tenantId: baseCtx.tenantId } as unknown as ProgressJob)
    const transaction = { nativeUpdate: jest.fn().mockResolvedValue(1) }
    em.fork.mockReturnValue({ transactional: jest.fn(async (work: (trx: unknown) => Promise<unknown>) => work(transaction)) })
    const refused = new Error('[internal] precondition failed')

    const service = createProgressService(em as never, eventBus)
    await expect(
      service.failJobGuarded!('job-1', { errorMessage: 'provider error' }, baseCtx, async () => {
        throw refused
      }),
    ).rejects.toBe(refused)
    expect(transaction.nativeUpdate).not.toHaveBeenCalled()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('failJob — no-ops on terminal jobs (no overwrite of completed/cancelled outcomes)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', jobType: 'import', status: 'completed' } as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.failJob('job-1', { errorMessage: 'late failure' }, baseCtx)

    expect(result.status).toBe('completed')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('cancelJob (pending) — atomically transitions to cancelled', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'pending',
      cancellable: true,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.cancelJob('job-1', baseCtx)

    expect(result.status).toBe('cancelled')
    expect(result.finishedAt).toBeInstanceOf(Date)
    expect(result.cancelRequestedAt).toBeInstanceOf(Date)
    expect(result.cancelledByUserId).toBe(baseCtx.userId)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', cancellable: true, status: 'pending' }),
      expect.objectContaining({ status: 'cancelled' })
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_CANCELLED,
      expect.objectContaining({ jobId: 'job-1', tenantId: baseCtx.tenantId }),
      { tenantId: null, organizationId: null }
    )
  })

  it('cancelJob (running) — sets cancelRequestedAt but keeps running status', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      cancellable: true,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.nativeUpdate.mockResolvedValueOnce(0).mockResolvedValueOnce(1)

    const service = createProgressService(em as never, eventBus)
    const result = await service.cancelJob('job-1', baseCtx)

    expect(result.status).toBe('running')
    expect(result.cancelRequestedAt).toBeInstanceOf(Date)
    expect(result.cancelledByUserId).toBe(baseCtx.userId)
    expect(result.finishedAt).toBeUndefined()
    expect(em.nativeUpdate).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', cancellable: true, status: 'running' }),
      expect.not.objectContaining({ status: expect.anything() })
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_CANCELLED,
      expect.objectContaining({ jobId: 'job-1' }),
      { tenantId: null, organizationId: null }
    )
  })

  it('cancelJob — returns the job untouched when it already finished (benign click race)', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', jobType: 'import', status: 'completed', cancellable: true } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.cancelJob('job-1', baseCtx)

    expect(result.status).toBe('completed')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('cancelJob — throws for an active non-cancellable job', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', jobType: 'import', status: 'running', cancellable: false } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    await expect(service.cancelJob('job-1', baseCtx)).rejects.toThrow('not cancellable')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })

  it('cancelJob — lost race against a terminal transition returns the fresh row without emitting', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', jobType: 'import', status: 'pending', cancellable: true } as ProgressJob
    const fresh = { id: 'job-1', jobType: 'import', status: 'completed', cancellable: true } as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.findOne.mockResolvedValue(fresh)
    em.nativeUpdate.mockResolvedValue(0)

    const service = createProgressService(em as never, eventBus)
    const result = await service.cancelJob('job-1', baseCtx)

    expect(result.status).toBe('completed')
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('markCancelled — finalizes running jobs as cancelled', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      tenantId: baseCtx.tenantId,
    } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.markCancelled('job-1', baseCtx)

    expect(result.status).toBe('cancelled')
    expect(result.cancelRequestedAt).toBeInstanceOf(Date)
    expect(result.finishedAt).toBeInstanceOf(Date)
    expect(result.etaSeconds).toBe(0)
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', status: { $in: ['pending', 'running', 'failed'] } }),
      expect.objectContaining({ status: 'cancelled' })
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_CANCELLED,
      expect.objectContaining({ jobId: 'job-1', tenantId: baseCtx.tenantId }),
      { tenantId: null, organizationId: null }
    )
  })

  it('markCancelled — preserves the original cancel requester', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const requestedAt = new Date(Date.now() - 5000)
    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      cancelRequestedAt: requestedAt,
      cancelledByUserId: 'original-user',
      tenantId: baseCtx.tenantId,
    } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.markCancelled('job-1', baseCtx)

    expect(result.cancelRequestedAt).toBe(requestedAt)
    expect(result.cancelledByUserId).toBe('original-user')
  })

  it('markCancelled — leaves completed jobs alone', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', jobType: 'import', status: 'completed' } as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.markCancelled('job-1', baseCtx)

    expect(result.status).toBe('completed')
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('markStaleJobsFailed — per-row guarded update, emits only after the write wins', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const staleJob1 = { id: 'stale-1', jobType: 'export', status: 'running', tenantId: baseCtx.tenantId } as unknown as ProgressJob
    const staleJob2 = { id: 'stale-2', jobType: 'import', status: 'running', tenantId: baseCtx.tenantId } as unknown as ProgressJob
    em.find.mockResolvedValueOnce([staleJob1, staleJob2]).mockResolvedValueOnce([])

    const service = createProgressService(em as never, eventBus)
    const count = await service.markStaleJobsFailed(baseCtx.tenantId, 60)

    expect(count).toBe(2)
    expect(staleJob1.status).toBe('failed')
    expect(staleJob1.finishedAt).toBeInstanceOf(Date)
    expect(staleJob1.errorMessage).toContain('no heartbeat for 60 seconds')
    expect(staleJob2.status).toBe('failed')
    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: baseCtx.tenantId,
        status: 'running',
        $or: [
          { heartbeatAt: { $lt: expect.any(Date) } },
          {
            heartbeatAt: null,
            startedAt: { $lt: expect.any(Date) },
          },
        ],
      }),
      detached
    )
    // The per-row update re-checks the staleness condition so a heartbeat landing
    // between SELECT and UPDATE aborts the failure.
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'stale-1', status: 'running', $or: expect.any(Array) }),
      expect.objectContaining({ status: 'failed' })
    )
    expect(eventBus.emit).toHaveBeenCalledTimes(2)
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_FAILED,
      expect.objectContaining({ jobId: 'stale-1', stale: true }),
      { tenantId: null, organizationId: null }
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_FAILED,
      expect.objectContaining({ jobId: 'stale-2', stale: true }),
      { tenantId: null, organizationId: null }
    )
  })

  it('markStaleJobsFailed — a concurrent sweeper that lost the row emits nothing for it', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const staleJob1 = { id: 'stale-1', jobType: 'export', status: 'running', tenantId: baseCtx.tenantId } as unknown as ProgressJob
    const staleJob2 = { id: 'stale-2', jobType: 'import', status: 'running', tenantId: baseCtx.tenantId } as unknown as ProgressJob
    em.find.mockResolvedValueOnce([staleJob1, staleJob2]).mockResolvedValueOnce([])
    em.nativeUpdate.mockResolvedValueOnce(0).mockResolvedValueOnce(1)

    const service = createProgressService(em as never, eventBus)
    const count = await service.markStaleJobsFailed(baseCtx.tenantId, 60)

    expect(count).toBe(1)
    expect(staleJob1.status).toBe('running')
    expect(eventBus.emit).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_FAILED,
      expect.objectContaining({ jobId: 'stale-2' }),
      { tenantId: null, organizationId: null }
    )
  })

  it('markStaleJobsFailed — sweeps pending jobs that never started', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const orphan = { id: 'orphan-1', jobType: 'import', status: 'pending', tenantId: baseCtx.tenantId } as unknown as ProgressJob
    em.find.mockResolvedValueOnce([]).mockResolvedValueOnce([orphan])

    const service = createProgressService(em as never, eventBus)
    const count = await service.markStaleJobsFailed(baseCtx.tenantId, 60)

    expect(count).toBe(1)
    expect(orphan.status).toBe('failed')
    expect(orphan.errorMessage).toContain(`never started within ${STALE_PENDING_TIMEOUT_SECONDS} seconds`)
    expect(em.find).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: baseCtx.tenantId,
        status: 'pending',
        createdAt: { $lt: expect.any(Date) },
      }),
      detached
    )
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'orphan-1', status: 'pending' }),
      expect.objectContaining({ status: 'failed' })
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_FAILED,
      expect.objectContaining({ jobId: 'orphan-1', stale: true }),
      { tenantId: null, organizationId: null }
    )
  })

  it('isCancellationRequested — returns true when cancelRequestedAt is set for matching tenant', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      tenantId: baseCtx.tenantId,
      cancelRequestedAt: new Date(),
    } as unknown as ProgressJob
    mockFindOneWithDecryption.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.isCancellationRequested('job-1', baseCtx.tenantId)

    expect(result).toBe(true)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      forkEm,
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: baseCtx.tenantId }),
      detached
    )
  })

  // The sync engine polls this from the same keepalive timer that heartbeats, and that timer
  // spans the per-batch consumer body — where `commitBatchProgress` holds the shared EM inside
  // `em.begin()`/`em.commit()`. An unawaited poll on that EM would issue a SELECT into the open
  // transaction and interleave with its UnitOfWork, which is the failure `withAtomicFlush` cannot
  // guard against because its phase model assumes nothing else touches the EM (#5370).
  it('isCancellationRequested — reads on a forked EM so timer polling never joins a producer transaction', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    mockFindOneWithDecryption.mockResolvedValue(null)

    const service = createProgressService(em as never, { emit: jest.fn() })
    await service.isCancellationRequested('job-1', baseCtx.tenantId)

    expect(em.fork).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption.mock.calls[0][0]).toBe(forkEm)
    expect(mockFindOneWithDecryption.mock.calls[0][0]).not.toBe(em)
  })

  it('isCancellationRequested — bypasses the identity map so worker polling sees fresh state', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    mockFindOneWithDecryption.mockResolvedValue(null)

    const service = createProgressService(em as never, eventBus)
    await service.isCancellationRequested('job-1', baseCtx.tenantId)

    const options = mockFindOneWithDecryption.mock.calls[0][3]
    expect(options).toEqual(expect.objectContaining({ disableIdentityMap: true }))
  })

  it('isCancellationRequested — returns false when job belongs to a different tenant', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    mockFindOneWithDecryption.mockResolvedValue(null)

    const service = createProgressService(em as never, eventBus)
    const result = await service.isCancellationRequested('job-1', 'other-tenant-id')

    expect(result).toBe(false)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      forkEm,
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: 'other-tenant-id' }),
      detached
    )
  })

  it('isCancellationRequested — returns false when cancelRequestedAt is null', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      tenantId: baseCtx.tenantId,
      cancelRequestedAt: null,
    } as unknown as ProgressJob
    mockFindOneWithDecryption.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.isCancellationRequested('job-1', baseCtx.tenantId)

    expect(result).toBe(false)
  })

  it('getRecentlyCompletedJobs — queries completed/failed jobs with tenant scope', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const completedJob = { id: 'done-1', status: 'completed', tenantId: baseCtx.tenantId } as unknown as ProgressJob
    em.find.mockResolvedValue([completedJob])

    const service = createProgressService(em as never, eventBus)
    const result = await service.getRecentlyCompletedJobs(baseCtx)

    expect(result).toEqual([completedJob])
    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: baseCtx.tenantId,
        status: { $in: ['completed', 'failed'] },
        parentJobId: null,
      }),
      expect.objectContaining({ orderBy: { finishedAt: 'DESC' }, limit: 10 })
    )
  })
})

describe('progress service — organization scoping (#2930)', () => {
  const orgCtx = {
    tenantId: '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e',
    organizationId: 'b1d0c2a4-1111-4e53-9df1-42e95bd8d999',
    userId: '2d4a4c33-9c4b-4e39-8e15-0a3cd9a7f432',
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockFindOneWithDecryption.mockReset()
  })

  it('getJob — scopes the lookup by organizationId when ctx provides one', async () => {
    const em = buildEm()
    const job = { id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn() })
    await service.getJob('job-1', orgCtx)

    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId })
    )
  })

  it('getJob — omits organizationId when ctx has none (superadmin/system)', async () => {
    const em = buildEm()
    em.findOne.mockResolvedValue(null)

    const service = createProgressService(em as never, { emit: jest.fn() })
    await service.getJob('job-1', { ...orgCtx, organizationId: null })

    const filter = em.findOne.mock.calls[0][1]
    expect(filter).not.toHaveProperty('organizationId')
    expect(filter).toMatchObject({ id: 'job-1', tenantId: orgCtx.tenantId })
  })

  it('list/detail reads use the resolved finite organization-id set', async () => {
    const em = buildEm()
    em.find.mockResolvedValue([])
    em.findOne.mockResolvedValue(null)
    const resolvedCtx = {
      ...orgCtx,
      organizationId: null,
      organizationIds: ['org-allowed', 'org-child'],
    }

    const service = createProgressService(em as never, { emit: jest.fn() })
    await service.getActiveJobs(resolvedCtx)
    await service.getRecentlyCompletedJobs(resolvedCtx)
    await service.getJob('job-1', resolvedCtx)

    for (const call of em.find.mock.calls) {
      expect(call[1]).toEqual(expect.objectContaining({
        tenantId: orgCtx.tenantId,
        organizationId: { $in: ['org-allowed', 'org-child'] },
      }))
    }
    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: 'job-1',
        tenantId: orgCtx.tenantId,
        organizationId: { $in: ['org-allowed', 'org-child'] },
      }),
    )
  })

  it('filters both lists by ownership or a managed organization before applying row limits', async () => {
    const em = buildEm()
    em.find.mockResolvedValue([])
    const userId = '00000000-0000-4000-8000-000000000001'
    const ctx = {
      ...orgCtx,
      organizationIds: ['org-allowed', 'org-child'],
      listViewer: { userId, managedOrganizationIds: ['org-child'], canManageWithoutOrganization: false },
    }
    const service = createProgressService(em as never, { emit: jest.fn() })

    await service.getActiveJobs(ctx)
    await service.getRecentlyCompletedJobs(ctx)

    const filter = expect.objectContaining({
      tenantId: ctx.tenantId,
      organizationId: { $in: ctx.organizationIds },
      $or: [{ startedByUserId: userId }, { organizationId: { $in: ['org-child'] } }],
    })
    expect(em.find).toHaveBeenNthCalledWith(1, expect.anything(), filter, expect.objectContaining({ limit: 50 }))
    expect(em.find).toHaveBeenNthCalledWith(2, expect.anything(), filter, expect.objectContaining({ limit: 10 }))
  })

  it('does not use an API-key subject as a UUID in the ownership filter', async () => {
    const em = buildEm()
    em.find.mockResolvedValue([])
    const service = createProgressService(em as never, { emit: jest.fn() })
    const listViewer = { userId: 'api_key:key', managedOrganizationIds: [], canManageWithoutOrganization: false }

    await service.getActiveJobs({ ...orgCtx, listViewer })

    expect(em.find.mock.calls[0][1]).toMatchObject({ id: { $in: [] } })
  })

  it('explicit empty organization scope remains a deny-all predicate on every list/detail read', async () => {
    const em = buildEm()
    em.find.mockResolvedValue([])
    em.findOne.mockResolvedValue(null)
    const deniedCtx = { ...orgCtx, organizationId: null, organizationIds: [] }

    const service = createProgressService(em as never, { emit: jest.fn() })
    await service.getActiveJobs(deniedCtx)
    await service.getRecentlyCompletedJobs(deniedCtx)
    await service.getJob('job-1', deniedCtx)

    for (const call of em.find.mock.calls) {
      expect(call[1]).toEqual(expect.objectContaining({ organizationId: { $in: [] } }))
    }
    expect(em.findOne.mock.calls[0][1]).toEqual(expect.objectContaining({ organizationId: { $in: [] } }))
  })

  it('updateProgress — scopes the lookup by organizationId when ctx provides one', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'running', processedCount: 0, totalCount: null, startedAt: null, meta: null } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.updateProgress('job-1', { processedCount: 1 }, orgCtx)

    expect(em.findOneOrFail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      detached
    )
  })

  it('updateProgress — scopes the guarded write by organizationId', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'running', processedCount: 0, totalCount: null, startedAt: null, meta: null } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.updateProgress('job-1', { processedCount: 1 }, orgCtx)

    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      expect.anything()
    )
  })

  it('updateProgress — keeps explicit empty scope on both lookup and guarded write', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'running', processedCount: 0, totalCount: null, startedAt: null, meta: null } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.updateProgress('job-1', { processedCount: 1 }, {
      ...orgCtx,
      organizationId: null,
      organizationIds: [],
    })

    expect(em.findOneOrFail.mock.calls[0][1]).toEqual(expect.objectContaining({ organizationId: { $in: [] } }))
    expect(em.nativeUpdate.mock.calls[0][1]).toEqual(expect.objectContaining({ organizationId: { $in: [] } }))
  })

  it('cancelJob — scopes the lookup by organizationId when ctx provides one', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'pending', cancellable: true } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.cancelJob('job-1', orgCtx)

    expect(em.findOneOrFail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      detached
    )
    expect(em.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: 'job-1',
        tenantId: orgCtx.tenantId,
        organizationId: orgCtx.organizationId,
        cancellable: true,
        status: 'pending',
      }),
      expect.anything()
    )
  })

  it('cancelJob — keeps explicit empty scope on both lookup and guarded write', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'pending', cancellable: true } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.cancelJob('job-1', {
      ...orgCtx,
      organizationId: null,
      organizationIds: [],
    })

    expect(em.findOneOrFail.mock.calls[0][1]).toEqual(expect.objectContaining({ organizationId: { $in: [] } }))
    expect(em.nativeUpdate.mock.calls[0][1]).toEqual(expect.objectContaining({ organizationId: { $in: [] } }))
  })
})

describe('progress service — worker lifecycle organization scoping (#3284)', () => {
  const orgCtx = {
    tenantId: '7f4c85ef-f8f7-4e53-9df1-42e95bd8d48e',
    organizationId: 'b1d0c2a4-1111-4e53-9df1-42e95bd8d999',
    userId: '2d4a4c33-9c4b-4e39-8e15-0a3cd9a7f432',
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockFindOneWithDecryption.mockReset()
  })

  it('startJob — scopes the lookup by organizationId when ctx provides one', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'pending', jobType: 'import' } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.startJob('job-1', orgCtx)

    expect(em.findOneOrFail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      detached
    )
  })

  it('incrementProgress — scopes the lookup by organizationId when ctx provides one', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'running', processedCount: 0, totalCount: null, startedAt: null } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.incrementProgress('job-1', 1, orgCtx)

    expect(em.findOneOrFail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      detached
    )
  })

  it('completeJob — scopes the lookup by organizationId when ctx provides one', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'running', jobType: 'import' } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.completeJob('job-1', undefined, orgCtx)

    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      detached
    )
  })

  it('failJob — scopes the lookup by organizationId when ctx provides one', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'running', jobType: 'import' } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.failJob('job-1', { errorMessage: 'boom' }, orgCtx)

    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      detached
    )
  })

  it('markCancelled — scopes the lookup by organizationId when ctx provides one', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'running', jobType: 'import' } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.markCancelled('job-1', orgCtx)

    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      detached
    )
  })

  it('lifecycle lookups omit organizationId when ctx has none (system/superadmin)', async () => {
    const em = buildEm()
    const job = { id: 'job-1', status: 'running', jobType: 'import' } as unknown as ProgressJob
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.completeJob('job-1', undefined, { ...orgCtx, organizationId: null })

    const filter = em.findOne.mock.calls[0][1]
    expect(filter).not.toHaveProperty('organizationId')
    expect(filter).toMatchObject({ id: 'job-1', tenantId: orgCtx.tenantId })
  })

  it('isCancellationRequested — scopes the lookup by organizationId when provided', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    mockFindOneWithDecryption.mockResolvedValue({ id: 'job-1', cancelRequestedAt: new Date() } as unknown as ProgressJob)

    const service = createProgressService(em as never, { emit: jest.fn() })
    const result = await service.isCancellationRequested('job-1', orgCtx.tenantId, orgCtx.organizationId)

    expect(result).toBe(true)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      forkEm,
      expect.anything(),
      expect.objectContaining({ id: 'job-1', tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId }),
      detached
    )
  })

  it('isCancellationRequested — stays tenant-wide when no organizationId is provided', async () => {
    const em = buildEm()
    mockFindOneWithDecryption.mockResolvedValue(null)

    const service = createProgressService(em as never, { emit: jest.fn() })
    await service.isCancellationRequested('job-1', orgCtx.tenantId)

    const filter = mockFindOneWithDecryption.mock.calls[0][2]
    expect(filter).not.toHaveProperty('organizationId')
    expect(filter).toMatchObject({ id: 'job-1', tenantId: orgCtx.tenantId })
  })

  it('isCancellationRequested — preserves an explicit empty organization scope', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    mockFindOneWithDecryption.mockResolvedValue(null)

    const service = createProgressService(em as never, { emit: jest.fn() })
    await service.isCancellationRequested('job-1', orgCtx.tenantId, null, [])

    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual(expect.objectContaining({
      id: 'job-1',
      tenantId: orgCtx.tenantId,
      organizationId: { $in: [] },
    }))
  })

  it('markStaleJobsFailed — scopes the lookup by organizationId when provided', async () => {
    const em = buildEm()
    em.find.mockResolvedValue([])

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.markStaleJobsFailed(orgCtx.tenantId, 60, orgCtx.organizationId)

    expect(em.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: orgCtx.tenantId, organizationId: orgCtx.organizationId, status: 'running' }),
      detached
    )
  })

  it('markStaleJobsFailed — stays tenant-wide when no organizationId is provided (system cleanup)', async () => {
    const em = buildEm()
    em.find.mockResolvedValue([])

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.markStaleJobsFailed(orgCtx.tenantId, 60)

    const filter = em.find.mock.calls[0][1]
    expect(filter).not.toHaveProperty('organizationId')
    expect(filter).toMatchObject({ tenantId: orgCtx.tenantId, status: 'running' })
  })

  it('markStaleJobsFailed — preserves an explicit empty organization scope', async () => {
    const em = buildEm()
    em.find.mockResolvedValue([])

    const service = createProgressService(em as never, { emit: jest.fn().mockResolvedValue(undefined) })
    await service.markStaleJobsFailed(orgCtx.tenantId, 60, null, [])

    expect(em.find).toHaveBeenCalledTimes(2)
    for (const call of em.find.mock.calls) {
      expect(call[1]).toEqual(expect.objectContaining({
        tenantId: orgCtx.tenantId,
        organizationId: { $in: [] },
      }))
    }
  })
})

describe('progress service — broadcast coalescing (#2972)', () => {
  const originalInterval = process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS

  afterEach(() => {
    if (originalInterval === undefined) {
      delete process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS
    } else {
      process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = originalInterval
    }
    jest.restoreAllMocks()
  })

  const buildRunningJob = (overrides: Partial<ProgressJob> = {}) =>
    ({
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      tenantId: baseCtx.tenantId,
      processedCount: 0,
      totalCount: 1000,
      progressPercent: 0,
      startedAt: new Date(Date.now() - 10_000),
      meta: null,
      ...overrides,
    }) as unknown as ProgressJob

  const authorizedCtx = {
    tenantId: 'tenant-allowed',
    organizationId: 'org-allowed',
    organizationIds: ['org-allowed'],
  }

  const unauthorizedReuseCases: Array<[string, ProgressServiceContext]> = [
    ['mismatched tenant', {
      tenantId: 'tenant-denied',
      organizationId: 'org-allowed',
      organizationIds: ['org-allowed'],
    }],
    ['mismatched finite organization set', {
      tenantId: 'tenant-allowed',
      organizationId: 'org-denied',
      organizationIds: ['org-denied'],
    }],
    ['explicit empty organization scope', {
      tenantId: 'tenant-allowed',
      organizationId: null,
      organizationIds: [],
    }],
  ]

  const permittedReuseCases: Array<[string, ProgressServiceContext]> = [
    ['omitted organizationIds with the exact legacy organization', {
      tenantId: 'tenant-allowed',
      organizationId: 'org-allowed',
    }],
    ['omitted legacy organization scope', {
      tenantId: 'tenant-allowed',
    }],
    ['explicit-null unrestricted organization scope', {
      tenantId: 'tenant-allowed',
      organizationId: null,
      organizationIds: null,
    }],
  ]

  describe.each(['updateProgress', 'incrementProgress'] as const)('%s cached scope enforcement', (operation) => {
    it.each(unauthorizedReuseCases)('rejects %s without returning or mutating the cached job', async (_scenario, deniedCtx) => {
      process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = '1000'
      const em = buildEm()
      const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
      const job = buildRunningJob({
        tenantId: authorizedCtx.tenantId,
        organizationId: authorizedCtx.organizationId,
      })
      em.findOneOrFail.mockResolvedValue(job)

      const service = createProgressService(em as never, eventBus)
      if (operation === 'updateProgress') {
        await service.updateProgress('job-1', { processedCount: 1 }, authorizedCtx)
      } else {
        await service.incrementProgress('job-1', 1, authorizedCtx)
      }

      const authorizedCount = job.processedCount
      em.findOne.mockClear()
      em.nativeUpdate.mockClear()
      eventBus.emit.mockClear()

      const deniedCall = operation === 'updateProgress'
        ? service.updateProgress('job-1', { processedCount: 2 }, deniedCtx)
        : service.incrementProgress('job-1', 1, deniedCtx)

      await expect(deniedCall).rejects.toThrow('[internal] Progress job job-1 not found')
      expect(job.processedCount).toBe(authorizedCount)
      expect(em.findOneOrFail).toHaveBeenCalledTimes(1)
      expect(em.findOne).not.toHaveBeenCalled()
      expect(em.nativeUpdate).not.toHaveBeenCalled()
      expect(eventBus.emit).not.toHaveBeenCalled()
    })

    it.each(permittedReuseCases)('reuses the cached job for %s', async (_scenario, permittedCtx) => {
      process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = '1000'
      const em = buildEm()
      const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
      const job = buildRunningJob({
        tenantId: authorizedCtx.tenantId,
        organizationId: authorizedCtx.organizationId,
      })
      em.findOneOrFail.mockResolvedValue(job)

      const service = createProgressService(em as never, eventBus)
      if (operation === 'updateProgress') {
        await service.updateProgress('job-1', { processedCount: 1 }, authorizedCtx)
        await service.updateProgress('job-1', { processedCount: 2 }, permittedCtx)
        expect(job.processedCount).toBe(2)
      } else {
        await service.incrementProgress('job-1', 1, authorizedCtx)
        await service.incrementProgress('job-1', 1, permittedCtx)
        expect(job.processedCount).toBe(2)
      }

      expect(em.findOneOrFail).toHaveBeenCalledTimes(1)
    })
  })

  it('coalesces rapid successive updates within the interval into a single write + broadcast', async () => {
    process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = '1000'
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const job = buildRunningJob()
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    await service.updateProgress('job-1', { processedCount: 1 }, baseCtx)
    await service.updateProgress('job-1', { processedCount: 2 }, baseCtx)
    await service.updateProgress('job-1', { processedCount: 3 }, baseCtx)

    // Leading edge broadcasts once; the sub-percent follow-ups stay buffered.
    expect(eventBus.emit).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    // The job is cached after the first load, so no repeat SELECT per record.
    expect(em.findOneOrFail).toHaveBeenCalledTimes(1)
    // In-memory state still reflects the latest buffered update for the return contract.
    expect(job.processedCount).toBe(3)
  })

  it('re-broadcasts within the interval when progressPercent advances by >= 1', async () => {
    process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = '1000'
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const job = buildRunningJob({ totalCount: 100 })
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    await service.updateProgress('job-1', { processedCount: 0 }, baseCtx)
    await service.updateProgress('job-1', { processedCount: 1 }, baseCtx)

    expect(eventBus.emit).toHaveBeenCalledTimes(2)
    expect(eventBus.emit).toHaveBeenLastCalledWith(
      PROGRESS_EVENTS.JOB_UPDATED,
      expect.objectContaining({ jobId: 'job-1', processedCount: 1, progressPercent: 1 }),
      { tenantId: null, organizationId: null }
    )
  })

  it('restores per-update emission when OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS=0', async () => {
    process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = '0'
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const job = buildRunningJob()
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    await service.updateProgress('job-1', { processedCount: 1 }, baseCtx)
    await service.updateProgress('job-1', { processedCount: 2 }, baseCtx)

    expect(eventBus.emit).toHaveBeenCalledTimes(2)
    expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
  })

  it('persists heartbeats even when the broadcast interval suppresses emission', async () => {
    // A broadcast interval far above the stale-job timeout must never starve the
    // database of heartbeats — persistence is capped at HEARTBEAT_INTERVAL_MS.
    process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = String(10 * 60 * 1000)
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const job = buildRunningJob({ totalCount: null })
    em.findOneOrFail.mockResolvedValue(job)

    let nowMs = Date.now()
    jest.spyOn(Date, 'now').mockImplementation(() => nowMs)

    const service = createProgressService(em as never, eventBus)
    await service.updateProgress('job-1', { processedCount: 1 }, baseCtx) // leading edge: persist + broadcast
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).toHaveBeenCalledTimes(1)

    nowMs += 6000 // beyond HEARTBEAT_INTERVAL_MS, far below the broadcast interval
    await service.updateProgress('job-1', { processedCount: 2 }, baseCtx)

    expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
    expect(eventBus.emit).toHaveBeenCalledTimes(1)
  })

  it('flushes buffered progress into the terminal completeJob event', async () => {
    process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = '1000'
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const job = buildRunningJob({ tenantId: baseCtx.tenantId })
    em.findOneOrFail.mockResolvedValue(job)
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    await service.updateProgress('job-1', { processedCount: 5 }, baseCtx) // leading edge broadcast
    await service.updateProgress('job-1', { processedCount: 7 }, baseCtx) // buffered, not broadcast

    expect(eventBus.emit).toHaveBeenCalledTimes(1)

    await service.completeJob('job-1', { resultSummary: { imported: 7 } }, baseCtx)

    expect(job.processedCount).toBe(7)
    expect(job.status).toBe('completed')
    expect(em.nativeUpdate).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'job-1' }),
      expect.objectContaining({ status: 'completed', processedCount: 7 })
    )
    expect(eventBus.emit).toHaveBeenLastCalledWith(
      PROGRESS_EVENTS.JOB_COMPLETED,
      expect.objectContaining({ jobId: 'job-1', processedCount: 7, progressPercent: 100 }),
      { tenantId: null, organizationId: null }
    )
  })
})

describe('calculateProgressPercent', () => {
  it('returns correct percentage', () => {
    expect(calculateProgressPercent(50, 100)).toBe(50)
    expect(calculateProgressPercent(1, 3)).toBe(33)
    expect(calculateProgressPercent(2, 3)).toBe(67)
  })

  it('clamps at 100', () => {
    expect(calculateProgressPercent(150, 100)).toBe(100)
  })

  it('returns 0 for null or zero totalCount', () => {
    expect(calculateProgressPercent(50, null)).toBe(0)
    expect(calculateProgressPercent(50, 0)).toBe(0)
  })
})

describe('calculateEta', () => {
  it('returns null when processedCount is zero', () => {
    expect(calculateEta(0, 100, new Date())).toBeNull()
  })

  it('returns null when totalCount is zero', () => {
    expect(calculateEta(50, 0, new Date())).toBeNull()
  })

  it('calculates remaining seconds correctly', () => {
    const startedAt = new Date(Date.now() - 10_000)
    const eta = calculateEta(50, 100, startedAt)

    expect(eta).not.toBeNull()
    expect(eta!).toBeGreaterThan(0)
    expect(eta!).toBeLessThanOrEqual(11)
  })
})

describe('progress service — stale-sweep recovery (GSM-314)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('touchJobHeartbeat — bumps only heartbeatAt/updatedAt on a forked EM, no events', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const service = createProgressService(em as never, eventBus)
    await service.touchJobHeartbeat!('job-1', baseCtx)

    expect(forkEm.nativeUpdate).toHaveBeenCalledTimes(1)
    const [, filter, data] = forkEm.nativeUpdate.mock.calls[0]
    expect(filter).toEqual(
      expect.objectContaining({ id: 'job-1', tenantId: baseCtx.tenantId, status: { $in: ['pending', 'running'] } }),
    )
    // Heartbeats must never touch counters or status — only liveness columns.
    expect(Object.keys(data).sort()).toEqual(['heartbeatAt', 'updatedAt'])
    expect(forkEm.findOne).not.toHaveBeenCalled()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('touchJobHeartbeat — revives a falsely-swept failed job through the start CAS and emits JOB_STARTED', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const startedAt = new Date(Date.now() - 3_600_000)
    forkEm.nativeUpdate.mockResolvedValueOnce(0).mockResolvedValueOnce(1)
    forkEm.findOne.mockResolvedValue({
      id: 'job-1',
      jobType: 'data_sync:import',
      status: 'failed',
      processedCount: 200,
      progressPercent: 0,
      startedAt,
      errorMessage: staleSweptError,
      organizationId: null,
    } as unknown as ProgressJob)

    const service = createProgressService(em as never, eventBus)
    await service.touchJobHeartbeat!('job-1', baseCtx)

    expect(forkEm.findOne).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: 'job-1' }), detached)
    expect(forkEm.nativeUpdate).toHaveBeenCalledTimes(2)
    expect(forkEm.nativeUpdate).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      reviveFilter,
      // The original startedAt must survive: processedCount is absolute across deliveries,
      // so restarting the clock would report seconds left for an hour of remaining work.
      expect.objectContaining({ status: 'running', finishedAt: null, errorMessage: null, startedAt }),
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_STARTED,
      expect.objectContaining({ jobId: 'job-1', status: 'running', tenantId: baseCtx.tenantId }),
      { tenantId: null, organizationId: null },
    )
  })

  it('touchJobHeartbeat — never revives completed/cancelled or missing jobs', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const service = createProgressService(em as never, eventBus)

    forkEm.nativeUpdate.mockResolvedValueOnce(0)
    forkEm.findOne.mockResolvedValueOnce({ id: 'job-1', status: 'completed' } as ProgressJob)
    await service.touchJobHeartbeat!('job-1', baseCtx)
    expect(forkEm.nativeUpdate).toHaveBeenCalledTimes(1)

    forkEm.nativeUpdate.mockResolvedValueOnce(0)
    forkEm.findOne.mockResolvedValueOnce(null)
    await service.touchJobHeartbeat!('job-1', baseCtx)
    expect(forkEm.nativeUpdate).toHaveBeenCalledTimes(2)

    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('updateProgress — revives a cached failed job, then applies the update', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'data_sync:import',
      status: 'failed',
      processedCount: 200,
      totalCount: null,
      progressPercent: 0,
      startedAt: null,
      errorMessage: staleSweptError,
      meta: null,
      organizationId: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.updateProgress('job-1', { processedCount: 300 }, baseCtx)

    expect(result.status).toBe('running')
    expect(result.processedCount).toBe(300)
    expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
    expect(em.nativeUpdate).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      reviveFilter,
      expect.objectContaining({ status: 'running' }),
    )
    expect(em.nativeUpdate).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ status: { $in: ['pending', 'running'] } }),
      expect.objectContaining({ processedCount: 300 }),
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_STARTED,
      expect.objectContaining({ jobId: 'job-1', status: 'running' }),
      { tenantId: null, organizationId: null },
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_UPDATED,
      expect.objectContaining({ jobId: 'job-1', processedCount: 300 }),
      { tenantId: null, organizationId: null },
    )
  })

  it('updateProgress — preserves startedAt across a revive so the ETA stays honest', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    // 200 of 2000 records in an hour: ~9h left. Restarting the clock on revive would
    // divide 200 by a few milliseconds and report the job as nearly done.
    const startedAt = new Date(Date.now() - 3_600_000)
    const job = {
      id: 'job-1',
      jobType: 'data_sync:import',
      status: 'failed',
      processedCount: 200,
      totalCount: 2000,
      progressPercent: 10,
      startedAt,
      errorMessage: staleSweptError,
      meta: null,
      organizationId: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.updateProgress('job-1', { processedCount: 210 }, baseCtx)

    expect(result.status).toBe('running')
    expect(result.startedAt).toBe(startedAt)
    expect(em.nativeUpdate).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      reviveFilter,
      expect.objectContaining({ startedAt }),
    )
    expect(result.etaSeconds).toBeGreaterThan(3600)
  })

  it('updateProgress — never revives a genuine failure, so its diagnostics survive', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'data_sync:import',
      status: 'failed',
      processedCount: 10,
      errorMessage: 'Akeneo returned 500 for /api/rest/v1/products',
      errorStack: 'Error: Akeneo returned 500\n    at fetchPage',
      organizationId: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.nativeUpdate = buildStaleAwareNativeUpdate(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.updateProgress('job-1', { processedCount: 11 }, baseCtx)

    // A concurrent buffered writer must not resurrect the job and erase why it died.
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toBe('Akeneo returned 500 for /api/rest/v1/products')
    expect(result.errorStack).toContain('at fetchPage')
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate).toHaveBeenCalledWith(expect.anything(), reviveFilter, expect.anything())
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('touchJobHeartbeat — never revives a genuine failure', async () => {
    const em = buildEm()
    const forkEm = buildForkEm()
    em.fork.mockReturnValue(forkEm)
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'data_sync:import',
      status: 'failed',
      errorMessage: 'Credentials rejected by upstream',
      organizationId: null,
    } as unknown as ProgressJob
    forkEm.nativeUpdate = buildStaleAwareNativeUpdate(job)
    forkEm.nativeUpdate.mockImplementationOnce(() => Promise.resolve(0))
    forkEm.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    await service.touchJobHeartbeat!('job-1', baseCtx)

    expect(job.status).toBe('failed')
    expect(job.errorMessage).toBe('Credentials rejected by upstream')
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('updateProgress — does not revive when the start CAS loses to a real terminal transition', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = { id: 'job-1', jobType: 'import', status: 'failed', processedCount: 10 } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.nativeUpdate.mockResolvedValueOnce(0)

    const service = createProgressService(em as never, eventBus)
    const result = await service.updateProgress('job-1', { processedCount: 11 }, baseCtx)

    expect(result.status).toBe('failed')
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('incrementProgress — revives a cached failed job and keeps the atomic delta', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'failed',
      processedCount: 40,
      totalCount: 100,
      progressPercent: 40,
      startedAt: new Date(Date.now() - 10_000),
      errorMessage: staleSweptError,
      organizationId: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.findOne.mockResolvedValue({ ...job, status: 'running', processedCount: 50, progressPercent: 50 } as ProgressJob)

    const service = createProgressService(em as never, eventBus)
    const result = await service.incrementProgress('job-1', 10, baseCtx)

    expect(result.status).toBe('running')
    expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
    expect(em.nativeUpdate).toHaveBeenNthCalledWith(1, expect.anything(), reviveFilter, expect.anything())
    const [, , persistData] = em.nativeUpdate.mock.calls[1]
    expect(typeof persistData.processedCount).not.toBe('number')
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_STARTED,
      expect.objectContaining({ jobId: 'job-1' }),
      { tenantId: null, organizationId: null },
    )
  })

  it('incrementProgress — applies the delta when a fork heartbeat won the revive race', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    // The throttle entry cached `failed` from the stale sweep, but touchJobHeartbeat's
    // forked revive already flipped the row back to `running`, so the start CAS matches
    // zero rows. The delta must still land — increments are relative and unrecoverable.
    // The shipped callers are search's reindex workers via incrementReindexProgress
    // (packages/search/src/modules/search/lib/reindex-progress.ts), which gate job
    // auto-completion on the returned processedCount reaching totalCount: one lost delta
    // leaves a reindex job permanently short of its total and unable to ever complete.
    const cached = {
      id: 'job-1',
      jobType: 'import',
      status: 'failed',
      processedCount: 40,
      totalCount: 100,
      progressPercent: 40,
      startedAt: new Date(Date.now() - 10_000),
      errorMessage: staleSweptError,
      organizationId: null,
    } as unknown as ProgressJob
    const revivedByHeartbeat = { ...cached, status: 'running', errorMessage: null, processedCount: 50, progressPercent: 50 } as ProgressJob
    em.findOneOrFail.mockResolvedValue(cached)
    em.nativeUpdate
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
    em.findOne
      .mockResolvedValueOnce(revivedByHeartbeat)
      .mockResolvedValueOnce({ ...revivedByHeartbeat, processedCount: 60, progressPercent: 60 } as ProgressJob)

    const service = createProgressService(em as never, eventBus)
    const result = await service.incrementProgress('job-1', 10, baseCtx)

    expect(result.status).toBe('running')
    expect(result.processedCount).toBe(60)
    expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
    expect(em.nativeUpdate).toHaveBeenNthCalledWith(1, expect.anything(), reviveFilter, expect.anything())
    const [, persistFilter, persistData] = em.nativeUpdate.mock.calls[1]
    expect(persistFilter).toEqual(expect.objectContaining({ status: { $in: ['pending', 'running'] } }))
    expect(typeof persistData.processedCount).not.toBe('number')
    // The heartbeat that won the race already emitted JOB_STARTED; this call must not double it.
    expect(jest.mocked(eventBus.emit).mock.calls.map(([event]) => event)).not.toContain(PROGRESS_EVENTS.JOB_STARTED)
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_UPDATED,
      expect.objectContaining({ jobId: 'job-1', processedCount: 60 }),
      { tenantId: null, organizationId: null },
    )
  })

  it('incrementProgress — the re-read never revives a genuine failure', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    // A real failure misses the revive CAS on the errorMessage filter rather than on the
    // status, so the re-read added for the heartbeat race is reached here too. It must
    // return the row as-is: resurrecting it would erase why the job died.
    const job = {
      id: 'job-1',
      jobType: 'data_sync:import',
      status: 'failed',
      processedCount: 10,
      totalCount: 100,
      progressPercent: 10,
      errorMessage: 'Akeneo returned 500 for /api/rest/v1/products',
      errorStack: 'Error: Akeneo returned 500\n    at fetchPage',
      organizationId: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.nativeUpdate = buildStaleAwareNativeUpdate(job)
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)
    const result = await service.incrementProgress('job-1', 10, baseCtx)

    expect(result.status).toBe('failed')
    expect(result.errorMessage).toBe('Akeneo returned 500 for /api/rest/v1/products')
    expect(result.errorStack).toContain('at fetchPage')
    expect(result.processedCount).toBe(10)
    expect(em.nativeUpdate).toHaveBeenCalledTimes(1)
    expect(em.nativeUpdate).toHaveBeenCalledWith(expect.anything(), reviveFilter, expect.anything())
    // The re-read did run — this is the new branch, not the pre-existing early return —
    // and it still refused to adopt a row whose status is genuinely terminal.
    expect(em.findOne).toHaveBeenCalledTimes(1)
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('incrementProgress — still drops the write when the row is genuinely completed', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const cached = {
      id: 'job-1',
      jobType: 'import',
      status: 'completed',
      processedCount: 100,
      totalCount: 100,
      progressPercent: 100,
      organizationId: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(cached)

    const service = createProgressService(em as never, eventBus)
    const result = await service.incrementProgress('job-1', 10, baseCtx)

    expect(result.status).toBe('completed')
    expect(result.processedCount).toBe(100)
    // No revive CAS is attempted and no re-read is spent on a status that can never
    // become writable again.
    expect(em.nativeUpdate).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
    expect(eventBus.emit).not.toHaveBeenCalled()
  })

  it('persist CAS miss — a mid-buffer sweep is revived once and the buffered delta is not dropped', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      jobType: 'import',
      status: 'running',
      processedCount: 40,
      totalCount: 100,
      progressPercent: 40,
      startedAt: new Date(Date.now() - 10_000),
      organizationId: null,
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.nativeUpdate
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1)
    em.findOne
      .mockResolvedValueOnce({ ...job, status: 'failed', errorMessage: staleSweptError } as ProgressJob)
      .mockResolvedValueOnce({ ...job, status: 'running', processedCount: 50, progressPercent: 50 } as ProgressJob)

    const service = createProgressService(em as never, eventBus)
    const result = await service.incrementProgress('job-1', 10, baseCtx)

    expect(result.status).toBe('running')
    expect(result.processedCount).toBe(50)
    expect(em.nativeUpdate).toHaveBeenCalledTimes(3)
    expect(em.nativeUpdate).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      reviveFilter,
      expect.objectContaining({ status: 'running' }),
    )
    const [, retryFilter, retryData] = em.nativeUpdate.mock.calls[2]
    expect(retryFilter).toEqual(expect.objectContaining({ status: { $in: ['pending', 'running'] } }))
    expect(typeof retryData.processedCount).not.toBe('number')
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_STARTED,
      expect.objectContaining({ jobId: 'job-1' }),
      { tenantId: null, organizationId: null },
    )
    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_UPDATED,
      expect.objectContaining({ jobId: 'job-1', processedCount: 50 }),
      { tenantId: null, organizationId: null },
    )
  })
  it('markCancelled — flushes the throttled meta so a producer\'s partial summary survives the cancel', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const job = {
      id: 'job-1',
      tenantId: baseCtx.tenantId,
      organizationId: null,
      status: 'running',
      jobType: 'catalog.categories.bulk_create',
      processedCount: 0,
      progressPercent: 0,
      totalCount: 100,
      cancellable: true,
      meta: {},
    } as unknown as ProgressJob
    em.findOneOrFail.mockResolvedValue(job)
    em.findOne.mockResolvedValue(job)

    const service = createProgressService(em as never, eventBus)

    // First write opens the throttle entry and persists. The second lands inside the throttle
    // window with an unchanged progressPercent, so persistAndMaybeBroadcast writes nothing —
    // exactly what a bulk worker does when it records its partial summary just before cancelling.
    await service.updateProgress('job-1', { processedCount: 0, meta: { lastCompletedRowIndex: 4 } }, baseCtx)
    const writesBefore = em.nativeUpdate.mock.calls.length
    await service.updateProgress('job-1', { meta: { resultSummary: { createdCount: 5 } } }, baseCtx)
    expect(em.nativeUpdate.mock.calls.length).toBe(writesBefore)

    em.nativeUpdate.mockClear()
    await service.markCancelled('job-1', baseCtx)

    const [, , data] = em.nativeUpdate.mock.calls[0]
    expect(data.status).toBe('cancelled')
    expect(data.meta).toEqual(expect.objectContaining({
      lastCompletedRowIndex: 4,
      resultSummary: { createdCount: 5 },
    }))
  })

  it('markCancelled — broadcasts the flushed row rather than the pre-flush copy', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }

    const throttleSnapshot = {
      id: 'job-1',
      tenantId: baseCtx.tenantId,
      organizationId: null,
      status: 'running',
      jobType: 'catalog.categories.bulk_create',
      processedCount: 0,
      progressPercent: 0,
      totalCount: 100,
      cancellable: true,
      meta: {},
    } as unknown as ProgressJob
    // Stands in for the database row. Every read returns a fresh copy the way
    // disableIdentityMap does, so a payload built from the pre-flush copy is
    // distinguishable from one built after the write landed.
    const persistedRow: Record<string, unknown> = { ...(throttleSnapshot as unknown as Record<string, unknown>) }

    em.findOneOrFail.mockResolvedValue(throttleSnapshot)
    em.findOne.mockImplementation(() => Promise.resolve({ ...persistedRow } as unknown as ProgressJob))
    em.nativeUpdate.mockImplementation((_entity: unknown, _filter: unknown, data: Record<string, unknown>) => {
      Object.assign(persistedRow, data)
      return Promise.resolve(1)
    })

    const service = createProgressService(em as never, eventBus)

    await service.updateProgress('job-1', { processedCount: 0, meta: { lastCompletedRowIndex: 39 } }, baseCtx)
    const writesBefore = em.nativeUpdate.mock.calls.length
    await service.updateProgress('job-1', { meta: { resultSummary: { createdCount: 40 } } }, baseCtx)
    // The summary write is throttled, so only markCancelled's flush can put it on the wire.
    expect(em.nativeUpdate.mock.calls.length).toBe(writesBefore)

    eventBus.emit.mockClear()
    await service.markCancelled('job-1', baseCtx)

    expect(eventBus.emit).toHaveBeenCalledWith(
      PROGRESS_EVENTS.JOB_CANCELLED,
      expect.objectContaining({
        jobId: 'job-1',
        status: 'cancelled',
        meta: expect.objectContaining({ resultSummary: { createdCount: 40 } }),
      }),
      { tenantId: null, organizationId: null },
    )
  })
})

describe('progress service — browser audience of organization-less jobs (#12019)', () => {
  const originalInterval = process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS
  const starterId = baseCtx.userId
  const unmatchableRecipientUserId = '00000000-0000-0000-0000-000000000000'

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = '0'
  })

  afterEach(() => {
    if (originalInterval === undefined) {
      delete process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS
    } else {
      process.env.OM_PROGRESS_BROADCAST_MIN_INTERVAL_MS = originalInterval
    }
  })

  const buildJob = (overrides: Partial<ProgressJob> = {}) =>
    ({
      id: 'job-1',
      jobType: 'data_exit.run',
      name: 'Data exit',
      status: 'running',
      tenantId: baseCtx.tenantId,
      organizationId: null,
      startedByUserId: starterId,
      processedCount: 0,
      totalCount: 10,
      progressPercent: 0,
      cancellable: true,
      startedAt: new Date(Date.now() - 10_000),
      meta: null,
      ...overrides,
    }) as unknown as ProgressJob

  const lastEmittedPayload = (emit: jest.Mock, eventId: string): Record<string, unknown> => {
    const calls = emit.mock.calls.filter(([emittedEventId]) => emittedEventId === eventId)
    expect(calls.length).toBeGreaterThan(0)
    return calls[calls.length - 1][1] as Record<string, unknown>
  }

  type LifecycleCase = {
    eventId: string
    status: ProgressJob['status']
    run: (service: ReturnType<typeof createProgressService>) => Promise<unknown>
  }

  const lifecycleCases: Array<[string, LifecycleCase]> = [
    ['startJob', { eventId: PROGRESS_EVENTS.JOB_STARTED, status: 'pending', run: (service) => service.startJob('job-1', baseCtx) }],
    ['updateProgress', { eventId: PROGRESS_EVENTS.JOB_UPDATED, status: 'running', run: (service) => service.updateProgress('job-1', { processedCount: 4 }, baseCtx) }],
    ['incrementProgress', { eventId: PROGRESS_EVENTS.JOB_UPDATED, status: 'running', run: (service) => service.incrementProgress('job-1', 1, baseCtx) }],
    ['completeJob', { eventId: PROGRESS_EVENTS.JOB_COMPLETED, status: 'running', run: (service) => service.completeJob('job-1', { resultSummary: { exported: 10 } }, baseCtx) }],
    ['failJob', { eventId: PROGRESS_EVENTS.JOB_FAILED, status: 'running', run: (service) => service.failJob('job-1', { errorMessage: 'export failed' }, baseCtx) }],
    ['cancelJob', { eventId: PROGRESS_EVENTS.JOB_CANCELLED, status: 'pending', run: (service) => service.cancelJob('job-1', baseCtx) }],
    ['markCancelled', { eventId: PROGRESS_EVENTS.JOB_CANCELLED, status: 'running', run: (service) => service.markCancelled('job-1', baseCtx) }],
  ]

  const runLifecycle = async (lifecycle: LifecycleCase, overrides: Partial<ProgressJob>) => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const job = buildJob({ status: lifecycle.status, ...overrides })
    em.findOne.mockResolvedValue(job)
    em.findOneOrFail.mockResolvedValue(job)
    await lifecycle.run(createProgressService(em as never, eventBus))
    return lastEmittedPayload(eventBus.emit, lifecycle.eventId)
  }

  it.each(lifecycleCases)('%s — addresses an organization-less job only to its starter', async (_method, lifecycle) => {
    const payload = await runLifecycle(lifecycle, {})

    expect(payload).toEqual(expect.objectContaining({
      jobId: 'job-1',
      tenantId: baseCtx.tenantId,
      organizationId: null,
      recipientUserId: starterId,
    }))
  })

  it.each(lifecycleCases)('%s — an organization-less job nobody started reaches no browser', async (_method, lifecycle) => {
    const payload = await runLifecycle(lifecycle, { startedByUserId: null })

    expect(payload.recipientUserId).toBe(unmatchableRecipientUserId)
  })

  it.each(lifecycleCases)('%s — keeps the organization audience of an organization-scoped job', async (_method, lifecycle) => {
    const payload = await runLifecycle(lifecycle, { organizationId: 'org-1' })

    expect(payload.organizationId).toBe('org-1')
    expect(payload).not.toHaveProperty('recipientUserId')
  })

  it('createJob — addresses a new organization-less job to its creator', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.create.mockImplementation((_entity, data) => ({ id: 'job-1', ...data }))

    await createProgressService(em as never, eventBus).createJob({ jobType: 'data_exit.run', name: 'Data exit', cancellable: false }, baseCtx)

    expect(lastEmittedPayload(eventBus.emit, PROGRESS_EVENTS.JOB_CREATED)).toEqual(expect.objectContaining({
      organizationId: null,
      recipientUserId: starterId,
    }))
  })

  it('createJob — a new organization-less system job reaches no browser', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.create.mockImplementation((_entity, data) => ({ id: 'job-1', ...data }))

    await createProgressService(em as never, eventBus).createJob(
      { jobType: 'query_index.reindex', name: 'Reindex', cancellable: false },
      { tenantId: baseCtx.tenantId, organizationId: null, userId: null },
    )

    expect(lastEmittedPayload(eventBus.emit, PROGRESS_EVENTS.JOB_CREATED).recipientUserId).toBe(unmatchableRecipientUserId)
  })

  it('createJob — keeps the organization audience of a new organization-scoped job', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    em.create.mockImplementation((_entity, data) => ({ id: 'job-1', ...data }))

    await createProgressService(em as never, eventBus).createJob(
      { jobType: 'import', name: 'Import contacts', cancellable: false },
      { ...baseCtx, organizationId: 'org-1' },
    )

    const payload = lastEmittedPayload(eventBus.emit, PROGRESS_EVENTS.JOB_CREATED)
    expect(payload.organizationId).toBe('org-1')
    expect(payload).not.toHaveProperty('recipientUserId')
  })

  it('markStaleJobsFailed — scopes each stale failure broadcast to the swept job', async () => {
    const em = buildEm()
    const eventBus = { emit: jest.fn().mockResolvedValue(undefined) }
    const startedTenantJob = buildJob({ id: 'job-started' })
    const systemTenantJob = buildJob({ id: 'job-system', startedByUserId: null })
    const organizationJob = buildJob({ id: 'job-org', organizationId: 'org-1' })
    em.find.mockResolvedValueOnce([startedTenantJob, systemTenantJob, organizationJob]).mockResolvedValueOnce([])

    await createProgressService(em as never, eventBus).markStaleJobsFailed(baseCtx.tenantId)

    const staleFailures = new Map(
      eventBus.emit.mock.calls
        .filter(([eventId]) => eventId === PROGRESS_EVENTS.JOB_FAILED)
        .map(([, payload]) => [(payload as { jobId: string }).jobId, payload as Record<string, unknown>]),
    )
    expect(staleFailures.get('job-started')?.recipientUserId).toBe(starterId)
    expect(staleFailures.get('job-system')?.recipientUserId).toBe(unmatchableRecipientUserId)
    expect(staleFailures.get('job-org')).not.toHaveProperty('recipientUserId')
    expect(staleFailures.get('job-org')?.organizationId).toBe('org-1')
  })
})
