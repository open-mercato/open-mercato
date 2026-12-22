import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261129172601_auth } from '../Migration20261129172601_auth'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('app initialization state migration', () => {
  let postgres: StartedTestContainer | undefined
  let clients: Client[] = []

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'init_test', POSTGRES_USER: 'init_test', POSTGRES_PASSWORD: 'init_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    const connection = {
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'init_test',
      user: 'init_test',
      password: 'init_test',
    }
    clients = [new Client(connection), new Client(connection)]
    await Promise.all(clients.map((client) => client.connect()))
  }, 120_000)

  afterAll(async () => {
    try {
      await Promise.all(clients.map((client) => client.end()))
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  it('allows one initializer and leaves existing data alone on rollback', async () => {
    const [firstClient, secondClient] = clients
    async function migrate(direction: 'up' | 'down') {
      const migration = Object.create(Migration20261129172601_auth.prototype) as Migration20261129172601_auth
      const statements: string[] = []
      Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
      await migration[direction]()
      for (const statement of statements) await firstClient.query(statement)
    }

    await firstClient.query('CREATE TABLE users (id uuid PRIMARY KEY)')
    const userId = randomUUID()
    await firstClient.query('INSERT INTO users VALUES ($1)', [userId])
    await migrate('up')
    const results = await Promise.all(clients.map((client) => client.query(
      'INSERT INTO app_initializations (id, name) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING',
      [randomUUID(), 'mercato-init'],
    )))
    expect(results.map((result) => result.rowCount).sort()).toEqual([0, 1])
    const { rows } = await secondClient.query('SELECT completed_at FROM app_initializations')
    expect(rows).toEqual([{ completed_at: null }])

    await migrate('down')
    expect((await firstClient.query("SELECT to_regclass('app_initializations') AS marker")).rows)
      .toEqual([{ marker: null }])
    expect((await firstClient.query('SELECT id FROM users')).rows).toEqual([{ id: userId }])
  })

  it('lets a new initializer clear a marker only after the previous holder disconnects', async () => {
    const connection = {
      host: postgres!.getHost(),
      port: postgres!.getMappedPort(5432),
      database: 'init_test',
      user: 'init_test',
      password: 'init_test',
    }
    const lockSql = "SELECT pg_try_advisory_lock(hashtext('mercato-init')) AS locked"
    const clearSql = "DELETE FROM app_initializations WHERE name = 'mercato-init' AND completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM users)"
    const migration = Object.create(Migration20261129172601_auth.prototype) as Migration20261129172601_auth
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration.up()
    const admin = new Client(connection)
    const interrupted = new Client(connection)
    const successor = new Client(connection)
    await Promise.all([admin.connect(), interrupted.connect(), successor.connect()])
    try {
      await admin.query('DROP TABLE IF EXISTS users')
      await admin.query('CREATE TABLE users (id uuid PRIMARY KEY)')
      for (const statement of statements) await admin.query(statement)
      expect((await interrupted.query(lockSql)).rows).toEqual([{ locked: true }])
      await interrupted.query("INSERT INTO app_initializations (id, name) VALUES ($1, 'mercato-init')", [randomUUID()])

      expect((await successor.query(lockSql)).rows).toEqual([{ locked: false }])
      await interrupted.end()
      expect((await successor.query(lockSql)).rows).toEqual([{ locked: true }])
      expect((await successor.query(clearSql)).rowCount).toBe(1)
    } finally {
      await successor.end()
      await admin.query('DROP TABLE IF EXISTS app_initializations')
      await admin.end()
    }
  })

  it('resolves the marker through search_path when an earlier schema shadows public', async () => {
    const [client] = clients
    const migration = Object.create(Migration20261129172601_auth.prototype) as Migration20261129172601_auth
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration.up()
    await client.query('DROP TABLE IF EXISTS users')
    await client.query('CREATE TABLE users (id uuid PRIMARY KEY)')
    for (const statement of statements) await client.query(statement)
    await client.query('CREATE SCHEMA shadow')
    await client.query('SET search_path TO shadow, public')
    try {
      expect((await client.query("SELECT current_schema() AS schema")).rows).toEqual([{ schema: 'shadow' }])
      expect((await client.query("SELECT to_regclass('app_initializations')::text AS marker")).rows)
        .toEqual([{ marker: 'app_initializations' }])
      const markerId = randomUUID()
      await client.query('INSERT INTO app_initializations (id, name) VALUES ($1, $2)', [markerId, 'mercato-init'])
      const cancelWithoutUsers = 'DELETE FROM app_initializations WHERE id = $1 AND completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM users)'
      await client.query('INSERT INTO users VALUES ($1)', [randomUUID()])
      expect((await client.query(cancelWithoutUsers, [markerId])).rowCount).toBe(0)
      await client.query('DELETE FROM users')
      expect((await client.query(cancelWithoutUsers, [markerId])).rowCount).toBe(1)
      expect((await client.query('SELECT count(*)::int AS count FROM public.app_initializations')).rows).toEqual([{ count: 0 }])
    } finally {
      await client.query('SET search_path TO public')
      await client.query('DROP SCHEMA shadow CASCADE')
      await client.query('DROP TABLE app_initializations')
    }
  })
})
