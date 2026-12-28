import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { Queue, QueueEvents } from 'bullmq'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM } from '@mikro-orm/postgresql'
import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'
import { createQueue, resolveQueueRedisConnection } from '@open-mercato/queue/factory'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import type { TriggerScheduleResult } from '../../commands/trigger'
import '../../commands/trigger'
import { ScheduledJob, ScheduledJobExecution, ScheduledJobOccurrence } from '../../data/entities'
import { Migration20261214120000 } from '../../migrations/Migration20261214120000'
import executeWorker, { type ExecuteSchedulePayload } from '../../workers/execute-schedule.worker'
import { beginScheduleExecution, finishScheduleExecution, listScheduleExecutionHistory } from '../executionHistory'

jest.mock('@open-mercato/queue', () => jest.requireActual('@open-mercato/queue/factory'), { virtual: true })
jest.mock('../../events', () => ({ emitSchedulerEvent: jest.fn(async () => undefined) }))

const pgUrl = process.env.OM_SCHEDULER_PG_URL
const redisUrl = process.env.QUEUE_TEST_REDIS_URL
const describeWithPostgres = pgUrl ? describe : describe.skip
const itWithRedis = redisUrl ? it : it.skip
const targetQueue = 'scheduler-history-target'

registerModules([{
  id: 'scheduler_history_test',
  workers: [{ id: 'history-target', queue: targetQueue, schedulerSafe: true, handler: async () => {} }],
}] as never)

describeWithPostgres('scheduler execution history on PostgreSQL', () => {
  const schema = `scheduler_history_${randomUUID().replaceAll('-', '')}`
  const scope = { tenantId: randomUUID(), organizationId: randomUUID(), scopeType: 'organization' as const }
  let orm: MikroORM

  const open = () => MikroORM.init({
    clientUrl: pgUrl,
    schema,
    driverOptions: { options: `-c search_path=${schema} -c statement_timeout=5000` },
    metadataProvider: ReflectMetadataProvider,
    entities: [ScheduledJob, ScheduledJobExecution, ScheduledJobOccurrence],
  })

  beforeAll(async () => {
    orm = await open()
    const em = orm.em.fork()
    await em.execute(`create schema "${schema}"`)
    await orm.schema.create()
    await em.execute('drop table scheduled_job_executions')
    const migration = new Migration20261214120000(em.getDriver(), orm.config)
    await migration.up()
    for (const statement of migration.getQueries()) await em.execute(statement)
  })

  afterAll(async () => {
    if (!orm) return
    try {
      await orm.em.fork().execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm.close(true)
    }
  })

  it('scopes before sorting, counts all eleven mixed runs, and excludes future reservations', async () => {
    const em = orm.em.fork()
    const schedule = { id: randomUUID(), ...scope }
    await em.execute(`insert into scheduled_job_executions
      (scheduled_job_id, run_id, tenant_id, organization_id, scope_type, queue_job_id, trigger_source,
       started_at, finished_at, attempts_made, outcome, write_token)
      select ?, 'queue:background-' || run, ?, ?, 'organization', 'background-' || run, 'scheduled',
             now(), now(), 1, 'failed', gen_random_uuid()
      from generate_series(1, 100) run`, [randomUUID(), scope.tenantId, scope.organizationId])
    // Persist one unknown result so mixed-history ordering does not depend on a live broker.
    await em.execute(`insert into scheduled_job_executions
      (scheduled_job_id, run_id, tenant_id, organization_id, scope_type, queue_job_id, trigger_source,
       started_at, finished_at, attempts_made, outcome, reason, write_token)
      select ?, 'queue:requested-' || lpad(run::text, 2, '0'), ?, ?, 'organization',
             'requested-' || lpad(run::text, 2, '0'), 'scheduled',
             now() - (run / 2) * interval '1 minute', case when run % 4 <> 3 then now() end, 1,
             (array['dispatched', 'failed', 'skipped', null::text])[run % 4 + 1],
             case when run = 3 then 'execution_result_unknown' end, gen_random_uuid()
      from generate_series(0, 10) run`, [schedule.id, scope.tenantId, scope.organizationId])
    await em.execute(`insert into scheduled_job_occurrences
      (scheduled_job_id, tenant_id, organization_id, scope_type, trigger_revision, scheduled_at)
      values (?, ?, ?, 'organization', 1, now() + interval '1 hour')`, [schedule.id, scope.tenantId, scope.organizationId])
    await em.execute(`insert into scheduled_job_executions
      (scheduled_job_id, run_id, tenant_id, organization_id, scope_type, queue_job_id, trigger_source,
       started_at, finished_at, attempts_made, outcome, write_token)
      values (?, 'queue:other-scope', ?, ?, 'organization', 'other-scope', 'manual', now(), now(), 1, 'failed', gen_random_uuid()),
             (?, 'queue:expired', ?, ?, 'organization', 'expired', 'manual', now() - interval '31 days',
              now() - interval '31 days', 1, 'failed', gen_random_uuid())`,
    [schedule.id, scope.tenantId, randomUUID(), schedule.id, scope.tenantId, scope.organizationId])

    const first = await listScheduleExecutionHistory(em, schedule, 1, 10)
    expect(first.total).toBe(11)
    expect(first.items.map((row) => row.id)).toEqual([
      'requested-01', 'requested-00', 'requested-03', 'requested-02', 'requested-05',
      'requested-04', 'requested-07', 'requested-06', 'requested-09', 'requested-08',
    ])
    expect(first.items.map((row) => row.outcome)).toEqual(expect.arrayContaining(['failed', 'dispatched', 'skipped', 'attention_required']))
    expect(first.items[2]).toMatchObject({ outcome: 'attention_required', reasonCode: 'execution_result_unknown' })
    const second = await listScheduleExecutionHistory(em, schedule, 2, 10)
    expect(second.total).toBe(11)
    expect(second.items.map((row) => row.id)).toEqual(['requested-10'])
    await expect(listScheduleExecutionHistory(em, schedule, 3, 10)).resolves.toEqual({ total: 11, items: [] })
    await expect(listScheduleExecutionHistory(em, { ...schedule, tenantId: randomUUID() }, 1, 10))
      .resolves.toEqual({ total: 0, items: [] })
  })

  it('allows a retry of a thrown failure and fences writes from earlier attempts and completed runs', async () => {
    const em = orm.em.fork()
    const schedule = { id: randomUUID(), ...scope }
    const input = { queueJobId: randomUUID(), triggerType: 'manual' as const, triggeredByUserId: randomUUID() }
    const attempt = await beginScheduleExecution(em, schedule, { ...input, attemptNumber: 1 })
    expect(attempt).not.toBeNull()
    await finishScheduleExecution(em, schedule, attempt!, 'failed', { reason: 'execution_error', retryable: true })
    const retry = await beginScheduleExecution(em, schedule, { ...input, attemptNumber: 2 })
    expect(retry).not.toBeNull()
    await finishScheduleExecution(em, schedule, attempt!, 'skipped', { reason: 'schedule_disabled' })
    await finishScheduleExecution(em, schedule, retry!, 'dispatched')
    await expect(beginScheduleExecution(em, schedule, { ...input, attemptNumber: 3 })).resolves.toBeNull()
    const page = await listScheduleExecutionHistory(em, schedule, 1, 10)
    expect(page.items).toEqual([expect.objectContaining({
      id: input.queueJobId, outcome: 'dispatched', attemptsMade: 2, triggeredByUserId: input.triggeredByUserId, reasonCode: null,
    })])
  })

  it('does not re-execute an unfinished queue run and projects a settled occurrence despite an unfinished history row', async () => {
    const em = orm.em.fork()
    const schedule = { id: randomUUID(), ...scope }
    const queueJobId = randomUUID()
    const firstWrite = await beginScheduleExecution(em, schedule, { queueJobId, attemptNumber: 1 })
    expect(firstWrite).not.toBeNull()
    await expect(beginScheduleExecution(em, schedule, { queueJobId, attemptNumber: 2 })).resolves.toBeNull()
    await expect(listScheduleExecutionHistory(em, schedule, 1, 10)).resolves.toMatchObject({
      items: [{ id: queueJobId, outcome: 'attention_required', reasonCode: 'execution_result_unknown' }],
    })
    await finishScheduleExecution(em, schedule, firstWrite!, 'dispatched')

    const [occurrence] = await em.execute<Array<{ id: string }>>(
      `insert into scheduled_job_occurrences (
         scheduled_job_id, tenant_id, organization_id, scope_type, trigger_revision,
         scheduled_at, execution_state, delivery_state, claimed_at, settled_at
       )
       values (?, ?, ?, 'organization', 1, now(), 'completed', 'accepted', now(), now())
       returning id`,
      [schedule.id, scope.tenantId, scope.organizationId],
    )
    await beginScheduleExecution(em, schedule, { occurrenceId: occurrence.id, queueJobId: `occ-${occurrence.id}`, attemptNumber: 1 })
    const result = await listScheduleExecutionHistory(em, schedule, 1, 10)
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: occurrence.id, status: 'completed', outcome: null, finishedAt: expect.any(String) }),
      expect.objectContaining({ id: queueJobId, outcome: 'dispatched', reasonCode: null }),
    ]))
  })

  itWithRedis('distinguishes an active job from a terminal or cleaned job after both history writes fail', async () => {
    const previousEnv = process.env
    process.env = { ...previousEnv, QUEUE_REDIS_URL: redisUrl, QUEUE_STRATEGY: 'async', REDIS_KEY_PREFIX: `${schema}-loss` }
    delete process.env.QUEUE_ROUTES
    const queueName = 'scheduler-execution'
    const options = bullMQOptions({ connection: resolveQueueRedisConnection() })
    const queue = new Queue(queueName, options)
    const target = new Queue(targetQueue, options)
    const queueEvents = new QueueEvents(queueName, options)
    const consumer = createQueue<ExecuteSchedulePayload>(queueName, 'async', { connection: { url: redisUrl } })
    const em = orm.em.fork()
    const schedule = em.create(ScheduledJob, {
      id: randomUUID(), ...scope, name: 'Final attempt history', scheduleType: 'interval', scheduleValue: '30m',
      timezone: 'UTC', targetType: 'queue', targetQueue, sourceType: 'user', isEnabled: true,
    })
    const firstFinish = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const connection = em.getConnection()
    const execute = connection.execute.bind(connection)
    let writes = 0
    const finish = jest.spyOn(connection, 'execute').mockImplementation(async (sql, ...args) => {
      if (typeof sql === 'string' && sql.includes('set finished_at = clock_timestamp()')) {
        writes += 1
        if (writes === 1) {
          firstFinish.resolve()
          await release.promise
        }
        throw new Error('[internal] Simulated history storage failure')
      }
      return execute(sql, ...args)
    })
    try {
      em.persist(schedule)
      await em.flush()
      await queueEvents.waitUntilReady()
      await consumer.process((job, ctx) => executeWorker(job, {
        ...ctx, resolve: <Value,>(key: string) => (key === 'em'
          ? orm.em.fork() : { tenantHasFeature: async () => true }) as Value,
      }))
      const job = await queue.add('schedule', {
        id: randomUUID(), payload: { scheduleId: schedule.id, ...scope }, createdAt: new Date().toISOString(),
      }, { attempts: 1, removeOnFail: false })
      const finished = job.waitUntilFinished(queueEvents, 5000)
      const failed = expect(finished).rejects.toThrow('Simulated history storage failure')
      await Promise.race([firstFinish.promise, finished])
      const read = () => listScheduleExecutionHistory(em, schedule, 1, 10)
      await expect(read()).resolves.toMatchObject({ items: [{ id: job.id, status: 'running' }] })
      release.resolve()
      await failed
      expect(writes).toBe(2)
      expect(await target.getWaitingCount()).toBe(1)
      const uncertain = { id: job.id, status: 'failed', outcome: 'attention_required', reasonCode: 'execution_result_unknown' }
      await expect(read()).resolves.toMatchObject({ items: [uncertain] })
      await job.remove()
      await expect(read()).resolves.toMatchObject({ items: [uncertain] })
    } finally {
      release.resolve()
      finish.mockRestore()
      try {
        await Promise.allSettled([consumer.close(), queueEvents.close()])
        await Promise.allSettled([queue.obliterate({ force: true }), target.obliterate({ force: true })])
      } finally {
        process.env = previousEnv
        await Promise.allSettled([queue.close(), target.close()])
      }
    }
  })

  it('projects legacy occurrence evidence and shows attention for a stale claimed run without duplicating it', async () => {
    const em = orm.em.fork()
    const schedule = { id: randomUUID(), ...scope }
    const legacy = randomUUID()
    const stale = randomUUID()
    await em.execute(`insert into scheduled_job_occurrences
      (id, scheduled_job_id, tenant_id, organization_id, scope_type, trigger_revision, scheduled_at,
       execution_state, claimed_at, settled_at, attention_reason)
      values (?, ?, ?, ?, 'organization', 1, now() - interval '1 minute', 'skipped', null, now(), 'schedule_disabled'),
             (?, ?, ?, ?, 'organization', 1, now(), 'attention_required', now(), null, 'worker_claim_stale')`,
    [legacy, schedule.id, scope.tenantId, scope.organizationId, stale, schedule.id, scope.tenantId, scope.organizationId])
    await beginScheduleExecution(em, schedule, { occurrenceId: stale, queueJobId: `occ-${stale}`, attemptNumber: 1 })

    const history = await listScheduleExecutionHistory(em, schedule, 1, 10)
    expect(history.total).toBe(2)
    expect(history.items).toEqual([
      expect.objectContaining({ id: stale, status: 'failed', outcome: 'attention_required', reasonCode: 'worker_claim_stale' }),
      expect.objectContaining({ id: legacy, status: 'completed', outcome: 'skipped', reasonCode: 'schedule_disabled' }),
    ])
  })

  itWithRedis('retains worker outcomes after BullMQ scrub and cleanup, reconnect, and a duplicate occurrence delivery', async () => {
    const previousEnv = process.env
    process.env = { ...previousEnv, QUEUE_REDIS_URL: redisUrl, QUEUE_STRATEGY: 'async', REDIS_KEY_PREFIX: schema }
    delete process.env.QUEUE_ROUTES
    const queueName = 'scheduler-execution'
    const options = bullMQOptions({ connection: resolveQueueRedisConnection() })
    const queue = new Queue(queueName, options)
    const queueEvents = new QueueEvents(queueName, options)
    const consumer = createQueue<ExecuteSchedulePayload>(queueName, 'async', { connection: { url: redisUrl } })
    const em = orm.em.fork()
    const actor = randomUUID()
    const scheduledAt = new Date()
    const schedule = em.create(ScheduledJob, {
      id: randomUUID(), ...scope, name: 'History test', scheduleType: 'interval', scheduleValue: '30m', timezone: 'UTC',
      targetType: 'queue', targetQueue, requireFeature: 'scheduler.test', sourceType: 'user', isEnabled: true,
    })
    const payload = { scheduleId: schedule.id, ...scope }
    const occurrenceId = randomUUID()
    const hasFeature = jest.fn(async () => true)
    let restarted: MikroORM | undefined
    let restartedConsumer: typeof consumer | undefined
    const processExecutions = (worker: typeof consumer, database: MikroORM) => worker.process((job, ctx) => executeWorker(job, {
      ...ctx, resolve: <Value,>(key: string) => (key === 'em'
        ? database.em.fork() : { tenantHasFeature: hasFeature }) as Value,
    }))

    const enqueue = async (input: ExecuteSchedulePayload) => queue.add('schedule', {
      id: randomUUID(), payload: input, createdAt: new Date().toISOString(),
    }, { attempts: 1, removeOnComplete: false, removeOnFail: false })

    try {
      em.persist(schedule)
      await em.flush()
      await em.execute(`insert into scheduled_job_occurrences
        (id, scheduled_job_id, tenant_id, organization_id, scope_type, trigger_revision, scheduled_at)
        values (?, ?, ?, ?, 'organization', 1, ?)`, [occurrenceId, schedule.id, scope.tenantId, scope.organizationId, scheduledAt])
      await queueEvents.waitUntilReady()
      await processExecutions(consumer, orm)
      const scheduled = await queue.upsertJobScheduler('history-test', { every: 300, limit: 1 }, {
        name: 'history-test', data: { id: 'history-test', payload, createdAt: new Date().toISOString() },
        opts: { removeOnComplete: false },
      })
      await scheduled.waitUntilFinished(queueEvents, 5000)

      const trigger = commandRegistry.get<{ id: string }, TriggerScheduleResult>('scheduler.jobs.trigger')
      if (!trigger) throw new Error('[internal] Scheduler trigger command was not registered')
      const manual = await trigger.execute({ id: schedule.id }, {
        auth: { sub: actor, tenantId: scope.tenantId, orgId: scope.organizationId },
        container: { resolve: () => orm.em.fork() },
        organizationScope: null,
        selectedOrganizationId: scope.organizationId,
        organizationIds: [scope.organizationId],
      } as CommandRuntimeContext)
      expect(manual.outcome).toBe('enqueued')
      const manualJob = await queue.getJob(manual.queueJobId!)
      expect(manualJob).toBeDefined()
      await manualJob!.waitUntilFinished(queueEvents, 5000)
      hasFeature.mockRejectedValueOnce(new Error('test failure with private diagnostic detail'))
      const failed = await enqueue(payload)
      await expect(failed.waitUntilFinished(queueEvents, 5000)).rejects.toThrow('test failure')
      hasFeature.mockResolvedValueOnce(false)
      const skipped = await enqueue(payload)
      await skipped.waitUntilFinished(queueEvents, 5000)

      const occurrence = { ...payload, occurrenceId, triggerRevision: 1, scheduledAt: scheduledAt.toISOString() }
      const claimed = await enqueue(occurrence)
      await claimed.waitUntilFinished(queueEvents, 5000)
      await consumer.close()
      const retainedManual = await queue.getJob(manual.queueJobId!)
      expect(retainedManual).toBeDefined()
      expect(retainedManual?.data.payload?.scheduleId).toBeUndefined()
      await queue.clean(0, 100, 'completed')
      await queue.clean(0, 100, 'failed')
      expect(await queue.getJob(manual.queueJobId!)).toBeUndefined()
      expect(await queue.getJob(failed.id!)).toBeUndefined()
      restarted = await open()
      restartedConsumer = createQueue<ExecuteSchedulePayload>(queueName, 'async', { connection: { url: redisUrl } })
      await processExecutions(restartedConsumer, restarted)
      const duplicate = await enqueue(occurrence)
      await duplicate.waitUntilFinished(queueEvents, 5000)
      expect(hasFeature).toHaveBeenCalledTimes(5)
      const history = await listScheduleExecutionHistory(restarted.em.fork(), schedule, 1, 10)
      expect(history.total).toBe(5)
      expect(history.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: scheduled.id, outcome: 'dispatched', triggerType: 'scheduled' }),
        expect.objectContaining({ id: manual.queueJobId, outcome: 'dispatched', triggerType: 'manual', triggeredByUserId: actor }),
        expect.objectContaining({ id: failed.id, outcome: 'failed', reasonCode: 'execution_error', errorStack: null }),
        expect.objectContaining({ id: skipped.id, outcome: 'skipped', reasonCode: 'missing_required_feature' }),
        expect.objectContaining({ id: occurrenceId, queueJobId: claimed.id, outcome: 'dispatched' }),
      ]))
    } finally {
      await Promise.allSettled([consumer.close(), restartedConsumer?.close(), queueEvents.close()])
      await restarted?.close(true)
      try {
        await queue.obliterate({ force: true })
      } finally {
        process.env = previousEnv
        await queue.close()
      }
    }
  }, 30_000)
})
