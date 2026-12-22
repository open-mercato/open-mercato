/**
 * Behavioural cover for the reindex orphan-token sweep (#6072) against a real PostgreSQL.
 *
 * The sibling `stale-orphan-tokens.test.ts` pins the SQL the sweep compiles; this suite pins
 * what PostgreSQL then does with it — `= / is null` across NULL scopes, the correlated
 * anti-join, `hashtext` partitioning and the non-fatal token-failure boundary are exactly the
 * places where a plausible-looking predicate silently deletes searchable tokens for live
 * records, and `search_tokens` backs every module's list search.
 *
 * Gated on OM_QUERY_INDEX_PG_URL (or the pre-existing OM_COUNT_CAP_PG_URL) — a throwaway
 * database, since the suite creates and drops its own tables. Run it with, for example:
 *
 *   docker run -d --rm --name om-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=om \
 *     -p 54372:5432 postgres:18-alpine
 *   OM_QUERY_INDEX_PG_URL=postgres://postgres:postgres@127.0.0.1:54372/om \
 *     yarn workspace @open-mercato/core jest stale-orphan-tokens.pg
 */
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { getActiveSearchTokenProvider } from '@open-mercato/shared/lib/search/tokenProvider'
import { createQueryIndexPrivacyHandler } from '../lib/privacy'
import { purgeOrphans } from '../lib/stale'
import { upsertIndexRow } from '../lib/indexer'
import { upsertIndexBatch } from '../lib/batch'
import { applyCoverageAdjustments, readCoverageSnapshot, writeCoverageCounts } from '../lib/coverage'
import {
  purgeIndexedRecords,
  type PurgeIndexedRecordsOptions,
} from '@open-mercato/core/modules/query_index/lib/purge-indexed-records'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_COUNT_CAP_PG_URL
const maybe = PG_URL ? describe : describe.skip

const ENTITY = 'orphancheck:todo'
const OTHER_ENTITY = 'orphancheck:other'
const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '44444444-4444-4444-8444-444444444444'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const STARTED_AT = new Date('2026-09-01T00:00:00Z')
const BEFORE = new Date('2026-08-01T00:00:00Z')
const AFTER = new Date('2026-09-02T00:00:00Z')

const BASE = { entityType: ENTITY, partitionIndex: null, partitionCount: null, startedAt: STARTED_AT }

maybe('purgeOrphans orphan-token sweep against PostgreSQL', () => {
  jest.setTimeout(60_000)
  let db: Kysely<any>
  let adminPool: { query: (sqlText: string) => Promise<unknown>; end: () => Promise<void> } | undefined
  let schemaName: string | undefined

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Pool } = require('pg')
    schemaName = `om_test_orphans_${randomUUID().replace(/-/g, '')}`
    adminPool = new Pool({ connectionString: PG_URL })
    await adminPool!.query(`create schema "${schemaName}"`)
    const scopedUrl = new URL(PG_URL!)
    const connectionOptions = scopedUrl.searchParams.get('options')
    scopedUrl.searchParams.set('options', [connectionOptions, `-c search_path=${schemaName}`].filter(Boolean).join(' '))
    db = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: scopedUrl.toString() }),
      }),
    })
    await sql`create table entity_indexes (
      id uuid primary key default gen_random_uuid(),
      entity_type text not null,
      entity_id text not null,
      organization_id uuid,
      tenant_id uuid,
      doc jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      deleted_at timestamptz
    )`.execute(db)
    await sql`create table search_tokens (
      id uuid primary key default gen_random_uuid(),
      entity_type text not null,
      entity_id text not null,
      organization_id uuid,
      tenant_id uuid,
      field text not null,
      token_hash text not null,
      token text,
      created_at timestamptz not null default now()
    )`.execute(db)
    await sql`create table retained_fixtures (
      id text primary key,
      tenant_id uuid,
      organization_id uuid,
      deleted_at timestamptz
    )`.execute(db)
    await sql`create table entity_index_coverage (
      id uuid primary key default gen_random_uuid(),
      entity_type text not null,
      tenant_id uuid,
      organization_id uuid,
      with_deleted boolean not null,
      base_count integer not null,
      indexed_count integer not null,
      vector_indexed_count integer not null,
      refreshed_at timestamptz,
      unique (entity_type, tenant_id, organization_id, with_deleted)
    )`.execute(db)
  })

  afterAll(async () => {
    await db?.destroy()
    if (adminPool && schemaName) {
      await adminPool.query(`drop schema if exists "${schemaName}" cascade`)
      await adminPool.end()
    }
  })

  beforeEach(async () => {
    await sql`truncate table entity_indexes, search_tokens, entity_index_coverage, retained_fixtures`.execute(db)
  })

  type Scope = { tenantId?: string | null; organizationId?: string | null }

  const addProjection = async (
    recordId: string,
    scope: Scope,
    options?: { updatedAt?: Date; deletedAt?: Date; entityType?: string },
  ) => {
    await sql`insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, updated_at, deleted_at)
      values (
        ${options?.entityType ?? ENTITY},
        ${recordId},
        ${scope.organizationId ?? null}::uuid,
        ${scope.tenantId ?? null}::uuid,
        ${options?.updatedAt ?? BEFORE},
        ${options?.deletedAt ?? null}
      )`.execute(db)
  }

  const addToken = async (
    recordId: string,
    scope: Scope,
    options?: { createdAt?: Date; entityType?: string },
  ) => {
    await sql`insert into search_tokens (entity_type, entity_id, organization_id, tenant_id, field, token_hash, created_at)
      values (
        ${options?.entityType ?? ENTITY},
        ${recordId},
        ${scope.organizationId ?? null}::uuid,
        ${scope.tenantId ?? null}::uuid,
        'name',
        ${`hash-${recordId}`},
        ${options?.createdAt ?? BEFORE}
      )`.execute(db)
  }

  const tokenIds = async (): Promise<string[]> => {
    const rows = await sql<{ entity_id: string }>`
      select entity_id from search_tokens order by entity_type, entity_id
    `.execute(db)
    return rows.rows.map((row) => row.entity_id)
  }

  const makeEntityManager = (executor: Kysely<unknown>) => ({
    getKysely: () => executor,
    getMetadata: () => ({ getAll: () => [{ className: 'Todo', tableName: 'retained_fixtures' }] }),
  }) as unknown as EntityManager

  it('purges known IDs atomically and invalidates their coverage without touching unrelated data', async () => {
    const target = { entityType: ENTITY, tenantId: TENANT, organizationId: ORG_A }
    const siblingOrg = { ...target, organizationId: ORG_B }
    const siblingTenant = { ...target, tenantId: OTHER_TENANT }
    const siblingEntity = { ...target, entityType: OTHER_ENTITY }
    const orgRollup = { ...target, organizationId: null }
    const tenantRollup = { ...target, tenantId: null }
    const global = { ...orgRollup, tenantId: null }
    const targetId = randomUUID()
    const orphanId = randomUUID()
    const retainedId = randomUUID()
    const em = makeEntityManager(db)

    for (const scope of [target, siblingOrg, siblingTenant, siblingEntity]) {
      await addProjection(targetId, scope, { entityType: scope.entityType, deletedAt: BEFORE })
      await addToken(targetId, scope, { entityType: scope.entityType })
    }
    await addProjection(retainedId, target)
    await addToken(retainedId, target)
    await addToken(orphanId, target)
    await sql`insert into retained_fixtures (id, tenant_id, organization_id)
      values (${targetId}, ${TENANT}, ${ORG_A})`.execute(db)
    for (const scope of [target, siblingOrg, siblingTenant, siblingEntity, orgRollup, tenantRollup, global]) {
      for (const withDeleted of [false, true]) {
        await writeCoverageCounts(em, { ...scope, withDeleted }, { baseCount: 1, indexedCount: 1 })
      }
    }

    const recordIds = [targetId, orphanId, targetId]
    const abort = new Error('Abort synthetic cleanup')
    await expect(db.transaction().execute(async (trx) => {
      await trx.deleteFrom('retained_fixtures').where('id', '=', targetId).execute()
      await purgeIndexedRecords(em, { ...target, recordIds, trx })
      expect(await readCoverageSnapshot(trx, target)).toBeNull()
      throw abort
    })).rejects.toBe(abort)
    expect(await tokenIds()).toContain(orphanId)
    expect(await readCoverageSnapshot(db, target)).not.toBeNull()
    expect(await db.selectFrom('retained_fixtures').select('id').execute()).toEqual([{ id: targetId }])

    await db.transaction().execute(async (trx) => {
      await trx.deleteFrom('retained_fixtures').where('id', '=', targetId).execute()
      await purgeIndexedRecords(makeEntityManager(trx), { ...target, recordIds })
    })
    await purgeIndexedRecords(em, { ...target, recordIds })

    for (const table of ['entity_indexes', 'search_tokens']) {
      const remaining = await db.selectFrom(table).select(['entity_id', 'entity_type', 'tenant_id', 'organization_id']).execute()
      expect(remaining).toHaveLength(4)
      expect(remaining).toEqual(expect.arrayContaining([
        ...[siblingOrg, siblingTenant, siblingEntity].map((scope) => ({
          entity_id: targetId,
          entity_type: scope.entityType,
          tenant_id: scope.tenantId,
          organization_id: scope.organizationId,
        })),
        { entity_id: retainedId, entity_type: ENTITY, tenant_id: TENANT, organization_id: ORG_A },
      ]))
    }
    for (const withDeleted of [false, true]) {
      for (const scope of [target, orgRollup, tenantRollup, global]) {
        expect(await readCoverageSnapshot(db, { ...scope, withDeleted })).toBeNull()
      }
      for (const scope of [siblingOrg, siblingTenant, siblingEntity]) {
        expect(await readCoverageSnapshot(db, { ...scope, withDeleted })).not.toBeNull()
      }
    }
  })

  it('treats a NULL organization as an exact projection and token scope', async () => {
    const scope = { entityType: ENTITY, tenantId: TENANT, organizationId: null }
    const sibling = { ...scope, organizationId: ORG_A }
    const recordId = randomUUID()
    for (const entry of [scope, sibling]) {
      await addProjection(recordId, entry)
      await addToken(recordId, entry)
    }

    const em = makeEntityManager(db)
    await purgeIndexedRecords(em, { ...scope, recordIds: [] })
    expect(await tokenIds()).toHaveLength(2)
    const missingOrg = { entityType: ENTITY, tenantId: TENANT, recordIds: [recordId] }
    await expect(purgeIndexedRecords(em, missingOrg as PurgeIndexedRecordsOptions)).rejects.toThrow()
    expect(await tokenIds()).toHaveLength(2)
    await purgeIndexedRecords(em, { ...scope, recordIds: [recordId] })

    for (const table of ['entity_indexes', 'search_tokens']) {
      expect(await db.selectFrom(table).select('organization_id').execute())
        .toEqual([{ organization_id: ORG_A }])
    }
  })

  it('recounts persisted source and projection totals instead of seeding from a delta', async () => {
    const scope = { entityType: ENTITY, tenantId: TENANT, organizationId: ORG_A }
    const em = makeEntityManager(db)
    const first = randomUUID()
    const second = randomUUID()
    const third = randomUUID()
    for (const id of [first, second]) {
      await sql`insert into retained_fixtures (id, tenant_id, organization_id)
        values (${id}, ${TENANT}, ${ORG_A})`.execute(db)
    }
    await addProjection(first, scope)
    await db.transaction().execute(async (trx) => {
      await sql`insert into retained_fixtures (id, tenant_id, organization_id)
        values (${third}, ${TENANT}, ${ORG_A})`.execute(trx)
      await applyCoverageAdjustments(em, [{ ...scope, deltaBase: 1, deltaIndex: 1 }], { trx })
      expect(await readCoverageSnapshot(trx, scope)).toMatchObject({ baseCount: 3, indexedCount: 1 })
    })
    expect(await readCoverageSnapshot(db, scope)).toMatchObject({ baseCount: 3, indexedCount: 1 })
  })

  it('purges compact_v2 tokens in hash-sorted shadow lock order without deadlocking concurrent batch lockers', async () => {
    const { Pool } = require('pg')
    const compactSchema = `om_test_compact_${randomUUID().replace(/-/g, '')}`
    await adminPool!.query(`create schema "${compactSchema}"`)
    const scopedUrl = new URL(PG_URL!)
    const connectionOptions = scopedUrl.searchParams.get('options')
    scopedUrl.searchParams.set('options', [connectionOptions, `-c search_path=${compactSchema}`].filter(Boolean).join(' '))
    const compactDb = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: scopedUrl.toString(), max: 4 }),
      }),
    })
    const provider = getActiveSearchTokenProvider()
    provider.invalidateAllSchemaCaches()
    try {
      await sql`create table entity_indexes (
        id uuid primary key default gen_random_uuid(),
        entity_type text not null,
        entity_id text not null,
        organization_id uuid,
        tenant_id uuid,
        doc jsonb not null default '{}'::jsonb,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        deleted_at timestamptz
      )`.execute(compactDb)
      await sql`create table search_token_entity_types (
        id smallint generated by default as identity primary key,
        name text not null unique,
        created_at timestamptz not null default now()
      )`.execute(compactDb)
      await sql`create table search_token_fields (
        id integer generated by default as identity primary key,
        name text not null unique,
        created_at timestamptz not null default now()
      )`.execute(compactDb)
      await sql`create table search_tokens (
        token_hash bytea not null,
        tenant_id uuid,
        organization_id uuid,
        entity_id uuid not null,
        entity_type smallint not null,
        field integer not null,
        key_version smallint not null default 0,
        created_at timestamptz not null default now()
      )`.execute(compactDb)
      await sql`create table entity_index_coverage (
        id uuid primary key default gen_random_uuid(),
        entity_type text not null,
        tenant_id uuid,
        organization_id uuid,
        with_deleted boolean not null,
        base_count integer not null,
        indexed_count integer not null,
        vector_indexed_count integer not null,
        refreshed_at timestamptz,
        unique (entity_type, tenant_id, organization_id, with_deleted)
      )`.execute(compactDb)

      const entityTypeRow = await sql<{ id: number }>`
        insert into search_token_entity_types (name) values (${ENTITY}) returning id
      `.execute(compactDb)
      const entityTypeId = entityTypeRow.rows[0]!.id
      const fieldRow = await sql<{ id: number }>`
        insert into search_token_fields (name) values ('name') returning id
      `.execute(compactDb)
      const fieldId = fieldRow.rows[0]!.id

      // Find two UUIDs where lexical order (idA < idB) opposes hashtextextended order (hashA > hashB).
      let idA = ''
      let idB = ''
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const pair = [randomUUID(), randomUUID()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        const hashes = await sql<{ a: string; b: string }>`
          select hashtextextended(${`om:st:${ENTITY}:${pair[0]}`}, 0)::text as a,
                 hashtextextended(${`om:st:${ENTITY}:${pair[1]}`}, 0)::text as b
        `.execute(compactDb)
        if (BigInt(hashes.rows[0]!.a) > BigInt(hashes.rows[0]!.b)) {
          idA = pair[0]!
          idB = pair[1]!
          break
        }
      }
      expect(idA).not.toBe('')
      expect(idB).not.toBe('')

      const retainedId = randomUUID()
      const target = { entityType: ENTITY, tenantId: TENANT, organizationId: ORG_A }
      for (const [recordId, orgId] of [
        [idA, ORG_A],
        [idB, ORG_A],
        [idA, ORG_B],
        [retainedId, ORG_A],
      ] as const) {
        await sql`insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id)
          values (${ENTITY}, ${recordId}, ${orgId}::uuid, ${TENANT}::uuid)`.execute(compactDb)
        await sql`insert into search_tokens (token_hash, tenant_id, organization_id, entity_id, entity_type, field, key_version)
          values (decode('01020304', 'hex'), ${TENANT}::uuid, ${orgId}::uuid, ${recordId}::uuid, ${entityTypeId}, ${fieldId}, 1)`.execute(compactDb)
      }
      const em = makeEntityManager(compactDb)
      await writeCoverageCounts(em, { ...target, withDeleted: false }, { baseCount: 3, indexedCount: 3 })

      // Simulate a concurrent batch writer that acquires shadow locks in hashtextextended ASC order
      // (idB first, then idA). Because purgeIndexedRecords also pre-locks in hash order, it waits
      // on idB BEFORE taking idA, so the batch writer can still acquire idA with zero deadlock.
      let releaseBatch!: () => void
      const batchGate = new Promise<void>((resolve) => { releaseBatch = resolve })
      let batchLockedB!: () => void
      const batchReady = new Promise<void>((resolve) => { batchLockedB = resolve })

      const batchTx = compactDb.transaction().execute(async (trx) => {
        await provider.postgresSupport!.acquireShadowLock(trx, ENTITY, idB)
        batchLockedB()
        await batchGate
        await provider.postgresSupport!.acquireShadowLock(trx, ENTITY, idA)
      })
      await batchReady

      const purgePromise = purgeIndexedRecords(em, { ...target, recordIds: [idA, idB] })
      // Wait briefly so purgeIndexedRecords reaches the idB lock wait before batchTx requests idA.
      await new Promise((resolve) => setTimeout(resolve, 100))
      releaseBatch()

      await Promise.all([batchTx, purgePromise])

      const remainingTokens = await sql<{ entity_id: string; organization_id: string }>`
        select entity_id::text, organization_id::text from search_tokens order by entity_id, organization_id
      `.execute(compactDb)
      expect(remainingTokens.rows).toEqual(expect.arrayContaining([
        { entity_id: idA, organization_id: ORG_B },
        { entity_id: retainedId, organization_id: ORG_A },
      ]))
      expect(remainingTokens.rows).toHaveLength(2)
      expect(await readCoverageSnapshot(compactDb, target)).toBeNull()
    } finally {
      provider.invalidateAllSchemaCaches()
      await compactDb.destroy()
      await adminPool!.query(`drop schema if exists "${compactSchema}" cascade`)
    }
  })

  it('recounts a missing snapshot inside a transaction without aborting when vector_search fails', async () => {
    const { Pool } = require('pg')
    const vectorSchema = `om_test_vec_${randomUUID().replace(/-/g, '')}`
    await adminPool!.query(`create schema "${vectorSchema}"`)
    const scopedUrl = new URL(PG_URL!)
    const connectionOptions = scopedUrl.searchParams.get('options')
    scopedUrl.searchParams.set('options', [connectionOptions, `-c search_path=${vectorSchema}`].filter(Boolean).join(' '))
    const vecDb = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: scopedUrl.toString() }),
      }),
    })
    try {
      await sql`create table entity_indexes (
        id uuid primary key default gen_random_uuid(),
        entity_type text not null,
        entity_id text not null,
        organization_id uuid,
        tenant_id uuid,
        deleted_at timestamptz
      )`.execute(vecDb)
      await sql`create table retained_fixtures (
        id text primary key,
        tenant_id uuid,
        organization_id uuid,
        deleted_at timestamptz
      )`.execute(vecDb)
      await sql`create table entity_index_coverage (
        id uuid primary key default gen_random_uuid(),
        entity_type text not null,
        tenant_id uuid,
        organization_id uuid,
        with_deleted boolean not null,
        base_count integer not null,
        indexed_count integer not null,
        vector_indexed_count integer not null,
        refreshed_at timestamptz,
        unique (entity_type, tenant_id, organization_id, with_deleted)
      )`.execute(vecDb)
      // Table exposes entity_id so tableHasColumn succeeds, but lacks organization_id so vectorQuery throws.
      await sql`create table vector_search (entity_id text not null, tenant_id uuid)`.execute(vecDb)

      const scope = { entityType: ENTITY, tenantId: TENANT, organizationId: ORG_A }
      const recId = randomUUID()
      await sql`insert into retained_fixtures (id, tenant_id, organization_id)
        values (${recId}, ${TENANT}::uuid, ${ORG_A}::uuid)`.execute(vecDb)
      await sql`insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id)
        values (${ENTITY}, ${recId}, ${ORG_A}::uuid, ${TENANT}::uuid)`.execute(vecDb)

      await jest.isolateModulesAsync(async () => {
        const freshCoverage = await import('../lib/coverage')
        const em = makeEntityManager(vecDb)
        await vecDb.transaction().execute(async (trx) => {
          await freshCoverage.applyCoverageAdjustments(em, [{ ...scope, deltaBase: 1, deltaIndex: 1 }], { trx })
          expect(await freshCoverage.readCoverageSnapshot(trx, scope)).toMatchObject({ baseCount: 1, indexedCount: 1 })
        })
        expect(await freshCoverage.readCoverageSnapshot(vecDb, scope)).toMatchObject({ baseCount: 1, indexedCount: 1 })
      })
    } finally {
      await vecDb.destroy()
      await adminPool!.query(`drop schema if exists "${vectorSchema}" cascade`)
    }
  })

  it('clears only the revisited projection and tokens for a configured exclusion', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_QUERY_INDEX_ENTITY_BLOCKLIST: ENTITY,
    })
    try {
      const targetId = randomUUID()
      const targetScope = { tenantId: TENANT, organizationId: ORG_A }
      const siblingScope = { tenantId: OTHER_TENANT, organizationId: ORG_B }
      await addProjection(targetId, targetScope)
      await addToken(targetId, targetScope)
      await addProjection(targetId, siblingScope)
      await addToken(targetId, siblingScope)
      await addProjection(targetId, targetScope, { entityType: OTHER_ENTITY })
      await addToken(targetId, targetScope, { entityType: OTHER_ENTITY })

      const em = { getKysely: () => db } as unknown as EntityManager
      await expect(upsertIndexRow(em, { entityType: ENTITY, recordId: targetId, ...targetScope }))
        .resolves.toMatchObject({ doc: null, existed: true })
      await upsertIndexBatch(db, ENTITY, [{ id: targetId, title: 'Sample title' }], {
        orgId: ORG_A,
        tenantId: TENANT,
      })

      const projections = await sql`select entity_type, tenant_id, organization_id from entity_indexes`.execute(db)
      const tokens = await sql`select entity_type, tenant_id, organization_id from search_tokens`.execute(db)
      const untouchedScopes = [
        { entity_type: ENTITY, tenant_id: OTHER_TENANT, organization_id: ORG_B },
        { entity_type: OTHER_ENTITY, tenant_id: TENANT, organization_id: ORG_A },
      ]
      expect(projections.rows).toHaveLength(2)
      expect(projections.rows).toEqual(expect.arrayContaining(untouchedScopes))
      expect(tokens.rows).toHaveLength(2)
      expect(tokens.rows).toEqual(expect.arrayContaining(untouchedScopes))
    } finally {
      environment.restore()
    }
  })

  const projectionIds = async (): Promise<string[]> => {
    const rows = await sql<{ entity_id: string }>`
      select entity_id from entity_indexes order by entity_type, entity_id
    `.execute(db)
    return rows.rows.map((row) => row.entity_id)
  }

  it('erases scoped orphan tokens with only the Query Index privacy driver', async () => {
    const recordId = randomUUID()
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    const ref = { entityType: ENTITY, recordId, organizationId: ORG_A }
    await addToken(recordId, scope)
    await addToken(recordId, { ...scope, organizationId: ORG_B })
    await addToken(recordId, { ...scope, tenantId: OTHER_TENANT })
    await addToken(recordId, scope, { entityType: OTHER_ENTITY })
    expect(await projectionIds()).toEqual([])

    const handler = createQueryIndexPrivacyHandler({ getKysely: () => db } as EntityManager)
    const result = await handler.postErase({
      scope,
      mode: 'hard_delete',
      subjects: [],
      touchedRefs: [ref],
      deletedRefs: [ref],
      anonymizedRefs: [],
      filesToDelete: [],
    }, { dryRun: false })

    expect(result).toMatchObject({ deleted: 1, pending: null })
    const { rows } = await sql<{ entity_type: string; tenant_id: string; organization_id: string }>`
      select entity_type, tenant_id, organization_id from search_tokens where entity_id = ${recordId}
    `.execute(db)
    expect(rows).toHaveLength(3)
    expect(rows).toEqual(expect.arrayContaining([
      { entity_type: ENTITY, tenant_id: TENANT, organization_id: ORG_B },
      { entity_type: ENTITY, tenant_id: OTHER_TENANT, organization_id: ORG_A },
      { entity_type: OTHER_ENTITY, tenant_id: TENANT, organization_id: ORG_A },
    ]))
  })

  it('removes tokens whose projection the same run just purged', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addProjection('gone', scope)
    await addToken('gone', scope)

    await purgeOrphans(db, { ...BASE, ...scope })

    expect(await projectionIds()).toEqual([])
    expect(await tokenIds()).toEqual([])
  })

  it('removes historical token-only orphans that never had a projection', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addToken('never-had-one', scope)

    await purgeOrphans(db, { ...BASE, ...scope })

    expect(await tokenIds()).toEqual([])
  })

  // The regression the timestamp-only sweep would cause. `replaceSearchTokensForBatch`
  // returns early for a record whose tokens are unchanged, so a perfectly current record
  // carries tokens older than the run that just refreshed its projection.
  it('keeps tokens of a covered record whose tokens predate the run', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addProjection('live', scope, { updatedAt: AFTER })
    await addToken('live', scope, { createdAt: BEFORE })

    await purgeOrphans(db, { ...BASE, ...scope })

    expect(await projectionIds()).toEqual(['live'])
    expect(await tokenIds()).toEqual(['live'])
  })

  it('keeps tokens whose projection is only soft-deleted', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addProjection('soft', scope, { updatedAt: AFTER, deletedAt: AFTER })
    await addToken('soft', scope)

    await purgeOrphans(db, { ...BASE, ...scope })

    expect(await tokenIds()).toEqual(['soft'])
  })

  it('leaves another organization untouched', async () => {
    await addToken('orphan-a', { tenantId: TENANT, organizationId: ORG_A })
    await addToken('orphan-b', { tenantId: TENANT, organizationId: ORG_B })

    await purgeOrphans(db, { ...BASE, tenantId: TENANT, organizationId: ORG_A })

    expect(await tokenIds()).toEqual(['orphan-b'])
  })

  it('leaves another tenant untouched', async () => {
    await addToken('orphan-t1', { tenantId: TENANT })
    await addToken('orphan-t2', { tenantId: OTHER_TENANT })

    await purgeOrphans(db, { ...BASE, tenantId: TENANT })

    expect(await tokenIds()).toEqual(['orphan-t2'])
  })

  it('leaves another entity type untouched', async () => {
    await addToken('orphan', { tenantId: TENANT, organizationId: ORG_A })
    await addToken('orphan', { tenantId: TENANT, organizationId: ORG_A }, { entityType: OTHER_ENTITY })

    await purgeOrphans(db, { ...BASE, tenantId: TENANT, organizationId: ORG_A })

    expect((await sql<{ entity_type: string }>`select entity_type from search_tokens`.execute(db)).rows)
      .toEqual([{ entity_type: OTHER_ENTITY }])
  })

  // An explicit null scope addresses the global rows; it must not reach a scoped row, and a
  // scoped run must not reach the global one.
  it('treats an explicit null scope as its own partition of the table', async () => {
    await addToken('global', { tenantId: null, organizationId: null })
    await addToken('scoped', { tenantId: TENANT, organizationId: ORG_A })

    await purgeOrphans(db, { ...BASE, tenantId: null, organizationId: null })

    expect(await tokenIds()).toEqual(['scoped'])
  })

  it('sweeps every scope when the scope is omitted', async () => {
    await addToken('global', { tenantId: null, organizationId: null })
    await addToken('scoped', { tenantId: TENANT, organizationId: ORG_A })

    await purgeOrphans(db, { ...BASE })

    expect(await tokenIds()).toEqual([])
  })

  it('preserves tokens for records the run failed to write', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addToken('failed', scope)
    await addToken('dropped', scope)

    await purgeOrphans(db, { ...BASE, ...scope, excludeRecordIds: ['failed'] })

    expect(await tokenIds()).toEqual(['failed'])
  })

  // A batch writes tokens before the matching projection, so a concurrent writer can leave a
  // token that momentarily has no presenter. The cutoff keeps the sweep off it.
  it('preserves tokens written at or after the run started', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addToken('concurrent', scope, { createdAt: AFTER })
    await addToken('stale', scope, { createdAt: BEFORE })

    await purgeOrphans(db, { ...BASE, ...scope })

    expect(await tokenIds()).toEqual(['concurrent'])
  })

  it('restricts the sweep to the partition being rebuilt', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    const ids = ['rec-1', 'rec-2', 'rec-3', 'rec-4', 'rec-5', 'rec-6']
    for (const id of ids) await addToken(id, scope)

    const partitioned = await sql<{ entity_id: string; part: number }>`
      select entity_id, mod(abs(hashtext(entity_id::text)), 3) as part from search_tokens
    `.execute(db)
    const inPartitionZero = partitioned.rows.filter((row) => Number(row.part) === 0).map((row) => row.entity_id)
    const outsidePartitionZero = partitioned.rows.filter((row) => Number(row.part) !== 0).map((row) => row.entity_id)
    // A fixture that lands entirely on one side would assert nothing about partitioning.
    expect(inPartitionZero.length).toBeGreaterThan(0)
    expect(outsidePartitionZero.length).toBeGreaterThan(0)

    await purgeOrphans(db, { ...BASE, ...scope, partitionIndex: 0, partitionCount: 3 })

    expect((await tokenIds()).sort()).toEqual(outsidePartitionZero.sort())
  })

  it('is idempotent across repeated runs', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addProjection('live', scope, { updatedAt: AFTER })
    await addToken('live', scope)
    await addToken('orphan', scope)

    await purgeOrphans(db, { ...BASE, ...scope })
    const afterFirst = await tokenIds()
    await purgeOrphans(db, { ...BASE, ...scope })

    expect(afterFirst).toEqual(['live'])
    expect(await tokenIds()).toEqual(afterFirst)
  })

  // A database migrated past `entity_indexes` but not yet past `search_tokens` is the ordinary
  // rolling-deploy window; the purge must still do its projection half there.
  it('purges projections when search_tokens does not exist', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addProjection('gone', scope)
    await sql`drop table ${sql.id(schemaName!, 'search_tokens')}`.execute(db)

    try {
      await expect(purgeOrphans(db, { ...BASE, ...scope })).resolves.toBeUndefined()
      expect(await projectionIds()).toEqual([])
    } finally {
      await sql`create table search_tokens (
        id uuid primary key default gen_random_uuid(),
        entity_type text not null,
        entity_id text not null,
        organization_id uuid,
        tenant_id uuid,
        field text not null,
        token_hash text not null,
        token text,
        created_at timestamptz not null default now()
      )`.execute(db)
    }
  })

  // A failing token delete must not take the projection purge — or the whole reindex job —
  // down with it. `reindexer.ts` does not guard this call, so a throw here fails a rebuild
  // whose projections all wrote successfully; leftover orphan tokens are merely the pre-fix
  // steady state and the next run sweeps them.
  it('keeps the committed projection purge when the token delete fails', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await addProjection('gone', scope)
    await addToken('gone', scope)
    await sql`create function orphancheck_block_delete() returns trigger as $$
      begin raise exception 'token delete blocked'; end;
    $$ language plpgsql`.execute(db)
    await sql`create trigger orphancheck_block_delete before delete on search_tokens
      for each row execute function orphancheck_block_delete()`.execute(db)

    try {
      await expect(purgeOrphans(db, { ...BASE, ...scope })).resolves.toBeUndefined()
      expect(await projectionIds()).toEqual([])
      expect(await tokenIds()).toEqual(['gone'])
    } finally {
      await sql`drop trigger orphancheck_block_delete on search_tokens`.execute(db)
      await sql`drop function orphancheck_block_delete()`.execute(db)
    }
  })

  // Why the sweep's scope predicates are spelled `= / is null` rather than the projection
  // sweep's `is not distinct from`. What separates them is not whether the index is touched —
  // all three spellings scan it — but how much of it the scan can use as an `Index Cond`:
  // `=` and `is null` push all three columns down, while `is not distinct from` can only
  // index the `entity_type` prefix and re-checks tenant and organization as a row `Filter`.
  // On `search_tokens` (records × fields × tokens) that is the difference between reading one
  // tenant's slice and reading every tenant's, which is what `availability.ts` already had to
  // learn on this table (#4723). `enable_seqscan = off` keeps the assertion about what the
  // index *can* do rather than what the planner prefers at this fixture's size; the setting
  // and the EXPLAIN share one pinned connection.
  //
  // This one characterises PostgreSQL, not `purgeOrphans` — it EXPLAINs the two spellings
  // directly, so it would keep passing if the sweep regressed to the null-safe form. The
  // regression guard for that is `stale-orphan-tokens.test.ts`, which reads the SQL the
  // function actually compiles and runs in CI. This test exists to keep the *reason* for the
  // spelling verifiable instead of folklore.
  it('indexes the whole scope with = / is null, and only entity_type with is not distinct from', async () => {
    const scope = { tenantId: TENANT, organizationId: ORG_A }
    await sql`create index if not exists search_tokens_presence_idx
      on search_tokens (entity_type, tenant_id, organization_id)`.execute(db)
    for (let i = 0; i < 50; i += 1) {
      await addToken(`rec-${i}`, i % 2 === 0 ? scope : { tenantId: OTHER_TENANT, organizationId: ORG_B })
    }
    await sql`analyze search_tokens`.execute(db)

    const indexCondOf = (plan: string): string =>
      plan.split('\n').find((line) => line.includes('Index Cond:')) ?? ''

    try {
      const plans = await db.transaction().execute(async (trx) => {
        await sql`set local enable_seqscan = off`.execute(trx)
        const run = async (query: ReturnType<typeof sql<{ 'QUERY PLAN': string }>>) =>
          (await query.execute(trx)).rows.map((row) => row['QUERY PLAN']).join('\n')
        return {
          equals: await run(sql<{ 'QUERY PLAN': string }>`
            explain delete from search_tokens
            where entity_type = ${ENTITY}
              and tenant_id = ${TENANT}::uuid
              and organization_id = ${ORG_A}::uuid
          `),
          isNull: await run(sql<{ 'QUERY PLAN': string }>`
            explain delete from search_tokens
            where entity_type = ${ENTITY}
              and tenant_id is null
              and organization_id is null
          `),
          nullSafe: await run(sql<{ 'QUERY PLAN': string }>`
            explain delete from search_tokens
            where entity_type = ${ENTITY}
              and tenant_id is not distinct from ${TENANT}::uuid
              and organization_id is not distinct from ${ORG_A}::uuid
          `),
        }
      })

      // The scoped path this change is for.
      expect(indexCondOf(plans.equals)).toContain('tenant_id')
      expect(indexCondOf(plans.equals)).toContain('organization_id')
      // The explicit-null scope path takes the same benefit.
      expect(indexCondOf(plans.isNull)).toContain('tenant_id IS NULL')
      expect(indexCondOf(plans.isNull)).toContain('organization_id IS NULL')
      // The finding: the null-safe spelling degrades to the entity_type prefix alone.
      expect(indexCondOf(plans.nullSafe)).toContain('entity_type')
      expect(indexCondOf(plans.nullSafe)).not.toContain('tenant_id')
      expect(indexCondOf(plans.nullSafe)).not.toContain('organization_id')
      expect(plans.nullSafe).toMatch(/Filter:.*tenant_id/)
    } finally {
      await sql`drop index if exists search_tokens_presence_idx`.execute(db)
    }
  })
})
