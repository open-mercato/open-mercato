/**
 * Real PostgreSQL two-controller concurrency, crash-after-claim, replay-fencing,
 * heartbeat health, and batched pruning qualification for `@open-mercato/scheduler-provider-postgres`.
 *
 * Gated on OM_SCHEDULER_PG_URL — uses a disposable PostgreSQL schema per run so
 * it never touches shared tables. Run via:
 *
 *   yarn tsx scripts/qa/scheduler-trigger-providers.ts --provider postgres --unit-only
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import {
  ScheduledJob,
  ScheduledJobOccurrence,
  SchedulerTriggerHeartbeat,
} from '../../data/entities'
import {
  claimScheduledJobOccurrence,
  pruneOperationalStateInEm,
  publishPendingOccurrencesInEm,
  readPostgresDeploymentHealthFromEm,
  reconcileStaleClaimsInEm,
  recordHeartbeatInEm,
  reserveDueOccurrencesInEm,
  settleScheduledJobOccurrence,
  type PostgresExecutionEnvelope,
  type PostgresOccurrencePublisher,
} from '../postgresTriggerStore'
import { renewScheduledJobOccurrence } from '../occurrenceClaim'
import { listOccurrenceIncidents, resolveOccurrenceIncident } from '../occurrenceIncidents'

const PG_URL = process.env.OM_SCHEDULER_PG_URL ?? ''
const maybe = PG_URL ? describe : describe.skip

maybe('PostgreSQL trigger store two-controller qualification', () => {
  jest.setTimeout(60_000)
  const schema = `scheduler_store_${randomUUID().replaceAll('-', '')}`
  let orm: MikroORM

  beforeAll(async () => {
    const connectionOptions = new URL(PG_URL).searchParams.get('options')
    orm = await MikroORM.init({
      clientUrl: PG_URL,
      schema,
      driverOptions: {
        options: [connectionOptions, `-c search_path=${schema}`, '-c statement_timeout=5000'].filter(Boolean).join(' '),
      },
      metadataProvider: ReflectMetadataProvider,
      entities: [ScheduledJob, ScheduledJobOccurrence, SchedulerTriggerHeartbeat],
      debug: false,
      allowGlobalContext: true,
      pool: { min: 0, max: 8 },
    })
    await orm.em.execute(`create schema "${schema}"`)
    await orm.schema.create()
    expect(await orm.em.execute('select current_schema() as schema')).toEqual([{ schema }])
  })

  afterAll(async () => {
    if (orm) {
      try {
        await orm.em.execute(`drop schema if exists "${schema}" cascade`)
      } finally {
        await orm.close(true)
      }
    }
  })

  beforeEach(async () => {
    await orm.em.execute(`truncate "${schema}"."scheduler_trigger_heartbeats", "${schema}"."scheduled_job_occurrences", "${schema}"."scheduled_jobs"`)
  })

  function forkEm(): EntityManager {
    return orm.em.fork({ clear: true })
  }

  function pauseFirstSelect(table: 'scheduled_jobs' | 'scheduled_job_occurrences') {
    let selected!: () => void
    let resume!: () => void
    const reached = new Promise<void>((resolve) => { selected = resolve })
    const resumed = new Promise<void>((resolve) => { resume = resolve })
    const connection = orm.em.getConnection()
    const execute = connection.execute.bind(connection)
    let paused = false
    const spy = jest.spyOn(connection, 'execute').mockImplementation(async (sql, ...args) => {
      const rows = await execute(sql, ...args)
      if (!paused && typeof sql === 'string' && sql.includes(`from ${table}`) && sql.includes('for update skip locked')) {
        paused = true
        selected()
        await resumed
      }
      return rows
    })
    return {
      async waitForSelection(operation: Promise<unknown>) {
        await Promise.race([
          reached,
          operation.then(() => { throw new Error('[internal] Controller finished before the select barrier') }),
        ])
      },
      release() {
        resume()
        spy.mockRestore()
      },
    }
  }

  async function insertDueSchedule(scheduleValue = '15m') {
    const scheduleId = randomUUID()
    const tenantId = randomUUID()
    const originalUpdatedAt = new Date('2026-01-01T00:00:00.000Z')
    const [schedule] = await forkEm().execute<Array<{ next_run_at: Date | string }>>(
      `insert into "scheduled_jobs" (
         id, tenant_id, scope_type, name, schedule_type, schedule_value, timezone,
         target_type, target_queue, is_enabled, trigger_revision, next_run_at, source_type, created_at, updated_at
       ) values (?, ?, 'tenant', 'Concurrent Job', 'interval', ?, 'UTC', 'queue', 'safe-queue', true, 1,
         date_trunc('milliseconds', now() - interval '1 minute'), 'user', ?, ?)
       returning next_run_at`,
      [scheduleId, tenantId, scheduleValue, originalUpdatedAt, originalUpdatedAt],
    )
    return { scheduleId, originalUpdatedAt, scheduledAt: new Date(schedule.next_run_at) }
  }

  const reservationOptions = { batchSize: 10, leaseOwner: 'ctrl-a' }
  const publicationOptions = { batchSize: 10, leaseOwner: 'ctrl-a', leaseMs: 30_000, maxAttempts: 5 }

  it('audits closure without replay and prunes resolved incidents after retention', async () => {
    const { scheduleId } = await insertDueSchedule()
    const em = forkEm()
    const inserted = await em.execute<Array<{ id: string; tenant_id: string }>>(
      `insert into scheduled_job_occurrences (scheduled_job_id, tenant_id, scope_type, trigger_revision, scheduled_at)
       select id, tenant_id, scope_type, trigger_revision, now() + slot * interval '1 second'
       from scheduled_jobs cross join generate_series(1, 2) as series(slot)
       where id = ? returning id, tenant_id`,
      [scheduleId],
    )
    const publisher = jest.fn(async () => { throw new Error('[internal] Queue unavailable') })
    const initial = await publishPendingOccurrencesInEm(forkEm(), publisher, { ...publicationOptions, maxAttempts: 1 })
    expect(initial.attentionRequiredCount).toBe(2)
    const scope = { tenantId: inserted[0].tenant_id, organizationId: null }
    const actorId = randomUUID()
    const [first, second] = inserted

    expect(await listOccurrenceIncidents(forkEm(), scope, 1, 1)).toMatchObject({
      items: [{ scheduleId, updatedAt: expect.any(String), reason: 'publish_attempts_exhausted', attempts: 1 }], total: 2,
    })
    await expect(resolveOccurrenceIncident(forkEm(), { ...scope, tenantId: randomUUID() }, {
      id: first.id, actorId, outcome: 'confirmed_no_effect',
    })).resolves.toBe(false)
    await expect(resolveOccurrenceIncident(forkEm(), scope, {
      id: first.id, actorId, outcome: 'confirmed_no_effect',
    })).resolves.toBe(true)
    await expect(resolveOccurrenceIncident(forkEm(), scope, {
      id: first.id, actorId: randomUUID(), outcome: 'confirmed_completed',
    })).resolves.toBe(false)
    expect(await em.execute(
      'select execution_state, resolved_by_user_id, resolution_outcome from scheduled_job_occurrences where id = ?',
      [first.id],
    )).toEqual([{ execution_state: 'attention_required', resolved_by_user_id: actorId, resolution_outcome: 'confirmed_no_effect' }])

    const heartbeat = { deploymentId: 'incident-test', providerId: 'open-mercato/postgres', processInstanceId: 'ctrl-a' }
    const checkOptions = { ...heartbeat, maxHeartbeatAgeMs: 30_000, maxPendingAgeMs: 60_000 }
    const partial = await publishPendingOccurrencesInEm(forkEm(), publisher, publicationOptions)
    await recordHeartbeatInEm(forkEm(), { ...heartbeat, ...partial })
    await expect(readPostgresDeploymentHealthFromEm(forkEm(), checkOptions)).resolves.toMatchObject({
      state: 'degraded', attentionRequiredCount: 1,
    })

    await expect(resolveOccurrenceIncident(forkEm(), scope, {
      id: second.id, actorId, outcome: 'unconfirmed',
    })).resolves.toBe(true)
    const resolved = await publishPendingOccurrencesInEm(forkEm(), publisher, publicationOptions)
    await recordHeartbeatInEm(forkEm(), { ...heartbeat, ...resolved })
    await expect(readPostgresDeploymentHealthFromEm(forkEm(), checkOptions)).resolves.toMatchObject({
      state: 'healthy', attentionRequiredCount: 0,
    })
    expect(publisher).toHaveBeenCalledTimes(2)
    const pruneOptions = { settledRetentionMs: 60_000, heartbeatExpiryMs: 60_000, batchSize: 10 }
    await expect(pruneOperationalStateInEm(forkEm(), pruneOptions)).resolves.toMatchObject({ prunedOccurrences: 0 })
    await em.execute("update scheduled_job_occurrences set resolved_at = now() - interval '2 minutes'")
    await expect(pruneOperationalStateInEm(forkEm(), pruneOptions)).resolves.toMatchObject({ prunedOccurrences: 2 })
  })

  it('signals accepted work without confusing it with clock health and clears it after a claim', async () => {
    await insertDueSchedule()
    await reserveDueOccurrencesInEm(forkEm(), reservationOptions)
    let delivery: PostgresExecutionEnvelope | undefined
    await publishPendingOccurrencesInEm(forkEm(), async (envelope, { jobId }) => {
      delivery = envelope
      return jobId
    }, publicationOptions)
    await forkEm().execute("update scheduled_job_occurrences set updated_at = now() - interval '65 seconds'")
    if (!delivery) throw new Error('[internal] No occurrence was delivered')
    const idlePublisher = jest.fn()
    const heartbeat = { deploymentId: 'backlog-test', providerId: 'open-mercato/postgres', processInstanceId: 'ctrl-a' }
    const checkOptions = { ...heartbeat, maxHeartbeatAgeMs: 30_000, maxPendingAgeMs: 60_000 }
    const stalled = await publishPendingOccurrencesInEm(forkEm(), idlePublisher, publicationOptions)
    await recordHeartbeatInEm(forkEm(), { ...heartbeat, ...stalled })
    await expect(readPostgresDeploymentHealthFromEm(forkEm(), checkOptions)).resolves.toMatchObject({
      state: 'healthy',
      executionBacklog: { count: 1, oldestAgeMs: expect.any(Number), stalled: true },
    })

    expect(await claimScheduledJobOccurrence(forkEm(), delivery)).not.toBeNull()
    const claimed = await publishPendingOccurrencesInEm(forkEm(), idlePublisher, publicationOptions)
    await recordHeartbeatInEm(forkEm(), { ...heartbeat, ...claimed })
    await expect(readPostgresDeploymentHealthFromEm(forkEm(), checkOptions)).resolves.toMatchObject({
      state: 'healthy',
      executionBacklog: { count: 0, oldestAgeMs: null, stalled: false },
    })
    expect(idlePublisher).not.toHaveBeenCalled()
  })

  it('holds selection locks until reservation and publication lease updates commit', async () => {
    const em = forkEm()
    const { scheduleId, originalUpdatedAt, scheduledAt } = await insertDueSchedule()
    const reservationBarrier = pauseFirstSelect('scheduled_jobs')
    const firstReservation = reserveDueOccurrencesInEm(forkEm(), reservationOptions)
    try {
      await reservationBarrier.waitForSelection(firstReservation)
      await expect(reserveDueOccurrencesInEm(forkEm(), { ...reservationOptions, leaseOwner: 'ctrl-b' }))
        .resolves.toEqual({ reservedCount: 0, skippedCount: 0 })
    } finally {
      reservationBarrier.release()
      await expect(firstReservation).resolves.toEqual({ reservedCount: 1, skippedCount: 0 })
    }

    // Verify scheduled_jobs.updated_at was untouched while next_run_at moved into the future
    const [jobRow] = await em.execute<Array<{ next_run_at: Date | string; updated_at: Date | string; db_now: Date | string }>>(
      `select next_run_at, updated_at, now() as db_now from "scheduled_jobs" where id = ?`,
      [scheduleId],
    )
    expect(new Date(jobRow.updated_at).toISOString()).toBe(originalUpdatedAt.toISOString())
    expect(new Date(jobRow.next_run_at).getTime()).toBe(scheduledAt.getTime() + 15 * 60_000)
    expect(new Date(jobRow.next_run_at).getTime()).toBeGreaterThan(new Date(jobRow.db_now).getTime())

    // Race two controllers concurrently on publication
    const published: Array<{ envelope: PostgresExecutionEnvelope; jobId: string }> = []
    const publisher = async (envelope: PostgresExecutionEnvelope, opts: { jobId: string }) => {
      published.push({ envelope, jobId: opts.jobId })
      return opts.jobId
    }

    const publicationBarrier = pauseFirstSelect('scheduled_job_occurrences')
    const firstPublication = publishPendingOccurrencesInEm(forkEm(), publisher, publicationOptions)
    try {
      await publicationBarrier.waitForSelection(firstPublication)
      await expect(publishPendingOccurrencesInEm(forkEm(), publisher, { ...publicationOptions, leaseOwner: 'ctrl-b' }))
        .resolves.toMatchObject({ publishedCount: 0 })
    } finally {
      publicationBarrier.release()
      await expect(firstPublication).resolves.toMatchObject({ publishedCount: 1 })
    }
    expect(published).toHaveLength(1)
    expect(published[0].jobId).toBe(`occ-${published[0].envelope.occurrenceId}`)

    // Race two workers on atomic claim fencing — only one wins
    const authority = published[0].envelope
    const claims = await Promise.all([
      claimScheduledJobOccurrence(forkEm(), authority),
      claimScheduledJobOccurrence(forkEm(), authority),
    ])
    expect(claims.filter(Boolean)).toHaveLength(1)
    const claimToken = claims.find((claim) => claim !== null)
    if (!claimToken) throw new Error('[internal] Neither worker obtained a claim token')

    await settleScheduledJobOccurrence(forkEm(), authority, 'completed', { claimToken })
    expect(await em.execute('select execution_state from scheduled_job_occurrences where id = ?', [authority.occurrenceId]))
      .toEqual([{ execution_state: 'completed' }])
  })

  it('rolls back an occurrence insert when schedule advancement fails', async () => {
    const { scheduleId, scheduledAt } = await insertDueSchedule()
    const connection = orm.em.getConnection()
    const execute = connection.execute.bind(connection)
    const spy = jest.spyOn(connection, 'execute').mockImplementation(async (sql, ...args) => {
      if (typeof sql === 'string' && sql.startsWith('update scheduled_jobs set next_run_at')) {
        throw new Error('[internal] Injected schedule advancement failure')
      }
      return execute(sql, ...args)
    })
    try {
      await expect(reserveDueOccurrencesInEm(forkEm(), reservationOptions)).rejects.toThrow('Injected schedule advancement failure')
    } finally {
      spy.mockRestore()
    }
    expect(await forkEm().execute('select id from scheduled_job_occurrences')).toEqual([])
    const [schedule] = await forkEm().execute<Array<{ next_run_at: Date | string }>>(
      'select next_run_at from scheduled_jobs where id = ?',
      [scheduleId],
    )
    expect(new Date(schedule.next_run_at)).toEqual(scheduledAt)
    await expect(reserveDueOccurrencesInEm(forkEm(), reservationOptions)).resolves.toMatchObject({ reservedCount: 1 })
  })

  it('rolls back the lease owner, expiry and attempt count if loading claimed work fails', async () => {
    await insertDueSchedule()
    await reserveDueOccurrencesInEm(forkEm(), reservationOptions)
    const publisher = jest.fn(async (_envelope: PostgresExecutionEnvelope, { jobId }: { jobId: string }) => jobId)
    const connection = orm.em.getConnection()
    const execute = connection.execute.bind(connection)
    const spy = jest.spyOn(connection, 'execute').mockImplementation(async (sql, ...args) => {
      if (typeof sql === 'string' && sql.includes('left join scheduled_jobs')) {
        throw new Error('[internal] Injected lease projection failure')
      }
      return execute(sql, ...args)
    })
    try {
      await expect(publishPendingOccurrencesInEm(forkEm(), publisher, publicationOptions)).rejects.toThrow('Injected lease projection failure')
    } finally {
      spy.mockRestore()
    }
    expect(publisher).not.toHaveBeenCalled()
    expect(await forkEm().execute('select lease_owner, lease_expires_at, attempt_count from scheduled_job_occurrences'))
      .toEqual([{ lease_owner: null, lease_expires_at: null, attempt_count: 0 }])
    await expect(publishPendingOccurrencesInEm(forkEm(), publisher, publicationOptions)).resolves.toMatchObject({ publishedCount: 1 })
  })

  it('records broker acceptance even when a fast worker completes before acknowledgment', async () => {
    await insertDueSchedule()
    await reserveDueOccurrencesInEm(forkEm(), reservationOptions)
    let completedAt: string | Date | undefined
    const result = await publishPendingOccurrencesInEm(forkEm(), async (authority, { jobId }) => {
      const workerEm = forkEm()
      const claimToken = await claimScheduledJobOccurrence(workerEm, authority)
      if (!claimToken) throw new Error('[internal] Fast worker could not claim occurrence')
      await settleScheduledJobOccurrence(workerEm, authority, 'completed', { claimToken })
      const [completed] = await workerEm.execute<Array<{ updated_at: string | Date }>>(
        'select updated_at from scheduled_job_occurrences where id = ?', [authority.occurrenceId],
      )
      completedAt = completed.updated_at
      return jobId
    }, publicationOptions)

    expect(result.publishedCount).toBe(1)
    expect(completedAt).toBeDefined()
    expect(await forkEm().execute(
      'select execution_state, delivery_state, queue_job_id, lease_owner, updated_at from scheduled_job_occurrences',
    )).toEqual([{
      execution_state: 'completed',
      delivery_state: 'accepted',
      queue_job_id: expect.stringMatching(/^occ-/),
      lease_owner: null,
      updated_at: completedAt,
    }])
  })

  it('lets an admitted delivery claim when persistence of the final acknowledgement fails', async () => {
    await insertDueSchedule()
    await reserveDueOccurrencesInEm(forkEm(), reservationOptions)
    const options = { ...publicationOptions, maxAttempts: 1 }
    const connection = orm.em.getConnection()
    const execute = connection.execute.bind(connection)
    const lostAcknowledgement = jest.spyOn(connection, 'execute').mockImplementation(async (sql, ...args) => {
      if (typeof sql === 'string' && sql.includes("set delivery_state = 'accepted'")) {
        throw new Error('[internal] Simulated acceptance write failure')
      }
      return execute(sql, ...args)
    })
    let delivery: PostgresExecutionEnvelope | undefined
    try {
      await expect(publishPendingOccurrencesInEm(forkEm(), async (envelope, { jobId }) => {
        delivery = envelope
        return jobId
      }, options)).rejects.toThrow('Simulated acceptance write failure')
    } finally {
      lostAcknowledgement.mockRestore()
    }

    const em = forkEm()
    const inspect = () => em.execute('select execution_state, delivery_state, attention_reason from scheduled_job_occurrences')
    await expect(inspect()).resolves.toEqual([{ execution_state: 'pending', delivery_state: 'pending', attention_reason: null }])
    await em.execute("update scheduled_job_occurrences set lease_expires_at = now() - interval '1 second'")
    const publisher = jest.fn()
    await expect(publishPendingOccurrencesInEm(forkEm(), publisher, { ...options, leaseOwner: 'ctrl-b' }))
      .resolves.toMatchObject({ attentionRequiredCount: 1, publishedCount: 0 })
    expect(publisher).not.toHaveBeenCalled()
    await expect(inspect()).resolves.toEqual([
      { execution_state: 'attention_required', delivery_state: 'failed', attention_reason: 'publish_confirmation_unknown' },
    ])
    if (!delivery) throw new Error('[internal] No admitted delivery')
    const claim = await claimScheduledJobOccurrence(forkEm(), delivery)
    expect(claim).not.toBeNull()
    await expect(claimScheduledJobOccurrence(forkEm(), delivery)).resolves.toBeNull()
    await expect(inspect()).resolves.toEqual([{ execution_state: 'claimed', delivery_state: 'accepted', attention_reason: null }])
  })

  it('charges only publication entries across two interrupted 50-row reservations', async () => {
    const { scheduleId } = await insertDueSchedule()
    const em = forkEm()
    await em.execute(
      `insert into scheduled_job_occurrences (
         scheduled_job_id, tenant_id, scope_type, trigger_revision, scheduled_at
       )
       select id, tenant_id, scope_type, trigger_revision, now() + slot * interval '1 second'
       from scheduled_jobs cross join generate_series(1, 50) as series(slot)
       where id = ?`,
      [scheduleId],
    )
    const afterReservation = new AbortController()
    const barrier = pauseFirstSelect('scheduled_job_occurrences')
    const publisher = jest.fn<ReturnType<PostgresOccurrencePublisher>, Parameters<PostgresOccurrencePublisher>>()
    const first = publishPendingOccurrencesInEm(forkEm(), publisher, {
      ...publicationOptions, batchSize: 50, signal: afterReservation.signal,
    })
    try {
      await barrier.waitForSelection(first)
      afterReservation.abort()
    } finally {
      barrier.release()
      await first
    }

    expect(publisher).not.toHaveBeenCalled()
    expect(await em.execute('select count(*)::int as count from scheduled_job_occurrences where attempt_count = 0'))
      .toEqual([{ count: 50 }])

    await em.execute("update scheduled_job_occurrences set lease_expires_at = now() - interval '1 second'")
    const afterFirstSend = new AbortController()
    let firstQueueId: string | undefined
    const second = await publishPendingOccurrencesInEm(forkEm(), async (_envelope, { jobId }) => {
      firstQueueId = jobId
      afterFirstSend.abort()
      throw new Error('[internal] Simulated ambiguous publication result')
    }, { ...publicationOptions, leaseOwner: 'ctrl-b', batchSize: 50, signal: afterFirstSend.signal })
    expect(second.failedCount).toBe(1)
    expect(await em.execute('select attempt_count, count(*)::int as count from scheduled_job_occurrences group by attempt_count order by attempt_count'))
      .toEqual([{ attempt_count: 0, count: 49 }, { attempt_count: 1, count: 1 }])

    await em.execute("update scheduled_job_occurrences set lease_expires_at = now() - interval '1 second', next_retry_at = now() - interval '1 second'")
    const accepted: string[] = []
    await expect(publishPendingOccurrencesInEm(forkEm(), async (_envelope, { jobId }) => {
      accepted.push(jobId)
      return jobId
    }, { ...publicationOptions, batchSize: 50 })).resolves.toMatchObject({ publishedCount: 50 })
    expect(accepted[0]).toBe(firstQueueId)
    expect(new Set(accepted).size).toBe(50)
  })

  it('only claims an occurrence for its exact persisted identity and current schedule', async () => {
    const { scheduleId } = await insertDueSchedule()
    await reserveDueOccurrencesInEm(forkEm(), reservationOptions)
    const [occurrence] = await forkEm().execute<Array<{ id: string; tenant_id: string; scheduled_at: Date | string }>>(
      'select id, tenant_id, scheduled_at from scheduled_job_occurrences',
    )
    const authority = {
      occurrenceId: occurrence.id,
      scheduleId,
      scopeType: 'tenant' as const,
      tenantId: occurrence.tenant_id,
      organizationId: null,
      triggerRevision: 1,
      scheduledAt: new Date(occurrence.scheduled_at).toISOString(),
    }

    for (const mismatch of [
      { occurrenceId: randomUUID() },
      { scheduleId: randomUUID() },
      { scopeType: 'organization' as const },
      { tenantId: randomUUID() },
      { organizationId: randomUUID() },
      { triggerRevision: 2 },
      { scheduledAt: '2026-01-01T00:00:00.000Z' },
    ]) {
      await expect(claimScheduledJobOccurrence(forkEm(), { ...authority, ...mismatch })).resolves.toBeNull()
    }
    await forkEm().execute('update scheduled_jobs set is_enabled = false where id = ?', [scheduleId])
    await expect(claimScheduledJobOccurrence(forkEm(), authority)).resolves.toBeNull()
    await forkEm().execute('update scheduled_jobs set is_enabled = true, trigger_revision = 2 where id = ?', [scheduleId])
    await expect(claimScheduledJobOccurrence(forkEm(), authority)).resolves.toBeNull()
    expect(await forkEm().execute('select execution_state from scheduled_job_occurrences'))
      .toEqual([{ execution_state: 'pending' }])
  })

  it.each([false, true])('allows the original worker to settle a stale claim only before operator resolution (resolved=%s)', async (resolved) => {
    const { scheduleId } = await insertDueSchedule()
    await reserveDueOccurrencesInEm(forkEm(), reservationOptions)
    const [occurrence] = await forkEm().execute<Array<{ id: string; tenant_id: string; scheduled_at: Date | string }>>(
      'select id, tenant_id, scheduled_at from scheduled_job_occurrences',
    )
    const authority = {
      occurrenceId: occurrence.id,
      scheduleId,
      scopeType: 'tenant' as const,
      tenantId: occurrence.tenant_id,
      organizationId: null,
      triggerRevision: 1,
      scheduledAt: new Date(occurrence.scheduled_at).toISOString(),
    }
    const [aged] = await forkEm().execute<Array<{ claim_token: string }>>(
      `update scheduled_job_occurrences
       set execution_state = 'claimed', claimed_at = now() - interval '10 minutes', updated_at = now() - interval '10 minutes'
       where id = ? returning claimed_at::text as claim_token`,
      [occurrence.id],
    )

    await renewScheduledJobOccurrence(forkEm(), authority, aged.claim_token)
    await expect(reconcileStaleClaimsInEm(forkEm(), { staleAfterMs: 60_000 }))
      .resolves.toEqual({ attentionMarkedCount: 0 })

    await forkEm().execute("update scheduled_job_occurrences set updated_at = now() - interval '10 minutes' where id = ?", [occurrence.id])
    await expect(reconcileStaleClaimsInEm(forkEm(), { staleAfterMs: 60_000 }))
      .resolves.toEqual({ attentionMarkedCount: 1 })
    await settleScheduledJobOccurrence(forkEm(), authority, 'completed', { claimToken: '2026-01-01T00:00:00.000Z' })
    expect(await forkEm().execute('select execution_state, attention_reason from scheduled_job_occurrences'))
      .toEqual([{ execution_state: 'attention_required', attention_reason: 'worker_claim_stale' }])

    if (!resolved) {
      await settleScheduledJobOccurrence(forkEm(), authority, 'completed', { claimToken: aged.claim_token })
      expect(await forkEm().execute('select execution_state, attention_reason from scheduled_job_occurrences'))
        .toEqual([{ execution_state: 'completed', attention_reason: null }])
      return
    }

    const actorId = randomUUID()
    await expect(resolveOccurrenceIncident(forkEm(), { tenantId: occurrence.tenant_id, organizationId: null }, {
      id: occurrence.id, actorId, outcome: 'unconfirmed',
    })).resolves.toBe(true)
    await settleScheduledJobOccurrence(forkEm(), authority, 'completed', { claimToken: aged.claim_token })
    expect(await forkEm().execute(
      'select execution_state, attention_reason, resolved_by_user_id, resolution_outcome from scheduled_job_occurrences',
    )).toEqual([{
      execution_state: 'attention_required', attention_reason: 'worker_claim_stale',
      resolved_by_user_id: actorId, resolution_outcome: 'unconfirmed',
    }])
  })

  it('reclaims expired publisher lease after crash, surfaces stale worker claims as attention_required, and prunes settled rows', async () => {
    const em = forkEm()
    const scheduleId = randomUUID()
    const occId = randomUUID()
    const staleOccId = randomUUID()
    const oldSettledOccId = randomUUID()

    await em.getConnection().execute(
      `insert into "scheduled_jobs" (
         id, scope_type, name, schedule_type, schedule_value, timezone,
         target_type, target_queue, is_enabled, trigger_revision, next_run_at, source_type, created_at, updated_at
       ) values (?, 'system', 'Crash Recovery Job', 'interval', '5m', 'UTC', 'queue', 'safe-queue', true, 1, now() + interval '5 minutes', 'module', now(), now())`,
      [scheduleId],
    )

    // 1. Occurrence with expired lease (simulating publisher crash after claim, before enqueue)
    await em.getConnection().execute(
      `insert into "scheduled_job_occurrences" (
         id, scheduled_job_id, scope_type, trigger_revision, scheduled_at,
         delivery_state, execution_state, lease_owner, lease_expires_at, attempt_count, created_at, updated_at
       ) values (?, ?, 'system', 1, now() - interval '10 seconds', 'pending', 'pending', 'dead-ctrl', now() - interval '5 seconds', 1, now(), now())`,
      [occId, scheduleId],
    )

    // 2. Occurrence stuck in claimed state (simulating worker crash after claim)
    await em.getConnection().execute(
      `insert into "scheduled_job_occurrences" (
         id, scheduled_job_id, scope_type, trigger_revision, scheduled_at,
         delivery_state, execution_state, claimed_at, attempt_count, created_at, updated_at
       ) values (?, ?, 'system', 1, now() - interval '10 minutes', 'accepted', 'claimed',
         now() - interval '10 minutes', 1, now() - interval '10 minutes', now() - interval '10 minutes')`,
      [staleOccId, scheduleId],
    )

    // 3. Old settled occurrence eligible for retention pruning
    await em.getConnection().execute(
      `insert into "scheduled_job_occurrences" (
         id, scheduled_job_id, scope_type, trigger_revision, scheduled_at,
         delivery_state, execution_state, settled_at, attempt_count, created_at, updated_at
       ) values (?, ?, 'system', 1, now() - interval '30 days', 'accepted', 'completed', now() - interval '30 days', 1, now(), now())`,
      [oldSettledOccId, scheduleId],
    )

    // Surviving controller reclaims the expired publisher lease and publishes it
    const publishedIds: string[] = []
    const pubRes = await publishPendingOccurrencesInEm(
      forkEm(),
      async (env, { jobId }) => {
        publishedIds.push(env.occurrenceId)
        return jobId
      },
      { batchSize: 10, leaseOwner: 'surviving-ctrl', leaseMs: 30_000, maxAttempts: 5 },
    )
    expect(pubRes.publishedCount).toBe(1)
    expect(publishedIds).toEqual([occId])

    // Reconcile marks stale claimed occurrence as attention_required (never auto-replayed)
    const rec = await reconcileStaleClaimsInEm(forkEm(), { staleAfterMs: 60_000 })
    expect(rec.attentionMarkedCount).toBe(1)

    // Write heartbeat and verify global deployment health reads degraded/attention_required
    await recordHeartbeatInEm(forkEm(), {
      deploymentId: 'qa-dep',
      providerId: 'open-mercato/postgres',
      processInstanceId: 'surviving-ctrl',
      oldestPendingAt: null,
      pendingCount: 0,
      attentionRequiredCount: 1,
      lastErrorCode: null,
    })

    const health = await readPostgresDeploymentHealthFromEm(forkEm(), {
      deploymentId: 'qa-dep',
      providerId: 'open-mercato/postgres',
      maxHeartbeatAgeMs: 30_000,
      maxPendingAgeMs: 60_000,
    })
    expect(health).toMatchObject({
      state: 'degraded',
      reasonCode: 'attention_required',
      attentionRequiredCount: 1,
    })

    // Prune removes old settled occurrence without touching attention_required or active occurrences
    const pruned = await pruneOperationalStateInEm(forkEm(), {
      settledRetentionMs: 7 * 24 * 60 * 60 * 1_000,
      heartbeatExpiryMs: 60 * 60 * 1_000,
      batchSize: 50,
    })
    expect(pruned.prunedOccurrences).toBe(1)
  })
})
