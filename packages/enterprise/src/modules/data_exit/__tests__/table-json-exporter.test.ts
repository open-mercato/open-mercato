import { Client } from 'pg'
import {
  buildBatchQuery,
  buildCountQuery,
  DataExitError,
  readTableBatch,
  toJsonValue,
  type SqlExecutor,
  type TableExportPlan,
} from '../lib/tableJsonExporter'
import { resolveScopeRules, type TableDescriptor } from '../lib/scope'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CIPHERTEXT = `${Buffer.alloc(12, 1).toString('base64')}:${Buffer.from('secret').toString('base64')}:${Buffer.alloc(16, 2).toString('base64')}:v1`

function plan(table: TableDescriptor, exportedColumns: string[], omittedColumns: string[] = []): TableExportPlan {
  const [resolved] = resolveScopeRules([table])
  if (!resolved.rule) throw new Error('no rule')
  return { table, rule: resolved.rule, exportedColumns, omittedColumns, includeTenantSharedRows: false }
}

const people: TableDescriptor = {
  entityId: 'customers:customer_person',
  moduleId: 'customers',
  tableName: 'dx_people',
  columns: ['id', 'tenant_id', 'organization_id', 'email', 'password_hash', 'created_at'],
  primaryKey: ['id'],
  relations: [],
}

describe('buildBatchQuery', () => {
  it('pages by primary key with scope filter and selected columns only', () => {
    const query = buildBatchQuery(plan(people, ['id', 'email']), { tenantId: TENANT, organizationId: ORG }, ['id-5'], 10)
    expect(query.sql).toBe(
      'select "t"."id", "t"."email" from "dx_people" "t" where "t"."tenant_id" = ? and "t"."organization_id" = ? and "t"."id" > ? order by "t"."id" asc limit ?',
    )
    expect(query.params).toEqual([TENANT, ORG, 'id-5', 10])
  })

  it('uses row-value comparison for composite keys', () => {
    const composite = { ...people, primaryKey: ['tenant_id', 'id'] }
    const query = buildBatchQuery(plan(composite, ['id']), { tenantId: TENANT, organizationId: null }, [TENANT, 'x'], 5)
    expect(query.sql).toContain('("t"."tenant_id", "t"."id") > (?, ?)')
  })

  it('builds a scoped count query', () => {
    expect(buildCountQuery(plan(people, ['id']), { tenantId: TENANT, organizationId: null }).sql).toBe(
      'select count(*)::bigint as "count" from "dx_people" "t" where "t"."tenant_id" = ?',
    )
  })
})

describe('readTableBatch', () => {
  const rows = [
    { id: 'a', email: CIPHERTEXT, organization_id: ORG, created_at: new Date('2026-01-02T03:04:05.000Z') },
    { id: 'b', email: CIPHERTEXT, organization_id: ORG, created_at: new Date('2026-01-02T03:04:06.000Z') },
  ]
  const exec: SqlExecutor = jest.fn(async () => rows)

  it('keeps stored values in encrypted mode and never calls the decryptor', async () => {
    const decrypt = jest.fn()
    const batch = await readTableBatch({
      exec,
      plan: plan(people, ['id', 'email', 'created_at']),
      scope: { tenantId: TENANT, organizationId: ORG },
      mode: 'encrypted',
      after: null,
      limit: 2,
      decrypt,
    })
    expect(batch.rows[0]).toEqual({ id: 'a', email: CIPHERTEXT, created_at: '2026-01-02T03:04:05.000Z' })
    expect(batch.cursor).toEqual(['b'])
    expect(batch.done).toBe(false)
    expect(decrypt).not.toHaveBeenCalled()
  })

  it('decrypts in plain mode', async () => {
    const decrypt = jest.fn(async (_entityId: string, row: Record<string, unknown>) => ({ ...row, email: 'ada@example.com' }))
    const batch = await readTableBatch({
      exec,
      plan: plan(people, ['id', 'email']),
      scope: { tenantId: TENANT, organizationId: ORG },
      mode: 'plain',
      after: null,
      limit: 5,
      decrypt,
    })
    expect(batch.rows.map((row) => row.email)).toEqual(['ada@example.com', 'ada@example.com'])
    expect(decrypt).toHaveBeenCalledWith('customers:customer_person', rows[0], { tenantId: TENANT, organizationId: ORG })
    expect(batch.done).toBe(true)
  })

  it('fails closed when plain mode cannot decrypt a value', async () => {
    const decrypt = jest.fn(async (_entityId: string, row: Record<string, unknown>) => row)
    await expect(
      readTableBatch({
        exec,
        plan: plan(people, ['id', 'email']),
        scope: { tenantId: TENANT, organizationId: ORG },
        mode: 'plain',
        after: null,
        limit: 5,
        decrypt,
      }),
    ).rejects.toEqual(expect.objectContaining({ code: 'encryption_key_unavailable' }))
    expect(new DataExitError('x')).toBeInstanceOf(Error)
  })
})

describe('toJsonValue', () => {
  it('converts DB-native values to JSON', () => {
    expect(toJsonValue({ at: new Date('2026-01-01T00:00:00.000Z'), big: BigInt(5), buf: Buffer.from('hi'), n: '1.50' })).toEqual({
      at: '2026-01-01T00:00:00.000Z',
      big: '5',
      buf: 'aGk=',
      n: '1.50',
    })
  })
})

const databaseUrl = process.env.DATA_EXIT_TEST_DATABASE_URL
const describeDb = databaseUrl ? describe : describe.skip

describeDb('readTableBatch against PostgreSQL', () => {
  const client = new Client({ connectionString: databaseUrl })
  const exec: SqlExecutor = async (sql, params) => {
    let index = 0
    const text = sql.replace(/\?/g, () => `$${++index}`)
    const result = await client.query(text, params)
    return result.rows
  }

  beforeAll(async () => {
    await client.connect()
    await client.query('drop table if exists dx_people')
    await client.query(
      'create table dx_people (id uuid primary key, tenant_id uuid not null, organization_id uuid null, email text, password_hash text, created_at timestamptz not null default now())',
    )
    for (let index = 0; index < 25; index++) {
      const tenantId = index % 5 === 0 ? OTHER_TENANT : TENANT
      const organizationId = index % 7 === 0 ? null : ORG
      await client.query(
        'insert into dx_people (id, tenant_id, organization_id, email, password_hash) values (gen_random_uuid(), $1, $2, $3, $4)',
        [tenantId, organizationId, `user${index}@example.com`, 'secret'],
      )
    }
  })

  afterAll(async () => {
    await client.query('drop table if exists dx_people')
    await client.end()
  })

  async function exportAll(organizationId: string | null): Promise<Record<string, unknown>[]> {
    const tablePlan = plan(people, ['id', 'tenant_id', 'organization_id', 'email'], ['password_hash'])
    const collected: Record<string, unknown>[] = []
    let after: unknown[] | null = null
    for (;;) {
      const batch = await readTableBatch({ exec, plan: tablePlan, scope: { tenantId: TENANT, organizationId }, mode: 'encrypted', after, limit: 4 })
      collected.push(...batch.rows)
      after = batch.cursor
      if (batch.done) break
    }
    return collected
  }

  it('exports exactly the rows of the scope, without denied columns', async () => {
    const tenantRows = await exportAll(null)
    const expected = await client.query('select count(*)::int as c from dx_people where tenant_id = $1', [TENANT])
    expect(tenantRows).toHaveLength(expected.rows[0].c)
    expect(tenantRows.every((row) => !('password_hash' in row))).toBe(true)
    expect(new Set(tenantRows.map((row) => row.id)).size).toBe(tenantRows.length)

    const orgRows = await exportAll(ORG)
    const expectedOrg = await client.query('select count(*)::int as c from dx_people where tenant_id = $1 and organization_id = $2', [TENANT, ORG])
    expect(orgRows).toHaveLength(expectedOrg.rows[0].c)
  })
})
