/**
 * The search token presence probe against a real PostgreSQL (#11482).
 *
 * On a large `search_tokens` the planner preferred a `LIMIT 1` seq scan over
 * `search_tokens_presence_idx`; the probe now disables seq scans for itself. This suite
 * builds a table where the default plan for the probe is a seq scan, then checks that the
 * probe uses the index, still answers hit / miss / organization-scoped calls correctly,
 * and leaves `enable_seqscan` and `statement_timeout` as it found them — on the pooled
 * connection and inside a caller's transaction. Inside a transaction the scan counters come
 * from `pg_stat_xact_user_tables` (table-level `idx_scan`); the probe's predicates can only
 * be served by `search_tokens_presence_idx`, the table's one secondary index.
 *
 * Gated on OM_QUERY_INDEX_PG_URL (or OM_COUNT_CAP_PG_URL) — a throwaway database, since the
 * suite creates and drops its own table. Run it with, for example:
 *
 *   docker run -d --rm --name om-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=om \
 *     -p 54372:5432 postgres:17-alpine
 *   OM_QUERY_INDEX_PG_URL=postgres://postgres:postgres@127.0.0.1:54372/om \
 *     yarn workspace @open-mercato/shared jest availability-probe.pg
 */
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import {
  clearSearchTokenPresenceCache,
  createSearchTokenAvailability,
  type SearchTokenProbeDb,
} from '../availability'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_COUNT_CAP_PG_URL
const maybe = PG_URL ? describe : describe.skip

const TABLE = 'search_tokens'
const ENTITY = 'probecheck:entity'
const EMPTY_ENTITY = 'probecheck:empty'
const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '44444444-4444-4444-8444-444444444444'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

type ScanCounts = { seqScans: number; indexScans: number }

maybe('search token presence probe against PostgreSQL', () => {
  jest.setTimeout(120_000)
  let db: Kysely<Record<string, Record<string, unknown>>>
  let adminPool: { query: (sqlText: string) => Promise<unknown>; end: () => Promise<void> } | undefined
  let schemaName: string | undefined

  const availabilityOver = (target: object) => createSearchTokenAvailability({
    getDb: () => target as SearchTokenProbeDb,
    getConfig: () => ({ enabled: true }),
    applyOrganizationScope: (query, column, scope) => query.where(column, 'in', scope.ids),
    logDebug: () => undefined,
  })

  const transactionScanCounts = async (trx: Transaction<Record<string, Record<string, unknown>>>): Promise<ScanCounts> => {
    const { rows } = await sql<{ seq_scans: string; index_scans: string }>`
      select coalesce(seq_scan, 0) as seq_scans, coalesce(idx_scan, 0) as index_scans
      from pg_stat_xact_user_tables where schemaname = ${schemaName!} and relname = ${TABLE}
    `.execute(trx)
    return { seqScans: Number(rows[0]!.seq_scans), indexScans: Number(rows[0]!.index_scans) }
  }

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Pool } = require('pg')
    schemaName = `om_test_probe_${randomUUID().replace(/-/g, '')}`
    adminPool = new Pool({ connectionString: PG_URL })
    await adminPool!.query(`create schema "${schemaName}"`)
    const scopedUrl = new URL(PG_URL!)
    const connectionOptions = scopedUrl.searchParams.get('options')
    scopedUrl.searchParams.set('options', [connectionOptions, `-c search_path=${schemaName}`].filter(Boolean).join(' '))
    db = new Kysely({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: scopedUrl.toString(), max: 1 }),
      }),
    })
    await sql`create table search_tokens (
      id bigserial primary key,
      entity_type text not null,
      entity_id text not null,
      organization_id uuid,
      tenant_id uuid,
      field text not null,
      token_hash text not null
    )`.execute(db)
    await sql`insert into search_tokens (entity_type, entity_id, organization_id, tenant_id, field, token_hash)
      select 'probecheck:filler', g::text, ${ORG_B}::uuid, ${OTHER_TENANT}::uuid, 'display_name', md5(g::text)
      from generate_series(1, 60000) g`.execute(db)
    await sql`insert into search_tokens (entity_type, entity_id, organization_id, tenant_id, field, token_hash)
      select ${ENTITY}, g::text, ${ORG_A}::uuid, ${TENANT}::uuid, 'display_name', md5(g::text)
      from generate_series(1, 60000) g`.execute(db)
    await sql`create index search_tokens_presence_idx on search_tokens (entity_type, tenant_id, organization_id)`.execute(db)
    await sql`vacuum analyze search_tokens`.execute(db)
  })

  afterAll(async () => {
    if (db) {
      await db.destroy()
    }
    if (adminPool && schemaName) {
      await adminPool.query(`drop schema if exists "${schemaName}" cascade`)
      await adminPool.end()
    }
  })

  beforeEach(() => {
    clearSearchTokenPresenceCache()
  })

  test('the dataset reproduces the problem: the bare probe query is planned as a seq scan', async () => {
    const { rows } = await sql<{ 'QUERY PLAN': string }>`explain select 1 as one from search_tokens
      where entity_type = ${ENTITY} and tenant_id = ${TENANT}::uuid and organization_id in (${ORG_A}::uuid) limit 1`.execute(db)
    expect(rows.map((row) => row['QUERY PLAN']).join('\n')).toContain('Seq Scan on search_tokens')
  })

  test('inside a caller transaction the probe uses the presence index and restores enable_seqscan', async () => {
    await db.transaction().execute(async (trx) => {
      const before = await transactionScanCounts(trx)
      await expect(availabilityOver(trx).hasTokens(ENTITY, TENANT, { ids: [ORG_A], includeNull: false })).resolves.toBe(true)
      const after = await transactionScanCounts(trx)
      expect(after.indexScans).toBeGreaterThan(before.indexScans)
      expect(after.seqScans).toBe(before.seqScans)
      const { rows } = await sql<{ enable_seqscan: string }>`show enable_seqscan`.execute(trx)
      expect(rows[0]!.enable_seqscan).toBe('on')
    })
  })

  test("inside a caller transaction the caller's own SET LOCAL enable_seqscan survives the probe", async () => {
    await db.transaction().execute(async (trx) => {
      await sql`set local enable_seqscan = off`.execute(trx)
      await availabilityOver(trx).hasTokens(ENTITY, TENANT, null)
      const { rows } = await sql<{ enable_seqscan: string }>`show enable_seqscan`.execute(trx)
      expect(rows[0]!.enable_seqscan).toBe('off')
    })
  })

  test('outside a transaction the probe answers hit, miss and organization-scoped calls correctly', async () => {
    const availability = availabilityOver(db)
    await expect(availability.hasTokens(ENTITY, TENANT, null)).resolves.toBe(true)
    await expect(availability.hasTokens(ENTITY, TENANT, { ids: [ORG_A], includeNull: false })).resolves.toBe(true)
    await expect(availability.hasTokens(ENTITY, TENANT, { ids: [ORG_B], includeNull: false })).resolves.toBe(false)
    await expect(availability.hasTokens(ENTITY, OTHER_TENANT, null)).resolves.toBe(false)
    await expect(availability.hasTokens(EMPTY_ENTITY, TENANT, null)).resolves.toBe(false)
    await expect(availability.hasTokens(ENTITY, null, null)).resolves.toBe(false)
  })

  test('outside a transaction the probe uses the presence index and leaves no setting on the pooled connection', async () => {
    const readCounters = async (): Promise<ScanCounts> => {
      await sql`select pg_stat_force_next_flush()`.execute(db)
      await sql`select pg_stat_clear_snapshot()`.execute(db)
      const { rows } = await sql<{ seq_scans: string; index_scans: string }>`
        select
          (select seq_scan from pg_stat_user_tables where schemaname = ${schemaName!} and relname = ${TABLE}) as seq_scans,
          (select idx_scan from pg_stat_user_indexes where schemaname = ${schemaName!} and indexrelname = 'search_tokens_presence_idx') as index_scans
      `.execute(db)
      return { seqScans: Number(rows[0]!.seq_scans), indexScans: Number(rows[0]!.index_scans) }
    }
    const before = await readCounters()
    await expect(availabilityOver(db).hasTokens(ENTITY, TENANT, { ids: [ORG_A], includeNull: false })).resolves.toBe(true)
    let after = await readCounters()
    for (let attempt = 0; attempt < 20 && after.indexScans === before.indexScans; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      after = await readCounters()
    }
    expect(after.indexScans).toBeGreaterThan(before.indexScans)
    expect(after.seqScans).toBe(before.seqScans)

    const { rows } = await sql<{ enable_seqscan: string; statement_timeout: string }>`
      select current_setting('enable_seqscan') as enable_seqscan, current_setting('statement_timeout') as statement_timeout
    `.execute(db)
    expect(rows[0]).toEqual({ enable_seqscan: 'on', statement_timeout: '0' })
  })
})
