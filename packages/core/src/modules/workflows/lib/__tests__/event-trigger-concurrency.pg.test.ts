/**
 * @jest-environment node
 *
 * Real-PostgreSQL regression suite for #13994: verifies that the advisory
 * transaction lock in `processEventTriggers` enforces `maxConcurrentInstances`
 * when matching events arrive concurrently on separate database connections.
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import type { AwilixContainer } from 'awilix'
import {
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowEventTrigger,
  WorkflowInstance,
} from '../../data/entities'
import { acquireWorkflowsPgDatabase, runsAgainstPostgres, type WorkflowsPgDatabase } from './workflowsPgDatabase'

jest.mock('../workflow-executor', () => ({
  ...jest.requireActual<typeof import('../workflow-executor')>('../workflow-executor'),
  executeWorkflow: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../../events', () => ({
  ...jest.requireActual<typeof import('../../events')>('../../events'),
  emitWorkflowsEvent: jest.fn(async () => undefined),
}))

import { emitWorkflowsEvent } from '../../events'
import { ACTIVE_WORKFLOW_INSTANCE_STATUSES } from '../definition-edit-safety'
import { processEventTriggers, resetTriggerDebounceState } from '../event-trigger-service'

const maybe = runsAgainstPostgres ? describe : describe.skip

maybe('processEventTriggers maxConcurrentInstances against PostgreSQL (#13994)', () => {
  let orm: MikroORM
  let database: WorkflowsPgDatabase | undefined

  beforeAll(async () => {
    database = await acquireWorkflowsPgDatabase()
    orm = await MikroORM.init({
      clientUrl: database.url,
      entities: [WorkflowDefinition, WorkflowEventTrigger, WorkflowInstance, WorkflowEvent],
      metadataProvider: ReflectMetadataProvider,
    })
    await orm.schema.refresh()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await database?.release()
  }, 30_000)

  beforeEach(() => {
    jest.clearAllMocks()
    resetTriggerDebounceState()
  })

  async function seedDefinition(options: {
    tenantId: string
    organizationId: string
    eventPattern: string
    maxConcurrentInstances: number
  }): Promise<WorkflowDefinition> {
    const em = orm.em.fork()
    const definition = em.create(WorkflowDefinition, {
      tenantId: options.tenantId,
      organizationId: options.organizationId,
      workflowId: `pg_concurrency_${randomUUID()}`,
      workflowName: 'PG Concurrency Test',
      version: 1,
      enabled: true,
      lifecycle: 'published',
      definition: {
        steps: [
          { stepId: 'start', stepName: 'Start', stepType: 'START' },
          { stepId: 'end', stepName: 'End', stepType: 'END' },
        ],
        transitions: [{ transitionId: 'start-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
        triggers: [
          {
            triggerId: 'on-team-created',
            name: 'On team created',
            eventPattern: options.eventPattern,
            enabled: true,
            priority: 10,
            config: { maxConcurrentInstances: options.maxConcurrentInstances },
          },
        ],
      },
    } as never)
    await em.persist(definition).flush()
    return definition
  }

  const container = { resolve: jest.fn() } as unknown as AwilixContainer

  it('starts exactly one active instance when 10 parallel events arrive against maxConcurrentInstances=1', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const eventName = `staff.team.created.${randomUUID().slice(0, 8)}`
    const definition = await seedDefinition({
      tenantId,
      organizationId,
      eventPattern: eventName,
      maxConcurrentInstances: 1,
    })

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        processEventTriggers(orm.em.fork(), container, {
          eventName,
          payload: { id: `team-${index}` },
          tenantId,
          organizationId,
        }),
      ),
    )

    expect(results.reduce((sum, item) => sum + item.triggered, 0)).toBe(1)
    expect(results.reduce((sum, item) => sum + item.skipped, 0)).toBe(9)
    expect(results.flatMap((item) => item.errors)).toEqual([])

    const persistedCount = await orm.em.fork().count(WorkflowInstance, {
      definitionId: definition.id,
      tenantId,
      organizationId,
      status: { $in: [...ACTIVE_WORKFLOW_INSTANCE_STATUSES] },
      deletedAt: null,
    })
    expect(persistedCount).toBe(1)

    const emittedEventIds = jest.mocked(emitWorkflowsEvent).mock.calls.map(([id]) => id)
    expect(emittedEventIds).toEqual(['workflows.instance.created', 'workflows.instance.started'])
  })

  it('enforces maxConcurrentInstances=1 for four sequential events (control)', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const eventName = `staff.team.created.${randomUUID().slice(0, 8)}`
    const definition = await seedDefinition({
      tenantId,
      organizationId,
      eventPattern: eventName,
      maxConcurrentInstances: 1,
    })

    let triggered = 0
    let skipped = 0
    for (let index = 0; index < 4; index += 1) {
      const res = await processEventTriggers(orm.em.fork(), container, {
        eventName,
        payload: { id: `seq-team-${index}` },
        tenantId,
        organizationId,
      })
      triggered += res.triggered
      skipped += res.skipped
    }

    expect(triggered).toBe(1)
    expect(skipped).toBe(3)
    const persistedCount = await orm.em.fork().count(WorkflowInstance, {
      definitionId: definition.id,
      tenantId,
      organizationId,
      status: { $in: [...ACTIVE_WORKFLOW_INSTANCE_STATUSES] },
      deletedAt: null,
    })
    expect(persistedCount).toBe(1)
  })

  it('allows up to maxConcurrentInstances=2 parallel events and caps the remaining ones', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const eventName = `staff.team.created.${randomUUID().slice(0, 8)}`
    const definition = await seedDefinition({
      tenantId,
      organizationId,
      eventPattern: eventName,
      maxConcurrentInstances: 2,
    })

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        processEventTriggers(orm.em.fork(), container, {
          eventName,
          payload: { id: `team-cap2-${index}` },
          tenantId,
          organizationId,
        }),
      ),
    )

    expect(results.reduce((sum, item) => sum + item.triggered, 0)).toBe(2)
    expect(results.reduce((sum, item) => sum + item.skipped, 0)).toBe(6)
    expect(results.flatMap((item) => item.errors)).toEqual([])

    const persistedCount = await orm.em.fork().count(WorkflowInstance, {
      definitionId: definition.id,
      tenantId,
      organizationId,
      status: { $in: [...ACTIVE_WORKFLOW_INSTANCE_STATUSES] },
      deletedAt: null,
    })
    expect(persistedCount).toBe(2)
  })
})
