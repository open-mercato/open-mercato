import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test as base } from '@playwright/test'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import type { IntegrationLogPrunerPayload } from '../workers/log-pruner'

export const integrationMeta = {
  dependsOnModules: ['integrations'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

if (!process.env.OM_TEST_APP_ROOT?.trim()) {
  loadEnv({ path: path.resolve(appDir, '.env') })
}

const ENV_VAR = 'OM_INTEGRATIONS_INTEGRATION_LOGS_RETENTION_DAYS'
const SCHEDULE_KEY = 'integrations:log-pruner'
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRequestContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

type PgClient = InstanceType<typeof Client>

async function withDatabase<T>(run: (client: PgClient) => Promise<T>): Promise<T> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new Error('[internal] DATABASE_URL is required for TC-INTEGRATIONS-RET-001')
  }
  const client = new Client({ connectionString })
  await client.connect()
  try {
    return await run(client)
  } finally {
    await client.end()
  }
}

async function withEnvVar<T>(
  name: string,
  value: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

type LogFixture = {
  tenantId: string
  organizationId: string
  integrationId?: string
  level?: 'info' | 'warn' | 'error'
  message: string
  createdAt: Date
}

type StoredLogRow = {
  id: string
  tenant_id: string
  organization_id: string
  integration_id: string
  level: string
  message: string
  created_at: Date
}

async function insertLogRow(client: PgClient, fixture: LogFixture): Promise<string> {
  const id = randomUUID()
  await client.query(
    `insert into integration_logs
      (id, integration_id, level, message, organization_id, tenant_id, created_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      fixture.integrationId ?? 'test_integration',
      fixture.level ?? 'info',
      fixture.message,
      fixture.organizationId,
      fixture.tenantId,
      fixture.createdAt,
    ],
  )
  return id
}

async function insertOldStateRow(
  client: PgClient,
  input: { tenantId: string; organizationId: string; integrationId: string; createdAt: Date },
): Promise<string> {
  const id = randomUUID()
  await client.query(
    `insert into integration_states
      (id, integration_id, is_enabled, reauth_required, organization_id, tenant_id, created_at, updated_at)
     values ($1, $2, true, false, $3, $4, $5, $5)`,
    [id, input.integrationId, input.organizationId, input.tenantId, input.createdAt],
  )
  return id
}

async function readLogsForTenants(tenantIds: string[]): Promise<StoredLogRow[]> {
  return withDatabase(async (client) => {
    const result = await client.query<StoredLogRow>(
      `select id, tenant_id, organization_id, integration_id, level, message, created_at
         from integration_logs
        where tenant_id = any($1::uuid[])
        order by created_at asc, id asc`,
      [tenantIds],
    )
    return result.rows
  })
}

async function readStateIdsForTenants(tenantIds: string[]): Promise<string[]> {
  return withDatabase(async (client) => {
    const result = await client.query<{ id: string }>(
      `select id from integration_states where tenant_id = any($1::uuid[]) order by id asc`,
      [tenantIds],
    )
    return result.rows.map((row) => row.id)
  })
}

async function cleanupTenants(tenantIds: string[]): Promise<void> {
  if (tenantIds.length === 0) return
  await withDatabase(async (client) => {
    await client.query('delete from integration_logs where tenant_id = any($1::uuid[])', [tenantIds])
    await client.query('delete from integration_states where tenant_id = any($1::uuid[])', [tenantIds])
  })
}

function makeWorkerJob(payload: unknown): QueuedJob<IntegrationLogPrunerPayload> {
  return {
    id: `tc-integrations-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<IntegrationLogPrunerPayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-integrations-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: 'integration-log-pruner',
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-INTEGRATIONS-RET-001: operational integration_logs retention pruner', () => {
  test('system tick prunes old rows in both tenants, preserves young and ineligible rows, and is idempotent', async ({ appRuntime }) => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const tenantIds = [tenantA, tenantB]

    const now = Date.now()
    const justPastWindow = new Date(now - 30 * DAY_MS - HOUR_MS)
    const olderStill = new Date(now - 45 * DAY_MS)
    const justInsideWindow = new Date(now - 30 * DAY_MS + HOUR_MS)
    const fresh = new Date(now - 10 * 60_000)
    const oldStateAt = new Date(now - 90 * DAY_MS)

    try {
      const ids = await withDatabase(async (client) => {
        const oldAInfo = await insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA,
          level: 'info',
          message: 'old-a-info',
          createdAt: justPastWindow,
        })
        const oldAError = await insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA,
          level: 'error',
          message: 'old-a-error',
          createdAt: olderStill,
        })
        const youngA = await insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA,
          level: 'warn',
          message: 'young-a-warn',
          createdAt: justInsideWindow,
        })
        const oldB = await insertLogRow(client, {
          tenantId: tenantB,
          organizationId: orgB,
          level: 'warn',
          message: 'old-b-warn',
          createdAt: justPastWindow,
        })
        const youngB = await insertLogRow(client, {
          tenantId: tenantB,
          organizationId: orgB,
          level: 'info',
          message: 'young-b-info',
          createdAt: fresh,
        })
        const stateA = await insertOldStateRow(client, {
          tenantId: tenantA,
          organizationId: orgA,
          integrationId: 'test_integration',
          createdAt: oldStateAt,
        })
        const stateB = await insertOldStateRow(client, {
          tenantId: tenantB,
          organizationId: orgB,
          integrationId: 'test_integration',
          createdAt: oldStateAt,
        })
        return { oldAInfo, oldAError, youngA, oldB, youngB, stateA, stateB }
      })

      const workerModule = await importFromAppRuntime<typeof import('../workers/log-pruner')>(
        '@open-mercato/core/modules/integrations/workers/log-pruner',
      )

      await withEnvVar(ENV_VAR, undefined, async () => {
        const container = await appRuntime()
        await workerModule.default(makeWorkerJob({}), makeWorkerContext(container))

        const afterFirstRun = await readLogsForTenants(tenantIds)
        expect(afterFirstRun.map((row) => row.id).sort()).toEqual([ids.youngA, ids.youngB].sort())
        expect(await readStateIdsForTenants(tenantIds)).toEqual([ids.stateA, ids.stateB].sort())

        // Second run (including scheduler envelope fields) must be a no-op.
        await workerModule.default(
          makeWorkerJob({
            tenantId: null,
            organizationId: null,
            _idempotencyKey: `scheduler-${randomUUID()}`,
          }),
          makeWorkerContext(container),
        )

        const afterSecondRun = await readLogsForTenants(tenantIds)
        expect(afterSecondRun.map((row) => row.id).sort()).toEqual([ids.youngA, ids.youngB].sort())
        expect(await readStateIdsForTenants(tenantIds)).toEqual([ids.stateA, ids.stateB].sort())
      })
    } finally {
      await cleanupTenants(tenantIds)
    }
  })

  test('OM_INTEGRATIONS_INTEGRATION_LOGS_RETENTION_DAYS=0 disables system pruning across both tenants', async ({ appRuntime }) => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const tenantIds = [tenantA, tenantB]
    const veryOld = new Date(Date.now() - 60 * DAY_MS)

    try {
      const [idA, idB] = await withDatabase(async (client) => [
        await insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA,
          message: 'old-a-disabled',
          createdAt: veryOld,
        }),
        await insertLogRow(client, {
          tenantId: tenantB,
          organizationId: orgB,
          message: 'old-b-disabled',
          createdAt: veryOld,
        }),
      ])

      const workerModule = await importFromAppRuntime<typeof import('../workers/log-pruner')>(
        '@open-mercato/core/modules/integrations/workers/log-pruner',
      )

      await withEnvVar(ENV_VAR, '0', async () => {
        const container = await appRuntime()
        await workerModule.default(makeWorkerJob({}), makeWorkerContext(container))

        const remaining = await readLogsForTenants(tenantIds)
        expect(remaining.map((row) => row.id).sort()).toEqual([idA, idB].sort())
      })
    } finally {
      await cleanupTenants(tenantIds)
    }
  })

  test('legacy scoped payload prunes only its scope, preserves other orgs/tenants, stays idempotent, and rejects partial scopes', async ({ appRuntime }) => {
    const tenantA = randomUUID()
    const orgA1 = randomUUID()
    const orgA2 = randomUUID()
    const tenantB = randomUUID()
    const orgB1 = randomUUID()
    const tenantIds = [tenantA, tenantB]

    const now = Date.now()
    const oldWithinScopedWindow = new Date(now - 10 * DAY_MS)
    const youngWithinScopedWindow = new Date(now - 5 * DAY_MS)

    try {
      const ids = await withDatabase(async (client) => ({
        oldTarget1: await insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA1,
          message: 'old-target-1',
          createdAt: oldWithinScopedWindow,
        }),
        oldTarget2: await insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA1,
          message: 'old-target-2',
          createdAt: new Date(now - 12 * DAY_MS),
        }),
        youngTarget: await insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA1,
          message: 'young-target',
          createdAt: youngWithinScopedWindow,
        }),
        oldOtherOrgSameTenant: await insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA2,
          message: 'old-other-org',
          createdAt: oldWithinScopedWindow,
        }),
        oldOtherTenant: await insertLogRow(client, {
          tenantId: tenantB,
          organizationId: orgB1,
          message: 'old-other-tenant',
          createdAt: oldWithinScopedWindow,
        }),
      }))

      const workerModule = await importFromAppRuntime<typeof import('../workers/log-pruner')>(
        '@open-mercato/core/modules/integrations/workers/log-pruner',
      )

      // Legacy scoped payload honors its explicit retentionDays even when system env is 0.
      await withEnvVar(ENV_VAR, '0', async () => {
        const container = await appRuntime()
        const ctx = makeWorkerContext(container)

        await expect(
          workerModule.default(
            makeWorkerJob({ retentionDays: 7, scope: { organizationId: orgA1 } }),
            ctx,
          ),
        ).rejects.toThrow()
        await expect(
          workerModule.default(
            makeWorkerJob({ retentionDays: 7, scope: { tenantId: tenantA } }),
            ctx,
          ),
        ).rejects.toThrow()

        await workerModule.default(
          makeWorkerJob({
            retentionDays: 7,
            scope: { organizationId: orgA1, tenantId: tenantA },
          }),
          ctx,
        )

        const afterFirstRun = await readLogsForTenants(tenantIds)
        const remainingIds = afterFirstRun.map((row) => row.id)
        expect(remainingIds).not.toContain(ids.oldTarget1)
        expect(remainingIds).not.toContain(ids.oldTarget2)
        expect(remainingIds).toContain(ids.youngTarget)
        expect(remainingIds).toContain(ids.oldOtherOrgSameTenant)
        expect(remainingIds).toContain(ids.oldOtherTenant)

        const encryptionService = container.hasRegistration?.('tenantEncryptionService')
          ? (container.resolve('tenantEncryptionService') as {
              decryptEntityPayload?: (
                entityId: string,
                payload: Record<string, unknown>,
                tenantId: string | null,
                organizationId: string | null,
              ) => Promise<Record<string, unknown>>
            })
          : null
        const decryptedSummaryRows = await Promise.all(
          afterFirstRun
            .filter(
              (row) =>
                row.tenant_id === tenantA
                && row.organization_id === orgA1
                && row.integration_id === 'integrations',
            )
            .map(async (row) => {
              if (!encryptionService?.decryptEntityPayload) return row.message
              const decrypted = await encryptionService.decryptEntityPayload(
                'integrations:integration_log',
                { message: row.message },
                row.tenant_id,
                row.organization_id,
              )
              return String(decrypted.message ?? row.message)
            }),
        )
        const summaryRows = decryptedSummaryRows.filter(
          (message) => message === 'Pruned 2 log entries older than 7 days',
        )
        expect(summaryRows).toHaveLength(1)

        // Second run with the same legacy payload changes nothing and writes no extra summary row.
        await workerModule.default(
          makeWorkerJob({
            retentionDays: 7,
            scope: { organizationId: orgA1, tenantId: tenantA },
          }),
          ctx,
        )

        const afterSecondRun = await readLogsForTenants(tenantIds)
        expect(afterSecondRun.map((row) => row.id)).toEqual(afterFirstRun.map((row) => row.id))
      })
    } finally {
      await cleanupTenants(tenantIds)
    }
  })

  test('bounded owner batching drains across coalesced continuation payloads', async ({ appRuntime }) => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const tenantIds = [tenantA, tenantB]

    const now = Date.now()
    const oldAt = new Date(now - 40 * DAY_MS)
    const youngAt = new Date(now - 2 * DAY_MS)

    try {
      const youngId = await withDatabase(async (client) => {
        for (let i = 0; i < 3; i += 1) {
          await insertLogRow(client, {
            tenantId: tenantA,
            organizationId: orgA,
            message: `batch-old-a-${i}`,
            createdAt: oldAt,
          })
        }
        for (let i = 0; i < 2; i += 1) {
          await insertLogRow(client, {
            tenantId: tenantB,
            organizationId: orgB,
            message: `batch-old-b-${i}`,
            createdAt: oldAt,
          })
        }
        return insertLogRow(client, {
          tenantId: tenantA,
          organizationId: orgA,
          message: 'batch-young-a',
          createdAt: youngAt,
        })
      })

      const workerModule = await importFromAppRuntime<typeof import('../workers/log-pruner')>(
        '@open-mercato/core/modules/integrations/workers/log-pruner',
      )

      await withEnvVar(ENV_VAR, '30', async () => {
        const container = await appRuntime()
        const ctx = makeWorkerContext(container)
        const enqueued: Array<{ payload: IntegrationLogPrunerPayload; options?: unknown }> = []
        const continuationQueue = {
          enqueue: async (payload: IntegrationLogPrunerPayload, options?: unknown) => {
            enqueued.push({ payload, options })
          },
        }

        const first = await workerModule.handleIntegrationLogPrunerJob(makeWorkerJob({}), ctx, {
          batchSize: 2,
          maxBatches: 1,
          continuationQueue,
          logReport: false,
        })
        expect(first.affected).toBe(2)
        expect(first.hasMore).toBe(true)
        expect(first.continuationQueued).toBe(true)
        expect(enqueued).toHaveLength(1)
        expect(enqueued[0]).toEqual({
          payload: {},
          options: { coalesce: { key: 'integration-log-pruner' } },
        })

        // Drain continuations until no more eligible rows remain.
        let rounds = 1
        while (enqueued.length > 0 && rounds < 10) {
          const next = enqueued.shift()!
          rounds += 1
          await workerModule.handleIntegrationLogPrunerJob(makeWorkerJob(next.payload), ctx, {
            batchSize: 2,
            maxBatches: 1,
            continuationQueue,
            logReport: false,
          })
        }

        expect(enqueued).toHaveLength(0)
        const remaining = await readLogsForTenants(tenantIds)
        expect(remaining.map((row) => row.id)).toEqual([youngId])
      })
    } finally {
      await cleanupTenants(tenantIds)
    }
  })

  test('setup.seedDefaults registers the system retention schedule and keeps an admin-disabled schedule disabled', async ({ appRuntime }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const scheduleId = stableScheduleUuid(SCHEDULE_KEY)
    const tenant1 = randomUUID()
    const org1 = randomUUID()
    const tenant2 = randomUUID()
    const org2 = randomUUID()

    type ScheduleSnapshot = {
      is_enabled: boolean
      schedule_type: string
      schedule_value: string
      timezone: string
      target_queue: string | null
      target_payload: Record<string, unknown> | null
    }

    const before = await withDatabase(async (client) => {
      const result = await client.query<ScheduleSnapshot>(
        `select is_enabled, schedule_type, schedule_value, timezone, target_queue, target_payload
           from scheduled_jobs where id = $1`,
        [scheduleId],
      )
      return result.rows[0] ?? null
    })

    const createdHealthScheduleIds: string[] = []
    try {
      const setupModule = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/integrations/setup',
      )
      const schedulesModule = await importFromAppRuntime<typeof import('../lib/crud-form-outbox-schedules')>(
        '@open-mercato/core/modules/integrations/lib/crud-form-outbox-schedules',
      )
      createdHealthScheduleIds.push(
        schedulesModule.stableIntegrationScheduleId(`integrations:health-probe:${tenant1}:${org1}`),
        schedulesModule.stableIntegrationScheduleId(`integrations:health-probe:${tenant2}:${org2}`),
      )

      await setupModule.setup.seedDefaults?.({
        container,
        em: container.resolve('em'),
        tenantId: tenant1,
        organizationId: org1,
      })

      const registered = await withDatabase(async (client) => {
        const result = await client.query<ScheduleSnapshot & { scope_type: string; source_module: string | null }>(
          `select scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
             from scheduled_jobs where id = $1`,
          [scheduleId],
        )
        return result.rows[0] ?? null
      })

      expect(registered).toMatchObject({
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: 'integration-log-pruner',
        target_payload: {},
        source_module: 'integrations',
      })

      // Simulate administrator disabling the retention schedule.
      await withDatabase(async (client) => {
        await client.query('update scheduled_jobs set is_enabled = false where id = $1', [scheduleId])
      })

      // Re-running seedDefaults for another tenant must preserve is_enabled = false.
      await setupModule.setup.seedDefaults?.({
        container,
        em: container.resolve('em'),
        tenantId: tenant2,
        organizationId: org2,
      })

      const afterRerun = await withDatabase(async (client) => {
        const result = await client.query<{ is_enabled: boolean }>(
          'select is_enabled from scheduled_jobs where id = $1',
          [scheduleId],
        )
        return result.rows[0] ?? null
      })
      expect(afterRerun?.is_enabled).toBe(false)
    } finally {
      await withDatabase(async (client) => {
        if (createdHealthScheduleIds.length > 0) {
          await client.query('delete from scheduled_jobs where id = any($1::uuid[])', [createdHealthScheduleIds])
        }
        if (before) {
          await client.query(
            'update scheduled_jobs set is_enabled = $2 where id = $1',
            [scheduleId, before.is_enabled],
          )
        } else {
          await client.query('delete from scheduled_jobs where id = $1', [scheduleId])
        }
      })
    }
  })
})
