import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261216091636_availability } from '../Migration20261216091636_availability'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const EXPECTED_NULLABILITY: Record<string, 'YES' | 'NO'> = {
  id: 'NO',
  organization_id: 'NO',
  tenant_id: 'NO',
  idempotency_key: 'NO',
  source_type: 'NO',
  source_id: 'NO',
  status: 'NO',
  expires_at: 'NO',
  items: 'NO',
  warehouse_ids: 'YES',
  wms_reservation_ids: 'NO',
  order_id: 'YES',
  shortfall: 'YES',
  status_reason: 'YES',
  created_at: 'NO',
  updated_at: 'NO',
}

const EXPECTED_INDEXES = [
  'availability_reservations_active_expiry_idx',
  'availability_reservations_pkey',
  'availability_reservations_source_idx',
  'availability_reservations_tenant_org_idempotency_unique',
]

type MigrationClass = { prototype: { up(): void | Promise<void>; down(): void | Promise<void> } }

type HoldScope = { tenantId: string; organizationId: string }

/**
 * The `availability_reservations` hold table (spec §5.3) against a real PostgreSQL:
 * `up` creates the columns with their nullability, the three secondary indexes (the
 * expiry one partial on `status = 'active'`) and the idempotency key unique over every
 * status; `down` drops the table.
 */
describeWithPostgres('Availability reservation hold table migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client | undefined
  let schema: string

  function database(): Client {
    if (!client) throw new Error('[internal] availability migration test database is not connected')
    return client
  }

  async function migrate(migrationClass: MigrationClass, direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(migrationClass.prototype) as MigrationClass['prototype']
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    await database().query('begin')
    try {
      for (const statement of statements) await database().query(statement)
      await database().query('commit')
    } catch (error) {
      await database().query('rollback')
      throw error
    }
  }

  async function tableExists(): Promise<boolean> {
    const result = await database().query<{ exists: boolean }>(
      `select exists (select 1 from information_schema.tables where table_schema = $1 and table_name = 'availability_reservations') as exists`,
      [schema],
    )
    return result.rows[0]?.exists === true
  }

  async function insertHold(scope: HoldScope, idempotencyKey: string, status = 'active'): Promise<void> {
    await database().query(
      `insert into availability_reservations
         (organization_id, tenant_id, idempotency_key, source_type, source_id, status, expires_at, items, created_at, updated_at)
       values ($1, $2, $3, 'checkout', $4, $5, now() + interval '15 minutes', $6::jsonb, now(), now())`,
      [
        scope.organizationId,
        scope.tenantId,
        idempotencyKey,
        randomUUID(),
        status,
        JSON.stringify([
          {
            catalogProductId: randomUUID(),
            catalogVariantId: randomUUID(),
            requested: 2.5,
            outcome: 'held',
            heldQuantity: 2.5,
            backorderQuantity: 0,
          },
        ]),
      ],
    )
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'availability_migration_test',
        POSTGRES_USER: 'availability_test',
        POSTGRES_PASSWORD: 'availability_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'availability_migration_test',
      user: 'availability_test',
      password: 'availability_test',
    })
    await client.connect()
  }, 120_000)

  beforeEach(async () => {
    schema = `availability_migration_${randomUUID().replaceAll('-', '')}`
    await database().query(`create schema "${schema}"`)
    await database().query(`set search_path to "${schema}"`)
    await migrate(Migration20261216091636_availability, 'up')
  })

  afterEach(async () => {
    await database().query('set search_path to public')
    await database().query(`drop schema if exists "${schema}" cascade`)
  })

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  })

  it('up creates every column of the hold with the nullability of spec §5.3', async () => {
    const result = await database().query<{ column_name: string; is_nullable: 'YES' | 'NO'; column_default: string | null }>(
      `select column_name, is_nullable, column_default from information_schema.columns
       where table_schema = $1 and table_name = 'availability_reservations'`,
      [schema],
    )
    const nullability = Object.fromEntries(result.rows.map((row) => [row.column_name, row.is_nullable]))
    expect(nullability).toEqual(EXPECTED_NULLABILITY)
    expect(Object.keys(nullability)).not.toContain('deleted_at')

    const defaults = Object.fromEntries(result.rows.map((row) => [row.column_name, row.column_default]))
    expect(defaults.status).toContain("'active'")
    expect(defaults.wms_reservation_ids).toContain("'[]'")
  })

  it('up creates exactly the three indexes of spec §5.3, the expiry one partial on active holds', async () => {
    const result = await database().query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes where schemaname = $1 and tablename = 'availability_reservations'`,
      [schema],
    )
    const definitions = new Map(result.rows.map((row) => [row.indexname, row.indexdef]))
    expect([...definitions.keys()].sort((left, right) => left.localeCompare(right))).toEqual(EXPECTED_INDEXES)

    expect(definitions.get('availability_reservations_active_expiry_idx')).toContain("WHERE (status = 'active'::text)")
    expect(definitions.get('availability_reservations_active_expiry_idx')).toContain('(expires_at)')
    expect(definitions.get('availability_reservations_source_idx')).toContain('(tenant_id, organization_id, source_type, source_id)')
    const unique = definitions.get('availability_reservations_tenant_org_idempotency_unique')
    expect(unique).toContain('CREATE UNIQUE INDEX')
    expect(unique).toContain('(tenant_id, organization_id, idempotency_key)')
    expect(unique).not.toContain('WHERE')
  })

  it('refuses a second hold with the same tenant, organization and key, even when the first is released', async () => {
    const scope: HoldScope = { tenantId: randomUUID(), organizationId: randomUUID() }
    await insertHold(scope, 'checkout:attempt-1', 'released')

    await expect(insertHold(scope, 'checkout:attempt-1')).rejects.toMatchObject({
      code: '23505',
      constraint: 'availability_reservations_tenant_org_idempotency_unique',
    })
  })

  it('accepts the same key in another organization of the tenant', async () => {
    const tenantId = randomUUID()
    await insertHold({ tenantId, organizationId: randomUUID() }, 'checkout:attempt-1')
    await insertHold({ tenantId, organizationId: randomUUID() }, 'checkout:attempt-1')

    const result = await database().query<{ count: string }>(
      `select count(*)::text as count from availability_reservations where idempotency_key = 'checkout:attempt-1'`,
    )
    expect(result.rows[0]?.count).toBe('2')
  })

  it('down drops the table', async () => {
    await insertHold({ tenantId: randomUUID(), organizationId: randomUUID() }, 'checkout:attempt-1')
    expect(await tableExists()).toBe(true)

    await migrate(Migration20261216091636_availability, 'down')

    expect(await tableExists()).toBe(false)
  })
})
