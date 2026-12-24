import { NextRequest } from 'next/server'
import type { QueueDriverRuntime, QueueProviderRegistration } from '@open-mercato/queue/driver'
import { initializeQueueProviders } from '@open-mercato/queue/driver-runtime'
import {
  initializeSchedulerTriggerProviders,
  resetSchedulerTriggerProviderRuntimeForTests,
} from '../../../trigger-provider/runtime'
import {
  SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
  type SchedulerTriggerProviderRegistration,
} from '../../../trigger-provider/types'
import {
  buildOccurrenceQueueJobId,
  listPostgresScheduleExecutionsInEm,
  publishPendingOccurrencesInEm,
  reserveManualOccurrenceInEm,
} from '../lib/postgresTriggerStore'
import { parseOccurrenceAuthority } from '../lib/occurrenceClaim'

const QUEUE_PKG = '@example/kafka-queue'
const QUEUE_HOST_KEY = Symbol.for('@open-mercato/queue/driver-runtime/v1')
const SCHEDULE_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const OCC_ID = '55555555-5555-4555-8555-555555555555'

function makeTriggerRegistration(overrides: {
  id: string
  packageName: string
  activeClock?: boolean
  executionTransport?: 'baseline-only' | 'routed-queue'
}): SchedulerTriggerProviderRegistration {
  const capabilities = {
    activeClock: overrides.activeClock ?? true,
    requiredExecutionBaseline: 'async' as const,
    executionTransport: overrides.executionTransport ?? 'baseline-only',
    supportsNativeInspection: false,
    supportsExecutionHistory: true,
  }
  return {
    packageMetadata: {
      name: overrides.packageName,
      version: '0.11.0',
      openMercato: {
        schedulerTriggerProvider: {
          contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
          id: overrides.id,
          edition: 'oss',
        },
      },
    },
    load: async () => ({
      id: overrides.id,
      contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
      packageVersion: '0.11.0',
      edition: 'oss',
      capabilities,
      createProvider: () => ({
        id: overrides.id,
        contractVersion: SCHEDULER_TRIGGER_PROVIDER_CONTRACT_VERSION,
        packageVersion: '0.11.0',
        edition: 'oss',
        capabilities,
        reconcile: async () => undefined,
        getNextRun: async () => null,
        checkHealth: async () => ({ state: 'healthy', observedAt: new Date().toISOString() }),
        start: async () => undefined,
        close: async () => undefined,
      }),
    }),
  }
}

function makeQueueRegistration(published: string[]): QueueProviderRegistration {
  const driver: QueueDriverRuntime = {
    publish: async (_route, encoded) => {
      published.push(encoded)
    },
    startConsumer: async () => ({
      close: async () => undefined,
      stopped: new Promise<void>(() => {}),
    }),
    close: async () => undefined,
  }
  return {
    packageMetadata: {
      name: QUEUE_PKG,
      version: '1.0.0',
      openMercato: { queueDriver: { contractVersion: 1, edition: 'oss' } },
    },
    load: async () => ({
      contractVersion: 1,
      packageVersion: '1.0.0',
      edition: 'oss',
      prepareRoute: ({ queueName, settings }) => ({
        settings,
        sourceIdentity: `work:${queueName}`,
        deadLetterIdentity: `dlt:${queueName}`,
        capabilities: {
          maxPayloadBytes: 65_536,
          maxDelayMs: 0,
          leaseRenewal: false,
          abandonment: false,
          deadLetter: 'guaranteed',
          deadLetterRetentionMs: 604_800_000,
          statusMetrics: ['ready', 'deadLetterReady'],
        },
      }),
      createDriver: async () => driver,
    }),
  }
}

describe('Phase 3: Scheduler external queue qualification', () => {
  const savedEnv = { ...process.env }

  function resetQueueHost() {
    const host = (globalThis as Record<symbol, Record<string, unknown> | undefined>)[QUEUE_HOST_KEY]
    if (host) {
      host.loadManifest = undefined
      host.initialization = undefined
      host.selectionMemo = undefined
      host.closing = undefined
    }
  }

  beforeEach(async () => {
    await resetSchedulerTriggerProviderRuntimeForTests()
    resetQueueHost()
    delete process.env.QUEUE_STRATEGY
    delete process.env.QUEUE_ROUTES
    delete process.env.OM_SCHEDULER_TRIGGER_PROVIDER
  })

  afterEach(async () => {
    await resetSchedulerTriggerProviderRuntimeForTests()
    resetQueueHost()
    process.env = { ...savedEnv }
  })

  it('rejects external scheduler-execution with default or BullMQ trigger provider, and accepts routed-queue postgres provider even on local baseline', async () => {
    const env = {
      QUEUE_STRATEGY: `npm:${QUEUE_PKG}`,
      QUEUE_ROUTES: JSON.stringify({
        baseline: 'local',
        queues: { 'scheduler-execution': { topic: 'sched.work', dlt: 'sched.dlt' } },
      }),
    }

    // Default (unset OM_SCHEDULER_TRIGGER_PROVIDER) must fail closed
    await expect(initializeSchedulerTriggerProviders([], { env })).rejects.toMatchObject({
      code: 'incompatible_execution_route',
    })

    // Explicit baseline-only (BullMQ) provider must fail closed
    await resetSchedulerTriggerProviderRuntimeForTests()
    const bullmqReg = makeTriggerRegistration({
      id: 'open-mercato/bullmq',
      packageName: '@open-mercato/scheduler-provider-bullmq',
      activeClock: false,
      executionTransport: 'baseline-only',
    })
    await expect(
      initializeSchedulerTriggerProviders([bullmqReg], {
        env: { ...env, OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/bullmq' },
      }),
    ).rejects.toMatchObject({ code: 'incompatible_execution_route' })

    // Explicit routed-queue (PostgreSQL) provider succeeds even on Redis-free local baseline
    await resetSchedulerTriggerProviderRuntimeForTests()
    const pgReg = makeTriggerRegistration({
      id: 'open-mercato/postgres',
      packageName: '@open-mercato/scheduler-provider-postgres',
      activeClock: true,
      executionTransport: 'routed-queue',
    })
    await expect(
      initializeSchedulerTriggerProviders([pgReg], {
        env: { ...env, OM_SCHEDULER_TRIGGER_PROVIDER: 'open-mercato/postgres' },
      }),
    ).resolves.toBeUndefined()
  })

  it('reserves manual occurrences without altering next_run_at and publishes triggerType=manual with triggeredByUserId', async () => {
    const execute = jest.fn(async (sql: string) => {
      if (sql.includes('insert into scheduled_job_occurrences')) {
        return [{ id: OCC_ID, scheduled_at: new Date('2026-12-12T10:00:00.000Z') }]
      }
      if (sql.includes('select now() as db_now')) {
        return [{ db_now: new Date('2026-12-12T10:00:01.000Z') }]
      }
      if (sql.includes('for update skip locked')) {
        return [{ id: OCC_ID }]
      }
      if (sql.includes('left join scheduled_jobs')) {
        return [{
          id: OCC_ID,
          scheduled_job_id: SCHEDULE_ID,
          tenant_id: TENANT_ID,
          organization_id: ORG_ID,
          scope_type: 'organization',
          trigger_revision: 3,
          scheduled_at: new Date('2026-12-12T10:00:00.000Z'),
          attempt_count: 1,
          trigger_source: 'manual',
          triggered_by_user_id: USER_ID,
          live_is_enabled: true,
          live_deleted_at: null,
          live_trigger_revision: 3,
          live_scope_type: 'organization',
          live_tenant_id: TENANT_ID,
          live_organization_id: ORG_ID,
        }]
      }
      if (sql.includes('returning attempt_count')) return [{ attempt_count: 2 }]
      if (sql.includes('returning id')) {
        return [{ id: OCC_ID }]
      }
      if (sql.includes('oldest_pending_at')) {
        return [{ oldest_pending_at: null, pending_count: 0, attention_required_count: 0 }]
      }
      return []
    })

    const em = {
      getConnection: () => ({ execute }),
      getTransactionContext: () => undefined,
      transactional: async <T>(fn: (tx: unknown) => Promise<T>) => fn({
        getConnection: () => ({ execute }),
        getTransactionContext: () => undefined,
      }),
    }

    const reservation = await reserveManualOccurrenceInEm(em as never, {
      schedule: {
        id: SCHEDULE_ID,
        scopeType: 'organization',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        triggerRevision: 3,
      },
      triggeredByUserId: USER_ID,
    })

    expect(reservation.occurrenceId).toBe(OCC_ID)
    expect(reservation.queueJobId).toBe(buildOccurrenceQueueJobId(OCC_ID))
    // Must never update scheduled_jobs.next_run_at for manual runs
    expect(execute.mock.calls.some(([sql]) => String(sql).includes('update scheduled_jobs'))).toBe(false)

    const publishedEnvelopes: unknown[] = []
    const pubResult = await publishPendingOccurrencesInEm(
      em as never,
      async (envelope, opts) => {
        publishedEnvelopes.push({ envelope, opts })
        return opts.jobId
      },
      { batchSize: 10, leaseOwner: 'ctrl-1', leaseMs: 30_000, maxAttempts: 5 },
    )
    expect(pubResult.publishedCount).toBe(1)
    expect(publishedEnvelopes).toEqual([
      {
        envelope: {
          scheduleId: SCHEDULE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          scopeType: 'organization',
          triggerType: 'manual',
          triggeredByUserId: USER_ID,
          occurrenceId: OCC_ID,
          triggerRevision: 3,
          scheduledAt: '2026-12-12T10:00:00.000Z',
        },
        opts: { jobId: `occ-${OCC_ID}` },
      },
    ])

    // Occurrence claim authority parser accepts manual envelopes with triggeredByUserId
    const parsed = parseOccurrenceAuthority((publishedEnvelopes[0] as { envelope: unknown }).envelope)
    expect(parsed).toMatchObject({
      occurrenceId: OCC_ID,
      scheduleId: SCHEDULE_ID,
      triggerRevision: 3,
    })
  })

  it('projects scheduled_job_occurrences into the OpenAPI execution DTO', async () => {
    const execute = jest.fn(async () => [
      {
        id: OCC_ID,
        scheduled_job_id: SCHEDULE_ID,
        scheduled_at: new Date('2026-12-12T10:00:00.000Z'),
        claimed_at: new Date('2026-12-12T10:00:01.000Z'),
        settled_at: new Date('2026-12-12T10:00:03.500Z'),
        delivery_state: 'accepted',
        execution_state: 'completed',
        trigger_source: 'manual',
        triggered_by_user_id: USER_ID,
        attention_reason: null,
        queue_job_id: `occ-${OCC_ID}`,
        attempt_count: 1,
        created_at: new Date('2026-12-12T10:00:00.000Z'),
      },
      {
        id: '66666666-6666-4666-8666-666666666666',
        scheduled_job_id: SCHEDULE_ID,
        scheduled_at: new Date('2026-12-12T09:00:00.000Z'),
        claimed_at: null,
        settled_at: null,
        delivery_state: 'failed',
        execution_state: 'attention_required',
        trigger_source: 'scheduled',
        triggered_by_user_id: null,
        attention_reason: 'publish_attempts_exhausted',
        queue_job_id: null,
        attempt_count: 5,
        created_at: new Date('2026-12-12T09:00:00.000Z'),
      },
      {
        id: '77777777-7777-4777-8777-777777777777',
        scheduled_job_id: SCHEDULE_ID,
        scheduled_at: new Date('2026-12-12T08:00:00.000Z'),
        claimed_at: new Date('2026-12-12T08:00:02.000Z'),
        settled_at: null,
        delivery_state: 'accepted',
        execution_state: 'claimed',
        trigger_source: 'scheduled',
        triggered_by_user_id: null,
        attention_reason: null,
        queue_job_id: 'occ-77777777-7777-4777-8777-777777777777',
        attempt_count: 1,
        created_at: new Date('2026-12-12T08:00:00.000Z'),
      },
      {
        id: '88888888-8888-4888-8888-888888888888',
        scheduled_job_id: SCHEDULE_ID,
        scheduled_at: new Date('2026-12-12T07:00:00.000Z'),
        claimed_at: null,
        settled_at: null,
        delivery_state: 'pending',
        execution_state: 'pending',
        trigger_source: 'scheduled',
        triggered_by_user_id: null,
        attention_reason: null,
        queue_job_id: null,
        attempt_count: 0,
        created_at: new Date('2026-12-12T07:00:00.000Z'),
      },
    ])
    const em = { getConnection: () => ({ execute }), getTransactionContext: () => undefined }

    const items = await listPostgresScheduleExecutionsInEm(em as never, { scheduleId: SCHEDULE_ID, limit: 20 })
    expect(items).toEqual([
      {
        id: OCC_ID,
        scheduleId: SCHEDULE_ID,
        startedAt: '2026-12-12T10:00:01.000Z',
        finishedAt: '2026-12-12T10:00:03.500Z',
        status: 'completed',
        triggerType: 'manual',
        triggeredByUserId: USER_ID,
        errorMessage: null,
        errorStack: null,
        durationMs: 2500,
        queueJobId: `occ-${OCC_ID}`,
        queueName: 'scheduler-execution',
        attemptsMade: 1,
        result: null,
      },
      {
        id: '66666666-6666-4666-8666-666666666666',
        scheduleId: SCHEDULE_ID,
        startedAt: '2026-12-12T09:00:00.000Z',
        finishedAt: null,
        status: 'failed',
        triggerType: 'scheduled',
        triggeredByUserId: null,
        errorMessage: 'publish_attempts_exhausted',
        errorStack: null,
        durationMs: null,
        queueJobId: 'occ-66666666-6666-4666-8666-666666666666',
        queueName: 'scheduler-execution',
        attemptsMade: 5,
        result: null,
      },
      {
        id: '77777777-7777-4777-8777-777777777777',
        scheduleId: SCHEDULE_ID,
        startedAt: '2026-12-12T08:00:02.000Z',
        finishedAt: null,
        status: 'running',
        triggerType: 'scheduled',
        triggeredByUserId: null,
        errorMessage: null,
        errorStack: null,
        durationMs: null,
        queueJobId: 'occ-77777777-7777-4777-8777-777777777777',
        queueName: 'scheduler-execution',
        attemptsMade: 1,
        result: null,
      },
      {
        id: '88888888-8888-4888-8888-888888888888',
        scheduleId: SCHEDULE_ID,
        startedAt: '2026-12-12T07:00:00.000Z',
        finishedAt: null,
        status: 'waiting',
        triggerType: 'scheduled',
        triggeredByUserId: null,
        errorMessage: null,
        errorStack: null,
        durationMs: null,
        queueJobId: 'occ-88888888-8888-4888-8888-888888888888',
        queueName: 'scheduler-execution',
        attemptsMade: 0,
        result: null,
      },
    ])
  })

  it('publishes scheduler-execution occurrences through external routed producer when configured', async () => {
    const published: string[] = []
    process.env.QUEUE_STRATEGY = `npm:${QUEUE_PKG}`
    process.env.QUEUE_ROUTES = JSON.stringify({
      baseline: 'local',
      queues: { 'scheduler-execution': { topic: 'sched.work', dlt: 'sched.dlt' } },
    })
    await initializeQueueProviders([makeQueueRegistration(published)])

    const { createPostgresActiveClockCallbacks } = await import('../lib/postgresTriggerStore')
    const execute = jest.fn(async (sql: string) => {
      if (sql.includes('select now() as db_now')) return [{ db_now: new Date('2026-12-12T10:00:01.000Z') }]
      if (sql.includes('for update skip locked')) return [{ id: OCC_ID }]
      if (sql.includes('left join scheduled_jobs')) {
        return [{
          id: OCC_ID,
          scheduled_job_id: SCHEDULE_ID,
          tenant_id: TENANT_ID,
          organization_id: null,
          scope_type: 'tenant',
          trigger_revision: 1,
          scheduled_at: new Date('2026-12-12T10:00:00.000Z'),
          attempt_count: 1,
          trigger_source: 'scheduled',
          triggered_by_user_id: null,
          live_is_enabled: true,
          live_deleted_at: null,
          live_trigger_revision: 1,
          live_scope_type: 'tenant',
          live_tenant_id: TENANT_ID,
          live_organization_id: null,
        }]
      }
      if (sql.includes('returning attempt_count')) return [{ attempt_count: 2 }]
      if (sql.includes('returning id')) return [{ id: OCC_ID }]
      if (sql.includes('oldest_pending_at')) return [{ oldest_pending_at: null, pending_count: 0, attention_required_count: 0 }]
      return []
    })
    const fakeEm = {
      fork: () => fakeEm,
      clear: () => undefined,
      getConnection: () => ({ execute }),
      getTransactionContext: () => undefined,
      transactional: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeEm),
    }

    const { callbacks, close } = createPostgresActiveClockCallbacks({
      emProvider: () => fakeEm as never,
    })
    const result = await callbacks.publishPendingOccurrences({
      batchSize: 10,
      leaseOwner: 'ctrl-1',
      leaseMs: 30_000,
      maxAttempts: 5,
      signal: new AbortController().signal,
    })
    await close()

    expect(result.publishedCount).toBe(1)
    expect(published).toHaveLength(1)
    const envelope = JSON.parse(published[0]!) as { id: string; queueName: string; payload: Record<string, unknown> }
    expect(envelope.id).toBe(`occ-${OCC_ID}`)
    expect(envelope.queueName).toBe('scheduler-execution')
    expect(envelope.payload).toMatchObject({
      scheduleId: SCHEDULE_ID,
      occurrenceId: OCC_ID,
      triggerType: 'scheduled',
    })
  })
})
