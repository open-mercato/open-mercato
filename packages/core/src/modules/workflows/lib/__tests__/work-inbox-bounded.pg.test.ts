/**
 * Bounded Work Inbox pagination against PostgreSQL (#8165 A1, A2, A6, A7).
 *
 * Proves the database half of the contract on real PostgreSQL 16:
 * - `UNION ALL` key selection matches `compareWorkInboxRows` across every
 *   offset window, priority normalization, null due dates, and UTF-8 `COLLATE "C"` ties;
 * - deep offsets hydrate ONLY the selected page ids inside a `REPEATABLE READ READ ONLY`
 *   transaction (verified via SQL statement capture + `EXPLAIN`);
 * - concurrent writers inserting rows mid-request cannot drift the snapshot's total/page;
 * - a source throwing a SQL error inside its `SAVEPOINT` rolls back only itself and
 *   leaves the snapshot usable for surviving sources.
 */

import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import {
  WorkflowDefinition,
  WorkflowInstance,
  WorkflowBranchInstance,
  WorkflowEvent,
  StepInstance,
  UserTask,
} from '../../data/entities'
import {
  clearWorkInboxSources,
  compareWorkInboxRows,
  normalizeWorkInboxPriority,
  registerWorkInboxSources,
} from '../work-inbox/provider'
import type {
  WorkInboxQuery,
  WorkInboxRow,
  WorkInboxScope,
  WorkInboxSourceContext,
} from '../work-inbox/provider'
import { sqlWorkInboxReadSession, type WorkInboxKeySource } from '../work-inbox/read-session'
import { listWorkInbox } from '../work-inbox/service'
import { userTaskWorkInboxSource } from '../work-inbox/user-task-source'
import { makeTaskVisibilityContext } from './helpers/taskVisibilityContext'
import {
  acquireWorkflowsPgDatabase,
  runsAgainstPostgres,
  type WorkflowsPgDatabase,
} from './workflowsPgDatabase'

const tenantId = randomUUID()
const organizationId = randomUUID()
const userId = randomUUID()
const maybe = runsAgainstPostgres ? describe : describe.skip

const PRIORITIES = ['extreme', 'HIGH', 'medium', 'low', null, 'urgent'] as const

function makeQuery(overrides: Partial<WorkInboxQuery> = {}): WorkInboxQuery {
  return {
    kinds: null,
    moduleIds: null,
    entityTypes: null,
    roles: null,
    priorities: null,
    statuses: null,
    overdueOnly: false,
    myWork: false,
    assignedTo: null,
    workflowInstanceId: null,
    limit: 50,
    offset: 0,
    now: new Date('2026-07-28T12:00:00.000Z'),
    ...overrides,
  }
}

const scope: WorkInboxScope = {
  tenantId,
  organizationIds: [organizationId],
  userId,
  roles: [],
  visibility: makeTaskVisibilityContext({
    userId,
    tenantId,
    organizationIds: [organizationId],
    grantedFeatures: ['workflows.tasks.view', 'workflows.tasks.view_all'],
  }),
}

maybe('bounded Work Inbox pagination against PostgreSQL (#8165)', () => {
  let orm: MikroORM
  let database: WorkflowsPgDatabase | undefined
  const statements: string[] = []
  const seeded: UserTask[] = []

  beforeAll(async () => {
    database = await acquireWorkflowsPgDatabase()
    orm = await MikroORM.init({
      entities: [
        WorkflowDefinition,
        WorkflowInstance,
        WorkflowBranchInstance,
        WorkflowEvent,
        StepInstance,
        UserTask,
      ],
      clientUrl: database.url,
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
      debug: ['query'],
      logger: (message) => {
        statements.push(message)
      },
    })
    await orm.schema.refresh()

    const em = orm.em.fork()
    const workflowInstanceId = randomUUID()
    const stepInstanceId = randomUUID()
    for (let index = 0; index < 60; index += 1) {
      const task = new UserTask()
      task.id = randomUUID()
      task.workflowInstanceId = workflowInstanceId
      task.stepInstanceId = stepInstanceId
      task.taskName = `PG Bounded Task ${index}`
      task.status = index % 2 === 0 ? 'PENDING' : 'IN_PROGRESS'
      task.priority = PRIORITIES[index % PRIORITIES.length]
      task.dueDate = index % 3 === 0 ? new Date(Date.UTC(2026, 7, 1, 0, Math.floor(index / 3))) : null
      task.createdAt = new Date(Date.UTC(2026, 6, 1, 0, Math.floor(index / 2)))
      task.updatedAt = new Date(Date.UTC(2026, 6, 1, 0, Math.floor(index / 2)))
      task.tenantId = tenantId
      task.organizationId = organizationId
      task.assignedTo = userId
      em.persist(task)
      seeded.push(task)
    }
    await em.flush()
  }, 120_000)

  afterAll(async () => {
    if (orm) await orm.close(true)
    if (database) await database.release()
  })

  function referenceRow(task: UserTask, moduleId: string, kind: string): WorkInboxRow {
    return {
      id: task.id,
      kind,
      moduleId,
      title: task.taskName,
      description: null,
      status: task.status,
      priority: normalizeWorkInboxPriority(task.priority),
      dueDate: task.dueDate ? task.dueDate.toISOString() : null,
      overdue: false,
      createdAt: task.createdAt.toISOString(),
      updatedAt: task.updatedAt.toISOString(),
      assignedTo: task.assignedTo ?? null,
      assignedToRoles: null,
      claimedBy: null,
      entityTypes: [],
      entityBindings: [],
      detailHref: null,
      actions: [],
      details: {},
    }
  }

  function keySource(kind: string, status: string): WorkInboxKeySource {
    return {
      moduleId: 'workflows',
      kind,
      relation: {
        entity: UserTask,
        where: { tenantId, organizationId: { $in: [organizationId] }, status },
        columns: { id: 'id', priority: 'priority', dueAt: 'dueDate', createdAt: 'createdAt' },
      },
    }
  }

  test('UNION ALL key page matches canonical JS comparator across every window', async () => {
    const sources = [keySource('kind_pending', 'PENDING'), keySource('kind_progress', 'IN_PROGRESS')]
    const reference = [
      ...seeded
        .filter((task) => task.status === 'PENDING')
        .map((task) => referenceRow(task, 'workflows', 'kind_pending')),
      ...seeded
        .filter((task) => task.status === 'IN_PROGRESS')
        .map((task) => referenceRow(task, 'workflows', 'kind_progress')),
    ]
      .sort(compareWorkInboxRows)
      .map((row) => `${row.kind}:${row.id}`)

    const em = orm.em.fork() as unknown as EntityManager
    for (const offset of [0, 17, 50, 59, 60]) {
      const page = await sqlWorkInboxReadSession.selectKeyPage(em as never, sources, {
        limit: 10,
        offset,
      })
      expect(page.map((key) => `${key.kind}:${key.id}`)).toEqual(reference.slice(offset, offset + 10))
    }

    const counts = await sqlWorkInboxReadSession.countKeys(em as never, sources[0])
    expect(counts).toEqual({ total: 30, distinctIds: 30 })
  })

  test('coordinator hydrates only the selected page at deep offsets in a repeatable-read snapshot', async () => {
    clearWorkInboxSources()
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [userTaskWorkInboxSource] }])
    const em = orm.em.fork()
    const context: WorkInboxSourceContext = {
      scope,
      resolve: <T,>(name: string): T => {
        if (name === 'em') return em as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
    const reference = seeded
      .map((task) => referenceRow(task, 'workflows', 'user_task'))
      .sort(compareWorkInboxRows)
      .map((row) => row.id)

    const executedQueries: Array<{ sql: string; params: unknown[] }> = []
    const connection = em.getConnection()
    const originalExecute = connection.execute.bind(connection)
    const executeSpy = jest.spyOn(connection, 'execute')
    executeSpy.mockImplementation(((queryOrKnex: unknown, params?: unknown[], ...rest: unknown[]) => {
      if (typeof queryOrKnex === 'string') {
        executedQueries.push({ sql: queryOrKnex, params: Array.isArray(params) ? params : [] })
      }
      return (originalExecute as (...args: unknown[]) => Promise<unknown>)(queryOrKnex, params, ...rest)
    }) as typeof connection.execute)

    let result
    try {
      statements.length = 0
      result = await listWorkInbox(makeQuery({ limit: 5, offset: 52 }), context)
    } finally {
      executeSpy.mockRestore()
    }

    expect(result.rows.map((row) => row.id)).toEqual(reference.slice(52, 57))
    expect(result.total).toBe(60)
    expect(result.candidateCount).toBe(5)

    // Exactly one full-row hydration SELECT bounded to the 5 selected ids.
    const hydration = statements.filter((statement) => /select "u0"\.\*/i.test(statement))
    expect(hydration).toHaveLength(1)
    expect((hydration[0].match(/'[0-9a-f-]{36}'|\$\d+|\?/gi) ?? []).length).toBeLessThan(20)
    expect(statements.some((statement) => /repeatable read/i.test(statement))).toBe(true)
    expect(statements.some((statement) => /read only/i.test(statement))).toBe(true)

    // EXPLAIN against the exact parameterized key-page SQL confirms outer Limit/Offset.
    const keyPageCall = executedQueries.find((q) => /order by k\.priority_rank/i.test(q.sql))
    expect(keyPageCall).toBeDefined()
    const explainRows = (await em.getConnection().execute(
      `explain ${keyPageCall!.sql}`,
      keyPageCall!.params,
    )) as Array<{ 'QUERY PLAN': string }>
    expect(explainRows.map((row) => row['QUERY PLAN']).join('\n')).toMatch(/Limit/i)

    // Offset beyond total skips hydration completely while returning exact count.
    statements.length = 0
    const past = await listWorkInbox(makeQuery({ limit: 5, offset: 100000 }), context)
    expect(past).toMatchObject({ rows: [], total: 60, candidateCount: 0 })
    expect(statements.filter((statement) => /select "u0"\.\*/i.test(statement))).toHaveLength(0)
  })

  test('executes §6.4 visibility predicates, empty org scope, and page-scoped entity-hidden diagnostics in SQL', async () => {
    clearWorkInboxSources()
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [userTaskWorkInboxSource] }])

    const scopedTenantId = randomUUID()
    const scopedOrgId = randomUUID()
    const scopedUserId = randomUUID()
    const wfId = randomUUID()
    const stepId = randomUUID()
    const visibleTaskId = randomUUID()
    const hiddenTaskId = randomUUID()

    const seedEm = orm.em.fork()
    const visibleTask = new UserTask()
    visibleTask.id = visibleTaskId
    visibleTask.workflowInstanceId = wfId
    visibleTask.stepInstanceId = stepId
    visibleTask.taskName = 'Allowed entity task'
    visibleTask.status = 'PENDING'
    visibleTask.priority = 'low'
    visibleTask.assignedTo = scopedUserId
    visibleTask.assignedToRoles = ['reviewer']
    visibleTask.entityBindings = [{ entityType: 'sales:order', entityId: 'ord-1' }]
    visibleTask.entityTypes = ['sales:order']
    visibleTask.tenantId = scopedTenantId
    visibleTask.organizationId = scopedOrgId
    visibleTask.createdAt = new Date('2026-07-02T00:00:00.000Z')
    visibleTask.updatedAt = new Date('2026-07-02T00:00:00.000Z')

    const hiddenTask = new UserTask()
    hiddenTask.id = hiddenTaskId
    hiddenTask.workflowInstanceId = wfId
    hiddenTask.stepInstanceId = stepId
    hiddenTask.taskName = 'Restricted entity task'
    hiddenTask.status = 'PENDING'
    hiddenTask.priority = 'extreme'
    hiddenTask.assignedTo = scopedUserId
    hiddenTask.assignedToRoles = ['reviewer']
    hiddenTask.entityBindings = [{ entityType: 'customers:person', entityId: 'per-1' }]
    hiddenTask.entityTypes = ['customers:person']
    hiddenTask.tenantId = scopedTenantId
    hiddenTask.organizationId = scopedOrgId
    hiddenTask.createdAt = new Date('2026-07-01T00:00:00.000Z')
    hiddenTask.updatedAt = new Date('2026-07-01T00:00:00.000Z')

    seedEm.persist([visibleTask, hiddenTask])
    await seedEm.flush()

    try {
      const entityAccess = {
        'sales:order': { kind: 'requires' as const, features: ['sales.orders.view'] },
        'customers:person': { kind: 'requires' as const, features: ['customers.people.view'] },
      }

      // 1. Non-admin caller: entity gate filters `customers:person` in SQL (`$contained`),
      //    combining with `$contains` and `$overlap` predicates cleanly in PostgreSQL.
      const employeeScope: WorkInboxScope = {
        tenantId: scopedTenantId,
        organizationIds: [scopedOrgId],
        userId: scopedUserId,
        roles: ['reviewer'],
        visibility: makeTaskVisibilityContext({
          userId: scopedUserId,
          tenantId: scopedTenantId,
          organizationIds: [scopedOrgId],
          roleNames: ['reviewer'],
          grantedFeatures: ['workflows.tasks.view', 'sales.orders.view'],
          entityAccess,
        }),
      }
      const em = orm.em.fork()
      const employeeRes = await listWorkInbox(
        makeQuery({ entityTypes: ['sales:order'], roles: ['reviewer'], limit: 10 }),
        { scope: employeeScope, resolve: <T,>(name: string) => (name === 'em' ? (em as T) : (null as T)) },
      )
      expect(employeeRes.rows.map((r) => r.id)).toEqual([visibleTaskId])
      expect(employeeRes.total).toBe(1)
      expect(employeeRes.entityHidden).toEqual([])

      // 2. Empty `organizationIds: []` returns zero rows/count and never leaks tenant rows.
      const emptyOrgRes = await listWorkInbox(makeQuery({ limit: 10 }), {
        scope: { ...employeeScope, organizationIds: [] },
        resolve: <T,>(name: string) => (name === 'em' ? (em as T) : (null as T)),
      })
      expect(emptyOrgRes.rows).toEqual([])
      expect(emptyOrgRes.total).toBe(0)
      expect(emptyOrgRes.candidateCount).toBe(0)

      // 3. Diagnosable `view_all` admin: page 1 (limit=1) returns only the hidden marker
      //    while keeping candidate total=2 and candidateCount=1.
      const adminScope: WorkInboxScope = {
        ...employeeScope,
        visibility: makeTaskVisibilityContext({
          userId: scopedUserId,
          tenantId: scopedTenantId,
          organizationIds: [scopedOrgId],
          roleNames: ['reviewer'],
          grantedFeatures: ['workflows.tasks.view', 'workflows.tasks.view_all', 'sales.orders.view'],
          entityAccess,
        }),
      }
      const adminPage1 = await listWorkInbox(makeQuery({ limit: 1, offset: 0 }), {
        scope: adminScope,
        resolve: <T,>(name: string) => (name === 'em' ? (em as T) : (null as T)),
      })
      expect(adminPage1.rows).toEqual([])
      expect(adminPage1.total).toBe(2)
      expect(adminPage1.candidateCount).toBe(1)
      expect(adminPage1.entityHidden).toEqual([
        { id: hiddenTaskId, reason: 'denied:entity-access', entityType: 'customers:person' },
      ])
    } finally {
      const cleanupEm = orm.em.fork()
      await cleanupEm.nativeDelete(UserTask, { id: { $in: [visibleTaskId, hiddenTaskId] } })
    }
  })

  test('repeatable-read snapshot isolates totals and keys from a concurrent writer', async () => {
    clearWorkInboxSources()
    const insertedId = randomUUID()
    let injectedConcurrentWrite = false
    const concurrentSource = {
      ...userTaskWorkInboxSource,
      bounded: {
        prepare: async (query: WorkInboxQuery, context: WorkInboxSourceContext) => {
          const base = await userTaskWorkInboxSource.bounded!.prepare(query, context)
          return {
            keys: base!.keys,
            hydrate: async (ids: readonly string[], hydrationContext: WorkInboxSourceContext) => {
              if (!injectedConcurrentWrite) {
                injectedConcurrentWrite = true
                // Insert a new extreme-priority task on a separate connection AFTER snapshot began.
                const writerEm = orm.em.fork()
                const extra = new UserTask()
                extra.id = insertedId
                extra.workflowInstanceId = seeded[0].workflowInstanceId
                extra.stepInstanceId = seeded[0].stepInstanceId
                extra.taskName = 'Concurrent extreme task'
                extra.status = 'PENDING'
                extra.priority = 'extreme'
                extra.dueDate = new Date(Date.UTC(2025, 0, 1))
                extra.createdAt = new Date(Date.UTC(2025, 0, 1))
                extra.updatedAt = new Date(Date.UTC(2025, 0, 1))
                extra.tenantId = tenantId
                extra.organizationId = organizationId
                extra.assignedTo = userId
                writerEm.persist(extra)
                await writerEm.flush()
              }
              return base!.hydrate(ids, hydrationContext)
            },
          }
        },
      },
    }
    registerWorkInboxSources([{ moduleId: 'workflows', sources: [concurrentSource] }])

    const em = orm.em.fork()
    const context: WorkInboxSourceContext = {
      scope,
      resolve: <T,>(name: string): T => {
        if (name === 'em') return em as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }

    try {
      const result = await listWorkInbox(makeQuery({ limit: 5, offset: 0 }), context)
      expect(injectedConcurrentWrite).toBe(true)
      // Snapshot still sees the pre-writer count of 60 and does not include the mid-flight row.
      expect(result.total).toBe(60)
      expect(result.rows.map((r) => r.id)).not.toContain(insertedId)
    } finally {
      const cleanupEm = orm.em.fork()
      await cleanupEm.nativeDelete(UserTask, { id: insertedId })
    }
  })

  test('a source failing with a SQL error inside its savepoint leaves the snapshot usable for surviving sources', async () => {
    clearWorkInboxSources()
    registerWorkInboxSources([
      { moduleId: 'workflows', sources: [userTaskWorkInboxSource] },
      {
        moduleId: 'broken_module',
        sources: [
          {
            kind: 'broken_kind',
            moduleId: 'broken_module',
            list: async () => ({ rows: [], total: 0 }),
            bounded: {
              prepare: async (_query, sourceContext) => {
                const sourceEm = sourceContext.resolve<EntityManager>('em')
                await sourceEm.getConnection().execute('select * from a_table_that_does_not_exist')
                return null
              },
            },
          },
        ],
      },
    ])

    const em = orm.em.fork()
    const context: WorkInboxSourceContext = {
      scope,
      resolve: <T,>(name: string): T => {
        if (name === 'em') return em as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }

    const result = await listWorkInbox(makeQuery({ limit: 3, offset: 0 }), context)

    expect(result.rows).toHaveLength(3)
    expect(result.total).toBe(60)
    expect(result.kinds).toEqual(['user_task'])
    expect(result.degradedKinds).toEqual(['broken_kind'])
    expect(result.sourceIssues).toEqual([
      { moduleId: 'broken_module', kind: 'broken_kind', code: 'source-failed' },
    ])
  })
})
