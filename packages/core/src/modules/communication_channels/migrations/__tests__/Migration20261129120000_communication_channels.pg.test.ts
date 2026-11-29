import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CommunicationChannel } from '../../data/entities'
import { Migration20261129120000_communication_channels } from '../Migration20261129120000_communication_channels'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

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
})
