/**
 * `query_index reindex` during a KMS outage, against a real PostgreSQL (#11616, D37).
 *
 * Under the `reject` policy an index document whose tenant key is unavailable is never written,
 * so the rows already in `entity_indexes` are the only index the tenant has until the KMS comes
 * back. The run must fail loudly AND leave those rows in place - with and without `--force`, in
 * the default partitioned fan-out and in a single partition. A healthy run must still replace
 * the rows and sweep the ones whose record is gone.
 *
 * Runs in CI under `test:pg-integration` (OM_PG_INTEGRATION=1) against a Postgres container it
 * starts itself. Locally it can instead use OM_QUERY_INDEX_PG_URL (or OM_COUNT_CAP_PG_URL) - a
 * throwaway database, since the suite creates and drops its own tables:
 *
 *   docker run -d --rm --name om-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=om \
 *     -p 54372:5432 postgres:17-alpine
 *   OM_QUERY_INDEX_PG_URL=postgres://postgres:postgres@127.0.0.1:54372/om \
 *     yarn workspace @open-mercato/core jest reindex-key-unavailable.pg
 */
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import type { StartedTestContainer } from 'testcontainers'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { finalizeJob } from '../lib/jobs'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_COUNT_CAP_PG_URL
const useContainer = !PG_URL && process.env.OM_PG_INTEGRATION === '1'
const maybe = PG_URL || useContainer ? describe : describe.skip

let mockEm: unknown = null
let mockEncryption: TenantDataEncryptionService | null = null

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return mockEm
      throw new Error(`[internal] not registered: ${name}`)
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/customFieldValues'),
  resolveTenantEncryptionService: () => mockEncryption,
}))

jest.mock('../lib/jobs', () => ({
  prepareJob: jest.fn(async () => undefined),
  updateJobProgress: jest.fn(async () => undefined),
  finalizeJob: jest.fn(async () => undefined),
}))

jest.mock('../lib/coverage', () => ({
  applyCoverageAdjustments: jest.fn(async () => undefined),
  refreshCoverageSnapshot: jest.fn(async () => null),
  writeCoverageCounts: jest.fn(async () => undefined),
  deleteScopedCoverageForEntity: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/indexers/error-log', () => ({
  recordIndexerError: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({
  recordIndexerLog: jest.fn(async () => undefined),
}))

const ENTITY = 'example:todo'
const TENANT_B = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const RECORDS = 12
const STALE_MARKER = { marker: 'existing-encrypted-doc' }

const keyUnavailableService = {
  isEnabled: () => true,
  encryptEntityPayload: async () => {
    throw new EncryptionUnavailableError()
  },
  decryptEntityPayload: async () => {
    throw new EncryptionUnavailableError()
  },
} as unknown as TenantDataEncryptionService

maybe('query_index reindex CLI during a key outage (real PostgreSQL)', () => {
  jest.setTimeout(120_000)
  let db!: Kysely<any>
  let adminPool: { query: (sqlText: string) => Promise<unknown>; end: () => Promise<void> } | undefined
  let schemaName: string | undefined
  let reindexCommand: { run: (rest: string[]) => Promise<void> }
  let recordIds: string[] = []
  let postgres: StartedTestContainer | undefined

  beforeAll(async () => {
    let connectionString = PG_URL
    if (!connectionString) {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_DB: 'reindex_outage_test', POSTGRES_USER: 'reindex_outage_test', POSTGRES_PASSWORD: 'reindex_outage_test' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      connectionString = `postgres://reindex_outage_test:reindex_outage_test@${postgres.getHost()}:${postgres.getMappedPort(5432)}/reindex_outage_test`
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { Pool } = require('pg')
    schemaName = `om_test_reindex_${randomUUID().replace(/-/g, '')}`
    adminPool = new Pool({ connectionString })
    await adminPool!.query(`create schema "${schemaName}"`)
    const scopedUrl = new URL(connectionString)
    const connectionOptions = scopedUrl.searchParams.get('options')
    scopedUrl.searchParams.set('options', [connectionOptions, `-c search_path=${schemaName}`].filter(Boolean).join(' '))
    db = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: new Pool({ connectionString: scopedUrl.toString() }),
      }),
    })
    await sql`create table todos (
      id uuid primary key,
      tenant_id uuid,
      organization_id uuid,
      title text,
      deleted_at timestamptz
    )`.execute(db)
    await sql`create table entity_indexes (
      id uuid primary key default gen_random_uuid(),
      entity_type text not null,
      entity_id text not null,
      organization_id uuid,
      tenant_id uuid,
      organization_id_coalesced uuid generated always as (coalesce(organization_id, '00000000-0000-0000-0000-000000000000'::uuid)) stored not null,
      doc jsonb not null,
      index_version int not null default 1,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      deleted_at timestamptz,
      constraint entity_indexes_unique unique (entity_type, entity_id, organization_id_coalesced)
    )`.execute(db)
    await sql`create table entity_index_jobs (
      id uuid primary key default gen_random_uuid(),
      entity_type text not null,
      organization_id uuid,
      tenant_id uuid,
      partition_index int,
      partition_count int,
      started_at timestamptz not null default now(),
      finished_at timestamptz
    )`.execute(db)
    await sql`create table custom_field_values (
      id uuid primary key default gen_random_uuid(),
      entity_id text not null,
      record_id text not null,
      field_key text not null,
      value_text text,
      value_multiline text,
      value_int int,
      value_float double precision,
      value_bool boolean,
      organization_id uuid,
      tenant_id uuid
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

    mockEm = {
      getKysely: () => db,
      getMetadata: () => ({
        find: (className: string) => (className === 'Todo' ? { className: 'Todo', tableName: 'todos' } : undefined),
        getAll: () => [{ className: 'Todo', tableName: 'todos' }],
      }),
    }
    const commands = (await import('../cli')).default as Array<{ command: string; run: (rest: string[]) => Promise<void> }>
    reindexCommand = commands.find((entry) => entry.command === 'reindex')!
  })

  afterAll(async () => {
    await db?.destroy()
    if (adminPool && schemaName) {
      await adminPool.query(`drop schema if exists "${schemaName}" cascade`)
      await adminPool.end()
    }
    await postgres?.stop()
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    await sql`truncate table todos, entity_indexes, entity_index_jobs, custom_field_values, search_tokens`.execute(db!)
    recordIds = Array.from({ length: RECORDS }, () => randomUUID())
    for (const [index, id] of recordIds.entries()) {
      await sql`insert into todos (id, tenant_id, organization_id, title) values (${id}, ${TENANT_B}, ${ORG}, ${`todo ${index}`})`.execute(db!)
      await sql`insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, doc, updated_at)
        values (${ENTITY}, ${id}, ${ORG}, ${TENANT_B}, ${JSON.stringify(STALE_MARKER)}::jsonb, now() - interval '1 day')`.execute(db!)
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
    mockEncryption = null
  })

  const indexRows = async (): Promise<Array<{ entity_id: string; doc: Record<string, unknown> }>> => {
    const rows = await sql<{ entity_id: string; doc: Record<string, unknown> }>`
      select entity_id, doc from entity_indexes
      where entity_type = ${ENTITY} and tenant_id = ${TENANT_B}
      order by entity_id
    `.execute(db)
    return rows.rows
  }

  // The CLI fails as soon as one partition fails while its siblings keep running, so the test
  // waits for every partition to finalize before reading the table or starting the next case.
  const waitForPartitions = async (count: number) => {
    const deadline = Date.now() + 30_000
    while ((finalizeJob as jest.Mock).mock.calls.length < count) {
      if (Date.now() > deadline) throw new Error('[internal] partitions did not finish')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  const partitionsOf = (extra: string[]) => (extra.includes('--partitions') ? 1 : 5)

  const runs: Array<[string, string[]]> = [
    ['default partitions', []],
    ['default partitions, --force', ['--force']],
    ['one partition', ['--partitions', '1']],
    ['one partition, --force', ['--partitions', '1', '--force']],
    ['default partitions, --force --skipPurge', ['--force', '--skipPurge']],
    ['one partition, --force --skipPurge', ['--partitions', '1', '--force', '--skipPurge']],
  ]

  it.each(runs)('keeps every index row when no key is available (%s)', async (_label, extra) => {
    mockEncryption = keyUnavailableService

    await expect(
      reindexCommand.run(['--entity', ENTITY, '--tenant', TENANT_B, ...extra]),
    ).rejects.toThrow(/Query index write incomplete/)
    await waitForPartitions(partitionsOf(extra))

    const rows = await indexRows()
    expect(rows).toHaveLength(RECORDS)
    expect(rows.map((row) => row.entity_id).sort()).toEqual([...recordIds].sort())
    for (const row of rows) expect(row.doc).toEqual(STALE_MARKER)
  })

  it.each(runs)('rewrites the rows and sweeps orphans on a healthy run (%s)', async (_label, extra) => {
    const orphanId = randomUUID()
    await sql`insert into entity_indexes (entity_type, entity_id, organization_id, tenant_id, doc, updated_at)
      values (${ENTITY}, ${orphanId}, ${ORG}, ${TENANT_B}, ${JSON.stringify(STALE_MARKER)}::jsonb, now() - interval '1 day')`.execute(db)

    await reindexCommand.run(['--entity', ENTITY, '--tenant', TENANT_B, ...extra])

    const rows = await indexRows()
    expect(rows.map((row) => row.entity_id).sort()).toEqual([...recordIds].sort())
    for (const row of rows) expect(row.doc).toEqual(expect.objectContaining({ title: expect.stringMatching(/^todo /) }))
  })
})
