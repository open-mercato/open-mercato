import { Migration20261216154000_calendar_sync_encryption } from '../../migrations/Migration20261216154000_calendar_sync_encryption'
import { defaultEncryptionMaps } from '../../encryption'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import {
  CalendarChannelSetup,
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarSeriesIdentity,
  CalendarSyncSettings,
} from '../../data/entities'
import { createCalendarSyncPrivacyHandler } from '../actorPrivacy'
import { Migration20261215123000_calendar_sync } from '../../migrations/Migration20261215123000_calendar_sync'
import { Migration20261227201500_calendar_sync_share_event_details_default } from '../../migrations/Migration20261227201500_calendar_sync_share_event_details_default'
import { createAutoCreatePeopleHandler } from '../auto-create-people'
import type { HubCommandRunner } from '../demotion'

const postgresUrl = process.env.OM_CALENDAR_SYNC_PG_URL
const describePostgres = postgresUrl ? describe : describe.skip

describePostgres('calendar sync on PostgreSQL', () => {
  let orm: MikroORM
  const schema = `calendar_test_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    orm = await MikroORM.init({
      clientUrl: postgresUrl,
      entities: [CalendarSyncSettings, CalendarChannelSetup, CalendarConnection, CalendarEventLink, CalendarExternalEvent, CalendarSeriesIdentity],
    })
    await orm.em.execute(`create schema "${schema}"`)
  })

  afterAll(async () => {
    try {
      await orm?.em.execute(`drop schema if exists "${schema}" cascade`)
    } finally {
      await orm?.close(true)
    }
  })

  it('backfills all protected external event fields once for an existing tenant', async () => {
    await orm.em.fork().transactional(async transaction => {
      await transaction.execute(`set local search_path to "${schema}"`)
      await transaction.execute(`create temporary table encryption_maps (
        id uuid, tenant_id uuid, organization_id uuid, entity_id text, fields_json jsonb,
        is_active boolean, created_at timestamptz, updated_at timestamptz, deleted_at timestamptz
      ) on commit drop`)
      const tenantId = randomUUID()
      await transaction.execute("insert into encryption_maps (tenant_id, entity_id, is_active) values (?, 'auth:user', true)", [tenantId])
      const migration = new Migration20261216154000_calendar_sync_encryption(transaction.getDriver(), orm.config)
      migration.up()
      const statements = migration.getQueries()
      for (const statement of [...statements, ...statements]) await transaction.execute(statement)
      const rows = await transaction.execute('select fields_json from encryption_maps where tenant_id = ? and entity_id = ?', [
        tenantId, defaultEncryptionMaps[0].entityId,
      ])
      expect(rows).toEqual([{ fields_json: defaultEncryptionMaps[0].fields }])
    })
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

  it('reports owner and participant records only within the requested scope', async () => {
    await orm.em.fork().transactional(async transaction => {
      await transaction.execute(`set local search_path to "${schema}"`)
      const migration = new Migration20261215123000_calendar_sync(transaction.getDriver(), orm.config)
      migration.up()
      for (const statement of migration.getQueries()) await transaction.execute(statement)
      const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
      const userId = randomUUID()
      const personId = randomUUID()
      const connectionId = randomUUID()
      await transaction.execute(
        `insert into calendar_sync_connections (id, tenant_id, organization_id, provider_key, channel_id, user_id, external_calendar_id)
         values (?, ?, ?, 'test', gen_random_uuid(), ?, 'primary')`,
        [connectionId, scope.tenantId, scope.organizationId, userId],
      )
      await transaction.execute(
        `insert into calendar_sync_event_links (tenant_id, organization_id, connection_id, provider_key, placement, origin, managed_person_ids)
         values (?, ?, ?, 'test', 'interaction', 'provider', ?::jsonb)`,
        [scope.tenantId, scope.organizationId, connectionId, JSON.stringify([personId])],
      )
      const handler = createCalendarSyncPrivacyHandler(transaction)
      const lookup = { identifiers: [{ kind: 'user_id', value: userId }, { kind: 'person_id', value: personId }] }
      const subjects = await handler.findSubjects!(scope, lookup)
      expect(subjects).toEqual([{ kind: 'auth:user', id: userId }, { kind: 'customers:person', id: personId }])
      expect(await handler.findSubjects!({ ...scope, organizationId: randomUUID() }, lookup)).toEqual([])
      expect(await handler.findSubjects!({ ...scope, tenantId: randomUUID() }, lookup)).toEqual([])
      const result = await handler.exportSubject({ scope, subject: subjects[0], lookup })
      expect(result.sections).toMatchObject([
        { key: 'calendar_sync_connections', records: [{ id: connectionId }] },
        { key: 'calendar_sync_event_links', records: [{ placement: 'interaction' }] },
      ])
      expect(await handler.exportSubject({ scope: { ...scope, organizationId: randomUUID() }, subject: subjects[0], lookup }))
        .toEqual({ sections: [] })
    })
  })

  it('changes share_event_details default to false for new rows while preserving existing connections', async () => {
    const isolatedSchema = `${schema}_default_sharing`
    await orm.em.execute(`create schema "${isolatedSchema}"`)
    try {
      await orm.em.fork().transactional(async transaction => {
        await transaction.execute(`set local search_path to "${isolatedSchema}"`)
        const baseMigration = new Migration20261215123000_calendar_sync(transaction.getDriver(), orm.config)
        baseMigration.up()
        for (const statement of baseMigration.getQueries()) await transaction.execute(statement)

        const tenantId = randomUUID()
        const orgId = randomUUID()
        const userId = randomUUID()
        const existingId = randomUUID()
        const newId = randomUUID()
        const revertedId = randomUUID()

        await transaction.execute(
          `insert into calendar_sync_connections (id, tenant_id, organization_id, provider_key, channel_id, user_id, external_calendar_id)
           values (?, ?, ?, 'test', gen_random_uuid(), ?, 'a-existing-cal')`,
          [existingId, tenantId, orgId, userId],
        )

        const defaultMigration = new Migration20261227201500_calendar_sync_share_event_details_default(transaction.getDriver(), orm.config)
        defaultMigration.up()
        for (const statement of defaultMigration.getQueries()) await transaction.execute(statement)

        await transaction.execute(
          `insert into calendar_sync_connections (id, tenant_id, organization_id, provider_key, channel_id, user_id, external_calendar_id)
           values (?, ?, ?, 'test', gen_random_uuid(), ?, 'b-new-cal')`,
          [newId, tenantId, orgId, userId],
        )

        const rollbackMigration = new Migration20261227201500_calendar_sync_share_event_details_default(transaction.getDriver(), orm.config)
        rollbackMigration.down()
        for (const statement of rollbackMigration.getQueries()) await transaction.execute(statement)

        await transaction.execute(
          `insert into calendar_sync_connections (id, tenant_id, organization_id, provider_key, channel_id, user_id, external_calendar_id)
           values (?, ?, ?, 'test', gen_random_uuid(), ?, 'c-reverted-cal')`,
          [revertedId, tenantId, orgId, userId],
        )

        const rows = await transaction.execute<Array<{ id: string; share_event_details: boolean }>>(
          'select id, share_event_details from calendar_sync_connections where id in (?, ?, ?) order by external_calendar_id asc',
          [existingId, newId, revertedId],
        )
        expect(rows).toEqual([
          { id: existingId, share_event_details: true },
          { id: newId, share_event_details: false },
          { id: revertedId, share_event_details: true },
        ])
      })
    } finally {
      await orm.em.execute(`drop schema if exists "${isolatedSchema}" cascade`)
    }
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
