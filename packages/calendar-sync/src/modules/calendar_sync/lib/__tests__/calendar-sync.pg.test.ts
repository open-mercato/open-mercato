import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { CalendarSyncSettings } from '../../data/entities'
import { Migration20261215123000_calendar_sync } from '../../migrations/Migration20261215123000_calendar_sync'
import { createAutoCreatePeopleHandler } from '../auto-create-people'
import type { HubCommandRunner } from '../demotion'

const postgresUrl = process.env.OM_CALENDAR_SYNC_PG_URL
const describePostgres = postgresUrl ? describe : describe.skip

describePostgres('calendar sync on PostgreSQL', () => {
  let orm: MikroORM
  const schema = `calendar_test_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    orm = await MikroORM.init({ clientUrl: postgresUrl, entities: [CalendarSyncSettings] })
    await orm.em.execute(`create schema "${schema}"`)
  })

  afterAll(async () => {
    try {
      await orm?.em.execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm?.close(true)
    }
  })

  it('creates and removes all seven tables', async () => {
    await orm.em.fork().transactional(async transaction => {
      await transaction.execute(`set local search_path to "${schema}"`)
      const tables = () => transaction.execute('select tablename from pg_tables where schemaname = ?', [schema])
      for (const direction of ['up', 'down'] as const) {
        const migration = new Migration20261215123000_calendar_sync(transaction.getDriver(), orm.config)
        migration[direction]()
        for (const statement of migration.getQueries()) await transaction.execute(statement)
        expect(await tables()).toHaveLength(direction === 'up' ? 7 : 0)
      }
    })
  })

  it('serializes concurrent imports through the customer write commit', async () => {
    const table = `"${schema}".people`
    await orm.em.execute(`create table ${table} (id uuid primary key default gen_random_uuid(), email text)`)
    const email = 'alex@example.org'
    const read = () => orm.em.execute<{ id: string }[]>(`select id from ${table} where email = ?`, [email])
    let arrivals = 0
    const bothReady = Promise.withResolvers<void>()
    const commands: HubCommandRunner = {
      async execute<Result>(_command: string, input: Record<string, unknown>, options?: Parameters<HubCommandRunner['execute']>[2]) {
        if (++arrivals === 2) bothReady.resolve()
        await bothReady.promise
        return orm.em.fork().transactional(async transaction => {
          await options?.beforeTransactionalWrite?.(transaction)
          await transaction.execute('select pg_sleep(0.05)')
          const [person] = await transaction.execute<{ id: string }[]>(
            `insert into ${table} (email) values (?) returning id`, [input.primaryEmail],
          )
          return { entityId: person.id } as Result
        })
      },
    }
    const handler = createAutoCreatePeopleHandler({
      em: orm.em,
      commands,
      personMatcher: {
        async matchPeopleByEmails() {
          return (await read()).map(person => ({ email, personId: person.id }))
        },
      },
    })
    const input = {
      tenantId: randomUUID(), organizationId: randomUUID(), providerKey: 'test',
      eligibleAttendees: [{ email, name: 'Alex Lee', self: false, organizer: false, resource: false, status: 'accepted' as const }],
    }
    const results = await Promise.all([handler(input), handler(input)])
    const people = await read()
    expect(people).toHaveLength(1)
    expect(results).toEqual([[people[0].id], [people[0].id]])
  })
})
