import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261203150000_wms } from '../Migration20261203150000'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const lineId = 'c0890462-d795-451c-a176-dad6bc3984b6'
const attemptId = '6481b545-c7fb-40ea-88b6-3f8a27a9470c'

describeWithPostgres('WMS receipt attempt history migration', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client | undefined

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const fixture = { POSTGRES_DB: 'wms_test', POSTGRES_USER: 'wms_test', POSTGRES_PASSWORD: 'wms_test' }
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment(fixture)
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: fixture.POSTGRES_DB,
      user: fixture.POSTGRES_USER,
      password: fixture.POSTGRES_PASSWORD,
    })
    await client.connect()
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  })

  it('preserves existing receipt quantities through upgrade, rollback, and reapply', async () => {
    if (!client) throw new Error('[internal] WMS migration test database is not connected')
    const database = client
    async function migrate(direction: 'up' | 'down') {
      const migration = Object.create(Migration20261203150000_wms.prototype) as Migration20261203150000_wms
      const statements: string[] = []
      Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
      await migration[direction]()
      for (const statement of statements) await database.query(statement)
    }

    await database.query('create table wms_receiving_lines (id uuid primary key, received_qty numeric not null)')
    await database.query('insert into wms_receiving_lines values ($1, 3)', [lineId])
    await migrate('up')
    const readLine = () => database.query('select * from wms_receiving_lines where id = $1', [lineId])
    expect((await readLine()).rows).toEqual([{ id: lineId, received_qty: '3', applied_receive_idempotency_keys: null }])

    await database.query('update wms_receiving_lines set applied_receive_idempotency_keys = $2::jsonb where id = $1',
      [lineId, JSON.stringify([attemptId])])
    expect((await readLine()).rows).toEqual([{ id: lineId, received_qty: '3', applied_receive_idempotency_keys: [attemptId] }])

    await migrate('down')
    expect((await readLine()).rows).toEqual([{ id: lineId, received_qty: '3' }])
    await migrate('up')
    expect((await readLine()).rows).toEqual([{ id: lineId, received_qty: '3', applied_receive_idempotency_keys: null }])
  })
})
