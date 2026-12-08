import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Pool } from 'pg'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { queryExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'
import { SortDir, type QueryEngine, type QueryOptions } from '@open-mercato/shared/lib/query/types'
import { HybridQueryEngine } from '../lib/engine'

const databaseUrl = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_COUNT_CAP_PG_URL
const postgresSuite = databaseUrl ? describe : describe.skip
const tableEntity = 'auth:user'
const documentEntity = 'export_check:document'
const tenantId = randomUUID()
const visibleOrgs = [randomUUID(), randomUUID()]
const matchedRows = 50_000
const pageSize = 1_000
const idForPosition = (position: number) => `00000000-0000-4000-8000-${String(position).padStart(12, '0')}`

type FixtureRow = { id: string; title: string }

postgresSuite('scoped export continuations through PostgreSQL', () => {
  jest.setTimeout(60_000)

  let adminDb: Kysely<Record<string, never>>
  let db: Kysely<Record<string, never>>
  const schema = `export_check_${randomUUID().replaceAll('-', '')}`
  const queryLog: string[] = []
  const countStatements = () => queryLog.filter((statement) => /^select count\(\*\) as "count"/.test(statement))
  const originalCountCap = process.env.OM_LIST_COUNT_CAP
  const originalSortCap = process.env.OM_ENCRYPTED_SORT_MAX_ROWS

  beforeAll(async () => {
    adminDb = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl }) }) })
    await sql`create schema ${sql.id(schema)}`.execute(adminDb)
    db = new Kysely({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` }) }),
      log: (event) => { if (event.level === 'query') queryLog.push(event.query.sql) },
    })
    await sql`create table users (
      id uuid primary key, tenant_id uuid not null, organization_id uuid, deleted_at timestamptz, title text not null, marker text not null
    )`.execute(db)
    await sql`create table custom_entities (id serial primary key, entity_id text, is_active boolean)`.execute(db)
    await sql`create table custom_entities_storage (
      entity_type text not null, entity_id text not null, tenant_id uuid not null, organization_id uuid, deleted_at timestamptz, doc jsonb
    )`.execute(db)
    await sql`create table entity_indexes (
      id uuid primary key, entity_type text, entity_id text, tenant_id uuid, organization_id uuid, deleted_at timestamptz, doc jsonb
    )`.execute(db)
    await sql`create table custom_field_defs (
      entity_id text, key text, kind text, tenant_id uuid, organization_id uuid, config_json jsonb, updated_at timestamptz, deleted_at timestamptz, is_active boolean
    )`.execute(db)
    await sql`insert into users (id, tenant_id, organization_id, deleted_at, title, marker)
      select ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
        case when n = ${matchedRows + 1} then ${randomUUID()}::uuid else ${tenantId}::uuid end,
        case when n = ${matchedRows + 2} then ${randomUUID()}::uuid
          when n % 2 = 0 then ${visibleOrgs[0]}::uuid else ${visibleOrgs[1]}::uuid end,
        case when n = ${matchedRows + 3} then now() end, 'Title ' || n,
        case when n = ${matchedRows + 4} then 'filtered' else 'included' end
      from generate_series(1, ${matchedRows + 4}) as n`.execute(db)
    await sql`insert into custom_entities_storage (entity_type, entity_id, tenant_id, organization_id, deleted_at, doc)
      select ${documentEntity}, id::text, tenant_id, organization_id, deleted_at, jsonb_build_object('title', title, 'marker', marker)
      from users`.execute(db)
    await sql`create index export_document_order on custom_entities_storage (entity_type, tenant_id, entity_id)`.execute(db)
    await sql`insert into custom_field_defs (entity_id, key, kind, tenant_id, config_json, is_active)
      values (${documentEntity}, 'title', 'text', ${tenantId}::uuid, '{"encrypted":true}', true)`.execute(db)
  })

  afterEach(() => {
    if (originalCountCap === undefined) delete process.env.OM_LIST_COUNT_CAP
    else process.env.OM_LIST_COUNT_CAP = originalCountCap
    if (originalSortCap === undefined) delete process.env.OM_ENCRYPTED_SORT_MAX_ROWS
    else process.env.OM_ENCRYPTED_SORT_MAX_ROWS = originalSortCap
  })

  afterAll(async () => {
    await db?.destroy()
    if (adminDb) {
      await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(adminDb)
      await adminDb.destroy()
    }
  })

  const options: QueryOptions = {
    tenantId,
    organizationIds: visibleOrgs,
    fields: ['id', 'title'],
    sort: [{ field: 'id', dir: SortDir.Asc }],
    filters: { marker: { $eq: 'included' } },
  }

  function makeEngines() {
    const em = { getKysely: () => db } as unknown as EntityManager
    const encryption = () => ({
      getEncryptedFieldNames: async () => ['title'],
      decryptEntityPayload: async (_entity: EntityId, row: Record<string, unknown>) => row,
    })
    const basic = new BasicQueryEngine(em)
    const encryptedBasic = new BasicQueryEngine(em, undefined, encryption)
    return {
      basic,
      hybrid: new HybridQueryEngine(em, basic),
      encryptedBasic,
      encryptedHybrid: new HybridQueryEngine(em, encryptedBasic, undefined, undefined, encryption),
    }
  }

  async function collect(engine: QueryEngine, entity: EntityId, opts: QueryOptions, rowsOnly: boolean) {
    queryLog.length = 0
    const first = await engine.query<FixtureRow>(entity, { ...opts, page: { page: 1, pageSize } })
    const digest = createHash('sha256')
    let items = first.items
    let page = 1
    let rowCount = 0
    for (;;) {
      for (const row of items) digest.update(`${row.id}\t${row.title}\n`)
      rowCount += items.length
      if (items.length < pageSize) break
      const pageOpts = { ...opts, page: { page: ++page, pageSize } }
      const result = rowsOnly
        ? await queryExportContinuation<FixtureRow>(engine, entity, pageOpts)
        : await engine.query<FixtureRow>(entity, pageOpts)
      items = result.items
    }
    const dataQueries = queryLog.filter((statement) => /limit \$\d+ offset \$\d+$/.test(statement))
    return { first, digest: digest.digest('hex'), rowCount, dataQueries, countQueries: countStatements().length }
  }

  test.each(['basic', 'hybrid', 'document'] as const)('%s reads 51 ordered pages with one COUNT', async (kind) => {
    const engines = makeEngines()
    const engine = kind === 'basic' ? engines.basic : engines.hybrid
    const entity = kind === 'document' ? documentEntity : tableEntity
    const opts = { ...options, forceCustomEntityStorage: kind === 'document' }
    const expectedDigest = createHash('sha256')
    for (let n = 1; n <= matchedRows; n += 1) expectedDigest.update(`${idForPosition(n)}\tTitle ${n}\n`)
    const expected = expectedDigest.digest('hex')

    for (const cap of [10_000, 0]) {
      process.env.OM_LIST_COUNT_CAP = String(cap)
      const baseline = await collect(engine, entity, opts, false)
      const result = await collect(engine, entity, opts, true)
      expect(result.first).toEqual(baseline.first)
      expect(result.first.total).toBe(cap || matchedRows)
      expect(result.first.meta?.listCountCapWarning).toEqual(cap ? { entity, cap } : undefined)
      expect(result.rowCount).toBe(matchedRows)
      expect(result.digest).toBe(expected)
      expect(result.digest).toBe(baseline.digest)
      expect(result.dataQueries).toEqual(baseline.dataQueries)
      expect(result.dataQueries).toHaveLength(51)
      expect(baseline.countQueries).toBe(51)
      expect(result.countQueries).toBe(1)
    }
  })

  test.each(['encryptedBasic', 'encryptedHybrid'] as const)('%s keeps the count and warning when sorting decrypted candidates', async (kind) => {
    process.env.OM_LIST_COUNT_CAP = '1'
    process.env.OM_ENCRYPTED_SORT_MAX_ROWS = '2'
    const engine = makeEngines()[kind]
    const opts = { ...options, sort: [{ field: 'title', dir: SortDir.Asc }], page: { page: 2, pageSize: 1 } }
    const expected = await engine.query(tableEntity, opts)
    expect(expected.meta?.encryptedSortRowCapWarning?.totalMatched).toBe(1)
    queryLog.length = 0
    expect(await queryExportContinuation(engine, tableEntity, opts)).toEqual(expected)
    expect(countStatements()).toHaveLength(1)
  })

  test('document continuations retain the plaintext candidate ceiling', async () => {
    process.env.OM_ENCRYPTED_SORT_MAX_ROWS = '2'
    const engine = makeEngines().encryptedHybrid
    const opts = {
      ...options,
      forceCustomEntityStorage: true,
      sort: [{ field: 'title', dir: SortDir.Asc }],
      page: { page: 2, pageSize: 1 },
    }
    await expect(queryExportContinuation(engine, documentEntity, opts)).rejects.toThrow('Custom entity encrypted query exceeds the candidate row limit')

    const boundedOpts = { ...opts, filters: { id: { $in: [idForPosition(1), idForPosition(2)] } } }
    const expected = await engine.query(documentEntity, boundedOpts)
    expect(expected.total).toBe(2)
    expect(expected.items).toEqual([{ id: idForPosition(2), title: 'Title 2' }])
    queryLog.length = 0
    expect(await queryExportContinuation(engine, documentEntity, boundedOpts)).toEqual(expected)
    expect(countStatements()).toHaveLength(0)
  })
})
