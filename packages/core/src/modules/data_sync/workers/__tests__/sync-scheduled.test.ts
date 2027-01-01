/** @jest-environment node */

import { asValue, createContainer } from 'awilix'
import { SyncRunOverlapError } from '../../lib/sync-run-service'

const mockFindOneWithDecryption = jest.fn()
const mockGetSyncQueue = jest.fn()

const mockEnqueue = jest.fn()

const mockSyncRunService = {
  findRunningOverlap: jest.fn(),
  resolveCursor: jest.fn(),
  createRun: jest.fn(),
}

const mockProgressService = {
  createJob: jest.fn(),
}

const mockIntegrationStateService = {
  isEnabled: jest.fn(),
}

const mockEm = {
  flush: jest.fn(),
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../lib/queue', () => ({
  getSyncQueue: (...args: unknown[]) => mockGetSyncQueue(...args),
}))

jest.mock('../../data/entities', () => ({
  SyncSchedule: class SyncSchedule {},
}))

const mockResolveAdapterForIntegration = jest.fn()

jest.mock('../../lib/start-cursor', () => ({
  ...jest.requireActual('../../lib/start-cursor'),
  resolveAdapterForIntegration: (...args: unknown[]) => mockResolveAdapterForIntegration(...args),
}))

type WorkerModule = typeof import('../sync-scheduled')
let handle: WorkerModule['default']

const adapter = {
  direction: 'bidirectional',
  streamImport: jest.fn(),
  streamExport: jest.fn(),
}

const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }

function buildContext() {
  return {
    resolve: (token: string) => {
      if (token === 'em') return mockEm
      if (token === 'dataSyncRunService') return mockSyncRunService
      if (token === 'progressService') return mockProgressService
      if (token === 'integrationStateService') return mockIntegrationStateService
      throw new Error(`Unexpected token: ${token}`)
    },
  } as never
}

function buildJob() {
  return {
    payload: {
      scheduleId: 'schedule-1',
      scope,
    },
  } as never
}

beforeAll(async () => {
  const workerModule = await import('../sync-scheduled')
  handle = workerModule.default
})

describe('data-sync scheduled worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetSyncQueue.mockReturnValue({ enqueue: mockEnqueue })
    mockIntegrationStateService.isEnabled.mockResolvedValue(true)
    mockSyncRunService.findRunningOverlap.mockResolvedValue(null)
    mockSyncRunService.resolveCursor.mockResolvedValue('cursor-1')
    mockSyncRunService.createRun.mockImplementation(async (_input, _scope, prepareProgressJob) => ({
      id: 'run-1',
      progressJobId: await prepareProgressJob(),
    }))
    mockProgressService.createJob.mockResolvedValue({ id: 'progress-1' })
    mockEm.flush.mockResolvedValue(undefined)
    mockResolveAdapterForIntegration.mockReturnValue(adapter)
  })

  it.each([null, { direction: 'import', streamImport: jest.fn() }, { direction: 'bidirectional' }])(
    'does not launch a stale export schedule after the adapter loses export support',
    async (current) => {
      mockResolveAdapterForIntegration.mockReturnValueOnce(current)
      const schedule = { id: 'schedule-1', integrationId: 'test', entityType: 'products', direction: 'export', isEnabled: true }
      mockFindOneWithDecryption.mockResolvedValue(schedule)
      await handle(buildJob(), buildContext())
      expect(mockSyncRunService.createRun).not.toHaveBeenCalled()
      expect(mockEnqueue).not.toHaveBeenCalled()
      expect(schedule).not.toHaveProperty('lastRunAt')
    },
  )

  it('creates a ProgressJob and links it to the scheduled run', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: true,
      fullSync: false,
    })

    await handle(buildJob(), buildContext())

    expect(mockProgressService.createJob).toHaveBeenCalledTimes(1)
    expect(mockSyncRunService.createRun).toHaveBeenCalledTimes(1)
    const createRunInput = mockSyncRunService.createRun.mock.calls[0][0]
    await expect(mockSyncRunService.createRun.mock.results[0].value).resolves.toMatchObject({ progressJobId: 'progress-1' })
    expect(createRunInput.triggeredBy).toBe('scheduler')
    expect(createRunInput.cursor).toBeNull()
    expect(createRunInput.resolveCursorOnAdmission).toBe('shared')
  })

  it('queues the scheduled run without progress registered', async () => {
    const container = createContainer()
    container.register({
      em: asValue(mockEm),
      dataSyncRunService: asValue(mockSyncRunService),
      integrationStateService: asValue(mockIntegrationStateService),
    })
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1', integrationId: 'sync_excel', entityType: 'customers.person',
      direction: 'import', isEnabled: true, fullSync: false,
    })
    await handle(buildJob(), { resolve: container.resolve.bind(container) } as ReturnType<typeof buildContext>)
    await expect(mockSyncRunService.createRun.mock.results[0].value).resolves.toMatchObject({ progressJobId: null })
    expect(mockEnqueue).toHaveBeenCalledTimes(1)
  })

  it('enqueues the import job with a tenant/organization-scoped payload', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: true,
      fullSync: false,
    })

    await handle(buildJob(), buildContext())

    expect(mockGetSyncQueue).toHaveBeenCalledWith('data-sync-import')
    expect(mockEnqueue).toHaveBeenCalledTimes(1)
    const enqueuePayload = mockEnqueue.mock.calls[0][0]
    expect(enqueuePayload.runId).toBe('run-1')
    expect(enqueuePayload.scope.organizationId).toBe('org-1')
    expect(enqueuePayload.scope.tenantId).toBe('tenant-1')
  })

  it('updates lastRunAt before enqueuing', async () => {
    const schedule = {
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: true,
      fullSync: false,
      lastRunAt: null as Date | null,
    }
    mockFindOneWithDecryption.mockResolvedValue(schedule)

    await handle(buildJob(), buildContext())

    expect(schedule.lastRunAt).toBeInstanceOf(Date)
    expect(mockEm.flush).toHaveBeenCalled()
  })

  it('leaves lastRunAt unchanged when the admission check refuses the schedule', async () => {
    const schedule = {
      id: 'schedule-1', integrationId: 'sync_excel', entityType: 'customers.person',
      direction: 'import', isEnabled: true, fullSync: false, lastRunAt: null,
    }
    mockFindOneWithDecryption.mockResolvedValue(schedule)
    mockSyncRunService.createRun.mockRejectedValueOnce(new SyncRunOverlapError())

    await expect(handle(buildJob(), buildContext())).resolves.toBeUndefined()
    expect(schedule.lastRunAt).toBeNull()
    expect(mockEm.flush).not.toHaveBeenCalled()
    expect(mockProgressService.createJob).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  // A schedule has no parameter form, but the adapter's declared defaults still
  // apply — otherwise the same adapter sees a different parameter set from a
  // schedule than from the dashboard, and silently takes a different branch.
  it('hands the adapter its declared run-parameter defaults', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: true,
      fullSync: false,
    })
    mockResolveAdapterForIntegration.mockReturnValue({
      ...adapter,
      providerKey: 'excel',
      runParameters: [
        { key: 'dryRun', label: 'Dry run', type: 'boolean', defaultValue: true },
        { key: 'mode', label: 'Mode', type: 'select', defaultValue: 'fast', options: [{ value: 'fast' }, { value: 'thorough' }] },
        { key: 'startId', label: 'Start id', type: 'number' },
      ],
    })

    await handle(buildJob(), buildContext())

    const createRunInput = mockSyncRunService.createRun.mock.calls[0][0]
    expect(createRunInput.parameters).toEqual({ dryRun: true, mode: 'fast' })
  })

  it('stores null parameters when the adapter declares none', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: true,
      fullSync: false,
    })

    await handle(buildJob(), buildContext())

    const createRunInput = mockSyncRunService.createRun.mock.calls[0][0]
    expect(createRunInput.parameters).toBeNull()
  })

  it('skips the run when the adapter declares a default that violates its own declaration', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: true,
      fullSync: false,
    })
    mockResolveAdapterForIntegration.mockReturnValue({
      ...adapter,
      providerKey: 'excel',
      runParameters: [
        { key: 'startId', label: 'Start id', type: 'number', min: 0, defaultValue: -5 },
      ],
    })

    await handle(buildJob(), buildContext())

    expect(mockSyncRunService.createRun).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('resolves a null cursor for full-sync schedules', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'export',
      isEnabled: true,
      fullSync: true,
    })

    await handle(buildJob(), buildContext())

    expect(mockSyncRunService.resolveCursor).not.toHaveBeenCalled()
    expect(mockGetSyncQueue).toHaveBeenCalledWith('data-sync-export')
    const createRunInput = mockSyncRunService.createRun.mock.calls[0][0]
    expect(createRunInput.cursor).toBeNull()
    expect(createRunInput.resolveCursorOnAdmission).toBeUndefined()
  })

  it('skips disabled schedules without creating a run', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: false,
      fullSync: false,
    })

    await handle(buildJob(), buildContext())

    expect(mockProgressService.createJob).not.toHaveBeenCalled()
    expect(mockSyncRunService.createRun).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('skips when an overlapping run is already in progress', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: true,
      fullSync: false,
    })
    mockSyncRunService.findRunningOverlap.mockResolvedValue({ id: 'running-1' })

    await handle(buildJob(), buildContext())

    expect(mockProgressService.createJob).not.toHaveBeenCalled()
    expect(mockSyncRunService.createRun).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })

  it('skips when the integration is disabled', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'schedule-1',
      integrationId: 'sync_excel',
      entityType: 'customers.person',
      direction: 'import',
      isEnabled: true,
      fullSync: false,
    })
    mockIntegrationStateService.isEnabled.mockResolvedValue(false)

    await handle(buildJob(), buildContext())

    expect(mockProgressService.createJob).not.toHaveBeenCalled()
    expect(mockSyncRunService.createRun).not.toHaveBeenCalled()
    expect(mockEnqueue).not.toHaveBeenCalled()
  })
})
