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

  it('goes down and up again on a table with rows, keeping existing rows readable', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const em = orm.em.fork()
    em.create(CommunicationChannel, {
      tenantId: randomUUID(), organizationId: null, providerKey: 'imap', channelType: 'email', displayName: 'Existing',
      inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date(),
    })
    await em.flush()

    await run('down')
    expect(await columns()).toEqual([])
    await run('down')

    await run('up')
    expect(await columns()).toEqual([
      { column_name: 'inbound_sources', is_nullable: 'YES', column_default: null },
      { column_name: 'inbound_sources_updated_at', is_nullable: 'YES', column_default: null },
    ])
    const rows = await orm.em.getConnection().execute(`select inbound_sources, inbound_sources_updated_at from communication_channels`)
    expect(rows).toEqual([{ inbound_sources: null, inbound_sources_updated_at: null }])
  }, 60_000)
})
