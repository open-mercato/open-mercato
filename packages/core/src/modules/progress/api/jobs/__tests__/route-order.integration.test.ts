/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { ProgressJob } from '../../../data/entities'
import { createProgressService } from '../../../lib/progressServiceImpl'
import { GET } from '../route'

const mockResolve = jest.fn()
const mockGetAuth = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: mockResolve })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

type ListBody = { items: Array<{ id: string }>; total: number; totalPages: number }

describeWithPostgres('progress jobs list paging against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'progress', POSTGRES_USER: 'progress', POSTGRES_PASSWORD: 'progress' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [ProgressJob],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'progress', user: 'progress', password: 'progress',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('returns every job exactly once when walking pages over a shared createdAt', async () => {
    const activeOrm = orm
    if (!activeOrm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const createdAt = new Date('2026-01-15T10:00:00.000Z')
    const em = activeOrm.em.fork()
    try {
      const rows = Array.from({ length: 30 }, (_, index) => em.create(ProgressJob, {
        jobType: 'test.export',
        name: `Partition ${index}`,
        status: 'running',
        partitionIndex: index,
        tenantId,
        organizationId,
      }))
      await em.flush()
      await em.nativeUpdate(ProgressJob, { tenantId, organizationId }, { createdAt, updatedAt: createdAt })
      await em.getConnection().execute('analyze progress_jobs')
      const seededIds = rows.map((row) => row.id).sort((left, right) => left.localeCompare(right))
      mockGetAuth.mockResolvedValue({ sub: randomUUID(), tenantId, orgId: organizationId })
      mockResolve.mockImplementation((key: string) => {
        if (key === 'em') return activeOrm.em.fork({ clear: true })
        if (key === 'organizationScopeService') {
          return {
            resolveForRequest: async () => ({
              tenantId,
              selectedId: organizationId,
              filterIds: [organizationId],
              allowedIds: [organizationId],
            }),
          }
        }
        throw new Error(`[internal] unexpected resolve(${key})`)
      })

      const walkedIds: string[] = []
      for (let page = 1; page <= 6; page += 1) {
        const response = await GET(new Request(`http://localhost/api/progress/jobs?page=${page}&pageSize=5`))
        expect(response.status).toBe(200)
        const body = (await response.json()) as ListBody
        expect(body.total).toBe(30)
        expect(body.totalPages).toBe(6)
        walkedIds.push(...body.items.map((item) => item.id))
      }

      expect(walkedIds).toHaveLength(30)
      expect([...walkedIds].sort((left, right) => left.localeCompare(right))).toEqual(seededIds)
    } finally {
      await em.nativeDelete(ProgressJob, { organizationId, tenantId })
    }
  }, 30_000)

  it('keeps older owned jobs visible when other users fill the active and recent limits', async () => {
    const activeOrm = orm
    if (!activeOrm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const userId = randomUUID()
    const otherUserId = randomUUID()
    const em = activeOrm.em.fork()
    const now = new Date()
    const earlier = new Date(now.getTime() - 10_000)
    const createJob = (status: 'running' | 'completed', starter: string, createdAt: Date) => em.create(ProgressJob, {
      tenantId,
      organizationId,
      startedByUserId: starter,
      status,
      createdAt,
      finishedAt: status === 'completed' ? createdAt : null,
      jobType: 'test.export',
      name: 'Test export',
    })

    try {
      const ownedActive = createJob('running', userId, earlier)
      const ownedRecent = createJob('completed', userId, earlier)
      for (let index = 0; index < 51; index += 1) createJob('running', otherUserId, now)
      for (let index = 0; index < 11; index += 1) createJob('completed', otherUserId, now)
      await em.flush()

      const service = createProgressService(em.fork(), { emit: jest.fn() })
      const ctx = {
        tenantId,
        organizationIds: [organizationId],
        listViewer: { userId, managedOrganizationIds: [], canManageWithoutOrganization: false },
      }
      expect((await service.getActiveJobs(ctx)).map((job) => job.id)).toEqual([ownedActive.id])
      expect((await service.getRecentlyCompletedJobs(ctx)).map((job) => job.id)).toEqual([ownedRecent.id])

      const managerCtx = { ...ctx, listViewer: { ...ctx.listViewer, managedOrganizationIds: [organizationId] } }
      const managedActive = await service.getActiveJobs(managerCtx)
      const managedRecent = await service.getRecentlyCompletedJobs(managerCtx)
      expect(managedActive).toHaveLength(50)
      expect(managedRecent).toHaveLength(10)
      expect(managedActive.every((job) => job.startedByUserId === otherUserId)).toBe(true)
      expect(managedRecent.every((job) => job.startedByUserId === otherUserId)).toBe(true)
    } finally {
      await em.nativeDelete(ProgressJob, { tenantId, organizationId })
    }
  })
})
