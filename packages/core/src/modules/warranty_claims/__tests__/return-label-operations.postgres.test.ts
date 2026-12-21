import { randomUUID } from 'node:crypto'
import { MikroORM, SchemaGenerator } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import * as entities from '../data/entities'
import {
  WarrantyClaim,
  WarrantyClaimEvent,
  WarrantyClaimLine,
  WarrantyClaimReturnLabelOperation,
} from '../data/entities'
import { setReturnLabelCommand } from '../commands/claims'
import {
  recordReturnLabelNotConfigured,
  recordReturnLabelReconciling,
  reserveOrReplayReturnLabelOperation,
} from '../lib/returnLabelOperations'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const clientUrl = process.env.OM_WARRANTY_CLAIM_PG_URL
const postgresDescribe = clientUrl ? describe : describe.skip
const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const otherScope = { tenantId: randomUUID(), organizationId: randomUUID() }
const schema = `wc_rl_ops_${randomUUID().replaceAll('-', '')}`
const versionHeader = 'x-om-ext-optimistic-lock-expected-updated-at'
const translate = (_key: string, fallback?: string) => fallback ?? _key

postgresDescribe('return-label durable reservations against disposable PostgreSQL', () => {
  let orm: MikroORM
  let observer: Client
  const previousLockSetting = process.env.OM_OPTIMISTIC_LOCK

  beforeAll(async () => {
    if (!clientUrl) throw new Error('[internal] Disposable PostgreSQL URL is required')
    const target = new URL(clientUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
      throw new Error('[internal] PostgreSQL regression requires an explicit loopback disposable database')
    }
    process.env.OM_OPTIMISTIC_LOCK = 'all'
    observer = new Client({ connectionString: clientUrl, statement_timeout: 10000 })
    await observer.connect()
    orm = await MikroORM.init({
      clientUrl,
      schema,
      entities: Object.values(entities),
      extensions: [SchemaGenerator],
      pool: { min: 0, max: 8 },
      driverOptions: {
        statement_timeout: 10000,
        lock_timeout: 10000,
        connectionTimeoutMillis: 5000,
        options: `-c search_path=${schema}`,
      },
    })
    await orm.schema.create()
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      if (observer) {
        try {
          await observer.query(`drop schema if exists "${schema}" cascade`)
          expect((await observer.query('select 1 from pg_namespace where nspname = $1', [schema])).rowCount).toBe(0)
        } finally {
          await observer.end()
        }
      }
      if (previousLockSetting === undefined) delete process.env.OM_OPTIMISTIC_LOCK
      else process.env.OM_OPTIMISTIC_LOCK = previousLockSetting
    }
  })

  async function createClaimFixture(claimScope = scope, status: 'approved' | 'awaiting_return' = 'approved') {
    const em = orm.em.fork()
    const claim = em.create(WarrantyClaim, {
      ...claimScope,
      id: randomUUID(),
      claimNumber: randomUUID(),
      claimType: 'return',
      status,
      channel: 'staff',
      priority: 'normal',
      advanceReplacement: false,
      vendorRef: 'Keep untouched',
      totalClaimedAmount: '42',
      totalApprovedAmount: '42',
      updatedAt: new Date('2026-07-01T00:00:00.000Z'),
    })
    const line = em.create(WarrantyClaimLine, {
      ...claimScope,
      id: randomUUID(),
      claim,
      lineNo: 1,
      qtyClaimed: '1',
      warrantyStatus: 'in_warranty',
      lineStatus: 'approved',
      productName: 'Fixture Item',
    })
    em.persist([claim, line])
    await em.flush()
    await em.refresh(claim)
    return { claim, line }
  }

  function makeCtx(version?: string, requestScope = scope) {
    const events: string[] = []
    const emitted: Array<{ event: string; payload: unknown }> = []
    const dataEngine = {
      markOrmEntityChange: () => undefined,
      emitOrmEntityEvent: async (opts: { event: string; payload: unknown }) => {
        emitted.push(opts)
      },
    }
    const headers: Record<string, string> = {}
    if (version) headers[versionHeader] = version
    const ctx = {
      container: {
        resolve: (key: string) => {
          if (key === 'em') return orm.em
          if (key === 'dataEngine') return dataEngine
          throw new Error(`[internal] Unexpected resolve: ${key}`)
        },
      },
      auth: {
        tenantId: requestScope.tenantId,
        orgId: requestScope.organizationId,
        sub: randomUUID(),
        isSuperAdmin: true,
      },
      selectedOrganizationId: requestScope.organizationId,
      organizationIds: [requestScope.organizationId],
      organizationScope: null,
      request: new Request('http://localhost/api/warranty_claims/return-label', { headers }),
    } as unknown as CommandRuntimeContext
    return { ctx, events, emitted }
  }

  async function waitForBlocked(ownerPid: number, count: number) {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const result = await observer.query<{ count: string }>(
        `with recursive waiting(pid) as (
           select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
           union
           select a.pid from pg_stat_activity a join waiting w on w.pid = any(pg_blocking_pids(a.pid))
         ) select count(*)::text as count from waiting`,
        [ownerPid],
      )
      if (Number(result.rows[0]?.count ?? 0) === count) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error(`[internal] Timed out waiting for ${count} blocked contenders on pid ${ownerPid}`)
  }

  test('two same-version contenders reserve atomically: exactly one wins, second gets 409, and reservation commits before provider I/O', async () => {
    const { claim } = await createClaimFixture()
    const version = claim.updatedAt.toISOString()
    const lock = new Client({ connectionString: clientUrl, statement_timeout: 10000 })
    await lock.connect()
    try {
      const ownerPid = (await lock.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0].pid
      await lock.query('begin')
      await lock.query(
        `select id from "${schema}"."warranty_claims" where id = $1 and tenant_id = $2 and organization_id = $3 for update`,
        [claim.id, scope.tenantId, scope.organizationId],
      )
      const contenderCtx0 = makeCtx(version).ctx
      const contenderCtx1 = makeCtx(version).ctx
      const pending = Promise.allSettled([
        reserveOrReplayReturnLabelOperation({
          em: orm.em.fork(),
          ctx: contenderCtx0,
          scope,
          claimId: claim.id,
          expectedUpdatedAt: version,
          providerSupportsIdempotency: true,
          translate,
        }),
        reserveOrReplayReturnLabelOperation({
          em: orm.em.fork(),
          ctx: contenderCtx1,
          scope,
          claimId: claim.id,
          expectedUpdatedAt: version,
          providerSupportsIdempotency: true,
          translate,
        }),
      ])
      await waitForBlocked(ownerPid, 2)
      await lock.query('rollback')
      const outcomes = await pending
      const winners = outcomes.filter((o) => o.status === 'fulfilled')
      const losers = outcomes.filter((o) => o.status === 'rejected')
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)
      const loserErr = (losers[0] as PromiseRejectedResult).reason as CrudHttpError
      expect(loserErr.status).toBe(409)
      expect((loserErr.body as { code?: string }).code).toBe('warranty_claims.errors.returnLabelInProgress')

      const winner = (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof reserveOrReplayReturnLabelOperation>>>).value
      expect(winner.kind).toBe('reserved')
      if (winner.kind !== 'reserved') throw new Error('expected reserved')

      // Independent observer confirms reservation is DURABLY COMMITTED before any provider call.
      const opRows = await observer.query<{ status: string; idempotency_key: string }>(
        `select status, idempotency_key from "${schema}"."warranty_claim_return_label_operations"
         where id = $1 and tenant_id = $2 and organization_id = $3`,
        [winner.operationId, scope.tenantId, scope.organizationId],
      )
      expect(opRows.rows).toEqual([{ status: 'reserved', idempotency_key: winner.idempotencyKey }])

      // Atomic completion attaches label, writes timeline event, and marks operation completed.
      await setReturnLabelCommand.execute({
        id: claim.id,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        labelUrl: 'https://labels.example.test/atomic.pdf',
        trackingNumber: 'TRK-ATOMIC-1',
        carrier: 'Atomic Carrier',
        updatedAt: version,
        operationId: winner.operationId,
        operationLeaseToken: winner.leaseToken,
        externalLabelId: 'ext-label-1',
      }, makeCtx(version).ctx)

      const claimRow = await observer.query<{
        vendor_ref: string
        return_tracking_number: string
        total_claimed_amount: string
      }>(
        `select vendor_ref, return_tracking_number, total_claimed_amount from "${schema}"."warranty_claims"
         where id = $1 and tenant_id = $2 and organization_id = $3`,
        [claim.id, scope.tenantId, scope.organizationId],
      )
      expect(claimRow.rows[0].vendor_ref).toBe('Keep untouched')
      expect(claimRow.rows[0].total_claimed_amount).toBe('42')
      expect(claimRow.rows[0].return_tracking_number).toBe('TRK-ATOMIC-1')

      const completedOp = await observer.query<{ status: string; external_label_id: string }>(
        `select status, external_label_id from "${schema}"."warranty_claim_return_label_operations" where id = $1`,
        [winner.operationId],
      )
      expect(completedOp.rows[0]).toEqual({ status: 'completed', external_label_id: 'ext-label-1' })

      const events = await observer.query<{ count: string }>(
        `select count(*)::text as count from "${schema}"."warranty_claim_events"
         where claim_id = $1 and payload->>'action' = 'return_label_created'`,
        [claim.id],
      )
      expect(Number(events.rows[0].count)).toBe(1)
    } finally {
      await lock.end()
    }
  })

  test('idempotent replay returns completed label with zero re-reservation, and rejects changed claim/version under the same key', async () => {
    const { claim } = await createClaimFixture()
    const version = claim.updatedAt.toISOString()
    const idempotencyKey = `rl-${randomUUID()}`

    const reserved = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: true,
      translate,
    })
    expect(reserved.kind).toBe('reserved')
    if (reserved.kind !== 'reserved') throw new Error('expected reserved')

    await setReturnLabelCommand.execute({
      id: claim.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      labelUrl: 'https://labels.example.test/replay.pdf',
      trackingNumber: 'TRK-REPLAY-1',
      carrier: 'Replay Carrier',
      updatedAt: version,
      operationId: reserved.operationId,
      operationLeaseToken: reserved.leaseToken,
    }, makeCtx(version).ctx)

    // Exact retry replays stored result without creating a new operation or emitting events.
    const replay = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: true,
      translate,
    })
    expect(replay).toEqual({
      kind: 'replay',
      response: {
        status: 'created',
        labelUrl: 'https://labels.example.test/replay.pdf',
        trackingNumber: 'TRK-REPLAY-1',
        carrier: 'Replay Carrier',
      },
    })

    // Same key with a different expected version fails with 409.
    await expect(reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx('2026-07-02T00:00:00.000Z').ctx,
      scope,
      claimId: claim.id,
      idempotencyKey,
      expectedUpdatedAt: '2026-07-02T00:00:00.000Z',
      providerSupportsIdempotency: true,
      translate,
    })).rejects.toMatchObject({ status: 409, body: { code: 'warranty_claims.errors.idempotencyKeyConflict' } })

    // Same key in another tenant/org scope does NOT collide.
    const otherClaim = await createClaimFixture(otherScope)
    const otherReserved = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(otherClaim.claim.updatedAt.toISOString(), otherScope).ctx,
      scope: otherScope,
      claimId: otherClaim.claim.id,
      idempotencyKey,
      expectedUpdatedAt: otherClaim.claim.updatedAt.toISOString(),
      providerSupportsIdempotency: true,
      translate,
    })
    expect(otherReserved.kind).toBe('reserved')
  })

  test('claim changed during external call prevents overwrite and preserves provider label in reconciling', async () => {
    const { claim } = await createClaimFixture()
    const version = claim.updatedAt.toISOString()
    const idempotencyKey = `rl-drift-${randomUUID()}`

    const reserved = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: false,
      translate,
    })
    if (reserved.kind !== 'reserved') throw new Error('expected reserved')

    // Simulate concurrent claim cancellation while provider call was in flight.
    await observer.query(
      `update "${schema}"."warranty_claims" set status = 'cancelled', updated_at = $1 where id = $2`,
      ['2026-07-01T00:05:00.000Z', claim.id],
    )

    await expect(setReturnLabelCommand.execute({
      id: claim.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      labelUrl: 'https://labels.example.test/drift.pdf',
      trackingNumber: 'TRK-DRIFT-1',
      carrier: 'Drift Carrier',
      updatedAt: version,
      operationId: reserved.operationId,
      operationLeaseToken: reserved.leaseToken,
    }, makeCtx(version).ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'warranty_claims.errors.returnLabelReconciling' },
    })

    await recordReturnLabelReconciling(orm.em.fork(), {
      operationId: reserved.operationId,
      leaseToken: reserved.leaseToken,
      scope,
      errorCode: 'claim_changed_during_generation',
      label: {
        labelUrl: 'https://labels.example.test/drift.pdf',
        trackingNumber: 'TRK-DRIFT-1',
        carrier: 'Drift Carrier',
        externalId: 'ext-drift-1',
      },
    })

    // Claim stayed cancelled with no label attached and zero events emitted.
    const claimRow = await observer.query<{ status: string; return_label_url: string | null }>(
      `select status, return_label_url from "${schema}"."warranty_claims" where id = $1`,
      [claim.id],
    )
    expect(claimRow.rows[0]).toEqual({ status: 'cancelled', return_label_url: null })
    const opRow = await observer.query<{ status: string; tracking_number: string; last_error_code: string }>(
      `select status, tracking_number, last_error_code from "${schema}"."warranty_claim_return_label_operations" where id = $1`,
      [reserved.operationId],
    )
    expect(opRow.rows[0]).toEqual({
      status: 'reconciling',
      tracking_number: 'TRK-DRIFT-1',
      last_error_code: 'claim_changed_during_generation',
    })
  })

  test('legacy non-idempotent provider fails closed on ambiguous outcome, while stored label attaches without re-calling provider', async () => {
    const { claim: legacyClaim } = await createClaimFixture()
    const legacyVersion = legacyClaim.updatedAt.toISOString()
    const legacyKey = `rl-legacy-${randomUUID()}`

    const legacyReserved = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(legacyVersion).ctx,
      scope,
      claimId: legacyClaim.id,
      idempotencyKey: legacyKey,
      expectedUpdatedAt: legacyVersion,
      providerSupportsIdempotency: false,
      translate,
    })
    if (legacyReserved.kind !== 'reserved') throw new Error('expected reserved')

    await recordReturnLabelReconciling(orm.em.fork(), {
      operationId: legacyReserved.operationId,
      leaseToken: legacyReserved.leaseToken,
      scope,
      errorCode: 'provider_error',
    })

    await expect(reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(legacyVersion).ctx,
      scope,
      claimId: legacyClaim.id,
      idempotencyKey: legacyKey,
      expectedUpdatedAt: legacyVersion,
      providerSupportsIdempotency: false,
      translate,
    })).rejects.toMatchObject({ status: 409, body: { code: 'warranty_claims.errors.returnLabelReconciling' } })

    // Now test attachOnly recovery (provider succeeded, local persist failed) on a second claim.
    const { claim: attachClaim } = await createClaimFixture()
    const attachVersion = attachClaim.updatedAt.toISOString()
    const attachKey = `rl-attach-${randomUUID()}`

    const attachReserved = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(attachVersion).ctx,
      scope,
      claimId: attachClaim.id,
      idempotencyKey: attachKey,
      expectedUpdatedAt: attachVersion,
      providerSupportsIdempotency: false,
      translate,
    })
    if (attachReserved.kind !== 'reserved') throw new Error('expected reserved')

    await recordReturnLabelReconciling(orm.em.fork(), {
      operationId: attachReserved.operationId,
      leaseToken: attachReserved.leaseToken,
      scope,
      errorCode: 'persist_failed',
      label: {
        labelUrl: 'https://labels.example.test/saved.pdf',
        trackingNumber: 'TRK-SAVED-1',
        carrier: 'Saved Carrier',
      },
    })

    const attachRecovery = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(attachVersion).ctx,
      scope,
      claimId: attachClaim.id,
      idempotencyKey: attachKey,
      expectedUpdatedAt: attachVersion,
      providerSupportsIdempotency: false,
      translate,
    })
    expect(attachRecovery.kind).toBe('attachOnly')
    if (attachRecovery.kind !== 'attachOnly') throw new Error('expected attachOnly')
    expect(attachRecovery.storedLabel).toEqual({
      labelUrl: 'https://labels.example.test/saved.pdf',
      trackingNumber: 'TRK-SAVED-1',
      carrier: 'Saved Carrier',
    })
  })

  test('idempotent provider recovers ambiguous outcome under same idempotencyKey and not_configured frees active index', async () => {
    const { claim } = await createClaimFixture()
    const version = claim.updatedAt.toISOString()
    const key = `rl-idemp-${randomUUID()}`

    const reserved = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey: key,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: true,
      translate,
    })
    if (reserved.kind !== 'reserved') throw new Error('expected reserved')

    await recordReturnLabelReconciling(orm.em.fork(), {
      operationId: reserved.operationId,
      leaseToken: reserved.leaseToken,
      scope,
      errorCode: 'provider_error',
    })

    const recovered = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey: key,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: true,
      translate,
    })
    expect(recovered.kind).toBe('recover')
    if (recovered.kind !== 'recover') throw new Error('expected recover')
    expect(recovered.operationId).toBe(reserved.operationId)
    expect(recovered.idempotencyKey).toBe(key)

    // Record not_configured -> frees active index while replaying notConfigured for the same key.
    await recordReturnLabelNotConfigured(orm.em.fork(), {
      operationId: recovered.operationId,
      leaseToken: recovered.leaseToken,
      scope,
    })

    const replayNotConfigured = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey: key,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: true,
      translate,
    })
    expect(replayNotConfigured).toEqual({ kind: 'replay', response: { status: 'notConfigured' } })

    const freshReservation = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey: `rl-fresh-${randomUUID()}`,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: true,
      translate,
    })
    expect(freshReservation.kind).toBe('reserved')
  })

  test('partial unique index rejects two active rows for the same claim even outside application locks', async () => {
    const { claim } = await createClaimFixture()
    const insertOp = (status: string) => observer.query(
      `insert into "${schema}"."warranty_claim_return_label_operations"
       (id, organization_id, tenant_id, claim_id, idempotency_key, request_fingerprint, payload_fingerprint, status, provider_supports_idempotency, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'rf', 'pf', $6, true, now(), now())`,
      [randomUUID(), scope.organizationId, scope.tenantId, claim.id, randomUUID(), status],
    )
    await insertOp('reserved')
    await expect(insertOp('reconciling')).rejects.toMatchObject({ code: '23505' })
  })

  test('direct entity metadata keeps table name consistent with migration snapshot', () => {
    expect(orm.getMetadata().get(WarrantyClaimReturnLabelOperation).tableName).toBe('warranty_claim_return_label_operations')
  })

  test('cross-claim idempotencyKey reuse fails with 409 and manual entry supersedes reconciling op while blocking live lease', async () => {
    const first = await createClaimFixture()
    const second = await createClaimFixture()
    const key = `rl-cross-${randomUUID()}`

    const reserved = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(first.claim.updatedAt.toISOString()).ctx,
      scope,
      claimId: first.claim.id,
      idempotencyKey: key,
      expectedUpdatedAt: first.claim.updatedAt.toISOString(),
      providerSupportsIdempotency: true,
      translate,
    })
    if (reserved.kind !== 'reserved') throw new Error('expected reserved')

    // Reusing key on a different claim in the same scope must fail.
    await expect(reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(second.claim.updatedAt.toISOString()).ctx,
      scope,
      claimId: second.claim.id,
      idempotencyKey: key,
      expectedUpdatedAt: second.claim.updatedAt.toISOString(),
      providerSupportsIdempotency: true,
      translate,
    })).rejects.toMatchObject({ status: 409, body: { code: 'warranty_claims.errors.idempotencyKeyConflict' } })

    // Live reserved lease blocks manual entry with 409.
    await expect(setReturnLabelCommand.execute({
      id: first.claim.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      trackingNumber: 'TRK-MANUAL-RACE',
      updatedAt: first.claim.updatedAt.toISOString(),
    }, makeCtx(first.claim.updatedAt.toISOString()).ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'warranty_claims.errors.returnLabelInProgress' },
    })

    // Once stale/reconciling, manual entry succeeds and supersedes the reconciling op atomically.
    await recordReturnLabelReconciling(orm.em.fork(), {
      operationId: reserved.operationId,
      leaseToken: reserved.leaseToken,
      scope,
      errorCode: 'provider_error',
    })

    // Stale leaseToken cannot complete or overwrite reconciling state after lease cleared.
    const staleMarked = await recordReturnLabelReconciling(orm.em.fork(), {
      operationId: reserved.operationId,
      leaseToken: reserved.leaseToken,
      scope,
      errorCode: 'late_worker_error',
    })
    expect(staleMarked).toBe(false)

    await expect(setReturnLabelCommand.execute({
      id: first.claim.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      trackingNumber: 'TRK-LATE-WORKER',
      updatedAt: first.claim.updatedAt.toISOString(),
      operationId: reserved.operationId,
      operationLeaseToken: reserved.leaseToken,
    }, makeCtx(first.claim.updatedAt.toISOString()).ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'warranty_claims.errors.returnLabelInProgress' },
    })

    // Manual entry supersedes reconciling op and clears active-claim lock.
    await setReturnLabelCommand.execute({
      id: first.claim.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      trackingNumber: 'TRK-MANUAL-RECONCILED',
      updatedAt: first.claim.updatedAt.toISOString(),
    }, makeCtx(first.claim.updatedAt.toISOString()).ctx)

    const opRow = await observer.query<{ status: string; last_error_code: string }>(
      `select status, last_error_code from "${schema}"."warranty_claim_return_label_operations" where id = $1`,
      [reserved.operationId],
    )
    expect(opRow.rows[0]).toEqual({ status: 'superseded', last_error_code: 'superseded_by_manual' })

    // Retrying a superseded key must return 409 idempotencyKeyConflict and keep status = 'superseded'.
    await expect(reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(first.claim.updatedAt.toISOString()).ctx,
      scope,
      claimId: first.claim.id,
      idempotencyKey: key,
      expectedUpdatedAt: first.claim.updatedAt.toISOString(),
      providerSupportsIdempotency: true,
      translate,
    })).rejects.toMatchObject({ status: 409, body: { code: 'warranty_claims.errors.idempotencyKeyConflict' } })
    const afterRetryRow = await observer.query<{ status: string }>(
      `select status from "${schema}"."warranty_claim_return_label_operations" where id = $1`,
      [reserved.operationId],
    )
    expect(afterRetryRow.rows[0].status).toBe('superseded')
  })

  test('manual entry is blocked with 409 while a reconciling operation holds a live recovery lease', async () => {
    const { claim } = await createClaimFixture()
    const version = claim.updatedAt.toISOString()
    const key = `rl-live-rec-${randomUUID()}`

    const reserved = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey: key,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: true,
      translate,
    })
    if (reserved.kind !== 'reserved') throw new Error('expected reserved')
    await recordReturnLabelReconciling(orm.em.fork(), {
      operationId: reserved.operationId,
      leaseToken: reserved.leaseToken,
      scope,
      errorCode: 'provider_error',
    })
    const recovered = await reserveOrReplayReturnLabelOperation({
      em: orm.em.fork(),
      ctx: makeCtx(version).ctx,
      scope,
      claimId: claim.id,
      idempotencyKey: key,
      expectedUpdatedAt: version,
      providerSupportsIdempotency: true,
      translate,
    })
    expect(recovered.kind).toBe('recover')

    await expect(setReturnLabelCommand.execute({
      id: claim.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      trackingNumber: 'TRK-MANUAL-DURING-RECOVER',
      updatedAt: version,
    }, makeCtx(version).ctx)).rejects.toMatchObject({
      status: 409,
      body: { code: 'warranty_claims.errors.returnLabelInProgress' },
    })
  })
})
