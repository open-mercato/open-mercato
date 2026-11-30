import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CommunicationChannel } from '../../data/entities'
import { Migration20261129120000_communication_channels } from '../Migration20261129120000_communication_channels'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

/**
 * The statements of the rollback procedure in
 * .ai/specs/2026-11-29-channel-inbound-sources.md (steps 1, 2, 4 and 6); keep
 * them in step with the spec so the documented procedure is what this test runs.
 */
const ROLLBACK = {
  backup: `create table communication_channels_inbound_sources_backup as
    select id, tenant_id, organization_id, user_id, provider_key, is_active, inbound_sources, inbound_sources_updated_at, false as paused_by_rollback
      from communication_channels
     where inbound_sources is not null`,
  pause: `with paused as (
      update communication_channels c
         set is_active = false, last_error = 'inbound_sources_paused_for_rollback'
        from communication_channels_inbound_sources_backup b
       where c.id = b.id and c.is_active = true and not (c.inbound_sources @> '["INBOX"]'::jsonb)
      returning c.id
    )
    update communication_channels_inbound_sources_backup b set paused_by_rollback = true from paused where b.id = paused.id`,
  clear: `update communication_channels set inbound_sources = null, inbound_sources_updated_at = null
     where inbound_sources is not null`,
  restore: `update communication_channels c
       set inbound_sources = b.inbound_sources,
           inbound_sources_updated_at = greatest(now(), b.inbound_sources_updated_at + interval '1 millisecond')
      from communication_channels_inbound_sources_backup b
     where c.id = b.id and c.inbound_sources is null`,
  resume: `update communication_channels c
       set is_active = true, last_error = null
      from communication_channels_inbound_sources_backup b
     where c.id = b.id and b.paused_by_rollback and c.deleted_at is null
       and c.inbound_sources is not null and c.last_error = 'inbound_sources_paused_for_rollback'`,
  drop: `drop table communication_channels_inbound_sources_backup`,
}

describeWithPostgres('Migration20261129120000_communication_channels against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver> | undefined

  beforeAll(async () => {
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'channels', POSTGRES_USER: 'channels', POSTGRES_PASSWORD: 'channels' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: [CommunicationChannel],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'channels', user: 'channels', password: 'channels',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  async function run(direction: 'up' | 'down'): Promise<void> {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const migration = Object.create(Migration20261129120000_communication_channels.prototype) as Migration20261129120000_communication_channels
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration[direction]()
    for (const statement of statements) await orm.em.getConnection().execute(statement)
  }

  async function columns(): Promise<Array<{ column_name: string; is_nullable: string; column_default: string | null }>> {
    return orm!.em.getConnection().execute(
      `select column_name, is_nullable, column_default from information_schema.columns
        where table_name = 'communication_channels' and column_name like 'inbound_sources%' order by column_name`,
    )
  }

  it('refuses to go down while a channel has selected sources, then goes down and up on a table with rows', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork()
    const configured = em.create(CommunicationChannel, {
      tenantId: randomUUID(), organizationId: null, providerKey: 'imap', channelType: 'email', displayName: 'Configured',
      inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date(),
    })
    em.create(CommunicationChannel, {
      tenantId: randomUUID(), organizationId: null, providerKey: 'imap', channelType: 'email', displayName: 'Default',
    })
    await em.flush()

    await expect(run('down')).rejects.toThrow(/inbound sources rollback procedure/)
    expect((await columns()).map((column) => column.column_name)).toEqual(['inbound_sources', 'inbound_sources_updated_at'])

    await orm.em.getConnection().execute(`update communication_channels set inbound_sources = null where id = ?`, [configured.id])
    await run('down')
    expect(await columns()).toEqual([])
    await run('down')

    await run('up')
    expect(await columns()).toEqual([
      { column_name: 'inbound_sources', is_nullable: 'YES', column_default: null },
      { column_name: 'inbound_sources_updated_at', is_nullable: 'YES', column_default: null },
    ])
    const rows = await orm.em.getConnection().execute(`select inbound_sources, inbound_sources_updated_at from communication_channels`)
    expect(rows).toEqual([
      { inbound_sources: null, inbound_sources_updated_at: null },
      { inbound_sources: null, inbound_sources_updated_at: null },
    ])
  }, 60_000)

  it('keeps every selection, deleted channels included, and the inactive state of already-inactive channels across the rollback, down and up', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const connection = orm.em.getConnection()
    await connection.execute('delete from communication_channels')
    const em = orm.em.fork()
    const version = new Date('2026-11-01T00:00:00.000Z')
    const make = (displayName: string, inboundSources: string[] | null, isActive: boolean) =>
      em.create(CommunicationChannel, {
        tenantId: randomUUID(), organizationId: null, providerKey: 'imap', channelType: 'email', displayName,
        inboundSources, inboundSourcesUpdatedAt: inboundSources ? version : null, isActive,
        lastError: isActive ? null : 'disconnected by its owner',
      })
    const offersOnly = make('Offers only', ['Offers'], true)
    const mixed = make('Offers and INBOX', ['INBOX', 'Offers'], true)
    const inactive = make('Inactive Offers', ['Offers'], false)
    const defaults = make('Default', null, true)
    const deleted = make('Deleted Offers', ['Offers'], true)
    deleted.deletedAt = new Date()
    await em.flush()

    await connection.execute(ROLLBACK.backup)
    await connection.execute(ROLLBACK.pause)
    const backup = await connection.execute(`select id, paused_by_rollback from communication_channels_inbound_sources_backup order by id`)
    expect(Object.fromEntries(backup.map((row: { id: string; paused_by_rollback: boolean }) => [row.id, row.paused_by_rollback]))).toEqual({
      [offersOnly.id]: true,
      [mixed.id]: false,
      [inactive.id]: false,
      [deleted.id]: true,
    })

    await connection.execute(ROLLBACK.clear)
    await run('down')
    await run('up')
    await connection.execute(ROLLBACK.restore)
    await connection.execute(ROLLBACK.resume)
    await connection.execute(ROLLBACK.drop)

    const rows = await connection.execute(
      `select id, is_active, last_error, inbound_sources, inbound_sources_updated_at from communication_channels`,
    )
    const byId = Object.fromEntries(rows.map((row: { id: string }) => [row.id, row]))
    expect(byId[offersOnly.id]).toMatchObject({ is_active: true, last_error: null, inbound_sources: ['Offers'] })
    expect(new Date(byId[offersOnly.id].inbound_sources_updated_at).getTime()).toBeGreaterThan(version.getTime())
    expect(byId[mixed.id]).toMatchObject({ is_active: true, last_error: null, inbound_sources: ['INBOX', 'Offers'] })
    expect(new Date(byId[mixed.id].inbound_sources_updated_at).getTime()).toBeGreaterThan(version.getTime())
    expect(byId[deleted.id]).toMatchObject({ is_active: false, last_error: 'inbound_sources_paused_for_rollback', inbound_sources: ['Offers'] })

    await connection.execute('update communication_channels set deleted_at = null where id = ?', [deleted.id])
    const [undeleted] = await connection.execute(`select is_active, inbound_sources from communication_channels where id = ?`, [deleted.id])
    expect(undeleted).toMatchObject({ is_active: false, inbound_sources: ['Offers'] })
    expect(byId[inactive.id]).toMatchObject({ is_active: false, last_error: 'disconnected by its owner', inbound_sources: ['Offers'] })
    expect(byId[defaults.id]).toMatchObject({ is_active: true, inbound_sources: null, inbound_sources_updated_at: null })
  }, 60_000)
})
