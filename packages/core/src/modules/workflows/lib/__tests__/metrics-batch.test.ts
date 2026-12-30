import { DatabaseSync } from 'node:sqlite'
import type { EntityManager } from '@mikro-orm/postgresql'
import { EMPTY_DEFINITION_METRICS } from '../metrics/definition-metrics'
import {
  computeDefinitionMetricsBatch,
  ROLLUP_DURATION_SAMPLE_LIMIT,
  ROLLUP_TASK_SAMPLE_LIMIT,
} from '../metrics/rollup-service'

const windowStart = new Date('2026-07-01T00:00:00.000Z')
const windowEnd = new Date('2026-08-01T00:00:00.000Z')
const start = windowStart.toISOString()
const finish = new Date(windowStart.getTime() + 2000).toISOString()
const scope = { tenantId: 'tenant', organizationIds: ['org'] }

describe('batched live workflow metrics', () => {
  let db: DatabaseSync
  let em: EntityManager
  const execute = jest.fn((sql: string, params: Array<string | number | Date>) =>
    db.prepare(sql).all(...params.map(value => value instanceof Date ? value.toISOString() : value)),
  )

  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    db.exec(`
      create table workflow_instances (
        id text primary key, tenant_id text, organization_id text, workflow_id text,
        status text, outcome text, started_at text, completed_at text, cancelled_at text,
        is_dry_run integer, deleted_at text
      );
      create table user_tasks (
        id text primary key, workflow_instance_id text, tenant_id text, organization_id text,
        due_date text, completed_at text, status text
      );
    `)
    execute.mockClear()
    em = {
      getConnection: () => ({ execute }),
      getTransactionContext: () => undefined,
    } as unknown as EntityManager
  })

  afterEach(() => db.close())

  function read(workflowIds: string[], organizationIds?: string[]) {
    return computeDefinitionMetricsBatch(em, { tenantId: scope.tenantId, organizationIds }, {
      workflowIds, windowStart, windowEnd,
    })
  }

  test('reads a group in one query and scopes both runs and tasks', async () => {
    const run = db.prepare('insert into workflow_instances values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    run.run('a', 'tenant', 'org', 'sale', 'COMPLETED', 'partial_failure', start, finish, null, 0, null)
    run.run('b', 'tenant', 'org', 'return', 'CANCELLED', null, start, null, finish, 0, null)
    run.run('c', 'tenant', 'other', 'sale', 'FAILED', null, start, finish, null, 0, null)
    run.run('d', 'other', 'org', 'sale', 'FAILED', null, start, finish, null, 0, null)
    run.run('e', 'tenant', 'org', 'sale', 'FAILED', null, start, finish, null, 1, null)
    run.run('f', 'tenant', 'org', 'sale', 'FAILED', null, start, finish, null, 0, finish)
    run.run('g', 'tenant', 'org', 'sale', 'RUNNING', null, start, null, null, 0, null)
    run.run('h', 'tenant', 'org', 'sale', 'RUNNING', null, windowEnd.toISOString(), null, null, 0, null)
    const task = db.prepare("insert into user_tasks values (?, ?, ?, ?, ?, ?, 'COMPLETED')")
    task.run('a1', 'a', 'tenant', 'org', finish, finish)
    task.run('a2', 'a', 'other', 'org', start, finish)
    task.run('a3', 'a', 'tenant', 'other', start, finish)
    task.run('b1', 'b', 'tenant', 'org', start, finish)
    task.run('e1', 'e', 'tenant', 'org', start, finish)

    const result = await read(['sale', 'return', 'missing', 'sale'], scope.organizationIds)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(result.get('sale')).toMatchObject({
      runsStarted: 2, runsTerminal: 1, runsPartialFailure: 1, successRate: 0,
      avgDurationMs: 2000, tasksWithDeadline: 1, tasksMetDeadline: 1,
    })
    expect(result.get('return')).toMatchObject({
      runsStarted: 1, runsCancelled: 1, p95DurationMs: 2000, tasksWithDeadline: 1, tasksMetDeadline: 0,
    })
    expect(result.get('missing')).toEqual(EMPTY_DEFINITION_METRICS)
    expect((await read(['sale'])).get('sale')?.runsStarted).toBe(3)
    expect((await read(['sale'], [])).get('sale')).toEqual(EMPTY_DEFINITION_METRICS)
    expect(execute).toHaveBeenCalledTimes(2)
  })

  test('keeps bounded samples per definition while counting all starts', async () => {
    const run = db.prepare("insert into workflow_instances values (?, 'tenant', 'org', ?, 'COMPLETED', null, ?, ?, null, 0, null)")
    const task = db.prepare("insert into user_tasks values (?, ?, 'tenant', 'org', ?, ?, 'COMPLETED')")
    for (let i = 0; i <= ROLLUP_DURATION_SAMPLE_LIMIT; i++) run.run(String(i), 'busy', start, finish)
    for (let i = 0; i <= ROLLUP_TASK_SAMPLE_LIMIT; i++) task.run(String(i), '9', finish, finish)
    run.run('single', 'quiet', start, finish)
    task.run('single-task', 'single', finish, finish)

    const result = await read(['busy', 'quiet'], scope.organizationIds)
    expect(result.get('busy')).toMatchObject({
      runsStarted: ROLLUP_DURATION_SAMPLE_LIMIT + 1, runsTerminal: ROLLUP_DURATION_SAMPLE_LIMIT,
      tasksWithDeadline: ROLLUP_TASK_SAMPLE_LIMIT,
    })
    expect(result.get('quiet')).toMatchObject({ runsStarted: 1, runsTerminal: 1, tasksWithDeadline: 1 })
    expect(execute).toHaveBeenCalledTimes(1)
  })
})
