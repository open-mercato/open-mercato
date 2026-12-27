/**
 * The engine drives adapter streams by hand (so each batch can own a root span)
 * instead of with `for await`. `for await` closed the iterator on every early
 * exit, which is what runs an adapter generator's `finally` — its connection
 * teardown, its temp-file cleanup. These tests pin that behaviour so the
 * hand-rolled loop can never quietly regress it.
 */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CredentialsService } from '../../../integrations/lib/credentials-service'
import type { IntegrationLogService } from '../../../integrations/lib/log-service'
import type { ProgressService } from '../../../progress/lib/progressService'
import type { SyncRunService } from '../sync-run-service'

const mockGetDataSyncAdapter = jest.fn()
const mockGetIntegration = jest.fn()
const mockEmitDataSyncEvent = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock('../adapter-registry', () => ({
  getDataSyncAdapter: (...args: unknown[]) => mockGetDataSyncAdapter(...args),
  // Mirrors the real helper: the engine resolves the provider key through the
  // integration registry, falling back to the integration id. Omitting it here
  // made every case in this suite throw once the engine started calling it.
  resolveProviderKey: (integrationId: string) => mockGetIntegration(integrationId)?.providerKey ?? integrationId,
}))

jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  getIntegration: (...args: unknown[]) => mockGetIntegration(...args),
}))

jest.mock('../../events', () => ({
  emitDataSyncEvent: (...args: unknown[]) => mockEmitDataSyncEvent(...args),
}))

jest.mock('../../../query_index/lib/coverage', () => ({
  refreshCoverageSnapshot: jest.fn(async () => undefined),
}))

import { requireRunInput, withRunInput } from '../run-input'
import { createSyncEngine } from '../sync-engine'
import { SyncRunOwnershipConflictError } from '../sync-run-service'

const scope = { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' }

const baseRun = {
  id: 'run-1',
  integrationId: 'integration-1',
  entityType: 'customers',
  direction: 'import' as const,
  status: 'pending',
  cursor: null,
  progressJobId: 'job-1',
  batchesCompleted: 0,
}

function importStream(onClose: () => void) {
  return (async function* () {
    try {
      let index = 0
      for (;;) {
        yield { items: [], cursor: `cursor-${index}`, hasMore: true, batchIndex: index }
        index += 1
      }
    } finally {
      onClose()
    }
  })()
}

function createEngine(overrides: {
  syncRunService?: Partial<SyncRunService>
  progressService?: Partial<ProgressService>
}) {
  const syncRunService = {
    getRun: jest.fn(async () => ({ ...baseRun })),
    markStatus: jest.fn(async (_id: string, status: string) => ({ ...baseRun, status })),
    commitBatchProgress: jest.fn(async () => undefined),
    ...overrides.syncRunService,
  } as unknown as SyncRunService

  const progressService = {
    startJob: jest.fn(async () => undefined),
    getJob: jest.fn(async () => null),
    isCancellationRequested: jest.fn(async () => false),
    updateProgress: jest.fn(async () => undefined),
    completeJob: jest.fn(async () => undefined),
    failJob: jest.fn(async () => undefined),
    markCancelled: jest.fn(async () => undefined),
    ...overrides.progressService,
  } as unknown as ProgressService

  const engine = createSyncEngine({
    em: {} as EntityManager,
    syncRunService,
    integrationCredentialsService: {
      resolve: jest.fn(async () => ({ token: 'secret' })),
    } as unknown as CredentialsService,
    integrationLogService: { write: jest.fn(async () => undefined) } as unknown as IntegrationLogService,
    integrationStateService: { upsert: jest.fn(async () => undefined) } as never,
    progressService,
  })

  return { engine, syncRunService, progressService }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetIntegration.mockReturnValue({ providerKey: 'excel' })
})

describe('sync engine closes adapter streams on every exit path', () => {
  it('closes the stream and finalizes when the run is cancelled mid-import', async () => {
    const closed = jest.fn()
    mockGetDataSyncAdapter.mockReturnValue({
      getMapping: jest.fn(async () => ({ entityType: 'customers', fields: [], matchStrategy: 'externalId' })),
      streamImport: jest.fn(() => importStream(closed)),
    })

    const { engine, syncRunService, progressService } = createEngine({
      progressService: {
        // Runs, commits one batch, then the user cancels.
        isCancellationRequested: jest
          .fn()
          .mockResolvedValueOnce(false)
          .mockResolvedValue(true),
      },
    })

    await engine.runImport('run-1', 100, scope)

    expect(closed).toHaveBeenCalledTimes(1)
    expect(syncRunService.markStatus).toHaveBeenCalledWith('run-1', 'cancelled', scope, undefined)
    expect(progressService.markCancelled).toHaveBeenCalled()
  })

  it('closes the stream and finalizes as failed when a batch commit throws', async () => {
    const closed = jest.fn()
    mockGetDataSyncAdapter.mockReturnValue({
      getMapping: jest.fn(async () => ({ entityType: 'customers', fields: [], matchStrategy: 'externalId' })),
      streamImport: jest.fn(() => importStream(closed)),
    })

    const { engine, syncRunService } = createEngine({
      syncRunService: {
        commitBatchProgress: jest.fn(async () => {
          throw new Error('commit blew up')
        }),
      },
    })

    await engine.runImport('run-1', 100, scope)

    expect(closed).toHaveBeenCalledTimes(1)
    expect(syncRunService.markStatus).toHaveBeenCalledWith('run-1', 'failed', scope, 'commit blew up')
  })

  it('closes the stream when it yields the run to a concurrent worker', async () => {
    const closed = jest.fn()
    mockGetDataSyncAdapter.mockReturnValue({
      getMapping: jest.fn(async () => ({ entityType: 'customers', fields: [], matchStrategy: 'externalId' })),
      streamImport: jest.fn(() => importStream(closed)),
    })

    const { engine, syncRunService } = createEngine({
      syncRunService: {
        commitBatchProgress: jest.fn(async () => {
          throw new SyncRunOwnershipConflictError(1)
        }),
      },
    })

    await engine.runImport('run-1', 100, scope)

    expect(closed).toHaveBeenCalledTimes(1)
    // A displaced worker stays silent — it must not finalize a run another
    // worker is still advancing.
    expect(syncRunService.markStatus).not.toHaveBeenCalledWith('run-1', 'failed', scope, expect.anything())
  })
})

describe('sync run termination and restart', () => {
  it('lets only the terminal winner publish completion when two workers drain an empty run', async () => {
    mockGetDataSyncAdapter.mockReturnValue({
      getMapping: jest.fn(async () => ({ entityType: 'customers', fields: [], matchStrategy: 'externalId' })),
      streamImport: async function* () {},
    })
    let completed = false
    const markStatus = jest.fn(async (_id: string, status: string) => {
      if (completed) return null
      completed = status === 'completed'
      return { ...baseRun, status }
    })
    const { engine, progressService } = createEngine({
      syncRunService: { markStatus: markStatus as unknown as SyncRunService['markStatus'] },
    })
    await Promise.all([engine.runImport(baseRun.id, 100, scope), engine.runImport(baseRun.id, 100, scope)])
    expect(progressService.completeJob).toHaveBeenCalledTimes(1)
    expect(mockEmitDataSyncEvent.mock.calls.map(([event]) => event)).toEqual([
      'data_sync.run.started', 'data_sync.run.started', 'data_sync.run.completed',
    ])
  })

  it.each(['import', 'export'] as const)('settles an %s mapping failure exactly once even after redelivery', async (direction) => {
    const stream = jest.fn()
    mockGetDataSyncAdapter.mockReturnValue({
      getMapping: jest.fn(async () => { throw new Error('mapping unavailable') }),
      streamImport: stream,
      streamExport: stream,
    })
    let failed = false
    const markStatus = jest.fn(async (_id: string, status: string) => {
      if (failed) return null
      failed = status === 'failed'
      return { ...baseRun, direction, status }
    })
    const { engine, progressService } = createEngine({
      syncRunService: { markStatus: markStatus as unknown as SyncRunService['markStatus'] },
    })
    const run = direction === 'import' ? engine.runImport : engine.runExport
    await run(baseRun.id, 100, scope)
    await run(baseRun.id, 100, scope)
    expect(stream).not.toHaveBeenCalled()
    expect(progressService.failJob).toHaveBeenCalledTimes(1)
    expect(progressService.failJob).toHaveBeenCalledWith(baseRun.progressJobId, { errorMessage: 'mapping unavailable' }, scope)
    expect(mockEmitDataSyncEvent.mock.calls.map(([event]) => event)).toEqual(['data_sync.run.started', 'data_sync.run.failed'])
    expect(mockEmitDataSyncEvent).toHaveBeenCalledWith(
      'data_sync.run.failed',
      expect.objectContaining({ runId: baseRun.id, direction, error: 'mapping unavailable' }),
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
    )
  })

  it.each([null, 'offset-1'])('reuses the original mapping when the retry cursor is %s', async (cursor) => {
    const original = {
      entityType: 'customers',
      matchStrategy: 'email' as const,
      fields: [{ externalField: 'Primary', localField: 'email', externalColumnIndex: 2 }],
    }
    const getMapping = jest.fn(async () => ({ ...original, fields: [{ externalField: 'Alternate', localField: 'email' }] }))
    const streamImport = jest.fn(async function* () {})
    mockGetDataSyncAdapter.mockReturnValue(requireRunInput({
      providerKey: 'fixture', direction: 'import', supportedEntities: ['customers'], getMapping, streamImport,
    }))
    const parameters = withRunInput({ dryRun: true }, { initialCursor: 'offset-0', mapping: original })
    const { engine } = createEngine({
      syncRunService: { getRun: jest.fn().mockResolvedValue({ ...baseRun, parameters, cursor }) },
    })
    await engine.runImport(baseRun.id, 100, scope)
    expect(getMapping).not.toHaveBeenCalled()
    expect(streamImport).toHaveBeenCalledWith(expect.objectContaining({
      mapping: original, parameters: { dryRun: true }, cursor: cursor ?? 'offset-0',
    }))
  })
})
