import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { bootstrapFromAppRoot } from '@open-mercato/shared/lib/bootstrap/dynamicLoader'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import type { UnifiedPaymentStatus } from '@open-mercato/shared/modules/payment_gateways/types'
import {
  DEFAULT_GATEWAY_TRANSACTIONS_RETENTION_DAYS,
  GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR,
  PAYMENT_GATEWAYS_MODULE_ID,
  PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY,
} from '../lib/retention'

export const integrationMeta = {
  dependsOnModules: ['payment_gateways'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const HOUR_MS = 3_600_000
const TX_WINDOW_MS = DEFAULT_GATEWAY_TRANSACTIONS_RETENTION_DAYS * DAY_MS
const FIXTURE_REDIRECT_BASE = 'https://payment-gateways-ret-fixture.invalid/checkout'

const test = base.extend<object, { appRuntime: typeof createRequestContainer }>({
  appRuntime: [
    async ({}, use) => {
      await bootstrapFromAppRoot(runtimeAppRoot)
      await use(createRequestContainer)
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

async function withEnvVars<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await run()
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

type TenantFixture = {
  tenantId: string
  organizationId: string
}

type TransactionRowSnapshot = {
  id: string
  payment_id: string
  provider_key: string
  provider_session_id: string | null
  gateway_payment_id: string | null
  gateway_refund_id: string | null
  unified_status: string
  gateway_status: string | null
  redirect_url: string | null
  client_secret: string | null
  amount: string
  captured_amount: string
  currency_code: string
  gateway_metadata: Record<string, unknown> | null
  webhook_log: Array<Record<string, unknown>> | null
  last_webhook_at: Date | null
  last_polled_at: Date | null
  expires_at: Date | null
  organization_id: string
  tenant_id: string
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
}

function getEm(container: Awaited<ReturnType<typeof createRequestContainer>>): EntityManager {
  return container.resolve<EntityManager>('em').fork()
}

function createTenantFixture(): TenantFixture {
  return {
    tenantId: randomUUID(),
    organizationId: randomUUID(),
  }
}

async function cleanupFixtures(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  fixtures: TenantFixture[],
): Promise<void> {
  if (fixtures.length === 0) return
  const tenantIds = fixtures.map((f) => f.tenantId)
  const placeholders = tenantIds.map(() => '?').join(', ')
  const em = getEm(container)
  await em.execute(
    `delete from gateway_payment_operations where tenant_id in (${placeholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from gateway_session_initializations where tenant_id in (${placeholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from gateway_webhook_events where tenant_id in (${placeholders})`,
    tenantIds,
  )
  await em.execute(
    `delete from gateway_transactions where tenant_id in (${placeholders})`,
    tenantIds,
  )
}

async function insertTransaction(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    unifiedStatus: UnifiedPaymentStatus
    updatedAt: Date
    createdAt?: Date
    deletedAt?: Date | null
    amount?: string
    capturedAmount?: string
    currencyCode?: string
    gatewayMetadata?: Record<string, unknown> | null
    clientSecret?: string | null
    redirectUrl?: string | null
    gatewayRefundId?: string | null
  },
): Promise<string> {
  const id = randomUUID()
  const paymentId = randomUUID()
  const createdAt = input.createdAt ?? input.updatedAt
  const metadata =
    input.gatewayMetadata === undefined
      ? { fixture: true, payerHint: `fixture-payer-${id.slice(0, 8)}` }
      : input.gatewayMetadata
  const clientSecret =
    input.clientSecret === undefined
      ? `fixture-client-secret-${id.slice(0, 8)}`
      : input.clientSecret
  const redirectUrl =
    input.redirectUrl === undefined
      ? `${FIXTURE_REDIRECT_BASE}/${id}`
      : input.redirectUrl
  const webhookLog = [
    {
      eventType: `fixture.payment.${input.unifiedStatus}`,
      receivedAt: input.updatedAt.toISOString(),
      idempotencyKey: `whk_${id.slice(0, 8)}`,
      unifiedStatus: input.unifiedStatus,
      processed: true,
    },
  ]

  await em.execute(
    `insert into gateway_transactions
      (id, payment_id, provider_key, provider_session_id, gateway_payment_id, gateway_refund_id,
       unified_status, gateway_status, redirect_url, client_secret,
       amount, captured_amount, currency_code, gateway_metadata, webhook_log,
       last_webhook_at, last_polled_at, expires_at,
       organization_id, tenant_id, created_at, updated_at, deleted_at)
     values (?, ?, 'fixture_gateway', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      paymentId,
      `sess_${id.slice(0, 8)}`,
      `gpay_${id.slice(0, 8)}`,
      input.gatewayRefundId ?? null,
      input.unifiedStatus,
      `provider_${input.unifiedStatus}`,
      redirectUrl,
      clientSecret,
      input.amount ?? '125.50',
      input.capturedAmount ?? (input.unifiedStatus === 'captured' ? '125.50' : '0'),
      input.currencyCode ?? 'EUR',
      metadata === null ? null : JSON.stringify(metadata),
      JSON.stringify(webhookLog),
      input.updatedAt,
      input.updatedAt,
      new Date(createdAt.getTime() + HOUR_MS),
      input.organizationId,
      input.tenantId,
      createdAt,
      input.updatedAt,
      input.deletedAt ?? null,
    ],
  )
  return id
}

async function insertPaymentOperation(
  em: EntityManager,
  input: {
    transactionId: string
    tenantId: string
    organizationId: string
    operationType: 'capture' | 'refund' | 'cancel'
    status: 'in_progress' | 'succeeded' | 'failed'
    updatedAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into gateway_payment_operations
      (id, operation_id, transaction_id, operation_type, provider_key, request_hash,
       provider_idempotency_key, status, attempt_token, attempt_count, result, reserved_amount,
       lease_expires_at, organization_id, tenant_id, created_at, updated_at)
     values (?, ?, ?, ?, 'fixture_gateway', ?, ?, ?, ?, 2, ?::jsonb, '25.00', ?, ?, ?, ?, ?)`,
    [
      id,
      `op_${id.slice(0, 8)}`,
      input.transactionId,
      input.operationType,
      `hash_${id.slice(0, 8)}`,
      `idem_${id.slice(0, 8)}`,
      input.status,
      `tok_${id.slice(0, 8)}`,
      JSON.stringify({ fixtureOperation: input.operationType, status: input.status }),
      new Date(input.updatedAt.getTime() + HOUR_MS),
      input.organizationId,
      input.tenantId,
      input.updatedAt,
      input.updatedAt,
    ],
  )
  return id
}

async function insertWebhookProcessedEvent(
  em: EntityManager,
  input: {
    tenantId: string
    organizationId: string
    processedAt: Date
  },
): Promise<string> {
  const id = randomUUID()
  await em.execute(
    `insert into gateway_webhook_events
      (id, provider_key, idempotency_key, event_type, organization_id, tenant_id, processed_at)
     values (?, 'fixture_gateway', ?, 'fixture.payment.failed', ?, ?, ?)`,
    [
      id,
      `evt_${id.slice(0, 8)}`,
      input.organizationId,
      input.tenantId,
      input.processedAt,
    ],
  )
  return id
}

async function loadTransaction(
  em: EntityManager,
  id: string,
): Promise<TransactionRowSnapshot> {
  const rows = await em.execute<TransactionRowSnapshot[]>(
    `select id, payment_id, provider_key, provider_session_id, gateway_payment_id, gateway_refund_id,
            unified_status, gateway_status, redirect_url, client_secret,
            amount::text as amount, captured_amount::text as captured_amount, currency_code,
            gateway_metadata, webhook_log, last_webhook_at, last_polled_at, expires_at,
            organization_id, tenant_id, created_at, updated_at, deleted_at
       from gateway_transactions
      where id = ?`,
    [id],
  )
  if (!rows[0]) {
    throw new Error(`Expected gateway_transactions row ${id} to exist`)
  }
  return rows[0]
}

async function readScopedIds(
  em: EntityManager,
  table:
    | 'gateway_transactions'
    | 'gateway_payment_operations'
    | 'gateway_webhook_events',
  tenantIds: string[],
): Promise<string[]> {
  const placeholders = tenantIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ id: string }>>(
    `select id from ${table} where tenant_id in (${placeholders}) order by id asc`,
    tenantIds,
  )
  return rows.map((row) => row.id)
}

function makeWorkerJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `tc-payment-gateways-ret-001-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

function makeWorkerContext(container: Awaited<ReturnType<typeof createRequestContainer>>) {
  return {
    jobId: `tc-payment-gateways-ret-001-${randomUUID()}`,
    attemptNumber: 1,
    queueName: RETENTION_PRUNE_QUEUE,
    resolve: <T = unknown>(name: string) => container.resolve<T>(name),
  }
}

test.describe('TC-PAYMENT-GATEWAYS-RET-001: operational payment_gateways payload clearing', () => {
  test('clears payloads on old failed/cancelled/expired rows across two tenants, preserves amounts/evidence/reconciliation/refunds/retries, and is idempotent', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const now = Date.now()
    const pastWindow = new Date(now - TX_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - TX_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 180 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = createTenantFixture()
      const tenantB = createTenantFixture()
      fixtures.push(tenantA, tenantB)
      const tenantIds = [tenantA.tenantId, tenantB.tenantId]

      const seedForTenant = async (fixture: TenantFixture) => {
        const oldFailed = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'failed',
          updatedAt: pastWindow,
          createdAt: veryOld,
        })
        const oldCancelled = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'cancelled',
          updatedAt: pastWindow,
          createdAt: veryOld,
        })
        const oldExpired = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'expired',
          updatedAt: pastWindow,
          createdAt: veryOld,
        })
        const oldMetadataOnly = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'failed',
          updatedAt: pastWindow,
          clientSecret: null,
          redirectUrl: null,
        })

        const youngFailed = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'failed',
          updatedAt: insideWindow,
          createdAt: veryOld,
        })
        const oldPending = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'pending',
          updatedAt: veryOld,
          createdAt: veryOld,
        })
        const oldAuthorized = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'authorized',
          updatedAt: veryOld,
          createdAt: veryOld,
        })
        const oldCaptured = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'captured',
          amount: '250.00',
          capturedAmount: '250.00',
          updatedAt: veryOld,
          createdAt: veryOld,
        })
        const oldPartiallyCaptured = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'partially_captured',
          amount: '250.00',
          capturedAmount: '100.00',
          updatedAt: veryOld,
          createdAt: veryOld,
        })
        const oldRefunded = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'refunded',
          amount: '250.00',
          capturedAmount: '250.00',
          gatewayRefundId: `gref_${fixture.tenantId.slice(0, 8)}`,
          updatedAt: veryOld,
          createdAt: veryOld,
        })
        const oldPartiallyRefunded = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'partially_refunded',
          amount: '250.00',
          capturedAmount: '250.00',
          gatewayRefundId: `gref_part_${fixture.tenantId.slice(0, 8)}`,
          updatedAt: veryOld,
          createdAt: veryOld,
        })
        const oldUnknown = await insertTransaction(seedEm, {
          ...fixture,
          unifiedStatus: 'unknown',
          updatedAt: veryOld,
          createdAt: veryOld,
        })

        const opRefund = await insertPaymentOperation(seedEm, {
          ...fixture,
          transactionId: oldCaptured,
          operationType: 'refund',
          status: 'in_progress',
          updatedAt: veryOld,
        })
        const webhookEvent = await insertWebhookProcessedEvent(seedEm, {
          ...fixture,
          processedAt: veryOld,
        })

        return {
          clearedIds: [oldFailed, oldCancelled, oldExpired, oldMetadataOnly],
          untouchedIds: [
            youngFailed,
            oldPending,
            oldAuthorized,
            oldCaptured,
            oldPartiallyCaptured,
            oldRefunded,
            oldPartiallyRefunded,
            oldUnknown,
          ],
          opId: opRefund,
          webhookEventId: webhookEvent,
        }
      }

      const seededA = await seedForTenant(tenantA)
      const seededB = await seedForTenant(tenantB)
      const allClearedIds = [...seededA.clearedIds, ...seededB.clearedIds]
      const allUntouchedIds = [...seededA.untouchedIds, ...seededB.untouchedIds]
      const allTxIds = [...allClearedIds, ...allUntouchedIds].sort()

      const beforeCleared = new Map<string, TransactionRowSnapshot>()
      for (const id of allClearedIds) {
        beforeCleared.set(id, await loadTransaction(getEm(container), id))
      }
      const beforeUntouched = new Map<string, TransactionRowSnapshot>()
      for (const id of allUntouchedIds) {
        beforeUntouched.set(id, await loadTransaction(getEm(container), id))
      }

      const worker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/payment_gateways/workers/retention-prune',
      )

      await withEnvVars({ [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: undefined }, async () => {
        const ctx = makeWorkerContext(container)

        // Cross-module payload isolation.
        await worker.default(makeWorkerJob({ module: 'webhooks' }), ctx)
        for (const id of allClearedIds) {
          expect(await loadTransaction(getEm(container), id)).toEqual(beforeCleared.get(id))
        }

        // Run clearing rule.
        await worker.default(makeWorkerJob({ module: PAYMENT_GATEWAYS_MODULE_ID }), ctx)

        expect(await readScopedIds(getEm(container), 'gateway_transactions', tenantIds)).toEqual(
          allTxIds,
        )
        expect(
          await readScopedIds(getEm(container), 'gateway_payment_operations', tenantIds),
        ).toEqual([seededA.opId, seededB.opId].sort())
        expect(
          await readScopedIds(getEm(container), 'gateway_webhook_events', tenantIds),
        ).toEqual([seededA.webhookEventId, seededB.webhookEventId].sort())

        for (const id of allClearedIds) {
          const before = beforeCleared.get(id)!
          const after = await loadTransaction(getEm(container), id)
          expect(after.gateway_metadata).toBeNull()
          expect(after.client_secret).toBeNull()
          expect(after.redirect_url).toBeNull()
          expect({
            ...after,
            gateway_metadata: before.gateway_metadata,
            client_secret: before.client_secret,
            redirect_url: before.redirect_url,
          }).toEqual(before)
        }

        for (const id of allUntouchedIds) {
          expect(await loadTransaction(getEm(container), id)).toEqual(beforeUntouched.get(id))
        }

        // Second run changes nothing.
        const second = await worker.handlePaymentGatewaysRetentionPruneJob(
          makeWorkerJob({
            module: PAYMENT_GATEWAYS_MODULE_ID,
            tenantId: null,
            organizationId: null,
            _idempotencyKey: `sched-pgw-${randomUUID()}`,
          }),
          ctx,
          { continuationQueue: null, logReport: false },
        )
        expect(second?.totalAffected).toBe(0)
        expect(second?.errors).toEqual([])
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setting env var to 0 disables clearing across both tenants', async ({ appRuntime }) => {
    const container = await appRuntime()
    const fixtures: TenantFixture[] = []
    const veryOld = new Date(Date.now() - 180 * DAY_MS)

    try {
      const seedEm = getEm(container)
      const tenantA = createTenantFixture()
      const tenantB = createTenantFixture()
      fixtures.push(tenantA, tenantB)

      const idA = await insertTransaction(seedEm, {
        ...tenantA,
        unifiedStatus: 'failed',
        updatedAt: veryOld,
      })
      const idB = await insertTransaction(seedEm, {
        ...tenantB,
        unifiedStatus: 'cancelled',
        updatedAt: veryOld,
      })
      const beforeA = await loadTransaction(getEm(container), idA)
      const beforeB = await loadTransaction(getEm(container), idB)

      const worker = await importFromAppRuntime<typeof import('../workers/retention-prune')>(
        '@open-mercato/core/modules/payment_gateways/workers/retention-prune',
      )

      await withEnvVars({ [GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]: '0' }, async () => {
        const ctx = makeWorkerContext(container)
        await worker.default(makeWorkerJob({ module: PAYMENT_GATEWAYS_MODULE_ID }), ctx)

        expect(await loadTransaction(getEm(container), idA)).toEqual(beforeA)
        expect(await loadTransaction(getEm(container), idB)).toEqual(beforeB)
      })
    } finally {
      await cleanupFixtures(container, fixtures)
    }
  })

  test('setup.seedDefaults registers system schedule for payment_gateways and preserves administrator disabled state', async ({ appRuntime }) => {
    const container = await appRuntime()
    test.skip(
      typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService'),
      'schedulerService is not registered in this app runtime',
    )

    const scheduleId = stableScheduleUuid(PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY)

    type ScheduleRow = {
      id: string
      scope_type: string
      schedule_type: string
      schedule_value: string
      timezone: string
      target_queue: string | null
      target_payload: Record<string, unknown> | null
      source_module: string | null
      is_enabled: boolean
    }

    const beforeRows = await getEm(container).execute<ScheduleRow[]>(
      `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
         from scheduled_jobs where id = ?`,
      [scheduleId],
    )
    const previous = beforeRows[0]
    const seededTenantIds: string[] = []

    try {
      const paymentGatewaysSetup = await importFromAppRuntime<typeof import('../setup')>(
        '@open-mercato/core/modules/payment_gateways/setup',
      )

      const t1 = randomUUID()
      const o1 = randomUUID()
      seededTenantIds.push(t1)
      await paymentGatewaysSetup.setup.seedDefaults?.({
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: t1,
        organizationId: o1,
      })

      const [registered] = await getEm(container).execute<ScheduleRow[]>(
        `select id, scope_type, schedule_type, schedule_value, timezone, target_queue, target_payload, source_module, is_enabled
           from scheduled_jobs where id = ?`,
        [scheduleId],
      )

      expect(registered).toMatchObject({
        scope_type: 'system',
        schedule_type: 'cron',
        schedule_value: '0 3 * * *',
        timezone: 'UTC',
        target_queue: RETENTION_PRUNE_QUEUE,
        target_payload: { module: PAYMENT_GATEWAYS_MODULE_ID },
        source_module: PAYMENT_GATEWAYS_MODULE_ID,
      })

      await getEm(container).execute(
        'update scheduled_jobs set is_enabled = false where id = ?',
        [scheduleId],
      )

      const t2 = randomUUID()
      const o2 = randomUUID()
      seededTenantIds.push(t2)
      await paymentGatewaysSetup.setup.seedDefaults?.({
        container,
        em: container.resolve<EntityManager>('em'),
        tenantId: t2,
        organizationId: o2,
      })

      const [afterRerun] = await getEm(container).execute<Array<{ id: string; is_enabled: boolean }>>(
        'select id, is_enabled from scheduled_jobs where id = ?',
        [scheduleId],
      )
      expect(afterRerun?.is_enabled).toBe(false)
    } finally {
      const cleanupEm = getEm(container)
      if (seededTenantIds.length > 0) {
        const placeholders = seededTenantIds.map(() => '?').join(', ')
        await cleanupEm.execute(
          `delete from scheduled_jobs where tenant_id in (${placeholders})`,
          seededTenantIds,
        )
      }
      if (previous) {
        await cleanupEm.execute(
          'update scheduled_jobs set is_enabled = ? where id = ?',
          [previous.is_enabled, scheduleId],
        )
      } else {
        await cleanupEm.execute('delete from scheduled_jobs where id = ?', [scheduleId])
      }
    }
  })
})
