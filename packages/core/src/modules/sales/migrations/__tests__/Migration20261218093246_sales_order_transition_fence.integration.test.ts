import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261218093246_sales_order_transition_fence } from '../Migration20261218093246_sales_order_transition_fence'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

/**
 * Upgrade/rollback boundary of the order transition fence columns against a real PostgreSQL:
 * `up` adds both nullable/defaulted columns to existing rows without a backfill, `down` drops
 * them, and both directions reapply cleanly over themselves.
 */
describeWithPostgres('SA4c order transition fence migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client | undefined
  let schema: string

  function database(): Client {
    if (!client) throw new Error('[internal] order transition fence migration test database is not connected')
    return client
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(Migration20261218093246_sales_order_transition_fence.prototype) as Migration20261218093246_sales_order_transition_fence
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    for (const statement of statements) await database().query(statement)
  }

  async function columns(): Promise<Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>> {
    const result = await database().query(
      `select column_name, data_type, is_nullable, column_default from information_schema.columns
       where table_schema = $1 and table_name = 'sales_orders'
         and column_name in ('cancellation_transition_id', 'staff_notification_deferred')
       order by column_name`,
      [schema],
    )
    return result.rows
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_transition_fence_test', POSTGRES_USER: 'sales_fence', POSTGRES_PASSWORD: 'sales_fence' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'sales_transition_fence_test',
      user: 'sales_fence',
      password: 'sales_fence',
    })
    await client.connect()
  }, 120_000)

  beforeEach(async () => {
    schema = `sales_transition_fence_${randomUUID().replaceAll('-', '')}`
    await database().query(`create schema "${schema}"`)
    await database().query(`set search_path to "${schema}"`)
    await database().query(`create table sales_orders (id uuid primary key, status text null)`)
  })

  afterEach(async () => {
    await database().query('set search_path to public')
    await database().query(`drop schema if exists "${schema}" cascade`)
  })

  afterAll(async () => {
    await client?.end()
    await postgres?.stop()
  })

  it('adds both columns to existing orders without a backfill, then down and up again', async () => {
    const existingId = randomUUID()
    await database().query(`insert into sales_orders (id, status) values ($1, 'canceled')`, [existingId])

    await migrate('up')
    expect(await columns()).toEqual([
      { column_name: 'cancellation_transition_id', data_type: 'uuid', is_nullable: 'YES', column_default: null },
      { column_name: 'staff_notification_deferred', data_type: 'boolean', is_nullable: 'NO', column_default: 'false' },
    ])
    expect((await database().query(
      `select cancellation_transition_id, staff_notification_deferred from sales_orders where id = $1`,
      [existingId],
    )).rows).toEqual([{ cancellation_transition_id: null, staff_notification_deferred: false }])

    const transitionId = randomUUID()
    await database().query(
      `update sales_orders set cancellation_transition_id = $2, staff_notification_deferred = true where id = $1`,
      [existingId, transitionId],
    )
    await migrate('up')
    expect((await database().query(
      `select cancellation_transition_id, staff_notification_deferred from sales_orders where id = $1`,
      [existingId],
    )).rows).toEqual([{ cancellation_transition_id: transitionId, staff_notification_deferred: true }])
    await expect(database().query(
      `update sales_orders set staff_notification_deferred = null where id = $1`,
      [existingId],
    )).rejects.toMatchObject({ code: '23502' })

    await migrate('down')
    expect(await columns()).toEqual([])
    await migrate('down')
    expect((await database().query(`select count(*)::int as count from sales_orders`)).rows[0]).toEqual({ count: 1 })

    await migrate('up')
    expect((await columns()).map((column) => column.column_name)).toEqual([
      'cancellation_transition_id',
      'staff_notification_deferred',
    ])
  })
})
