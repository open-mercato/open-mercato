import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createEventBus } from '@open-mercato/events'
import {
  configureDatabasePool,
  registerDatabasePoolExecutor,
  registerDatabaseRuntimeAdapter,
  runWithDatabaseExecutionContext,
  type DatabaseExecutionContext,
} from '@open-mercato/shared/lib/db/runtime'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { Kysely, PostgresDialect, sql, type LogEvent } from 'kysely'
import { Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { HybridQueryEngine } from '../lib/engine'
import handleCoverageRefresh from '../subscribers/coverage_refresh'

const pgUrl = process.env.OM_QUERY_INDEX_PG_URL
const describePg = pgUrl || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const entityType = 'query_index:coverage_fixture'
const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const organization = '33333333-3333-4333-8333-333333333333'
const otherOrganization = '44444444-4444-4444-8444-444444444444'
const stale = { baseCount: 42, indexedCount: 41 }
const fresh = { baseCount: 2, indexedCount: 1 }
const runtimeKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
const globals = globalThis as Record<symbol, unknown>

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

const isSnapshotRead = (query: string) => query.startsWith('select "base_count"')
const isCount = (query: string) => query.startsWith('select count(*)')
const isBaseCount = (query: string) => isCount(query) && query.includes('"coverage_fixture"')
const isUpsert = (query: string) => query.startsWith('insert into "entity_index_coverage"')

describePg('coverage refresh single-flight on PostgreSQL', () => {
  let container: StartedTestContainer | undefined
  let connectionString: string
  let schema: string
  let admin: Pool
  let db: Kysely<any>
  let primaryPool: Pool
  let statements: string[]
  let onQuery: ((statement: string) => void | Promise<void>) | undefined
  const originalEnv = process.env

  const makePool = () => new Pool({
    connectionString, options: `-c search_path=${schema} -c statement_timeout=5000`, max: 24,
  })
  const log = async ({ level, query }: LogEvent) => {
    if (level !== 'query') return
    statements.push(query.sql)
    await onQuery?.(query.sql)
  }

  function makeEm(executor = db, pooled = db): EntityManager {
    return {
      getKysely: () => executor,
      getConnection: () => ({ getClient: () => pooled }),
      getMetadata: () => ({ getAll: () => [{ className: 'CoverageFixture', tableName: 'coverage_fixture', schema }] }),
      fork: () => makeEm(pooled, pooled),
    } as unknown as EntityManager
  }

  function engine(em = makeEm(), bus?: ReturnType<typeof createEventBus>) {
    return new HybridQueryEngine(em, new BasicQueryEngine(em), () => bus)
  }

  function snapshot(instance: HybridQueryEngine, tenant: string | null = tenantA, org = organization, withDeleted = false) {
    return instance['getStoredCoverageSnapshot'](entityType, tenant, org, withDeleted)
  }

  function gateStatement(matches: (query: string) => boolean, error?: Error) {
    const hit = deferred()
    const gate = deferred()
    onQuery = async (query) => {
      if (!matches(query)) return
      onQuery = undefined
      hit.resolve()
      await gate.promise
      if (error) throw error
    }
    return { hit: hit.promise, release: gate.resolve }
  }

  beforeAll(async () => {
    if (!pgUrl) {
      const { GenericContainer, Wait } = await import('testcontainers')
      container = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_PASSWORD: 'coverage_fixture' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
    }
    connectionString = pgUrl ?? `postgres://postgres:coverage_fixture@${container!.getHost()}:${container!.getMappedPort(5432)}/postgres`
    schema = `qidx_2968_${randomUUID().replaceAll('-', '')}`
    admin = new Pool({ connectionString })
    await admin.query(`create schema ${schema}`)
    primaryPool = makePool()
    db = new Kysely({ dialect: new PostgresDialect({ pool: primaryPool }), log })
    statements = []
    await sql.raw(`
      create table coverage_fixture (id uuid primary key default gen_random_uuid(), tenant_id uuid, organization_id uuid, deleted_at timestamptz);
      create table entity_indexes (entity_type text, tenant_id uuid, organization_id uuid, deleted_at timestamptz);
      create table vector_search (entity_id text, tenant_id uuid, organization_id uuid);
      create table entity_index_coverage (
        id uuid primary key default gen_random_uuid(), entity_type text, tenant_id uuid, organization_id uuid,
        with_deleted boolean, base_count integer, indexed_count integer, vector_indexed_count integer, refreshed_at timestamptz,
        unique (entity_type, tenant_id, organization_id, with_deleted)
      );
    `).execute(db)
    // Keep cold metadata introspection out of per-refresh statement assertions.
    await snapshot(engine())
  }, 50_000)

  beforeEach(async () => {
    configureDatabasePool(primaryPool, { id: 'primary', purpose: 'runtime', tables: 'primary' })
    registerDatabasePoolExecutor(primaryPool, db)
    process.env = { ...originalEnv, OPTIMIZE_INDEX_COVERAGE_STATS: 'false', QUERY_INDEX_COVERAGE_CACHE_MS: '300000' }
    await sql`truncate coverage_fixture, entity_indexes, vector_search, entity_index_coverage`.execute(db)
    await sql`insert into coverage_fixture (tenant_id, organization_id, deleted_at) values
      (${tenantA}, ${organization}, null), (${tenantA}, ${organization}, null), (${tenantA}, ${organization}, now()),
      (${tenantA}, ${otherOrganization}, null), (${tenantB}, ${organization}, null)`.execute(db)
    await sql`insert into entity_indexes (entity_type, tenant_id, organization_id) values
      (${entityType}, ${tenantA}, ${organization})`.execute(db)
    await sql`insert into entity_index_coverage
      (entity_type, tenant_id, organization_id, with_deleted, base_count, indexed_count, refreshed_at) values
      (${entityType}, ${tenantA}, ${organization}, false, ${stale.baseCount}, ${stale.indexedCount}, now() - interval '1 hour')`.execute(db)
    statements = []
  })

  afterEach(() => {
    process.env = originalEnv
    onQuery = undefined
    delete globals[runtimeKey]
  })

  afterAll(async () => {
    await db?.destroy()
    if (admin) {
      await admin.query(`drop schema ${schema} cascade`)
      await admin.end()
    }
    await container?.stop()
  })

  it('shares one recount and lets every inline caller reread its own snapshot', async () => {
    const allInitialReads = deferred()
    const gate = deferred()
    const callers = new AsyncLocalStorage<number>()
    const initialReads = new Set<number>()
    onQuery = async (query) => {
      const caller = callers.getStore()
      if (isSnapshotRead(query) && caller !== undefined) {
        initialReads.add(caller)
        if (initialReads.size === 16) allInitialReads.resolve()
      }
      if (isBaseCount(query)) await gate.promise
    }
    const reads = Promise.all(Array.from({ length: 16 }, (_, caller) => callers.run(caller, () => snapshot(engine()))))
    try { await allInitialReads.promise } finally { gate.resolve() }
    await expect(reads).resolves.toEqual(Array.from({ length: 16 }, () => fresh))
    expect(statements.filter(isCount)).toHaveLength(3)
    expect(statements.filter(isUpsert)).toHaveLength(1)
    // Initial and final read for each caller, plus the owner's write lookup.
    expect(statements.filter(isSnapshotRead)).toHaveLength(33)
    statements = []
    await expect(snapshot(engine())).resolves.toEqual(fresh)
    expect(statements).toHaveLength(1)
  })

  it('recounts if the initial stale read finishes after an earlier flight has settled', async () => {
    const gate = gateStatement(isSnapshotRead)
    const late = snapshot(engine())
    try {
      await gate.hit
      await expect(snapshot(engine())).resolves.toEqual(fresh)
    } finally { gate.release() }
    await expect(late).resolves.toEqual(fresh)
    expect(statements.filter(isCount)).toHaveLength(6)
  })

  it.each([false, true])('recounts after-write readers independently of a pre-write flight (optimized: %s)', async (optimized) => {
    const oldCount = gateStatement(isBaseCount)
    const beforeWrite = snapshot(engine())
    const timeout = new AbortController()
    let secondCount: ReturnType<typeof gateStatement> | undefined
    let laterSnapshot: ReturnType<typeof gateStatement> | undefined
    let afterWrite: ReturnType<typeof snapshot> | undefined
    let afterWritePeer: ReturnType<typeof snapshot> | undefined
    try {
      await oldCount.hit
      await sql`insert into coverage_fixture (tenant_id, organization_id) values (${tenantA}, ${organization})`.execute(db)
      const em = makeEm()
      const bus = createEventBus({ resolve: () => em as never })
      bus.on('query_index.coverage.refresh', handleCoverageRefresh)
      process.env.OPTIMIZE_INDEX_COVERAGE_STATS = String(optimized)

      // The peer has already read the stale row when the second flight starts.
      laterSnapshot = gateStatement(isSnapshotRead)
      afterWritePeer = snapshot(engine(makeEm(), bus))
      await laterSnapshot.hit
      secondCount = gateStatement(isBaseCount)
      afterWrite = snapshot(engine(makeEm(), bus))
      await Promise.race([
        secondCount.hit,
        delay(2500, undefined, { signal: timeout.signal }).then(() => {
          throw new Error('Post-write reader did not recount while the pre-write flight was pending')
        }),
      ])

      // Cleanup of the older flight must leave the newer flight available to the peer.
      oldCount.release()
      await expect(beforeWrite).resolves.toEqual(fresh)
      laterSnapshot.release()
      await new Promise<void>((resolve) => setImmediate(resolve))
      secondCount.release()
      const newCounts = { ...fresh, baseCount: 3 }
      await expect(Promise.all([afterWrite, afterWritePeer])).resolves.toEqual(Array(2).fill(optimized ? stale : newCounts))
      expect(statements.filter(isBaseCount)).toHaveLength(2)
      await expect(snapshot(engine())).resolves.toEqual(newCounts)
    } finally {
      timeout.abort()
      oldCount.release()
      laterSnapshot?.release()
      secondCount?.release()
      await Promise.allSettled([beforeWrite, afterWrite, afterWritePeer])
    }
  })

  it('shares optimized read work in the real event bus and keeps post-write recounts independent', async () => {
    const em = makeEm()
    const emitted = jest.fn()
    const optimizedDelivery = deferred()
    const bus = createEventBus({ resolve: () => em as never })
    bus.on('query_index.coverage.refresh', emitted)
    bus.on('query_index.coverage.refresh', (payload, context) => {
      const completion = handleCoverageRefresh(payload, context)
      if ('withDeleted' in payload) optimizedDelivery.resolve()
      return completion
    })
    const inline = engine()
    const optimized = engine(em, bus)
    // The engine resolves the feature flag lazily.
    const optimizedSnapshot = gateStatement(isSnapshotRead)
    const optimizedRead = snapshot(optimized)
    await optimizedSnapshot.hit
    const gate = gateStatement(isBaseCount)
    const earlierRead = snapshot(inline)
    try {
      await gate.hit
      process.env.OPTIMIZE_INDEX_COVERAGE_STATS = 'true'
      optimizedSnapshot.release()
      await optimizedDelivery.promise
      await sql`insert into coverage_fixture (tenant_id, organization_id) values (${tenantA}, ${organization})`.execute(db)
      await bus.emitEvent('query_index.coverage.refresh', { entityType, tenantId: tenantA, organizationId: organization, delayMs: 0 })
      expect(statements.filter(isBaseCount)).toHaveLength(2)
      await expect(snapshot(engine())).resolves.toEqual({ ...fresh, baseCount: 3 })
    } finally {
      optimizedSnapshot.release()
      gate.release()
    }
    await expect(earlierRead).resolves.toEqual(fresh)
    await expect(optimizedRead).resolves.toEqual(stale)
    expect(emitted).toHaveBeenCalledTimes(2)
    expect(statements.filter(isBaseCount)).toHaveLength(2)
    await bus.emitEvent('query_index.coverage.refresh', { entityType, tenantId: tenantA, organizationId: organization, delayMs: 0 })
    await expect(snapshot(engine())).resolves.toEqual({ ...fresh, baseCount: 3 })
  })

  it('keeps optimized missing coverage as a fallback even when the bus repairs the snapshot', async () => {
    process.env.OPTIMIZE_INDEX_COVERAGE_STATS = 'true'
    await sql`delete from entity_index_coverage`.execute(db)
    const em = makeEm()
    const bus = createEventBus({ resolve: () => em as never })
    const emitted = jest.fn()
    bus.on('query_index.coverage.refresh', emitted)
    bus.on('query_index.coverage.refresh', handleCoverageRefresh)
    const optimized = engine(em, bus)
    const scope = { tenantId: tenantA, organizationId: organization }

    await expect(optimized['resolveCoverageGap'](entityType, {}, scope)).resolves.toEqual({ scope: 'scoped' })
    expect(emitted).toHaveBeenCalledTimes(2)
    // The two events were delivered serially. Both retain their original recount behavior.
    expect(statements.filter(isBaseCount)).toHaveLength(2)
    await expect(snapshot(optimized)).resolves.toEqual(fresh)
  })

  it('keeps missing and distinct data scopes independent, and bypasses reuse for TTL zero and transactions', async () => {
    const otherEntity = 'example:coverage_fixture'
    await expect(Promise.all([
      snapshot(engine(), tenantA, organization, true),
      snapshot(engine(), tenantA, otherOrganization),
      snapshot(engine(), tenantB),
      engine()['getStoredCoverageSnapshot'](otherEntity, tenantA, organization, false),
    ])).resolves.toEqual([
      { ...fresh, baseCount: 3 }, { baseCount: 1, indexedCount: 0 }, { baseCount: 1, indexedCount: 0 },
      { baseCount: 2, indexedCount: 0 },
    ])
    expect(statements.filter(isBaseCount)).toHaveLength(4)

    process.env.QUERY_INDEX_COVERAGE_CACHE_MS = '0'
    await expect(snapshot(engine(), tenantA, organization, true)).resolves.toEqual({ ...fresh, baseCount: 3 })
    await expect(snapshot(engine(), tenantA, organization, true)).resolves.toEqual({ ...fresh, baseCount: 3 })
    expect(statements.filter(isBaseCount)).toHaveLength(6)

    process.env.QUERY_INDEX_COVERAGE_CACHE_MS = '300000'
    const gate = gateStatement(isBaseCount)
    const pooled = snapshot(engine())
    try {
      await gate.hit
      await db.transaction().execute(async (trx) => {
        await sql`insert into coverage_fixture (tenant_id, organization_id) values (${tenantA}, ${organization})`.execute(trx)
        await expect(snapshot(engine(makeEm(trx)))).resolves.toEqual({ ...fresh, baseCount: 3 })
      })
    } finally { gate.release() }
    await expect(pooled).resolves.toEqual(fresh)
    expect(statements.filter(isBaseCount)).toHaveLength(8)
  })

  it('keeps known pools independent even when they use the same database and scope', async () => {
    const pool = makePool()
    const otherDb = new Kysely<any>({ dialect: new PostgresDialect({ pool }), log })
    configureDatabasePool(pool, { id: 'other-runtime', purpose: 'runtime', tables: 'primary' })
    registerDatabasePoolExecutor(pool, otherDb)
    const otherSnapshot = gateStatement(isSnapshotRead)
    const other = snapshot(engine(makeEm(otherDb, otherDb)))
    await otherSnapshot.hit
    const gate = gateStatement(isBaseCount)
    const existing = snapshot(engine())
    try {
      await gate.hit
      otherSnapshot.release()
      await expect(other).resolves.toEqual(fresh)
      expect(statements.filter(isBaseCount)).toHaveLength(2)
    } finally {
      otherSnapshot.release()
      gate.release()
      await Promise.allSettled([existing, other])
      await otherDb.destroy()
    }
  })

  it('gives waiters the existing failure fallback and lets the next caller retry', async () => {
    const secondRead = gateStatement(isSnapshotRead)
    const second = snapshot(engine())
    await secondRead.hit
    const gate = gateStatement(isBaseCount, new Error('injected count failure'))
    const first = snapshot(engine())
    try {
      await gate.hit
      secondRead.release()
      // Let the second engine enter the refresh flight before rejecting its owner.
      await new Promise<void>((resolve) => setImmediate(resolve))
    } finally {
      secondRead.release()
      gate.release()
    }
    await expect(Promise.all([first, second])).resolves.toEqual([null, null])
    expect(statements.filter(isBaseCount)).toHaveLength(1)
    await expect(snapshot(engine())).resolves.toEqual(fresh)
    expect(statements.filter(isBaseCount)).toHaveLength(2)
  })

  it('uses the effective row visibility even for the same snapshot tuple', async () => {
    const role = `${schema}_reader`
    const contexts = new AsyncLocalStorage<DatabaseExecutionContext>()
    const pool = makePool()
    // Use a non-owner role and the same checkout-time GUC model as Tenant Boundaries.
    const guarded = new Kysely<any>({
      dialect: new PostgresDialect({ pool: {
        connect: async () => {
          const client = await pool.connect()
          try {
            await client.query(`set role ${role}`)
            await client.query("select set_config('om.test_tenant_id', $1, false)", [contexts.getStore()?.tenantId ?? ''])
            return client
          } catch (err) {
            client.release(true)
            throw err
          }
        },
        end: () => pool.end(),
      } }),
      log,
    })
    await admin.query(`
      create role ${role} nologin nobypassrls;
      grant usage on schema ${schema} to ${role};
      grant select, insert, update, delete on all tables in schema ${schema} to ${role};
      alter table ${schema}.coverage_fixture enable row level security;
      create policy tenant_boundary on ${schema}.coverage_fixture using (tenant_id::text = current_setting('om.test_tenant_id', true));
    `)
    // Reset the fixture registry before installing the adapter for this pool.
    delete globals[runtimeKey]
    registerDatabaseRuntimeAdapter({
      id: 'coverage-race-fixture', version: '1', configurationKey: 'coverage-race-fixture',
      configurePool: () => ({ ready: async () => undefined, dispose: () => undefined }),
      run: (context, callback) => contexts.run(context, callback),
      currentReadVisibilityKey: () => contexts.getStore()?.tenantId ?? undefined,
    })
    configureDatabasePool(pool, { id: 'guarded', purpose: 'runtime', tables: 'primary' })
    registerDatabasePoolExecutor(pool, guarded)
    const read = (tenantId: string) => runWithDatabaseExecutionContext({ kind: 'tenant', tenantId, source: 'api' },
      () => snapshot(engine(makeEm(guarded, guarded)), null),
    )
    try {
      const otherSnapshot = gateStatement(isSnapshotRead)
      const b = read(tenantB)
      await otherSnapshot.hit
      const firstCount = gateStatement(isBaseCount)
      const a = read(tenantA)
      try {
        await firstCount.hit
        otherSnapshot.release()
        await expect(b).resolves.toEqual({ baseCount: 1, indexedCount: 1 })
      } finally {
        otherSnapshot.release()
        firstCount.release()
      }
      await expect(a).resolves.toEqual({ baseCount: 2, indexedCount: 1 })
      expect(statements.filter(isBaseCount)).toHaveLength(2)

      // Tenant A captures the stale row and resumes after B refreshes the same
      // stored tuple. A must recount even though B's timestamp is now recent.
      await sql`update entity_index_coverage set refreshed_at = now() - interval '1 hour' where tenant_id is null`.execute(db)
      const staleRead = gateStatement(isSnapshotRead)
      const late = read(tenantA)
      try {
        await staleRead.hit
        await expect(read(tenantB)).resolves.toEqual({ baseCount: 1, indexedCount: 1 })
      } finally { staleRead.release() }
      await expect(late).resolves.toEqual({ baseCount: 2, indexedCount: 1 })
      expect(statements.filter(isBaseCount)).toHaveLength(4)
    } finally {
      await guarded.destroy()
      await admin.query(`drop owned by ${role}; drop role ${role}`)
    }
  })
})
