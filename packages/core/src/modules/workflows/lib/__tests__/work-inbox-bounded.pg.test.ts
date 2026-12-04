/**
 * Bounded Work Inbox pagination against PostgreSQL (#8165).
 *
 * Proves the SQL half of the contract the in-memory unit suites stand in for:
 * the UNION ALL key page orders exactly like the exported canonical comparator
 * (priority, due NULLS LAST, created, then COLLATE "C" ties), a deep offset
 * hydrates only the page's ids, and a source failure inside its savepoint
 * leaves the snapshot usable for the remaining sources.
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
import { clearWorkInboxSources, compareWorkInboxRows, registerWorkInboxSources } from '../work-inbox/provider'
import type { WorkInboxQuery, WorkInboxRow, WorkInboxScope, WorkInboxSourceContext } from '../work-inbox/provider'
import { sqlWorkInboxReadSession } from '../work-inbox/read-session'
import type { WorkInboxKeySource } from '../work-inbox/read-session'
import { listWorkInbox } from '../work-inbox/service'
import { userTaskWorkInboxSource } from '../work-inbox/user-task-source'
import { makeTaskVisibilityContext } from './helpers/taskVisibilityContext'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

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

maybe('bounded Work Inbox pagination against PostgreSQL', () => {
  let orm: MikroORM
  let database: WorkflowsPgDatabase | undefined
  const statements: string[] = []
  const seeded: UserTask[] = []

  beforeAll(async () => {
    database = await acquireWorkflowsPgDatabase()
    orm = await MikroORM.init({
      clientUrl: database.url,
      entities: [WorkflowDefinition, WorkflowInstance, WorkflowBranchInstance, WorkflowEvent, StepInstance, UserTask],
      metadataProvider: ReflectMetadataProvider,
      debug: ['query'],
      logger: (message) => {
        statements.push(message)
      },
    })
    await orm.schema.refresh()

    const em = orm.em.fork()
    for (let index = 0; index < 60; index += 1) {
      const sharedCreated = index % 7 === 0
      const task = em.create(UserTask, {
        tenantId,
        organizationId,
        workflowInstanceId: randomUUID(),
        stepInstanceId: randomUUID(),
        taskName: `Task ${index}`,
        status: index % 2 === 0 ? 'PENDING' : 'IN_PROGRESS',
        assignedTo: userId,
        priority: PRIORITIES[index % PRIORITIES.length],
        dueDate: index % 3 === 0 ? null : new Date(Date.UTC(2026, 7, 1 + (index % 5), 0, 0, 0, index)),
        createdAt: sharedCreated
          ? new Date('2026-07-01T00:00:00.000Z')
          : new Date(Date.UTC(2026, 6, 1, 0, index, 0, 123)),
        updatedAt: new Date('2026-07-01T00:00:00.000Z'),
      } as never)
      em.persist(task)
      seeded.push(task)
    }
    await em.flush()
  }, 120_000)

  afterAll(async () => {
    clearWorkInboxSources()
    await orm?.close(true)
    await database?.release()
  }, 30_000)

  function referenceRow(task: UserTask, moduleId: string, kind: string): WorkInboxRow {
    const priority = typeof task.priority === 'string' ? task.priority.toLowerCase() : null
    return {
      id: task.id,
      kind,
      moduleId,
      title: '',
      description: null,
      status: '',
      priority: priority === 'extreme' || priority === 'high' || priority === 'medium' || priority === 'low' ? priority : null,
      dueDate: task.dueDate ? task.dueDate.toISOString() : null,
      overdue: false,
      createdAt: task.createdAt.toISOString(),
      updatedAt: '',
      assignedTo: null,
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

  test('the UNION ALL key page orders exactly like the canonical comparator, at every window', async () => {
    const sources = [keySource('kind_pending', 'PENDING'), keySource('kind_progress', 'IN_PROGRESS')]
    const reference = [
      ...seeded.filter((task) => task.status === 'PENDING').map((task) => referenceRow(task, 'workflows', 'kind_pending')),
      ...seeded.filter((task) => task.status === 'IN_PROGRESS').map((task) => referenceRow(task, 'workflows', 'kind_progress')),
    ]
      .sort(compareWorkInboxRows)
      .map((row) => `${row.kind}:${row.id}`)

    const em = orm.em.fork() as unknown as EntityManager
    for (const offset of [0, 17, 50, 59, 60]) {
      const page = await sqlWorkInboxReadSession.selectKeyPage(em as never, sources, { limit: 10, offset })
      expect(page.map((key) => `${key.kind}:${key.id}`)).toEqual(reference.slice(offset, offset + 10))
    }

    const counts = await sqlWorkInboxReadSession.countKeys(em as never, sources[0])
    expect(counts).toEqual({ total: 30, distinctIds: 30 })
  })

  test('the coordinator hydrates only the selected page at a deep offset', async () => {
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

    statements.length = 0
    const result = await listWorkInbox(makeQuery({ limit: 5, offset: 52 }), context)

    expect(result.rows.map((row) => row.id)).toEqual(reference.slice(52, 57))
    expect(result.total).toBe(60)
    expect(result.candidateCount).toBe(5)
    const hydration = statements.filter((statement) => /select "u0"\.\*/i.test(statement))
    expect(hydration).toHaveLength(1)
    expect((hydration[0].match(/'[0-9a-f-]{36}'|\$\d+|\?/gi) ?? []).length).toBeLessThan(20)
    expect(statements.some((statement) => /repeatable read/i.test(statement))).toBe(true)

    const past = await listWorkInbox(makeQuery({ limit: 5, offset: 100000 }), context)
    expect(past).toMatchObject({ rows: [], total: 60, candidateCount: 0 })
  })

  test('a source failing inside its savepoint leaves the snapshot usable for the others', async () => {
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

    const result = await listWorkInbox(makeQuery({ limit: 3 }), context)

    expect(result.rows).toHaveLength(3)
    expect(result.total).toBe(60)
    expect(result.sourceIssues).toEqual([{ moduleId: 'broken_module', kind: 'broken_kind', code: 'source-failed' }])
  })
})
