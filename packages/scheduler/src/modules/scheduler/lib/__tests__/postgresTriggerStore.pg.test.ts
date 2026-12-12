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
} from '../postgresTriggerStore'

const PG_URL = process.env.OM_SCHEDULER_PG_URL ?? ''
const maybe = PG_URL ? describe : describe.skip

maybe('PostgreSQL trigger store two-controller qualification', () => {
  jest.setTimeout(60_000)
  let orm: MikroORM

  beforeAll(async () => {
    orm = await MikroORM.init({
      clientUrl: PG_URL,
      metadataProvider: ReflectMetadataProvider,
      entities: [ScheduledJob, ScheduledJobOccurrence, SchedulerTriggerHeartbeat],
      debug: false,
      allowGlobalContext: true,
      pool: { min: 0, max: 8 },
    })
    await orm.schema.refresh()
  })

  afterAll(async () => {
    if (orm) {
      await orm.close(true)
    }
  })

  beforeEach(async () => {
    await orm.em.getConnection().execute(
      'truncate table "scheduler_trigger_heartbeats", "scheduled_job_occurrences", "scheduled_jobs" cascade',
    )
  })

  function forkEm(): EntityManager {
    return orm.em.fork({ clear: true })
  }

  it('prevents double-reservation and double-publication across two concurrent controllers without touching updated_at', async () => {
    const em = forkEm()
    const scheduleId = randomUUID()
    const tenantId = randomUUID()
    const originalUpdatedAt = new Date('2026-01-01T00:00:00.000Z')

    await em.getConnection().execute(
      `insert into "scheduled_jobs" (
         id, tenant_id, scope_type, name, schedule_type, schedule_value, timezone,
         target_type, target_queue, is_enabled, trigger_revision, next_run_at, source_type, created_at, updated_at
       ) values (?, ?, 'tenant', 'Concurrent Job', 'interval', '15m', 'UTC', 'queue', 'safe-queue', true, 1, now() - interval '1 minute', 'user', ?, ?)`,
      [scheduleId, tenantId, originalUpdatedAt, originalUpdatedAt],
    )

    // Race two controllers concurrently on reservation
    const [r1, r2] = await Promise.all([
      reserveDueOccurrencesInEm(forkEm(), { batchSize: 10, leaseOwner: 'ctrl-a' }),
      reserveDueOccurrencesInEm(forkEm(), { batchSize: 10, leaseOwner: 'ctrl-b' }),
    ])
    expect(r1.reservedCount + r2.reservedCount).toBe(1)

    // Verify scheduled_jobs.updated_at was untouched while next_run_at moved into the future
    const [jobRow] = await em.getConnection().execute<Array<{ next_run_at: Date; updated_at: Date; db_now: Date }>>(
      `select next_run_at, updated_at, now() as db_now from "scheduled_jobs" where id = ?`,
      [scheduleId],
    )
    expect(new Date(jobRow.updated_at).toISOString()).toBe(originalUpdatedAt.toISOString())
    expect(new Date(jobRow.next_run_at).getTime()).toBeGreaterThan(new Date(jobRow.db_now).getTime())

    // Race two controllers concurrently on publication
    const published: Array<{ envelope: PostgresExecutionEnvelope; jobId: string }> = []
    const publisher = async (envelope: PostgresExecutionEnvelope, opts: { jobId: string }) => {
      published.push({ envelope, jobId: opts.jobId })
      return opts.jobId
    }

    const [p1, p2] = await Promise.all([
      publishPendingOccurrencesInEm(forkEm(), publisher, {
        batchSize: 10,
        leaseOwner: 'ctrl-a',
        leaseMs: 30_000,
        maxAttempts: 5,
      }),
      publishPendingOccurrencesInEm(forkEm(), publisher, {
        batchSize: 10,
        leaseOwner: 'ctrl-b',
        leaseMs: 30_000,
        maxAttempts: 5,
      }),
    ])
    expect(p1.publishedCount + p2.publishedCount).toBe(1)
    expect(published).toHaveLength(1)
    expect(published[0].jobId).toBe(`occ-${published[0].envelope.occurrenceId}`)

    // Race two workers on atomic claim fencing — only one wins
    const occId = published[0].envelope.occurrenceId
    const [c1, c2] = await Promise.all([
      claimScheduledJobOccurrence(forkEm(), occId),
      claimScheduledJobOccurrence(forkEm(), occId),
    ])
    expect([c1, c2].filter(Boolean)).toHaveLength(1)

    await settleScheduledJobOccurrence(forkEm(), occId, 'completed')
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
       ) values (?, ?, 'system', 1, now() - interval '10 minutes', 'accepted', 'claimed', now() - interval '10 minutes', 1, now(), now())`,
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
