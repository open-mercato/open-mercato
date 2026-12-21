/** @jest-environment node */
jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: jest.fn() })),
}))

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { QueuePublicationTimeoutError } from '@open-mercato/queue/publication'
import type { ProgressService } from '../../../progress/lib/progressService'
import {
  EUDR_PLOT_IMPORT_CHECKPOINT_INTERVAL,
  EUDR_PLOT_IMPORT_JOB_TYPE,
  EUDR_PLOT_IMPORT_QUEUE,
  enqueuePlotImportJob,
  importPlotsWithProgress,
  readPlotImportCheckpoint,
  type PlotImportJobPayload,
} from '../plotImport'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const SUPPLIER_ID = '44444444-4444-4444-8444-444444444444'
const JOB_ID = '55555555-5555-4555-8555-555555555555'

function makePointFeature(name: string, overrides?: Record<string, unknown>) {
  return {
    type: 'Feature',
    properties: { name, Area: 2, ...overrides },
    geometry: { type: 'Point', coordinates: [-3.987654, 5.123456] },
  }
}

function makeProgressServiceMock(overrides?: Partial<ProgressService>): jest.Mocked<ProgressService> {
  return {
    createJob: jest.fn(),
    startJob: jest.fn(async () => ({ status: 'running' }) as never),
    updateProgress: jest.fn(async () => ({ status: 'running' }) as never),
    incrementProgress: jest.fn(async () => ({ status: 'running' }) as never),
    completeJob: jest.fn(async () => ({ status: 'completed' }) as never),
    failJob: jest.fn(async () => ({ status: 'failed' }) as never),
    cancelJob: jest.fn(async () => ({ status: 'cancelled' }) as never),
    markCancelled: jest.fn(async () => ({ status: 'cancelled' }) as never),
    isCancellationRequested: jest.fn(async () => false),
    getActiveJobs: jest.fn(async () => []),
    getRecentlyCompletedJobs: jest.fn(async () => []),
    getJob: jest.fn(async () => ({ id: JOB_ID, status: 'pending', meta: { lastCompletedIndex: -1 } }) as never),
    markStaleJobsFailed: jest.fn(async () => 0),
    ...overrides,
  } as unknown as jest.Mocked<ProgressService>
}

function makePayload(features: unknown[]): PlotImportJobPayload {
  return {
    progressJobId: JOB_ID,
    supplierEntityId: SUPPLIER_ID,
    defaultCountry: 'PL',
    features,
    scope: {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
    },
  }
}

describe('readPlotImportCheckpoint', () => {
  it('defaults to index -1 and empty summary when meta is missing or invalid', () => {
    expect(readPlotImportCheckpoint(null)).toEqual({ lastCompletedIndex: -1, created: 0, failed: [] })
    expect(readPlotImportCheckpoint({ lastCompletedIndex: -5, checkpointSummary: { created: -1, failed: 'bad' } })).toEqual({
      lastCompletedIndex: -1,
      created: 0,
      failed: [],
    })
  })

  it('parses valid checkpoint fields and drops malformed failures', () => {
    expect(readPlotImportCheckpoint({
      lastCompletedIndex: 19,
      checkpointSummary: {
        created: 18,
        failed: [
          { index: 3, name: 'Bad', errorKey: 'eudr.errors.plot_import_failed' },
          { index: -1, name: 'Invalid', errorKey: 'x' },
          { index: 4, name: 123, errorKey: 'x' },
        ],
      },
    })).toEqual({
      lastCompletedIndex: 19,
      created: 18,
      failed: [{ index: 3, name: 'Bad', errorKey: 'eudr.errors.plot_import_failed' }],
    })
  })
})

describe('enqueuePlotImportJob', () => {
  it('enqueues onto the eudr-plot-import queue with timeout and jobType', async () => {
    const enqueue = jest.fn(async () => 'queued-1')
    const progressService = makeProgressServiceMock()
    const payload = makePayload([makePointFeature('Plot A')])

    const result = await enqueuePlotImportJob({
      payload,
      progressService,
      progressContext: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
      failureMessage: 'Queue failed',
      uncertainFailureMessage: 'Queue timed out',
      getQueue: (name) => {
        expect(name).toBe(EUDR_PLOT_IMPORT_QUEUE)
        return { enqueue }
      },
      timeoutMs: 1234,
    })

    expect(result).toEqual({ ok: true })
    expect(enqueue).toHaveBeenCalledWith(payload, { timeoutMs: 1234, jobType: EUDR_PLOT_IMPORT_JOB_TYPE })
    expect(progressService.failJob).not.toHaveBeenCalled()
  })

  it('marks the progress job non-restartable when enqueue fails', async () => {
    const progressService = makeProgressServiceMock()
    const result = await enqueuePlotImportJob({
      payload: makePayload([makePointFeature('Plot A')]),
      progressService,
      progressContext: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
      failureMessage: 'Queue failed',
      uncertainFailureMessage: 'Queue timed out',
      getQueue: () => ({ enqueue: jest.fn(async () => { throw new Error('redis down') }) }),
    })

    expect(result).toEqual({ ok: false, outcomeUncertain: false, message: 'Queue failed' })
    expect(progressService.failJob).toHaveBeenCalledWith(
      JOB_ID,
      {
        errorMessage: 'Queue failed',
        nonRestartable: true,
        onlyFromPending: true,
        meta: { enqueueOutcome: 'failed' },
      },
      { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
    )
  })

  it('returns accepted if the worker already started before timeout fencing ran', async () => {
    const progressService = makeProgressServiceMock({
      failJob: jest.fn(async () => ({ status: 'running' }) as never),
    })
    const result = await enqueuePlotImportJob({
      payload: makePayload([makePointFeature('Plot A')]),
      progressService,
      progressContext: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
      failureMessage: 'Queue failed',
      uncertainFailureMessage: 'Queue timed out',
      getQueue: () => ({
        enqueue: jest.fn(async () => { throw new QueuePublicationTimeoutError('timed out') }),
      }),
    })

    expect(result).toEqual({ ok: true })
  })

  it('uses the uncertain failure message on publication timeout when fenced while pending', async () => {
    const progressService = makeProgressServiceMock({
      failJob: jest.fn(async () => ({ status: 'failed' }) as never),
    })
    const result = await enqueuePlotImportJob({
      payload: makePayload([makePointFeature('Plot A')]),
      progressService,
      progressContext: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
      failureMessage: 'Queue failed',
      uncertainFailureMessage: 'Queue timed out',
      getQueue: () => ({
        enqueue: jest.fn(async () => { throw new QueuePublicationTimeoutError('timed out') }),
      }),
    })

    expect(result).toEqual({ ok: false, outcomeUncertain: true, message: 'Queue timed out' })
  })

  it('returns generic failure message if failJob itself throws', async () => {
    const progressService = makeProgressServiceMock({
      failJob: jest.fn(async () => { throw new Error('db down') }),
    })
    const result = await enqueuePlotImportJob({
      payload: makePayload([makePointFeature('Plot A')]),
      progressService,
      progressContext: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
      failureMessage: 'Queue failed',
      uncertainFailureMessage: 'Queue timed out',
      getQueue: () => ({
        enqueue: jest.fn(async () => { throw new QueuePublicationTimeoutError('timed out') }),
      }),
    })

    expect(result).toEqual({ ok: false, outcomeUncertain: true, message: 'Queue failed' })
  })
})

describe('importPlotsWithProgress', () => {
  it('processes features with per-item failure isolation, uses trusted system context, and completes with summary', async () => {
    const execute = jest.fn()
      .mockResolvedValueOnce({ result: { entityId: 'plot-1' } })
      .mockRejectedValueOnce(new CommandInterceptorError('Blocked', { status: 422, body: { error: 'Blocked' } }))
      .mockResolvedValueOnce({ result: {} })
    const progressService = makeProgressServiceMock()
    const query = jest.fn(async () => ({ items: [{ display_name: 'Supplier Co' }] }))
    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'progressService') return progressService
        if (token === 'commandBus') return { execute }
        if (token === 'queryEngine') return { query }
        return undefined
      }),
    }

    const summary = await importPlotsWithProgress({
      container: container as never,
      payload: makePayload([
        makePointFeature('Good plot'),
        makePointFeature('Blocked plot'),
        makePointFeature('No id plot'),
      ]),
    })

    expect(summary).toEqual({
      created: 1,
      failed: [
        { index: 1, name: 'Blocked plot', errorKey: 'eudr.errors.plot_import_failed' },
        { index: 2, name: 'No id plot', errorKey: 'eudr.errors.plot_import_failed' },
      ],
    })
    expect(execute).toHaveBeenCalledTimes(3)
    expect(execute.mock.calls[0][0]).toBe('eudr.plots.create')
    expect(execute.mock.calls[0][1].input).toMatchObject({
      supplierEntityId: SUPPLIER_ID,
      name: 'Good plot',
      originCountry: 'PL',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      supplierSnapshot: { displayName: 'Supplier Co' },
    })
    expect(execute.mock.calls[0][1].ctx).toMatchObject({
      auth: null,
      systemActor: true,
      selectedOrganizationId: ORG_ID,
      organizationScope: {
        selectedId: ORG_ID,
        allowedIds: [ORG_ID],
        tenantId: TENANT_ID,
      },
    })
    expect(execute.mock.calls[0][1].metadata).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      resourceKind: 'eudr.plot',
      context: {
        systemActor: 'system:trusted-context',
        reason: 'eudr.plots.import',
        cacheAliases: ['eudr.plot'],
      },
    })
    expect(progressService.completeJob).toHaveBeenCalledWith(
      JOB_ID,
      { resultSummary: summary },
      { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
    )
  })

  it('returns immediately when startJob reports a terminal state (e.g. non-restartable late delivery)', async () => {
    const execute = jest.fn()
    const progressService = makeProgressServiceMock({
      startJob: jest.fn(async () => ({ status: 'failed' }) as never),
    })
    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'progressService') return progressService
        if (token === 'commandBus') return { execute }
        return undefined
      }),
    }

    const summary = await importPlotsWithProgress({
      container: container as never,
      payload: makePayload([makePointFeature('Plot 1')]),
    })

    expect(summary).toEqual({ created: 0, failed: [] })
    expect(execute).not.toHaveBeenCalled()
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('resumes from lastCompletedIndex and preserves prior checkpoint counts', async () => {
    const execute = jest.fn(async () => ({ result: { entityId: 'plot-resumed' } }))
    const progressService = makeProgressServiceMock({
      getJob: jest.fn(async () => ({
        id: JOB_ID,
        status: 'failed',
        meta: {
          lastCompletedIndex: 1,
          checkpointSummary: {
            created: 1,
            failed: [{ index: 0, name: 'Prior failure', errorKey: 'eudr.errors.importCountryMissing' }],
          },
        },
      }) as never),
    })
    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'progressService') return progressService
        if (token === 'commandBus') return { execute }
        return undefined
      }),
    }

    const summary = await importPlotsWithProgress({
      container: container as never,
      payload: makePayload([
        makePointFeature('Already failed'),
        makePointFeature('Already created'),
        makePointFeature('Resume target'),
      ]),
    })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][1].input.name).toBe('Resume target')
    expect(summary).toEqual({
      created: 2,
      failed: [{ index: 0, name: 'Prior failure', errorKey: 'eudr.errors.importCountryMissing' }],
    })
  })

  it('stops cleanly and records partial summary when cancellation is requested', async () => {
    const execute = jest.fn(async () => ({ result: { entityId: 'plot-ok' } }))
    const progressService = makeProgressServiceMock({
      isCancellationRequested: jest.fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true),
    })
    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'progressService') return progressService
        if (token === 'commandBus') return { execute }
        return undefined
      }),
    }
    const features = Array.from(
      { length: EUDR_PLOT_IMPORT_CHECKPOINT_INTERVAL + 5 },
      (_, idx) => makePointFeature(`Plot ${idx + 1}`),
    )

    const summary = await importPlotsWithProgress({
      container: container as never,
      payload: makePayload(features),
    })

    expect(execute).toHaveBeenCalledTimes(EUDR_PLOT_IMPORT_CHECKPOINT_INTERVAL)
    expect(summary).toEqual({ created: EUDR_PLOT_IMPORT_CHECKPOINT_INTERVAL, failed: [] })
    expect(progressService.markCancelled).toHaveBeenCalledWith(
      JOB_ID,
      { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
    )
    expect(progressService.completeJob).not.toHaveBeenCalled()
  })

  it('imports 500 features with periodic checkpoints', async () => {
    const execute = jest.fn(async () => ({ result: { entityId: 'plot-500' } }))
    const progressService = makeProgressServiceMock()
    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'progressService') return progressService
        if (token === 'commandBus') return { execute }
        return undefined
      }),
    }
    const features = Array.from({ length: 500 }, (_, idx) => makePointFeature(`Plot ${idx + 1}`))

    const summary = await importPlotsWithProgress({
      container: container as never,
      payload: makePayload(features),
    })

    expect(summary).toEqual({ created: 500, failed: [] })
    expect(execute).toHaveBeenCalledTimes(500)
    // 1 initial update + 500 coalesced per-item updates
    expect(progressService.updateProgress).toHaveBeenCalledTimes(501)
    expect(progressService.completeJob).toHaveBeenCalledWith(
      JOB_ID,
      { resultSummary: { created: 500, failed: [] } },
      { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
    )
  })
})
