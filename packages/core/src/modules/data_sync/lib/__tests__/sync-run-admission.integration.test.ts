/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { ProgressJob } from '../../../progress/data/entities'
import { createProgressService } from '../../../progress/lib/progressServiceImpl'
import { SyncCursor, SyncRun, SyncSchedule } from '../../data/entities'
import { createSyncRunService, SyncRunOverlapError } from '../sync-run-service'
import { startDataSyncRun } from '../start-run'
import { registerDataSyncAdapter } from '../adapter-registry'

const mockEnqueue = jest.fn(async () => 'queued-job')
const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockGetIntegration = jest.fn()
const mockResolveAuthorizedOrg = jest.fn()

jest.mock('../queue', () => ({
  getSyncQueue: () => ({ enqueue: mockEnqueue }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  getIntegration: (...args: unknown[]) => mockGetIntegration(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => mockResolveAuthorizedOrg(...args),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('data sync run admission in PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_USER: 'sync_test', POSTGRES_PASSWORD: 'sync_test', POSTGRES_DB: 'sync_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .withStartupTimeout(60_000)
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      user: 'sync_test',
      password: 'sync_test',
      dbName: 'sync_test',
      entities: [SyncRun, SyncCursor, SyncSchedule, ProgressJob],
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
  }, 90_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('allows only one terminal transition across independent worker sessions', async () => {
    const scope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const first = createSyncRunService(orm.em.fork())
    const second = createSyncRunService(orm.em.fork())
    const run = await first.createRun({ integrationId: 'sync_terminal', entityType: 'products', direction: 'import' }, scope)
    await first.markStatus(run.id, 'running', scope)
    const claims = await Promise.all([first, second].map((service) => service.markStatus(run.id, 'completed', scope)))
    expect(claims.filter(Boolean)).toHaveLength(1)
    expect(claims.find(Boolean)).toMatchObject({ status: 'completed', batchesCompleted: 0 })
  })

  it('admits a single active run per scope and allows a new run after completion', async () => {
    const scope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const input = {
      integrationId: 'sync_fixture', entityType: 'catalog.product', direction: 'import' as const, cursor: 'page-2',
    }
    const first = createSyncRunService(orm.em.fork())
    const second = createSyncRunService(orm.em.fork())
    const prepareProgressJob = jest.fn(async () => randomUUID())
    const results = await Promise.allSettled([
      first.createRun(input, scope, prepareProgressJob),
      second.createRun(input, { ...scope, tenantId: scope.tenantId.toUpperCase() }, prepareProgressJob),
    ])

    const accepted = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
    const refused = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : [])
    expect(accepted).toHaveLength(1)
    expect(refused).toHaveLength(1)
    expect(refused[0]).toBeInstanceOf(SyncRunOverlapError)
    expect(prepareProgressJob).toHaveBeenCalledTimes(1)
    expect(accepted[0]).toMatchObject({ status: 'pending', cursor: 'page-2', initialCursor: 'page-2' })
    await expect(second.listRuns({
      integrationId: input.integrationId, entityType: input.entityType, direction: input.direction, page: 1, pageSize: 10,
    }, scope)).resolves.toMatchObject({ total: 1, items: [{ id: accepted[0].id }] })

    const independentRuns = await Promise.all([
      first.createRun(input, { ...scope, organizationId: randomUUID() }),
      second.createRun({ ...input, direction: 'export' }, scope),
    ])
    expect(independentRuns).toHaveLength(2)

    await first.markStatus(accepted[0].id, 'running', scope)
    await expect(second.createRun(input, scope)).rejects.toBeInstanceOf(SyncRunOverlapError)
    await first.markStatus(accepted[0].id, 'completed', scope)
    await expect(second.createRun(input, scope)).resolves.toMatchObject({ status: 'pending' })
  })

  it('resolves the latest committed shared cursor inside admission when a predecessor commits between precheck and claim', async () => {
    const scope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const service = createSyncRunService(orm.em.fork())
    const predecessor = await service.createRun(
      { integrationId: 'sync_cursor_race', entityType: 'catalog.product', direction: 'import', cursor: 'cursor-v1' },
      scope,
    )
    await service.markStatus(predecessor.id, 'running', scope)
    await service.commitBatchProgress(predecessor.id, { batchesCompleted: 1, createdCount: 2 }, 'cursor-v2', scope, { expectedBatchesCompleted: 0 })
    await service.markStatus(predecessor.id, 'completed', scope)

    const next = await createSyncRunService(orm.em.fork()).createRun(
      { integrationId: 'sync_cursor_race', entityType: 'catalog.product', direction: 'import', resolveCursorOnAdmission: 'shared' },
      scope,
    )
    expect(next.cursor).toBe('cursor-v2')
    expect(next.initialCursor).toBe('cursor-v2')
  })

  it('emits progress.job.created only after commit and rolls back ProgressJob on failed run insert', async () => {
    const scope = { organizationId: randomUUID(), tenantId: randomUUID(), userId: randomUUID() }
    const observedVisibility: boolean[] = []
    const eventBus = {
      emit: jest.fn(async (_event: string, payload: { jobId: string }) => {
        const committedJob = await orm.em.fork().findOne(ProgressJob, { id: payload.jobId })
        observedVisibility.push(committedJob !== null)
      }),
    }
    const progressEm = orm.em.fork()
    const progressService = createProgressService(progressEm, eventBus as never)
    const syncRunService = createSyncRunService(orm.em.fork())

    const started = await startDataSyncRun({
      syncRunService,
      progressService,
      scope,
      input: { integrationId: 'sync_commit_event', entityType: 'catalog.product', direction: 'import' },
    })

    expect(started.progressJob).not.toBeNull()
    expect(eventBus.emit).toHaveBeenCalledTimes(1)
    expect(observedVisibility).toEqual([true])

    const failingEventBus = { emit: jest.fn() }
    const failingProgressService = createProgressService(orm.em.fork(), failingEventBus)
    const beforeJobs = await orm.em.fork().count(ProgressJob, { tenantId: scope.tenantId, organizationId: scope.organizationId })
    await orm.em.execute(`
      alter table sync_runs add constraint reject_rollback_fixture
      check (integration_id <> 'sync_rollback_fixture')
    `)
    try {
      await expect(startDataSyncRun({
        syncRunService: createSyncRunService(orm.em.fork()),
        progressService: failingProgressService,
        scope,
        input: { integrationId: 'sync_rollback_fixture', entityType: 'catalog.product', direction: 'import' },
      })).rejects.toThrow('reject_rollback_fixture')
      const afterJobs = await orm.em.fork().count(ProgressJob, { tenantId: scope.tenantId, organizationId: scope.organizationId })
      expect(afterJobs).toBe(beforeJobs)
      expect(failingEventBus.emit).not.toHaveBeenCalled()
    } finally {
      await orm.em.execute('alter table sync_runs drop constraint reject_rollback_fixture')
    }
  })

  it('unblocks the next admission after a queue failure by failing the pending run and its progress job', async () => {
    const scope = { organizationId: randomUUID(), tenantId: randomUUID(), userId: randomUUID() }
    const em = orm.em.fork()
    const syncRunService = createSyncRunService(em)
    const progressService = createProgressService(em, { emit: jest.fn(async () => undefined) })
    const input = {
      integrationId: 'sync_enqueue_failure', entityType: 'catalog.product', direction: 'import' as const,
    }
    mockEnqueue.mockRejectedValueOnce(new Error('queue connection unavailable'))

    await expect(startDataSyncRun({ syncRunService, progressService, scope, input })).rejects.toThrow('queue connection unavailable')
    const failed = await orm.em.fork().findOneOrFail(SyncRun, {
      tenantId: scope.tenantId, organizationId: scope.organizationId, integrationId: input.integrationId,
    })
    expect(failed.status).toBe('failed')
    await expect(orm.em.fork().findOne(ProgressJob, { id: failed.progressJobId! })).resolves.toMatchObject({ status: 'failed' })
    await expect(startDataSyncRun({ syncRunService, progressService, scope, input })).resolves.toMatchObject({
      run: { status: 'pending' },
    })
  })

  it('enforces single 201 and 409 refusals at the HTTP route, retry, and scheduled boundaries with scoped actors', async () => {
    const { POST: startRunPost } = await import('../../api/run')
    const { POST: retryRunPost } = await import('../../api/runs/[id]/retry')
    const { default: handleScheduled } = await import('../../workers/sync-scheduled')

    const scope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const foreignScope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const actorA = { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId }
    const actorB = { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId }
    const foreignActor = { sub: randomUUID(), tenantId: foreignScope.tenantId, orgId: foreignScope.organizationId }

    const integrationId = `sync_http_${randomUUID().slice(0, 8)}`
    const providerKey = `http_provider_${randomUUID().slice(0, 8)}`
    registerDataSyncAdapter({
      providerKey,
      direction: 'import',
      supportedEntities: ['catalog.product'],
      streamImport: jest.fn(),
      getMapping: async ({ entityType }) => ({ entityType, matchStrategy: 'externalId', fields: [] }),
    })
    mockGetIntegration.mockReturnValue({ id: integrationId, providerKey })

    const makeContainer = () => {
      const requestEm = orm.em.fork()
      const eventBus = { emit: jest.fn(async () => undefined) }
      const syncRunService = createSyncRunService(requestEm)
      const progressService = createProgressService(requestEm, eventBus as never)
      const integrationStateService = { isEnabled: jest.fn(async () => true) }
      return {
        resolve: (token: string) => {
          if (token === 'em') return requestEm
          if (token === 'dataSyncRunService') return syncRunService
          if (token === 'progressService') return progressService
          if (token === 'integrationStateService') return integrationStateService
          if (token === 'crudMutationGuardService') return undefined
          throw new Error(`Unexpected token: ${token}`)
        },
      }
    }
    mockCreateRequestContainer.mockImplementation(async () => makeContainer())
    mockResolveAuthorizedOrg.mockImplementation(async ({ auth }: { auth?: { orgId?: string | null } }) => auth?.orgId ?? null)

    // Unauthenticated start -> 401
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const unauthRes = await startRunPost(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ integrationId, entityType: 'catalog.product', direction: 'import' }),
    }))
    expect(unauthRes.status).toBe(401)

    // Concurrent HTTP starts from two independent actors -> exactly 1x 201 and 3x 409
    const actors = [actorA, actorB, actorA, actorB]
    let callIdx = 0
    mockGetAuthFromRequest.mockImplementation(async () => actors[callIdx++ % actors.length])

    const responses = await Promise.all(
      actors.map(() => startRunPost(new Request('http://localhost/api/data_sync/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ integrationId, entityType: 'catalog.product', direction: 'import' }),
      }))),
    )

    const statuses = responses.map((response) => response.status).sort((a, b) => a - b)
    expect(statuses).toEqual([201, 409, 409, 409])
    expect(mockEnqueue).toHaveBeenCalledTimes(1)

    const persistedRuns = await orm.em.fork().find(SyncRun, { tenantId: scope.tenantId, organizationId: scope.organizationId, integrationId })
    const persistedJobs = await orm.em.fork().find(ProgressJob, { tenantId: scope.tenantId, organizationId: scope.organizationId })
    expect(persistedRuns).toHaveLength(1)
    expect(persistedJobs).toHaveLength(1)

    // Concurrent scheduled tick while active -> skipped without mutating lastRunAt
    const scheduleEm = orm.em.fork()
    const schedule = scheduleEm.create(SyncSchedule, {
      integrationId,
      entityType: 'catalog.product',
      direction: 'import',
      scheduleType: 'cron',
      scheduleValue: '*/5 * * * *',
      fullSync: false,
      isEnabled: true,
      lastRunAt: null,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    await scheduleEm.persist(schedule).flush()
    const schedContainer = makeContainer()
    await handleScheduled(
      { id: 'sched-job', createdAt: new Date().toISOString(), payload: { scheduleId: schedule.id, scope } },
      { jobId: 'sched-job', attemptNumber: 1, queueName: 'data-sync-scheduled', resolve: schedContainer.resolve } as never,
    )
    const reloadedSchedule = await orm.em.fork().findOneOrFail(SyncSchedule, { id: schedule.id })
    expect(reloadedSchedule.lastRunAt).toBeNull()

    // Foreign-scope retry -> 404
    const winningRun = persistedRuns[0]
    mockGetAuthFromRequest.mockResolvedValueOnce(foreignActor)
    const foreignRetry = await retryRunPost(
      new Request(`http://localhost/api/data_sync/runs/${winningRun.id}/retry`, { method: 'POST', body: JSON.stringify({}) }),
      { params: { id: winningRun.id } },
    )
    expect(foreignRetry.status).toBe(404)

    // Mark winning run failed, then race Retry vs Start -> exactly 1x 201 and 1x 409
    await createSyncRunService(orm.em.fork()).markStatus(winningRun.id, 'failed', scope, 'transient')
    mockGetAuthFromRequest.mockResolvedValue(actorA)
    const [retryRes, startRes] = await Promise.all([
      retryRunPost(
        new Request(`http://localhost/api/data_sync/runs/${winningRun.id}/retry`, { method: 'POST', body: JSON.stringify({}) }),
        { params: { id: winningRun.id } },
      ),
      startRunPost(new Request('http://localhost/api/data_sync/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ integrationId, entityType: 'catalog.product', direction: 'import' }),
      })),
    ])
    expect([retryRes.status, startRes.status].sort((a, b) => a - b)).toEqual([201, 409])
    expect(mockEnqueue).toHaveBeenCalledTimes(2)
  })
})
