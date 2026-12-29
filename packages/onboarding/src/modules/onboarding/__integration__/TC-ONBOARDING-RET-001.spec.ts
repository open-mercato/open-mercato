import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadEnv } from 'dotenv'
import { Client } from 'pg'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import type { RetentionPrunePayload } from '@open-mercato/shared/lib/retention/prune'

export const integrationMeta = {
  dependsOnModules: ['onboarding'],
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

const ENV_VAR = 'OM_ONBOARDING_ONBOARDING_REQUESTS_RETENTION_DAYS'
const NOTICES_ENV_VAR = 'OM_ONBOARDING_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS'
const SCHEDULE_KEY = 'onboarding:retention-prune'
const PARTIAL_INDEX_NAME = 'onboarding_requests_retention_expires_at_idx'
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
    throw new Error('[internal] DATABASE_URL is required for TC-ONBOARDING-RET-001')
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

type RequestFixture = {
  status: 'pending' | 'processing' | 'completed' | 'expired'
  expiresAt: Date
  tenantId?: string | null
  organizationId?: string | null
  userId?: string | null
  completedAt?: Date | null
  processingStartedAt?: Date | null
  passwordHash?: string | null
  rawToken?: string
  email?: string
}

type StoredRequestRow = {
  id: string
  status: string
  tenant_id: string | null
  expires_at: Date
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

async function insertRequestRow(
  client: PgClient,
  fixture: RequestFixture,
  createdIds: string[],
): Promise<{ id: string; rawToken: string; email: string }> {
  const id = randomUUID()
  const unique = randomUUID().replace(/-/g, '')
  const email = fixture.email ?? `tc-onboarding-ret-${unique}@example.test`
  const rawToken = fixture.rawToken ?? `tok-${unique}`
  const tokenHash = hashToken(rawToken)
  const emailHash = hashForLookup(email)
  const createdAt = new Date(Math.min(Date.now(), fixture.expiresAt.getTime() - HOUR_MS))
  await client.query(
    `insert into onboarding_requests
      (id, email, email_hash, token_hash, status, first_name, last_name, organization_name,
       locale, terms_accepted, marketing_consent, password_hash, processing_started_at,
       expires_at, completed_at, tenant_id, organization_id, user_id, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8,
       'en', true, false, $9, $10,
       $11, $12, $13, $14, $15, $16, $16)`,
    [
      id,
      email,
      emailHash,
      tokenHash,
      fixture.status,
      'Retention',
      'Fixture',
      `Org ${unique.slice(0, 8)}`,
      fixture.passwordHash !== undefined ? fixture.passwordHash : (fixture.status === 'completed' ? null : 'enc-fixture-hash'),
      fixture.processingStartedAt ?? null,
      fixture.expiresAt,
      fixture.completedAt ?? null,
      fixture.tenantId ?? null,
      fixture.organizationId ?? null,
      fixture.userId ?? null,
      createdAt,
    ],
  )
  createdIds.push(id)
  return { id, rawToken, email }
}

async function readRemainingFixtureRows(fixtureIds: string[]): Promise<StoredRequestRow[]> {
  if (fixtureIds.length === 0) return []
  return withDatabase(async (client) => {
    const result = await client.query<StoredRequestRow>(
      `select id, status, tenant_id, expires_at
         from onboarding_requests
        where id = any($1::uuid[])
        order by id asc`,
      [fixtureIds],
    )
    return result.rows
  })
}

async function cleanupFixtureRows(fixtureIds: string[]): Promise<void> {
  if (fixtureIds.length === 0) return
  await withDatabase(async (client) => {
    await client.query('delete from onboarding_requests where id = any($1::uuid[])', [fixtureIds])
  })
}

function makeWorkerJob(payload: unknown): QueuedJob<unknown> {
  return {
    id: `tc-onboarding-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<unknown>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-onboarding-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: 'retention-prune',
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-ONBOARDING-RET-001: operational onboarding_requests retention pruner', () => {
  test('prunes old pending/expired rows across two tenants and null tenant, preserves non-expired/young/completed/processing rows, and stays idempotent', async ({ appRuntime }) => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const createdIds: string[] = []

    const now = Date.now()
    const justPastWindow = new Date(now - 7 * DAY_MS - HOUR_MS)
    const olderStill = new Date(now - 14 * DAY_MS)
    const justInsideWindow = new Date(now - 7 * DAY_MS + HOUR_MS)
    const futureExpiry = new Date(now + 24 * HOUR_MS)
    const veryOldCompleted = new Date(now - 30 * DAY_MS)

    try {
      const fixtures = await withDatabase(async (client) => ({
        oldPendingA: await insertRequestRow(client, {
          status: 'pending',
          expiresAt: justPastWindow,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds),
        oldExpiredA: await insertRequestRow(client, {
          status: 'expired',
          expiresAt: olderStill,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds),
        youngExpiredPendingA: await insertRequestRow(client, {
          status: 'pending',
          expiresAt: justInsideWindow,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds),
        nonExpiredPendingA: await insertRequestRow(client, {
          status: 'pending',
          expiresAt: futureExpiry,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds),
        youngExpiredA: await insertRequestRow(client, {
          status: 'expired',
          expiresAt: justInsideWindow,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds),
        oldCompletedA: await insertRequestRow(client, {
          status: 'completed',
          expiresAt: veryOldCompleted,
          completedAt: veryOldCompleted,
          tenantId: tenantA,
          organizationId: orgA,
          userId: randomUUID(),
        }, createdIds),
        oldProcessingA: await insertRequestRow(client, {
          status: 'processing',
          expiresAt: veryOldCompleted,
          processingStartedAt: veryOldCompleted,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds),
        oldPendingB: await insertRequestRow(client, {
          status: 'pending',
          expiresAt: justPastWindow,
          tenantId: tenantB,
          organizationId: orgB,
        }, createdIds),
        oldExpiredB: await insertRequestRow(client, {
          status: 'expired',
          expiresAt: olderStill,
          tenantId: tenantB,
          organizationId: orgB,
        }, createdIds),
        nonExpiredPendingB: await insertRequestRow(client, {
          status: 'pending',
          expiresAt: futureExpiry,
          tenantId: tenantB,
          organizationId: orgB,
        }, createdIds),
        youngExpiredB: await insertRequestRow(client, {
          status: 'expired',
          expiresAt: justInsideWindow,
          tenantId: tenantB,
          organizationId: orgB,
        }, createdIds),
        oldCompletedB: await insertRequestRow(client, {
          status: 'completed',
          expiresAt: veryOldCompleted,
          completedAt: veryOldCompleted,
          tenantId: tenantB,
          organizationId: orgB,
          userId: randomUUID(),
        }, createdIds),
        oldPendingNullTenant: await insertRequestRow(client, {
          status: 'pending',
          expiresAt: justPastWindow,
        }, createdIds),
        nonExpiredPendingNullTenant: await insertRequestRow(client, {
          status: 'pending',
          expiresAt: futureExpiry,
        }, createdIds),
      }))

      const workerModule = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/onboarding/modules/onboarding/workers/retention-prune',
      )

      const expectedPreservedIds = [
        fixtures.youngExpiredPendingA.id,
        fixtures.nonExpiredPendingA.id,
        fixtures.youngExpiredA.id,
        fixtures.oldCompletedA.id,
        fixtures.oldProcessingA.id,
        fixtures.nonExpiredPendingB.id,
        fixtures.youngExpiredB.id,
        fixtures.oldCompletedB.id,
        fixtures.nonExpiredPendingNullTenant.id,
      ].sort()

      await withEnvVar(ENV_VAR, undefined, async () => {
        const container = await appRuntime()

        // Unrelated module payload on the shared retention-prune queue must touch nothing.
        await workerModule.default(makeWorkerJob({ module: 'auth' }), makeWorkerContext(container))
        const afterUnrelated = await readRemainingFixtureRows(createdIds)
        expect(afterUnrelated.map((row) => row.id).sort()).toEqual([...createdIds].sort())

        // First onboarding run deletes all old pending/expired rows across both tenants + null tenant.
        await workerModule.default(makeWorkerJob({ module: 'onboarding' }), makeWorkerContext(container))
        const afterFirstRun = await readRemainingFixtureRows(createdIds)
        expect(afterFirstRun.map((row) => row.id).sort()).toEqual(expectedPreservedIds)

        // Second run (with scheduler envelope fields) must be an idempotent no-op.
        await workerModule.default(
          makeWorkerJob({
            module: 'onboarding',
            tenantId: null,
            organizationId: null,
            _idempotencyKey: `scheduler-${randomUUID()}`,
          }),
          makeWorkerContext(container),
        )
        const afterSecondRun = await readRemainingFixtureRows(createdIds)
        expect(afterSecondRun.map((row) => row.id).sort()).toEqual(expectedPreservedIds)

        // Scoped onboarding regression: surviving non-expired pending and completed rows stay usable via OnboardingService.
        const serviceModule = await importFromAppRuntime<typeof import('../lib/service')>(
          '@open-mercato/onboarding/modules/onboarding/lib/service',
        )
        const service = new serviceModule.OnboardingService(container.resolve<EntityManager>('em').fork())
        const livePending = await service.findPendingByToken(fixtures.nonExpiredPendingNullTenant.rawToken)
        expect(livePending?.id).toBe(fixtures.nonExpiredPendingNullTenant.id)
        const liveCompletedA = await service.findById(fixtures.oldCompletedA.id)
        expect(liveCompletedA?.status).toBe('completed')
        expect(liveCompletedA?.tenantId).toBe(tenantA)
        const liveCompletedB = await service.findByToken(fixtures.oldCompletedB.rawToken)
        expect(liveCompletedB?.id).toBe(fixtures.oldCompletedB.id)
        expect(liveCompletedB?.status).toBe('completed')
      })
    } finally {
      await cleanupFixtureRows(createdIds)
    }
  })

  test('OM_ONBOARDING_ONBOARDING_REQUESTS_RETENTION_DAYS=0 disables pruning across both tenants', async ({ appRuntime }) => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const createdIds: string[] = []
    const veryOld = new Date(Date.now() - 60 * DAY_MS)

    try {
      const [pendingA, expiredA, pendingB, expiredB] = await withDatabase(async (client) => [
        await insertRequestRow(client, {
          status: 'pending',
          expiresAt: veryOld,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds),
        await insertRequestRow(client, {
          status: 'expired',
          expiresAt: veryOld,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds),
        await insertRequestRow(client, {
          status: 'pending',
          expiresAt: veryOld,
          tenantId: tenantB,
          organizationId: orgB,
        }, createdIds),
        await insertRequestRow(client, {
          status: 'expired',
          expiresAt: veryOld,
          tenantId: tenantB,
          organizationId: orgB,
        }, createdIds),
      ])

      const workerModule = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/onboarding/modules/onboarding/workers/retention-prune',
      )

      await withEnvVar(ENV_VAR, '0', async () => {
        const container = await appRuntime()
        await workerModule.default(makeWorkerJob({ module: 'onboarding' }), makeWorkerContext(container))

        const remaining = await readRemainingFixtureRows(createdIds)
        expect(remaining.map((row) => row.id).sort()).toEqual(
          [pendingA.id, expiredA.id, pendingB.id, expiredB.id].sort(),
        )
      })
    } finally {
      await cleanupFixtureRows(createdIds)
    }
  })

  test('bounded owner batching drains across coalesced continuation payloads', async ({ appRuntime }) => {
    const tenantA = randomUUID()
    const orgA = randomUUID()
    const tenantB = randomUUID()
    const orgB = randomUUID()
    const createdIds: string[] = []

    const now = Date.now()
    const oldAt = new Date(now - 20 * DAY_MS)
    const futureAt = new Date(now + 24 * HOUR_MS)

    try {
      const preserved = await withDatabase(async (client) => {
        for (let i = 0; i < 3; i += 1) {
          await insertRequestRow(client, {
            status: i % 2 === 0 ? 'pending' : 'expired',
            expiresAt: oldAt,
            tenantId: tenantA,
            organizationId: orgA,
          }, createdIds)
        }
        for (let i = 0; i < 2; i += 1) {
          await insertRequestRow(client, {
            status: 'pending',
            expiresAt: oldAt,
            tenantId: tenantB,
            organizationId: orgB,
          }, createdIds)
        }
        const livePending = await insertRequestRow(client, {
          status: 'pending',
          expiresAt: futureAt,
          tenantId: tenantA,
          organizationId: orgA,
        }, createdIds)
        const completed = await insertRequestRow(client, {
          status: 'completed',
          expiresAt: oldAt,
          completedAt: oldAt,
          tenantId: tenantB,
          organizationId: orgB,
          userId: randomUUID(),
        }, createdIds)
        return [livePending.id, completed.id].sort()
      })

      const workerModule = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/onboarding/modules/onboarding/workers/retention-prune',
      )

      await withEnvVar(ENV_VAR, '7', async () => {
        await withEnvVar(NOTICES_ENV_VAR, '0', async () => {
          const container = await appRuntime()
          const ctx = makeWorkerContext(container)
          const enqueued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
          const continuationQueue = {
            enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
              enqueued.push({ payload, options })
            },
          }

          const first = await workerModule.handleOnboardingRetentionPruneJob(
            makeWorkerJob({ module: 'onboarding' }),
            ctx,
            {
              batchSize: 2,
              maxBatches: 1,
              continuationQueue,
              logReport: false,
            },
          )
          expect(first).not.toBeNull()
          expect(first?.affected).toBe(2)
          expect(first?.hasMore).toBe(true)
          expect(first?.continuationQueued).toBe(true)
          expect(enqueued).toHaveLength(1)
          expect(enqueued[0]).toEqual({
            payload: { module: 'onboarding' },
            options: { coalesce: { key: 'retention-prune:onboarding' } },
          })

          let rounds = 1
          while (enqueued.length > 0 && rounds < 10) {
            const next = enqueued.shift()!
            rounds += 1
            await workerModule.handleOnboardingRetentionPruneJob(makeWorkerJob(next.payload), ctx, {
              batchSize: 2,
              maxBatches: 1,
              continuationQueue,
              logReport: false,
            })
          }

          expect(enqueued).toHaveLength(0)
          const remaining = await readRemainingFixtureRows(createdIds)
          expect(remaining.map((row) => row.id).sort()).toEqual(preserved)
        })
      })
    } finally {
      await cleanupFixtureRows(createdIds)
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

    try {
      const setupModule = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/onboarding/modules/onboarding/setup',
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
        target_queue: 'retention-prune',
        target_payload: { module: 'onboarding' },
        source_module: 'onboarding',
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

  test('prunes stale onboarding_existing_account_notices rows past retention window, preserves recent/active rows, stays idempotent, and respects env=0', async ({ appRuntime }) => {
    const createdNoticeIds: string[] = []
    const now = Date.now()
    const twoDaysAgo = new Date(now - 2 * DAY_MS)
    const fiveDaysAgo = new Date(now - 5 * DAY_MS)
    const oneHourAgo = new Date(now - HOUR_MS)
    const fiveMinutesAgo = new Date(now - 5 * 60_000)

    const insertNotice = async (
      client: PgClient,
      row: { createdAt: Date; updatedAt: Date | null; lastNoticeSentAt: Date | null },
    ): Promise<string> => {
      const id = randomUUID()
      const emailHash = hashForLookup(`tc-onboarding-ret-notice-${id}@example.test`)
      await client.query(
        `insert into onboarding_existing_account_notices
          (id, email_hash, last_notice_sent_at, created_at, updated_at)
         values ($1, $2, $3, $4, $5)`,
        [id, emailHash, row.lastNoticeSentAt, row.createdAt, row.updatedAt],
      )
      createdNoticeIds.push(id)
      return id
    }

    const readRemainingNoticeIds = async (): Promise<string[]> =>
      withDatabase(async (client) => {
        const result = await client.query<{ id: string }>(
          'select id from onboarding_existing_account_notices where id = any($1::uuid[]) order by id asc',
          [createdNoticeIds],
        )
        return result.rows.map((row) => row.id)
      })

    try {
      const fixtures = await withDatabase(async (client) => ({
        oldSent: await insertNotice(client, {
          createdAt: twoDaysAgo,
          updatedAt: twoDaysAgo,
          lastNoticeSentAt: twoDaysAgo,
        }),
        oldReleased: await insertNotice(client, {
          createdAt: twoDaysAgo,
          updatedAt: twoDaysAgo,
          lastNoticeSentAt: null,
        }),
        oldNullUpdated: await insertNotice(client, {
          createdAt: twoDaysAgo,
          updatedAt: null,
          lastNoticeSentAt: null,
        }),
        reclaimedActive: await insertNotice(client, {
          createdAt: fiveDaysAgo,
          updatedAt: fiveMinutesAgo,
          lastNoticeSentAt: fiveMinutesAgo,
        }),
        reclaimedAndReleased: await insertNotice(client, {
          createdAt: fiveDaysAgo,
          updatedAt: fiveMinutesAgo,
          lastNoticeSentAt: null,
        }),
        freshSent: await insertNotice(client, {
          createdAt: oneHourAgo,
          updatedAt: oneHourAgo,
          lastNoticeSentAt: oneHourAgo,
        }),
      }))

      const workerModule = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/onboarding/modules/onboarding/workers/retention-prune',
      )
      const container = await appRuntime()

      await withEnvVar(NOTICES_ENV_VAR, '0', async () => {
        await workerModule.default(makeWorkerJob({ module: 'onboarding' }), makeWorkerContext(container))
        expect((await readRemainingNoticeIds()).sort()).toEqual([...createdNoticeIds].sort())
      })

      const expectedPreserved = [
        fixtures.reclaimedActive,
        fixtures.reclaimedAndReleased,
        fixtures.freshSent,
      ].sort()
      await withEnvVar(NOTICES_ENV_VAR, undefined, async () => {
        await workerModule.default(makeWorkerJob({ module: 'onboarding' }), makeWorkerContext(container))
        expect((await readRemainingNoticeIds()).sort()).toEqual(expectedPreserved)

        // Second run is an idempotent no-op.
        await workerModule.default(makeWorkerJob({ module: 'onboarding' }), makeWorkerContext(container))
        expect((await readRemainingNoticeIds()).sort()).toEqual(expectedPreserved)
      })
    } finally {
      if (createdNoticeIds.length > 0) {
        await withDatabase(async (client) => {
          await client.query(
            'delete from onboarding_existing_account_notices where id = any($1::uuid[])',
            [createdNoticeIds],
          )
        })
      }
    }
  })

  test('concurrent partial expires_at retention index is present and valid in PostgreSQL', async () => {
    const indexInfo = await withDatabase(async (client) => {
      const result = await client.query<{
        indexname: string
        indexdef: string
        indisvalid: boolean
      }>(
        `select i.indexname, i.indexdef, idx.indisvalid
           from pg_indexes i
           join pg_class c on c.relname = i.indexname
           join pg_index idx on idx.indexrelid = c.oid
          where i.tablename = 'onboarding_requests'
            and i.indexname = $1`,
        [PARTIAL_INDEX_NAME],
      )
      return result.rows[0] ?? null
    })

    expect(indexInfo).not.toBeNull()
    expect(indexInfo?.indisvalid).toBe(true)
    expect(indexInfo?.indexdef).toContain('expires_at')
    expect(indexInfo?.indexdef).toContain('WHERE')
    expect(indexInfo?.indexdef).toContain('pending')
    expect(indexInfo?.indexdef).toContain('expired')
  })
})
