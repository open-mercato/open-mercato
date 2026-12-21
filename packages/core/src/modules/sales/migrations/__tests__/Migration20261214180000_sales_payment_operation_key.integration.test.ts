import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261214180000_sales_payment_operation_key } from '../Migration20261214180000_sales_payment_operation_key'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const INDEX_NAME = 'sales_payments_order_operation_key_unique'
const LEDGER_TABLE = 'sales_payment_operation_keys'

/**
 * Upgrade/rollback boundary of the payment operation key against a real PostgreSQL,
 * on a table that already holds two payments of one order sharing a payment_reference
 * (legal on main, R28):
 * - `up` adds the nullable column, builds the partial unique index and creates the ledger;
 * - the index refuses a second key on one order but ignores null keys;
 * - `down` removes all three, and `up` reapplies cleanly, including a retry over itself.
 */
describeWithPostgres('SA2b payment operation key migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client | undefined
  let schema: string

  function database(): Client {
    if (!client) throw new Error('[internal] payment operation key migration test database is not connected')
    return client
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(Migration20261214180000_sales_payment_operation_key.prototype) as Migration20261214180000_sales_payment_operation_key
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    expect(migration.isTransactional()).toBe(false)
    await migration[direction]()
    for (const statement of statements) await database().query(statement)
  }

  async function indexState(): Promise<{ valid: boolean; unique: boolean; partial: boolean } | undefined> {
    const result = await database().query<{ valid: boolean; unique: boolean; partial: boolean }>(
      `select i.indisvalid as valid, i.indisunique as unique, i.indpred is not null as partial
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_index i on i.indexrelid = c.oid
       where n.nspname = $1 and c.relname = $2`,
      [schema, INDEX_NAME],
    )
    return result.rows[0]
  }

  async function columnExists(table: string, column: string): Promise<boolean> {
    const result = await database().query(
      `select 1 from information_schema.columns where table_schema = $1 and table_name = $2 and column_name = $3`,
      [schema, table, column],
    )
    return (result.rowCount ?? 0) > 0
  }

  async function tableExists(table: string): Promise<boolean> {
    const result = await database().query(
      `select 1 from information_schema.tables where table_schema = $1 and table_name = $2`,
      [schema, table],
    )
    return (result.rowCount ?? 0) > 0
  }

  async function insertPayment(orderId: string, paymentReference: string | null, operationKey?: string | null): Promise<string> {
    const id = randomUUID()
    if (operationKey === undefined) {
      await database().query(
        `insert into sales_payments (id, order_id, payment_reference) values ($1, $2, $3)`,
        [id, orderId, paymentReference],
      )
    } else {
      await database().query(
        `insert into sales_payments (id, order_id, payment_reference, operation_key) values ($1, $2, $3, $4)`,
        [id, orderId, paymentReference, operationKey],
      )
    }
    return id
  }

  async function insertLedgerRow(orderId: string, operationKey: string): Promise<void> {
    await database().query(
      `insert into ${LEDGER_TABLE} (tenant_id, organization_id, order_id, operation_key, payment_id, original_payment_id, amount_amount, amount_currency_code, amount_currency_decimal_places, created_at, updated_at)
       values ($1, $2, $3, $4, null, $5, '10.00', 'USD', 2, now(), now())`,
      [randomUUID(), randomUUID(), orderId, operationKey, randomUUID()],
    )
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_op_key_test', POSTGRES_USER: 'sales_op_key', POSTGRES_PASSWORD: 'sales_op_key' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'sales_op_key_test',
      user: 'sales_op_key',
      password: 'sales_op_key',
    })
    await client.connect()
  }, 120_000)

  beforeEach(async () => {
    schema = `sales_op_key_${randomUUID().replaceAll('-', '')}`
    await database().query(`create schema "${schema}"`)
    await database().query(`set search_path to "${schema}"`)
    await database().query(`create table sales_payments (
      id uuid primary key,
      order_id uuid null,
      payment_reference text null
    )`)
  })

  afterEach(async () => {
    await database().query('set search_path to public')
    await database().query(`drop schema if exists "${schema}" cascade`)
  })

  afterAll(async () => {
    await client?.end()
    await postgres?.stop()
  })

  it('migrates legacy payments that repeat a reference, then down and up again', async () => {
    const orderId = randomUUID()
    const first = await insertPayment(orderId, 'INV-1')
    const second = await insertPayment(orderId, 'INV-1')

    await migrate('up')
    expect(await indexState()).toEqual({ valid: true, unique: true, partial: true })
    expect(await tableExists(LEDGER_TABLE)).toBe(true)
    const legacy = await database().query<{ id: string; operation_key: string | null }>(
      `select id, operation_key from sales_payments where order_id = $1 order by id`,
      [orderId],
    )
    expect(legacy.rows).toEqual(
      [first, second].sort().map((id) => ({ id, operation_key: null })),
    )

    await insertPayment(orderId, 'INV-1', null)
    await insertPayment(orderId, 'INV-1', 'checkout:t1:payment')
    await expect(insertPayment(orderId, 'INV-2', 'checkout:t1:payment')).rejects.toMatchObject({
      code: '23505',
      constraint: INDEX_NAME,
    })
    await insertPayment(randomUUID(), 'INV-1', 'checkout:t1:payment')

    await insertLedgerRow(orderId, 'checkout:t1:payment')
    await expect(insertLedgerRow(orderId, 'checkout:t1:payment')).rejects.toMatchObject({
      code: '23505',
      constraint: 'sales_payment_operation_keys_order_key_unique',
    })
    await insertLedgerRow(randomUUID(), 'checkout:t1:payment')

    await migrate('up')
    expect(await indexState()).toEqual({ valid: true, unique: true, partial: true })

    await migrate('down')
    expect(await indexState()).toBeUndefined()
    expect(await tableExists(LEDGER_TABLE)).toBe(false)
    expect(await columnExists('sales_payments', 'operation_key')).toBe(false)

    await migrate('up')
    expect(await indexState()).toEqual({ valid: true, unique: true, partial: true })
    expect(await tableExists(LEDGER_TABLE)).toBe(true)
    expect(await columnExists('sales_payments', 'operation_key')).toBe(true)
  })
})
