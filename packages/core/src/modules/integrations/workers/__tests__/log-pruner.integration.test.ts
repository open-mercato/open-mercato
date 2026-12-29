/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import { createTestKms, startPgTestOrm, type PgTestOrm } from '../../__tests__/support/pgTestOrm'
import { createIntegrationLogService } from '../../lib/log-service'
import {
  INTEGRATION_LOG_PRUNER_QUEUE,
  INTEGRATION_LOGS_RETENTION_ENV_VAR,
} from '../../lib/retention'
import { Migration20261214220000_integrations } from '../../migrations/Migration20261214220000_integrations'
import handle, {
  handleIntegrationLogPrunerJob,
  type IntegrationLogPrunerPayload,
} from '../log-pruner'

jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/kms'),
  createKmsService: jest.fn(),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000

function collectMigrationSql(direction: 'up' | 'down'): string[] {
  const migration = Object.create(
    Migration20261214220000_integrations.prototype,
  ) as Migration20261214220000_integrations
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  migration[direction]()
  return statements
}

function makeJob(payload: unknown): QueuedJob<IntegrationLogPrunerPayload> {
  return {
    id: `pg-int-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<IntegrationLogPrunerPayload>
}

describeWithPostgres('integrations log-pruner against real PostgreSQL', () => {
  let pg: PgTestOrm | null = null
  const previousEnv = process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR]

  function harness(): PgTestOrm {
    if (!pg) throw new Error('[internal] pgTestOrm is not started')
    return pg
  }

  function fork(): EntityManager {
    return harness().em.fork()
  }

  function makeContext() {
    return {
      jobId: `pg-int-${randomUUID()}`,
      attemptNumber: 1,
      queueName: INTEGRATION_LOG_PRUNER_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return harness().em as unknown as T
        if (name === 'integrationLogService') return createIntegrationLogService(fork()) as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function insertLog(input: {
    tenantId: string
    organizationId: string
    integrationId?: string
    level?: 'info' | 'warn' | 'error'
    message: string
    createdAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into integration_logs
        (id, integration_id, level, message, organization_id, tenant_id, created_at)
       values (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.integrationId ?? 'test_integration',
        input.level ?? 'info',
        input.message,
        input.organizationId,
        input.tenantId,
        input.createdAt,
      ],
    )
    return id
  }

  async function readLogIds(tenantIds: string[]): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(
      `select id from integration_logs where tenant_id in (${tenantIds.map(() => '?').join(', ')}) order by id asc`,
      tenantIds,
    )
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    pg = await startPgTestOrm()
  }, 120_000)

  beforeEach(async () => {
    harness().setKms(createTestKms())
    delete process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR]
    await fork().execute('delete from integration_logs')
    await fork().execute('delete from integration_states')
  })

  afterAll(async () => {
    if (previousEnv === undefined) delete process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR]
    else process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR] = previousEnv
    await pg?.close()
  }, 30_000)

  it('prunes old rows across two tenants in system mode, keeps young and ineligible rows, and is idempotent', async () => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const now = Date.now()

    await insertLog({
      tenantId: tenantA,
      organizationId: orgA,
      level: 'error',
      message: 'old-a',
      createdAt: new Date(now - 30 * DAY_MS - HOUR_MS),
    })
    const youngA = await insertLog({
      tenantId: tenantA,
      organizationId: orgA,
      level: 'info',
      message: 'young-a',
      createdAt: new Date(now - 30 * DAY_MS + HOUR_MS),
    })
    await insertLog({
      tenantId: tenantB,
      organizationId: orgB,
      level: 'warn',
      message: 'old-b',
      createdAt: new Date(now - 35 * DAY_MS),
    })
    const youngB = await insertLog({
      tenantId: tenantB,
      organizationId: orgB,
      level: 'info',
      message: 'young-b',
      createdAt: new Date(now - 5 * DAY_MS),
    })

    const stateId = randomUUID()
    await fork().execute(
      `insert into integration_states
        (id, integration_id, is_enabled, reauth_required, organization_id, tenant_id, created_at, updated_at)
       values (?, 'test_integration', true, false, ?, ?, ?, ?)`,
      [stateId, orgA, tenantA, new Date(now - 90 * DAY_MS), new Date(now - 90 * DAY_MS)],
    )

    const ctx = makeContext()
    await handle(makeJob({}), ctx)
    expect(await readLogIds([tenantA, tenantB])).toEqual([youngA, youngB].sort())

    const second = await handleIntegrationLogPrunerJob(
      makeJob({ tenantId: null, organizationId: null, _idempotencyKey: 'scheduler-second' }),
      ctx,
      { logReport: false },
    )
    expect(second.affected).toBe(0)
    expect(await readLogIds([tenantA, tenantB])).toEqual([youngA, youngB].sort())

    const remainingStates = await fork().execute<Array<{ id: string }>>(
      'select id from integration_states where id = ?',
      [stateId],
    )
    expect(remainingStates).toEqual([{ id: stateId }])
  })

  it('disables system pruning safely when env is 0', async () => {
    process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR] = '0'
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const oldAt = new Date(Date.now() - 60 * DAY_MS)

    const idA = await insertLog({ tenantId: tenantA, organizationId: orgA, message: 'old-a', createdAt: oldAt })
    const idB = await insertLog({ tenantId: tenantB, organizationId: orgB, message: 'old-b', createdAt: oldAt })

    const result = await handleIntegrationLogPrunerJob(makeJob({}), makeContext(), { logReport: false })
    expect(result.disabled).toBe(true)
    expect(result.affected).toBe(0)
    expect(await readLogIds([tenantA, tenantB])).toEqual([idA, idB].sort())
  })

  it('preserves legacy scoped payload parity and rejects partial scopes', async () => {
    process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR] = '0'
    const tenantA = randomUUID()
    const orgA1 = randomUUID()
    const orgA2 = randomUUID()
    const tenantB = randomUUID()
    const orgB1 = randomUUID()
    const now = Date.now()

    await insertLog({
      tenantId: tenantA,
      organizationId: orgA1,
      message: 'target-old',
      createdAt: new Date(now - 10 * DAY_MS),
    })
    const targetYoung = await insertLog({
      tenantId: tenantA,
      organizationId: orgA1,
      message: 'target-young',
      createdAt: new Date(now - 3 * DAY_MS),
    })
    const otherOrgOld = await insertLog({
      tenantId: tenantA,
      organizationId: orgA2,
      message: 'other-org-old',
      createdAt: new Date(now - 10 * DAY_MS),
    })
    const otherTenantOld = await insertLog({
      tenantId: tenantB,
      organizationId: orgB1,
      message: 'other-tenant-old',
      createdAt: new Date(now - 10 * DAY_MS),
    })

    const ctx = makeContext()
    await expect(
      handle(makeJob({ retentionDays: 7, scope: { organizationId: orgA1 } }), ctx),
    ).rejects.toThrow()

    await handle(makeJob({ retentionDays: 7, scope: { organizationId: orgA1, tenantId: tenantA } }), ctx)

    const remainingRows = await fork().execute<Array<{ id: string; integration_id: string; message: string }>>(
      'select id, integration_id, message from integration_logs order by created_at asc, id asc',
    )
    expect(remainingRows.map((row) => row.id)).toContain(targetYoung)
    expect(remainingRows.map((row) => row.id)).toContain(otherOrgOld)
    expect(remainingRows.map((row) => row.id)).toContain(otherTenantOld)
    expect(remainingRows).toContainEqual(
      expect.objectContaining({
        integration_id: 'integrations',
        message: 'Pruned 1 log entries older than 7 days',
      }),
    )

    // Idempotent second run writes no additional summary log.
    const countAfterFirst = remainingRows.length
    await handle(makeJob({ retentionDays: 7, scope: { organizationId: orgA1, tenantId: tenantA } }), ctx)
    const afterSecond = await fork().execute<Array<{ id: string }>>('select id from integration_logs')
    expect(afterSecond).toHaveLength(countAfterFirst)
  })

  it('bounds batch execution and enqueues a coalesced continuation until drained', async () => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const oldAt = new Date(Date.now() - 45 * DAY_MS)
    const youngAt = new Date(Date.now() - DAY_MS)

    for (let i = 0; i < 3; i += 1) {
      await insertLog({ tenantId: tenantA, organizationId: orgA, message: `a-${i}`, createdAt: oldAt })
    }
    for (let i = 0; i < 2; i += 1) {
      await insertLog({ tenantId: tenantB, organizationId: orgB, message: `b-${i}`, createdAt: oldAt })
    }
    const youngId = await insertLog({ tenantId: tenantA, organizationId: orgA, message: 'keep', createdAt: youngAt })

    const enqueued: Array<{ payload: IntegrationLogPrunerPayload; options?: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: IntegrationLogPrunerPayload, options?: unknown) => {
        enqueued.push({ payload, options })
      },
    }

    const first = await handleIntegrationLogPrunerJob(makeJob({}), makeContext(), {
      batchSize: 2,
      maxBatches: 1,
      continuationQueue,
      logReport: false,
    })
    expect(first).toMatchObject({
      affected: 2,
      batches: 1,
      maxBatchesReached: true,
      hasMore: true,
      continuationQueued: true,
    })
    expect(enqueued).toEqual([
      { payload: {}, options: { coalesce: { key: INTEGRATION_LOG_PRUNER_QUEUE } } },
    ])

    while (enqueued.length > 0) {
      const next = enqueued.shift()!
      await handleIntegrationLogPrunerJob(makeJob(next.payload), makeContext(), {
        batchSize: 2,
        maxBatches: 1,
        continuationQueue,
        logReport: false,
      })
    }

    expect(await readLogIds([tenantA, tenantB])).toEqual([youngId])
  })

  it('applies and rolls back the non-transactional concurrent created_at index migration cleanly', async () => {
    for (const sql of collectMigrationSql('down')) {
      await fork().execute(sql)
    }
    for (const sql of collectMigrationSql('up')) {
      await fork().execute(sql)
    }

    const indexes = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
       where tablename = 'integration_logs'
         and indexname = 'integration_logs_created_at_idx'`,
    )
    expect(indexes).toEqual([{ indexname: 'integration_logs_created_at_idx' }])
  })
})
