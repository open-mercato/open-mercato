const mockCreate = jest.fn()

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ create: mockCreate }),
}))

import type { DataExitRun } from '../data/entities'
import { notifyRequester } from '../lib/notify'
import { createRunHooks, type DataExitProgressService } from '../lib/runHooks'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'

function makeRun(overrides: Partial<DataExitRun> = {}): DataExitRun {
  return {
    id: 'run-1',
    tenantId: TENANT,
    organizationId: ORG,
    mode: 'encrypted',
    requestedByUserId: USER,
    totals: { records: 10, files: 1, bytes: 100, parts: 1 },
    ...overrides,
  } as DataExitRun
}

function makeProgress(overrides: Partial<DataExitProgressService> = {}) {
  const service = {
    createJob: jest.fn(async () => ({ id: 'job-1', status: 'pending' })),
    getJob: jest.fn(async () => null),
    startJob: jest.fn(async () => undefined),
    updateProgress: jest.fn(async () => undefined),
    completeJob: jest.fn(async () => undefined),
    failJob: jest.fn(async () => undefined),
    markCancelled: jest.fn(async () => undefined),
    isCancellationRequested: jest.fn(async () => false),
    ...overrides,
  }
  return service
}

describe('createRunHooks', () => {
  it('creates a cancellable progress job on start and records it on the run', async () => {
    const progress = makeProgress()
    const saved: string[] = []
    const emit = jest.fn(async () => undefined)
    const hooks = createRunHooks({ progress, emit, saveProgressJobId: async (_runId, id) => void saved.push(id) })
    const run = makeRun({ estimate: { modules: [], totals: { records: 200, files: 0, bytes: 0 }, estimatedParts: 1, createdAt: '' } as never })
    await hooks.onStarted?.(run, false)
    expect(progress.createJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'data_exit.run.export', cancellable: true, totalCount: 200 }),
      { tenantId: TENANT, organizationId: ORG, userId: USER },
    )
    expect(progress.startJob).toHaveBeenCalledWith('job-1', { tenantId: TENANT, organizationId: ORG })
    expect(saved).toEqual(['job-1'])
    expect(emit).toHaveBeenCalledWith('data_exit.run.started', expect.objectContaining({ runId: 'run-1', resumed: false }))
    await hooks.onProgress?.(run, { recordsDone: 100, bytesDone: 1, filesDone: 0, partsSealed: 0, currentItem: null })
    expect(progress.updateProgress).toHaveBeenCalledWith('job-1', expect.objectContaining({ processedCount: 100, progressPercent: 50 }), expect.anything())
  })

  it('reuses a still-running progress job when a run resumes', async () => {
    const progress = makeProgress({ getJob: jest.fn(async () => ({ id: 'job-9', status: 'running' })) })
    const hooks = createRunHooks({ progress, emit: jest.fn(async () => undefined), saveProgressJobId: jest.fn() })
    await hooks.onStarted?.(makeRun({ progressJobId: 'job-9' }), true)
    expect(progress.createJob).not.toHaveBeenCalled()
    expect(progress.startJob).not.toHaveBeenCalled()
  })

  it('reports top-bar cancellation through onProgress', async () => {
    const progress = makeProgress({ isCancellationRequested: jest.fn(async () => true) })
    const hooks = createRunHooks({ progress, emit: jest.fn(async () => undefined), saveProgressJobId: jest.fn() })
    const run = makeRun()
    await hooks.onStarted?.(run, false)
    await expect(hooks.onProgress?.(run, { recordsDone: 1, bytesDone: 1, filesDone: 0, partsSealed: 0, currentItem: null })).resolves.toBe(true)
  })

  it.each([
    ['completed', 'completeJob', 'data_exit.run.completed'],
    ['incomplete', 'completeJob', 'data_exit.run.completed'],
    ['failed', 'failJob', 'data_exit.run.failed'],
    ['cancelled', 'markCancelled', 'data_exit.run.cancelled'],
  ] as const)('maps a %s run to the progress terminal state and event', async (status, method, eventId) => {
    const progress = makeProgress()
    const emit = jest.fn(async () => undefined)
    const hooks = createRunHooks({ progress, emit, saveProgressJobId: jest.fn() })
    await hooks.onFinished?.(makeRun({ progressJobId: 'job-1' }), status, status === 'failed' ? 'storage_unavailable' : null)
    expect(progress[method]).toHaveBeenCalled()
    expect(emit).toHaveBeenCalledWith(eventId, expect.objectContaining({ status, runId: 'run-1' }))
  })

  it('never fails the export when progress or events break', async () => {
    const progress = makeProgress({ createJob: jest.fn(async () => { throw new Error('db down') }) })
    const hooks = createRunHooks({ progress, emit: jest.fn(async () => { throw new Error('bus down') }), saveProgressJobId: jest.fn() })
    await expect(hooks.onStarted?.(makeRun(), false)).resolves.toBeUndefined()
    await expect(hooks.onFinished?.(makeRun(), 'completed', null)).resolves.toBeUndefined()
  })
})

describe('notifyRequester', () => {
  beforeEach(() => mockCreate.mockReset())

  it('notifies only the requester with ids and counts', async () => {
    await notifyRequester(
      'data_exit.run.completed',
      { runId: 'run-1', tenantId: TENANT, organizationId: null, status: 'completed', requestedByUserId: USER, totals: { records: 5, files: 0, bytes: 0, parts: 2 } },
      { resolve: jest.fn() as never },
    )
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserId: USER, sourceEntityId: 'run-1', linkHref: '/backend/config/data-exit/run-1', bodyVariables: expect.objectContaining({ records: '5', parts: '2' }) }),
      { tenantId: TENANT, organizationId: null },
    )
  })

  it('skips CLI runs without a requester', async () => {
    await notifyRequester('data_exit.run.failed', { runId: 'r', tenantId: TENANT, organizationId: null, status: 'failed', requestedByUserId: null }, { resolve: jest.fn() as never })
    expect(mockCreate).not.toHaveBeenCalled()
  })
})
