import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Migration20261119031825_directory } from '../Migration20261119031825_directory'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('organization portal slug migration against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'directory_test', POSTGRES_USER: 'directory', POSTGRES_PASSWORD: 'directory' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    client = new Client({
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      database: 'directory_test', user: 'directory', password: 'directory',
    })
    await client.connect()
    await client.query([
      'create table organizations (',
      '  id uuid primary key, tenant_id uuid not null, slug text,',
      '  created_at timestamptz not null, updated_at timestamptz not null default now(),',
      '  deleted_at timestamptz,',
      '  constraint organizations_tenant_slug_uniq unique (tenant_id, slug)',
      ')',
    ].join('\n'))
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function migrate(direction: 'up' | 'down') {
    const migration = Object.create(Migration20261119031825_directory.prototype) as Migration20261119031825_directory
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    await client.query('begin')
    try {
      for (const statement of statements) await client.query(statement)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    }
  }

  async function insertOrganization(
    id: string, tenantId: string, slug: string, createdAt: string, deletedAt: string | null = null,
  ) {
    return client.query(
      'insert into organizations (id, tenant_id, slug, created_at, deleted_at) values ($1, $2, $3, $4, $5)',
      [id, tenantId, slug, createdAt, deletedAt],
    )
  }

  it('repairs existing case-insensitive collisions and preserves repaired slugs on rollback', async () => {
    const [laterId, tiedOwnerId, tiedDuplicateId] = [randomUUID(), randomUUID(), randomUUID()].sort()
    const duplicateTenant = randomUUID()
    const oldest = '2026-01-01T00:00:00Z'
    const later = '2026-01-02T00:00:00Z'
    const deleted = '2026-01-03T00:00:00Z'
    const longSlug = 'p'.repeat(150)
    const longDuplicateId = randomUUID()

    await insertOrganization(tiedDuplicateId, duplicateTenant, 'portal', oldest)
    await insertOrganization(tiedOwnerId, randomUUID(), 'Portal', oldest)
    await insertOrganization(laterId, randomUUID(), 'PORTAL', later)
    await insertOrganization(randomUUID(), randomUUID(), 'PORTAL-1', oldest)
    await insertOrganization(randomUUID(), duplicateTenant, 'PORTAL-2', oldest, deleted)
    await insertOrganization(randomUUID(), randomUUID(), 'portal-3', oldest, deleted)
    await insertOrganization(randomUUID(), randomUUID(), longSlug.toUpperCase(), oldest)
    await insertOrganization(longDuplicateId, randomUUID(), longSlug, later)

    const organizationSql = 'select id, tenant_id, slug, created_at, deleted_at from organizations order by id'
    const original = (await client.query<{ id: string; slug: string }>(organizationSql)).rows
    const repairedSlugs = new Map([
      [tiedDuplicateId, 'portal-3'],
      [laterId, 'PORTAL-2'],
      [longDuplicateId, longSlug.slice(0, 148) + '-1'],
    ])

    await migrate('up')
    const repaired = (await client.query(organizationSql)).rows
    expect(repaired).toEqual(original.map((row) => ({ ...row, slug: repairedSlugs.get(row.id) ?? row.slug })))
    await expect(insertOrganization(randomUUID(), randomUUID(), 'pOrTaL', later)).rejects.toMatchObject({
      code: '23505', constraint: 'organizations_live_slug_uniq',
    })

    await migrate('down')
    expect((await client.query(organizationSql)).rows).toEqual(repaired)
    await expect(insertOrganization(randomUUID(), randomUUID(), 'pOrTaL', later)).resolves.toMatchObject({
      rowCount: 1,
    })
  })
})
