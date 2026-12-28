/** @jest-environment node */

import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import type { UnifiedPaymentStatus } from '@open-mercato/shared/modules/payment_gateways/types'
import {
  GatewayPaymentOperation,
  GatewaySessionInitialization,
  GatewayTransaction,
  WebhookProcessedEvent,
} from '../../data/entities'
import {
  DEFAULT_GATEWAY_TRANSACTIONS_RETENTION_DAYS,
  GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR,
  PAYMENT_GATEWAYS_MODULE_ID,
  PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY,
} from '../../lib/retention'
import {
  Migration20261214234500_payment_gateways_retention_indexes,
  PAYMENT_GATEWAYS_RETENTION_INDEXES,
} from '../../migrations/Migration20261214234500_payment_gateways_retention_indexes'
import { setup as paymentGatewaysSetup } from '../../setup'
import paymentGatewaysRetentionHandle, {
  handlePaymentGatewaysRetentionPruneJob,
} from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const TX_WINDOW_MS = DEFAULT_GATEWAY_TRANSACTIONS_RETENTION_DAYS * DAY_MS
const FIXTURE_REDIRECT_BASE = 'https://payment-gateways-ret-fixture.invalid/checkout'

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

function collectMigrationSql(
  migrationClass: { prototype: { up: () => void; down: () => void } },
  direction: 'up' | 'down',
): string[] {
  const instance = Object.create(migrationClass.prototype) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `pg-payment-gateways-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describeWithPostgres('TC-PAYMENT-GATEWAYS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined

  const savedEnv = {
    transactions: process.env[GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR],
  }

  function em(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em
  }

  function fork(): EntityManager {
    return em().fork()
  }

  function makeContext() {
    return {
      jobId: `pg-payment-gateways-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  function makeTenantScope() {
    return {
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    }
  }

  async function insertTransaction(input: {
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
  }): Promise<string> {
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

    await fork().execute(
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

  async function insertPaymentOperation(input: {
    transactionId: string
    tenantId: string
    organizationId: string
    operationType: 'capture' | 'refund' | 'cancel'
    status: 'in_progress' | 'succeeded' | 'failed'
    updatedAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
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

  async function insertSessionInitialization(input: {
    transactionId: string | null
    tenantId: string
    organizationId: string
    updatedAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into gateway_session_initializations
        (id, operation_key, provider_key, claim_token, claimed_at, gateway_transaction_id,
         organization_id, tenant_id, created_at, updated_at)
       values (?, ?, 'fixture_gateway', ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        `init_${id.slice(0, 8)}`,
        randomUUID(),
        input.updatedAt,
        input.transactionId,
        input.organizationId,
        input.tenantId,
        input.updatedAt,
        input.updatedAt,
      ],
    )
    return id
  }

  async function insertWebhookProcessedEvent(input: {
    tenantId: string
    organizationId: string
    processedAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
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

  async function loadTransaction(id: string): Promise<TransactionRowSnapshot> {
    const rows = await fork().execute<TransactionRowSnapshot[]>(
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

  async function readIds(
    table:
      | 'gateway_transactions'
      | 'gateway_payment_operations'
      | 'gateway_session_initializations'
      | 'gateway_webhook_events',
  ): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(
      `select id from ${table} order by id asc`,
    )
    return rows.map((row) => row.id)
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'payment_gateways_ret_pg_test',
        POSTGRES_USER: 'payment_gateways_ret_pg_test',
        POSTGRES_PASSWORD: 'payment_gateways_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    const initializedOrm = await MikroORM.init({
      driver: PostgreSqlDriver,
      metadataProvider: ReflectMetadataProvider,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'payment_gateways_ret_pg_test',
      user: 'payment_gateways_ret_pg_test',
      password: 'payment_gateways_ret_pg_test',
      entities: [
        GatewayTransaction,
        GatewayPaymentOperation,
        GatewaySessionInitialization,
        WebhookProcessedEvent,
      ],
      debug: false,
    })
    orm = initializedOrm
    await initializedOrm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]
    const f = fork()
    await f.execute('delete from gateway_payment_operations')
    await f.execute('delete from gateway_session_initializations')
    await f.execute('delete from gateway_webhook_events')
    await f.execute('delete from gateway_transactions')
  })

  afterAll(async () => {
    if (savedEnv.transactions === undefined) {
      delete process.env[GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR]
    } else {
      process.env[GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR] = savedEnv.transactions
    }

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('clears payloads on old failed/cancelled/expired rows across two tenants, preserves amounts/evidence/reconciliation/refunds/retries, and is idempotent', async () => {
    const tenantA = makeTenantScope()
    const tenantB = makeTenantScope()
    const now = Date.now()
    const pastWindow = new Date(now - TX_WINDOW_MS - HOUR_MS)
    const insideWindow = new Date(now - TX_WINDOW_MS + HOUR_MS)
    const veryOld = new Date(now - 180 * DAY_MS)

    const seedPerTenant = async (scope: typeof tenantA) => {
      // Eligible terminal rows past 90d window (all 3 columns, single-column variants, soft-deleted)
      const oldFailed = await insertTransaction({
        ...scope,
        unifiedStatus: 'failed',
        updatedAt: pastWindow,
        createdAt: veryOld,
      })
      const oldCancelled = await insertTransaction({
        ...scope,
        unifiedStatus: 'cancelled',
        updatedAt: pastWindow,
        createdAt: veryOld,
      })
      const oldExpired = await insertTransaction({
        ...scope,
        unifiedStatus: 'expired',
        updatedAt: pastWindow,
        createdAt: veryOld,
      })
      const oldFailedMetadataOnly = await insertTransaction({
        ...scope,
        unifiedStatus: 'failed',
        updatedAt: pastWindow,
        clientSecret: null,
        redirectUrl: null,
      })
      const oldCancelledSecretOnly = await insertTransaction({
        ...scope,
        unifiedStatus: 'cancelled',
        updatedAt: pastWindow,
        gatewayMetadata: null,
        redirectUrl: null,
      })
      const oldExpiredRedirectOnly = await insertTransaction({
        ...scope,
        unifiedStatus: 'expired',
        updatedAt: pastWindow,
        gatewayMetadata: null,
        clientSecret: null,
      })
      const oldSoftDeletedFailed = await insertTransaction({
        ...scope,
        unifiedStatus: 'failed',
        updatedAt: pastWindow,
        deletedAt: pastWindow,
      })
      // Already-cleared eligible row — must NOT be recounted as affected.
      const oldAlreadyCleared = await insertTransaction({
        ...scope,
        unifiedStatus: 'failed',
        updatedAt: pastWindow,
        gatewayMetadata: null,
        clientSecret: null,
        redirectUrl: null,
      })

      // Age controls: young terminal rows (updated_at inside 90d even though created_at is 180d old).
      const youngFailed = await insertTransaction({
        ...scope,
        unifiedStatus: 'failed',
        updatedAt: insideWindow,
        createdAt: veryOld,
      })
      const youngCancelled = await insertTransaction({
        ...scope,
        unifiedStatus: 'cancelled',
        updatedAt: insideWindow,
        createdAt: veryOld,
      })
      const youngExpired = await insertTransaction({
        ...scope,
        unifiedStatus: 'expired',
        updatedAt: insideWindow,
        createdAt: veryOld,
      })

      // State controls: active retries, reconciliation states, captured payments, and refunds
      // MUST remain untouched even when updated_at is 180d old.
      const oldPending = await insertTransaction({
        ...scope,
        unifiedStatus: 'pending',
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldAuthorized = await insertTransaction({
        ...scope,
        unifiedStatus: 'authorized',
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldCaptured = await insertTransaction({
        ...scope,
        unifiedStatus: 'captured',
        amount: '300.00',
        capturedAmount: '300.00',
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldPartiallyCaptured = await insertTransaction({
        ...scope,
        unifiedStatus: 'partially_captured',
        amount: '300.00',
        capturedAmount: '150.00',
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldRefunded = await insertTransaction({
        ...scope,
        unifiedStatus: 'refunded',
        amount: '300.00',
        capturedAmount: '300.00',
        gatewayRefundId: `gref_${scope.tenantId.slice(0, 8)}`,
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldPartiallyRefunded = await insertTransaction({
        ...scope,
        unifiedStatus: 'partially_refunded',
        amount: '300.00',
        capturedAmount: '300.00',
        gatewayRefundId: `gref_part_${scope.tenantId.slice(0, 8)}`,
        updatedAt: veryOld,
        createdAt: veryOld,
      })
      const oldUnknown = await insertTransaction({
        ...scope,
        unifiedStatus: 'unknown',
        updatedAt: veryOld,
        createdAt: veryOld,
      })

      // Sibling tables: requested refunds, active retry operations, session initializations,
      // and webhook dedup receipts MUST remain untouched.
      const opRequestedRefund = await insertPaymentOperation({
        ...scope,
        transactionId: oldCaptured,
        operationType: 'refund',
        status: 'in_progress',
        updatedAt: veryOld,
      })
      const opFailedRetry = await insertPaymentOperation({
        ...scope,
        transactionId: oldFailed,
        operationType: 'capture',
        status: 'failed',
        updatedAt: veryOld,
      })
      const sessionInit = await insertSessionInitialization({
        ...scope,
        transactionId: oldFailed,
        updatedAt: veryOld,
      })
      const webhookEvent = await insertWebhookProcessedEvent({
        ...scope,
        processedAt: veryOld,
      })

      return {
        clearedIds: [
          oldFailed,
          oldCancelled,
          oldExpired,
          oldFailedMetadataOnly,
          oldCancelledSecretOnly,
          oldExpiredRedirectOnly,
          oldSoftDeletedFailed,
        ],
        alreadyClearedId: oldAlreadyCleared,
        untouchedIds: [
          youngFailed,
          youngCancelled,
          youngExpired,
          oldPending,
          oldAuthorized,
          oldCaptured,
          oldPartiallyCaptured,
          oldRefunded,
          oldPartiallyRefunded,
          oldUnknown,
        ],
        opIds: [opRequestedRefund, opFailedRetry],
        sessionInitId: sessionInit,
        webhookEventId: webhookEvent,
      }
    }

    const a = await seedPerTenant(tenantA)
    const b = await seedPerTenant(tenantB)
    const allClearedIds = [...a.clearedIds, ...b.clearedIds]
    const allUntouchedIds = [...a.untouchedIds, ...b.untouchedIds]
    const allTxIds = [...allClearedIds, a.alreadyClearedId, b.alreadyClearedId, ...allUntouchedIds].sort()

    // Snapshot every row BEFORE running retention to prove exact field preservation.
    const beforeCleared = new Map<string, TransactionRowSnapshot>()
    for (const id of allClearedIds) {
      beforeCleared.set(id, await loadTransaction(id))
    }
    const beforeUntouched = new Map<string, TransactionRowSnapshot>()
    for (const id of allUntouchedIds) {
      beforeUntouched.set(id, await loadTransaction(id))
    }

    const ctx = makeContext()

    // Cross-module payload isolation: another module's job must touch nothing.
    await paymentGatewaysRetentionHandle(makeJob({ module: 'webhooks' }), ctx)
    for (const id of allClearedIds) {
      const row = await loadTransaction(id)
      expect(row).toEqual(beforeCleared.get(id))
    }

    // Run payment_gateways retention clear rule.
    const firstRun = await handlePaymentGatewaysRetentionPruneJob(
      makeJob({ module: PAYMENT_GATEWAYS_MODULE_ID }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(firstRun?.totalAffected).toBe(allClearedIds.length)
    expect(firstRun?.results[0]?.action).toBe('clear')
    expect(firstRun?.errors).toEqual([])

    // No gateway_transactions row is deleted; sibling tables are untouched.
    expect(await readIds('gateway_transactions')).toEqual(allTxIds)
    expect(await readIds('gateway_payment_operations')).toEqual([...a.opIds, ...b.opIds].sort())
    expect(await readIds('gateway_session_initializations')).toEqual(
      [a.sessionInitId, b.sessionInitId].sort(),
    )
    expect(await readIds('gateway_webhook_events')).toEqual(
      [a.webhookEventId, b.webhookEventId].sort(),
    )

    // Eligible rows in both tenants had ONLY gateway_metadata, client_secret, redirect_url cleared;
    // all amounts, ids, statuses, webhook_log evidence, and timestamps remain byte-for-byte intact.
    for (const id of allClearedIds) {
      const before = beforeCleared.get(id)!
      const after = await loadTransaction(id)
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

    // Young terminal rows and all active/reconciled/refunded/unknown rows remain completely intact.
    for (const id of allUntouchedIds) {
      const before = beforeUntouched.get(id)!
      const after = await loadTransaction(id)
      expect(after).toEqual(before)
      expect(after.gateway_metadata).not.toBeNull()
      expect(after.client_secret).not.toBeNull()
      expect(after.redirect_url).not.toBeNull()
    }

    // Second run (with scheduler envelope fields) must be an exact no-op.
    const secondRun = await handlePaymentGatewaysRetentionPruneJob(
      makeJob({
        module: PAYMENT_GATEWAYS_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: `rerun-pgw-${randomUUID()}`,
      }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(secondRun?.totalAffected).toBe(0)
    expect(secondRun?.errors).toEqual([])
  })

  it('honors 0 opt-off across both tenants without clearing any payloads', async () => {
    const tenantA = makeTenantScope()
    const tenantB = makeTenantScope()
    const veryOld = new Date(Date.now() - 180 * DAY_MS)

    const idA = await insertTransaction({
      ...tenantA,
      unifiedStatus: 'failed',
      updatedAt: veryOld,
    })
    const idB = await insertTransaction({
      ...tenantB,
      unifiedStatus: 'expired',
      updatedAt: veryOld,
    })
    const beforeA = await loadTransaction(idA)
    const beforeB = await loadTransaction(idB)

    process.env[GATEWAY_TRANSACTIONS_RETENTION_ENV_VAR] = '0'
    const result = await handlePaymentGatewaysRetentionPruneJob(
      makeJob({ module: PAYMENT_GATEWAYS_MODULE_ID }),
      makeContext(),
      { continuationQueue: null, logReport: false },
    )

    expect(result?.results[0]?.disabled).toBe(true)
    expect(result?.totalAffected).toBe(0)
    expect(await loadTransaction(idA)).toEqual(beforeA)
    expect(await loadTransaction(idB)).toEqual(beforeB)
  })

  it('drains bounded batches across coalesced continuations for both tenants', async () => {
    const tenantA = makeTenantScope()
    const tenantB = makeTenantScope()
    const oldAt = new Date(Date.now() - 120 * DAY_MS)
    const freshAt = new Date(Date.now() - 10 * DAY_MS)

    const eligibleIds: string[] = []
    for (let i = 0; i < 3; i += 1) {
      eligibleIds.push(
        await insertTransaction({ ...tenantA, unifiedStatus: 'failed', updatedAt: oldAt }),
      )
    }
    for (let i = 0; i < 2; i += 1) {
      eligibleIds.push(
        await insertTransaction({ ...tenantB, unifiedStatus: 'cancelled', updatedAt: oldAt }),
      )
    }

    const keptPending = await insertTransaction({
      ...tenantA,
      unifiedStatus: 'pending',
      updatedAt: oldAt,
    })
    const keptFreshFailed = await insertTransaction({
      ...tenantB,
      unifiedStatus: 'failed',
      updatedAt: freshAt,
    })

    const ctx = makeContext()
    const queued: Array<{ payload: RetentionPrunePayload; options?: unknown }> = []
    const continuationQueue = {
      enqueue: async (payload: RetentionPrunePayload, options?: unknown) => {
        queued.push({ payload, options })
      },
    }

    const first = await handlePaymentGatewaysRetentionPruneJob(
      makeJob({ module: PAYMENT_GATEWAYS_MODULE_ID }),
      ctx,
      { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
    )
    expect(first?.hasMore).toBe(true)
    expect(first?.continuationQueued).toBe(true)
    expect(first?.totalAffected).toBe(2)
    expect(queued).toEqual([
      {
        payload: { module: PAYMENT_GATEWAYS_MODULE_ID },
        options: {
          coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${PAYMENT_GATEWAYS_MODULE_ID}` },
        },
      },
    ])

    let rounds = 1
    while (queued.length > 0 && rounds < 10) {
      const next = queued.shift()!
      rounds += 1
      await handlePaymentGatewaysRetentionPruneJob(
        makeJob(next.payload),
        ctx,
        { batchSize: 2, maxBatches: 1, continuationQueue, logReport: false },
      )
    }

    expect(queued).toHaveLength(0)
    for (const id of eligibleIds) {
      const row = await loadTransaction(id)
      expect(row.gateway_metadata).toBeNull()
      expect(row.client_secret).toBeNull()
      expect(row.redirect_url).toBeNull()
    }
    for (const id of [keptPending, keptFreshFailed]) {
      const row = await loadTransaction(id)
      expect(row.gateway_metadata).not.toBeNull()
      expect(row.client_secret).not.toBeNull()
      expect(row.redirect_url).not.toBeNull()
    }
  })

  it('applies and rolls back concurrent non-transactional partial index migration cleanly', async () => {
    const migration = Object.create(
      Migration20261214234500_payment_gateways_retention_indexes.prototype,
    ) as Migration20261214234500_payment_gateways_retention_indexes
    expect(migration.isTransactional()).toBe(false)

    const upSql = collectMigrationSql(
      Migration20261214234500_payment_gateways_retention_indexes,
      'up',
    )
    const downSql = collectMigrationSql(
      Migration20261214234500_payment_gateways_retention_indexes,
      'down',
    )
    const expectedIndexes = PAYMENT_GATEWAYS_RETENTION_INDEXES.map((entry) => entry.name)

    // Re-running up() on top of orm.schema.create() proves drop-first retry safety.
    for (const sql of upSql) {
      await fork().execute(sql)
    }

    const presentAfterUp = await fork().execute<
      Array<{ indexname: string; indisvalid: boolean }>
    >(
      `select i.indexname, pg_idx.indisvalid
         from pg_indexes i
         join pg_class c on c.relname = i.indexname
         join pg_index pg_idx on pg_idx.indexrelid = c.oid
        where i.schemaname = 'public'
          and i.indexname in (${expectedIndexes.map(() => '?').join(', ')})
        order by i.indexname asc`,
      expectedIndexes,
    )
    expect(presentAfterUp.map((r) => r.indexname)).toEqual([...expectedIndexes].sort())
    expect(presentAfterUp.every((r) => r.indisvalid)).toBe(true)

    for (const sql of downSql) {
      await fork().execute(sql)
    }
    const presentAfterDown = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${expectedIndexes.map(() => '?').join(', ')})`,
      expectedIndexes,
    )
    expect(presentAfterDown).toEqual([])

    for (const sql of upSql) {
      await fork().execute(sql)
    }
    const presentAfterRestore = await fork().execute<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname in (${expectedIndexes.map(() => '?').join(', ')})`,
      expectedIndexes,
    )
    expect(presentAfterRestore).toHaveLength(expectedIndexes.length)
  })

  it('registers the system schedule idempotently from payment_gateways setup without re-enabling disabled schedules', async () => {
    const schedules = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name !== 'schedulerService') throw new Error(`unexpected resolve(${name})`)
        return {
          register: async (reg: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
            const existing = schedules.get(reg.id)
            const isEnabled =
              reg.isEnabled !== undefined ? reg.isEnabled : (existing?.isEnabled ?? true)
            schedules.set(reg.id, { ...reg, isEnabled })
          },
        }
      },
    }

    await paymentGatewaysSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const scheduleId = stableScheduleUuid(PAYMENT_GATEWAYS_RETENTION_SCHEDULE_KEY)
    expect(schedules.get(scheduleId)).toMatchObject({
      scopeType: 'system',
      scheduleType: 'cron',
      scheduleValue: '0 3 * * *',
      timezone: 'UTC',
      targetQueue: RETENTION_PRUNE_QUEUE,
      targetPayload: { module: PAYMENT_GATEWAYS_MODULE_ID },
      sourceModule: PAYMENT_GATEWAYS_MODULE_ID,
      isEnabled: true,
    })

    schedules.get(scheduleId)!.isEnabled = false

    await paymentGatewaysSetup.seedDefaults?.({
      container,
      em: fork(),
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(schedules.get(scheduleId)?.isEnabled).toBe(false)
  })
})
