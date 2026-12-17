import type { AwilixContainer } from 'awilix'
import type { startDataSyncRun } from '@open-mercato/core/modules/data_sync/lib/start-run'
<<<<<<< HEAD
import { runAkeneoFirstImportSequence } from '../lib/first-import'
=======
import { SyncRunOverlapError } from '@open-mercato/core/modules/data_sync/lib/sync-run-service'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { AKENEO_FIRST_IMPORT_QUEUE, runAkeneoFirstImportSequence } from '../lib/first-import'
import handleFirstImport from '../workers/first-import'
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

const mockStartDataSyncRun = jest.fn()
const mockEnqueue = jest.fn()

jest.mock('@open-mercato/core/modules/data_sync/lib/queue', () => ({
  getSyncQueue: jest.fn(() => ({ enqueue: mockEnqueue })),
}))

jest.mock('@open-mercato/core/modules/data_sync/lib/start-run', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/core/modules/data_sync/lib/start-run')>(
    '@open-mercato/core/modules/data_sync/lib/start-run',
  )
  return {
    ...actual,
    startDataSyncRun: (params: Parameters<typeof startDataSyncRun>[0]) => {
      mockStartDataSyncRun(params)
      return actual.startDataSyncRun(params)
    },
  }
})

const scope = { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' }

function buildHarness() {
  const progressService = {
    startJob: jest.fn(async () => undefined),
    createJob: jest.fn(async () => ({ id: 'run-job-1' })),
    updateProgress: jest.fn(async () => undefined),
    completeJob: jest.fn(async () => undefined),
    getJob: jest.fn(async () => ({ totalCount: 1, processedCount: 1, progressPercent: 100 })),
  }
  const syncRunService = {
    findRunningOverlap: jest.fn(async () => null),
    createRun: jest.fn(async (input: { entityType: string; progressJobId: string | null }) => ({
      id: `run-${input.entityType}`,
      status: 'pending',
      progressJobId: input.progressJobId,
    })),
    getRun: jest.fn(async (runId: string) => ({ id: runId, status: 'completed', progressJobId: 'run-job-1' })),
  }
  const services: Record<string, unknown> = {
    em: { clear: jest.fn() },
    progressService,
    dataSyncRunService: syncRunService,
  }
  const container = { resolve: (token: string) => services[token] } as unknown as AwilixContainer
  return { container, progressService, syncRunService }
}

describe('Akeneo first import batch size', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('delegates batch size resolution to the shared helper for every step', async () => {
    const { container, progressService, syncRunService } = buildHarness()

    await runAkeneoFirstImportSequence({ container, progressJobId: 'sequence-job-1', scope })

    expect(mockStartDataSyncRun).toHaveBeenCalledTimes(3)
    for (const [stepIndex, entityType] of ['categories', 'attributes', 'products'].entries()) {
      const [params] = mockStartDataSyncRun.mock.calls[stepIndex] as [Parameters<typeof startDataSyncRun>[0]]
      expect(params.input).toEqual({
        integrationId: 'sync_akeneo',
        entityType,
        direction: 'import',
        triggeredBy: scope.userId,
      })
      expect(params.scope).toEqual(scope)
      expect(syncRunService.findRunningOverlap).toHaveBeenNthCalledWith(stepIndex + 1, 'sync_akeneo', entityType, 'import', scope)
      expect(mockEnqueue).toHaveBeenNthCalledWith(stepIndex + 1, {
        runId: `run-${entityType}`,
        batchSize: 100,
        scope,
      })
    }
    expect(progressService.completeJob).toHaveBeenCalledWith('sequence-job-1', expect.any(Object), scope)
  })
<<<<<<< HEAD
=======

  it.each([
    { name: 'before the worker starts', enabledChecks: [false], expectedRuns: 0 },
    { name: 'between steps', enabledChecks: [true, false], expectedRuns: 1 },
  ])('stops the queued sequence without a retry when disabled $name', async ({ enabledChecks, expectedRuns }) => {
    const { container, progressService, syncRunService, integrationStateService } = buildHarness()
    for (const enabled of enabledChecks) {
      integrationStateService.isEnabled.mockResolvedValueOnce(enabled)
    }
    jest.mocked(createRequestContainer).mockResolvedValue(
      container as Awaited<ReturnType<typeof createRequestContainer>>,
    )
    const progressJobId = 'sequence-job-1'

    await expect(handleFirstImport(
      { id: 'queue-job-1', createdAt: new Date(0).toISOString(), payload: { progressJobId, scope } },
      { jobId: 'queue-job-1', attemptNumber: 1, queueName: AKENEO_FIRST_IMPORT_QUEUE, resolve: container.resolve },
    )).resolves.toBeUndefined()

    expect(integrationStateService.isEnabled).toHaveBeenLastCalledWith('sync_akeneo', scope)
    expect(syncRunService.findRunningOverlap).toHaveBeenCalledTimes(expectedRuns)
    expect(syncRunService.createRun).toHaveBeenCalledTimes(expectedRuns)
    expect(mockEnqueue).toHaveBeenCalledTimes(expectedRuns)
    expect(progressService.failJob).toHaveBeenCalledWith(progressJobId, { errorMessage: disabledMessage }, scope)
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('fails the parent with the refused queued child and schedules no further steps', async () => {
    const { container, progressService, syncRunService } = buildHarness()
    const progressJobId = 'sequence-job-1'
    const refusal = 'data_sync.errors.integrationDisabled'
    jest.mocked(createRequestContainer).mockResolvedValue(
      container as Awaited<ReturnType<typeof createRequestContainer>>,
    )
    syncRunService.getRun.mockResolvedValueOnce({
      id: 'run-categories',
      status: 'failed',
      progressJobId: 'run-job-1',
      lastError: refusal,
    })

    await expect(handleFirstImport(
      { id: 'queue-job-1', createdAt: new Date(0).toISOString(), payload: { progressJobId, scope } },
      { jobId: 'queue-job-1', attemptNumber: 1, queueName: AKENEO_FIRST_IMPORT_QUEUE, resolve: container.resolve },
    )).rejects.toThrow(refusal)

    expect(mockEnqueue).toHaveBeenCalledTimes(1)
    expect(progressService.updateProgress).toHaveBeenLastCalledWith(progressJobId, expect.objectContaining({
      meta: expect.objectContaining({ currentStep: 'categories', currentRunStatus: 'failed' }),
    }), scope)
    expect(progressService.failJob).toHaveBeenCalledWith(progressJobId, { errorMessage: refusal }, scope)
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('joins the winning run even if a competing import finishes before the admission error is handled', async () => {
    const { container, progressService, syncRunService } = buildHarness()
    syncRunService.findRunningOverlap.mockResolvedValue(null)
    syncRunService.createRun.mockRejectedValueOnce(new SyncRunOverlapError('run-categories-winner'))

    await runAkeneoFirstImportSequence({ container, progressJobId: 'sequence-job-1', scope })

    expect(syncRunService.getRun).toHaveBeenCalledWith('run-categories-winner', scope)
    expect(progressService.failJob).not.toHaveBeenCalled()
    expect(progressService.completeJob).toHaveBeenCalledWith('sequence-job-1', expect.any(Object), scope)
    // Enqueued attributes + products only; categories joined the existing competing run.
    expect(mockEnqueue).toHaveBeenCalledTimes(2)
  })
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
})
