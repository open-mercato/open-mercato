import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261217121758_sales_document_creation_keys } from '../Migration20261217121758_sales_document_creation_keys'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const LEDGER_TABLE = 'sales_document_creation_keys'

/**
 * Upgrade/rollback boundary of the document creation key ledger against a real PostgreSQL:
 * `up` creates the empty ledger with its two unique guards, `down` drops it, and `up`
 * reapplies cleanly, including a retry over itself.
 */
describeWithPostgres('SA4b document creation key migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client | undefined
  let schema: string

  function database(): Client {
    if (!client) throw new Error('[internal] document creation key migration test database is not connected')
    return client
  }

  async function migrate(direction: 'up' | 'down'): Promise<void> {
    const migration = Object.create(Migration20261217121758_sales_document_creation_keys.prototype) as Migration20261217121758_sales_document_creation_keys
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    for (const statement of statements) await database().query(statement)
  }

  async function tableExists(): Promise<boolean> {
    const result = await database().query(
      `select 1 from information_schema.tables where table_schema = $1 and table_name = $2`,
      [schema, LEDGER_TABLE],
    )
    return (result.rowCount ?? 0) > 0
  }

  async function insertKey(values: { tenantId: string; organizationId: string; creationKey: string; documentKind: string; documentId: string | null; state: string }): Promise<void> {
    await database().query(
      `insert into ${LEDGER_TABLE} (tenant_id, organization_id, creation_key, document_kind, document_id, state, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, now(), now())`,
      [values.tenantId, values.organizationId, values.creationKey, values.documentKind, values.documentId, values.state],
    )
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_creation_key_test', POSTGRES_USER: 'sales_creation_key', POSTGRES_PASSWORD: 'sales_creation_key' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'sales_creation_key_test',
      user: 'sales_creation_key',
      password: 'sales_creation_key',
    })
    await client.connect()
  }, 120_000)

  beforeEach(async () => {
    schema = `sales_creation_key_${randomUUID().replaceAll('-', '')}`
    await database().query(`create schema "${schema}"`)
    await database().query(`set search_path to "${schema}"`)
  })

  afterEach(async () => {
    await database().query('set search_path to public')
    await database().query(`drop schema if exists "${schema}" cascade`)
  })

  afterAll(async () => {
    await client?.end()
    await postgres?.stop()
  })

  it('creates the empty ledger with its guards, then down and up again', async () => {
    await migrate('up')
    expect(await tableExists()).toBe(true)
    expect((await database().query(`select count(*)::int as count from ${LEDGER_TABLE}`)).rows[0]).toEqual({ count: 0 })

    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const documentId = randomUUID()
    await insertKey({ ...scope, creationKey: 'checkout:1', documentKind: 'order', documentId, state: 'created' })
    await expect(insertKey({ ...scope, creationKey: 'checkout:1', documentKind: 'quote', documentId: null, state: 'retired' }))
      .rejects.toMatchObject({ code: '23505', constraint: 'sales_document_creation_keys_scope_key_unique' })
    await expect(insertKey({ ...scope, creationKey: 'checkout:2', documentKind: 'order', documentId, state: 'created' }))
      .rejects.toMatchObject({ code: '23505', constraint: 'sales_document_creation_keys_document_unique' })
    await insertKey({ ...scope, creationKey: 'checkout:3', documentKind: 'order', documentId: null, state: 'retired' })
    await insertKey({ ...scope, creationKey: 'checkout:4', documentKind: 'order', documentId: null, state: 'retired' })
    await insertKey({ ...scope, creationKey: 'checkout:5', documentKind: 'quote', documentId, state: 'created' })
    await insertKey({ tenantId: scope.tenantId, organizationId: randomUUID(), creationKey: 'checkout:1', documentKind: 'order', documentId: null, state: 'retired' })
    await insertKey({ tenantId: randomUUID(), organizationId: scope.organizationId, creationKey: 'checkout:1', documentKind: 'order', documentId: null, state: 'retired' })

    await migrate('up')
    expect((await database().query(`select count(*)::int as count from ${LEDGER_TABLE}`)).rows[0]).toEqual({ count: 6 })

    await migrate('down')
    expect(await tableExists()).toBe(false)
    await migrate('down')

    await migrate('up')
    expect(await tableExists()).toBe(true)
  })
})
