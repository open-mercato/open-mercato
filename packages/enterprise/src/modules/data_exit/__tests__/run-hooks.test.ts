const mockCreate = jest.fn()

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ create: mockCreate }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string) => {
      const dict: Record<string, string> = jest.requireActual('../i18n/pl.json')
      return dict[key]
    },
  }),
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
      expect.objectContaining({
        jobType: 'data_exit.run.export',
        name: 'Eksport danych',
        description: 'Eksport danych organizacji',
        cancellable: true,
        totalCount: 200,
      }),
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

  it('uses the translated tenant description for whole-tenant runs', async () => {
    const progress = makeProgress()
    const hooks = createRunHooks({ progress, emit: jest.fn(), saveProgressJobId: jest.fn() })
    await hooks.onStarted?.(makeRun({ organizationId: null }), false)
    expect(progress.createJob).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'Eksport danych tenanta' }),
      { tenantId: TENANT, organizationId: null, userId: USER },
    )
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

  it.each(['completed', 'failed'] as const)('notifies only the requester of a %s run in their own scope', async (status) => {
    const requesterScope = { tenantId: 'home-tenant', organizationId: 'home-organization' }
    const execute = jest.fn(async () => [requesterScope])
    await notifyRequester(
      `data_exit.run.${status}`,
      { runId: 'run-1', tenantId: TENANT, organizationId: null, status, requestedByUserId: USER, totals: { records: 5, files: 0, bytes: 0, parts: 2 } },
      { resolve: jest.fn(() => ({ getConnection: () => ({ execute }) })) as never },
    )
    expect(execute).toHaveBeenCalledWith(expect.any(String), ['run-1', TENANT, null, USER])
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserId: USER, sourceEntityId: 'run-1', linkHref: '/backend/config/data-exit/run-1', bodyVariables: expect.objectContaining({ records: '5', parts: '2' }) }),
      requesterScope,
    )
  })

  it('skips runs with no active requester in the persisted run', async () => {
    const execute = jest.fn(async () => [])
    await notifyRequester(
      'data_exit.run.failed',
      { runId: 'run-1', tenantId: TENANT, organizationId: ORG, status: 'failed', requestedByUserId: USER },
      { resolve: jest.fn(() => ({ getConnection: () => ({ execute }) })) as never },
    )
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('skips CLI runs without a requester', async () => {
    await notifyRequester('data_exit.run.failed', { runId: 'r', tenantId: TENANT, organizationId: null, status: 'failed', requestedByUserId: null }, { resolve: jest.fn() as never })
    expect(mockCreate).not.toHaveBeenCalled()
  })
})
