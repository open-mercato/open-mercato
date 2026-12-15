import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261212123230_customer_groups } from '../Migration20261212123230_customer_groups'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 60_000
const DATABASE_NAME = 'customer_groups_credit_migration_test'
const DATABASE_USER = 'customer_groups_credit_migration_test'
const DATABASE_PASSWORD = 'customer_groups_credit_migration_test'
const CREDIT_TABLES = ['customer_credit_accounts', 'customer_credit_ledger_entries']

type ColumnRow = { table_name: string; column_name: string; data_type: string; is_nullable: string }

async function collectSql(direction: 'up' | 'down'): Promise<string[]> {
  const migration = Object.create(
    Migration20261212123230_customer_groups.prototype,
  ) as Migration20261212123230_customer_groups
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  await migration[direction]()
  return statements
}

async function runMigration(client: Client, direction: 'up' | 'down'): Promise<void> {
  await client.query('begin')
  try {
    for (const sql of await collectSql(direction)) await client.query(sql)
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  }
}

async function readTables(client: Client): Promise<string[]> {
  const result = await client.query<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_name = any($1::text[])
      order by table_name`,
    [CREDIT_TABLES],
  )
  return result.rows.map((row) => row.table_name)
}

async function readMoneyColumns(client: Client): Promise<ColumnRow[]> {
  const result = await client.query<ColumnRow>(
    `select table_name, column_name, data_type, is_nullable
       from information_schema.columns
      where table_schema = 'public' and table_name = any($1::text[])
        and (column_name like 'credit_limit_%' or column_name like 'amount_%' or column_name like 'balance_after_%')
      order by table_name, ordinal_position`,
    [CREDIT_TABLES],
  )
  return result.rows
}

async function expectFailure(client: Client, sql: string, params: unknown[], code: string): Promise<void> {
  await client.query('savepoint expected_failure')
  try {
    await client.query(sql, params)
    throw new Error(`[internal] expected SQL state ${code}`)
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code)
  } finally {
    await client.query('rollback to savepoint expected_failure')
  }
}

const INSERT_ACCOUNT = `insert into customer_credit_accounts
  (id, organization_id, tenant_id, customer_id, currency_code,
   credit_limit_amount, credit_limit_currency_code, credit_limit_currency_decimal_places,
   created_at, updated_at, deleted_at)
  values ($1, $2, $3, $4, $5, $6, $7, 2, now(), now(), $8)`

const INSERT_ENTRY = `insert into customer_credit_ledger_entries
  (id, organization_id, tenant_id, credit_account_id, entry_type,
   amount_amount, amount_currency_code, amount_currency_decimal_places,
   source_type, idempotency_key,
   balance_after_amount, balance_after_currency_code, balance_after_currency_decimal_places,
   created_by_actor_type, created_at)
  values ($1, $2, $3, $4, 'reserve', $5, 'USD', 2, 'checkout', $6, $5, 'USD', 2, 'system', now())`

describeWithPostgres('Migration20261212123230_customer_groups against real Postgres', () => {
  let postgres: StartedTestContainer | null = null
  let client: Client | null = null
  const tenantId = randomUUID()
  const organizationId = randomUUID()
  const customerId = randomUUID()

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: DATABASE_NAME,
        POSTGRES_USER: DATABASE_USER,
        POSTGRES_PASSWORD: DATABASE_PASSWORD,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
    })
    await client.connect()
  }, CASE_TIMEOUT_MS)

  afterAll(async () => {
    await Promise.allSettled([client?.end()])
    await Promise.allSettled([postgres?.stop()])
  })

  it('up() creates both tables with MoneyColumns embeds', async () => {
    const db = client as Client
    expect(await readTables(db)).toEqual([])

    await runMigration(db, 'up')

    expect(await readTables(db)).toEqual(CREDIT_TABLES)
    expect(await readMoneyColumns(db)).toEqual([
      { table_name: 'customer_credit_accounts', column_name: 'credit_limit_amount', data_type: 'numeric', is_nullable: 'NO' },
      { table_name: 'customer_credit_accounts', column_name: 'credit_limit_currency_code', data_type: 'text', is_nullable: 'NO' },
      { table_name: 'customer_credit_accounts', column_name: 'credit_limit_currency_decimal_places', data_type: 'integer', is_nullable: 'NO' },
      { table_name: 'customer_credit_ledger_entries', column_name: 'amount_amount', data_type: 'numeric', is_nullable: 'NO' },
      { table_name: 'customer_credit_ledger_entries', column_name: 'amount_currency_code', data_type: 'text', is_nullable: 'NO' },
      { table_name: 'customer_credit_ledger_entries', column_name: 'amount_currency_decimal_places', data_type: 'integer', is_nullable: 'NO' },
      { table_name: 'customer_credit_ledger_entries', column_name: 'balance_after_amount', data_type: 'numeric', is_nullable: 'NO' },
      { table_name: 'customer_credit_ledger_entries', column_name: 'balance_after_currency_code', data_type: 'text', is_nullable: 'NO' },
      { table_name: 'customer_credit_ledger_entries', column_name: 'balance_after_currency_decimal_places', data_type: 'integer', is_nullable: 'NO' },
    ])
  }, CASE_TIMEOUT_MS)

  it('enforces the account and ledger constraints', async () => {
    const db = client as Client
    const accountId = randomUUID()
    const exactAmount = '12345678901234567.12'
    await db.query('begin')
    try {
      await db.query(INSERT_ACCOUNT, [accountId, organizationId, tenantId, customerId, 'USD', exactAmount, 'USD', null])
      const stored = await db.query<{ amount: string }>(
        'select credit_limit_amount::text as amount from customer_credit_accounts where id = $1',
        [accountId],
      )
      expect(stored.rows).toEqual([{ amount: exactAmount }])

      await expectFailure(db, INSERT_ACCOUNT, [randomUUID(), organizationId, tenantId, randomUUID(), 'USD', '1', 'EUR', null], '23514')
      await expectFailure(db, INSERT_ACCOUNT, [randomUUID(), organizationId, tenantId, customerId, 'USD', '1', 'USD', null], '23505')
      await db.query(INSERT_ACCOUNT, [randomUUID(), organizationId, tenantId, customerId, 'USD', '1', 'USD', new Date().toISOString()])
      await expectFailure(db, INSERT_ACCOUNT, [randomUUID(), null, tenantId, randomUUID(), 'USD', '1', 'USD', null], '23502')

      await db.query(INSERT_ENTRY, [randomUUID(), organizationId, tenantId, accountId, '10.00', 'reserve:one'])
      await expectFailure(db, INSERT_ENTRY, [randomUUID(), organizationId, tenantId, accountId, '5.00', 'reserve:one'], '23505')
      await expectFailure(db, INSERT_ENTRY, [randomUUID(), organizationId, tenantId, randomUUID(), '5.00', 'reserve:two'], '23503')
      await expectFailure(db, 'delete from customer_credit_accounts where id = $1', [accountId], '23503')
    } finally {
      await db.query('rollback')
    }
  }, CASE_TIMEOUT_MS)

  it('down() drops the foreign key and both tables', async () => {
    const db = client as Client
    await runMigration(db, 'down')

    expect(await readTables(db)).toEqual([])
  }, CASE_TIMEOUT_MS)

  it('up() applies cleanly again after a rollback', async () => {
    const db = client as Client
    await runMigration(db, 'up')

    expect(await readTables(db)).toEqual(CREDIT_TABLES)
    const constraints = await db.query<{ conname: string }>(
      `select conname from pg_constraint
        where conname in ('customer_credit_accounts_credit_limit_currency_check',
                          'customer_credit_ledger_entries_tenant_idempotency_unique',
                          'customer_credit_ledger_entries_credit_account_id_foreign')
        order by conname`,
    )
    expect(constraints.rows.map((row) => row.conname)).toEqual([
      'customer_credit_accounts_credit_limit_currency_check',
      'customer_credit_ledger_entries_credit_account_id_foreign',
      'customer_credit_ledger_entries_tenant_idempotency_unique',
    ])
    const foreignKey = await db.query<{ confdeltype: string }>(
      `select confdeltype from pg_constraint where conname = 'customer_credit_ledger_entries_credit_account_id_foreign'`,
    )
    expect(foreignKey.rows).toEqual([{ confdeltype: 'r' }])
  }, CASE_TIMEOUT_MS)
})
