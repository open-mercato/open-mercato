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
import { buildAllowedChannelScopeCondition } from '../channel-reader'
import { Migration20261215123000_calendar_sync } from '../../migrations/Migration20261215123000_calendar_sync'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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

  it('filters setups and org-less connections in PostgreSQL via buildAllowedChannelScopeCondition with limit=1 pagination', async () => {
    await orm.em.fork().transactional(async transaction => {
      await transaction.execute(`set local search_path to "${schema}"`)
      const migration = new Migration20261215123000_calendar_sync(transaction.getDriver(), orm.config)
      migration.up()
      for (const statement of migration.getQueries()) await transaction.execute(statement)
      await transaction.execute(`create temporary table communication_channels (
        id uuid primary key,
        tenant_id uuid not null,
        organization_id uuid null,
        user_id uuid null
      ) on commit drop`)

      const tenantId = randomUUID()
      const userId = randomUUID()
      const orgA = randomUUID()
      const orgB = randomUUID()
      const excludedNullSetupCh = randomUUID()
      const allowedOrgBCh = randomUUID()
      const excludedOrgASetupCh = randomUUID()
      const allowedNullOrgCh = randomUUID()
      const missingChannelSetupId = randomUUID()
      const connExcludedId = randomUUID()
      const connAllowedNullId = randomUUID()
      const connMissingChId = randomUUID()

      for (const [chId, orgId] of [
        [excludedNullSetupCh, orgA],
        [allowedOrgBCh, orgB],
        [excludedOrgASetupCh, orgA],
        [allowedNullOrgCh, null],
      ] as const) {
        await transaction.execute(
          `insert into communication_channels (id, tenant_id, organization_id, user_id) values (?, ?, ?, ?)`,
          [chId, tenantId, orgId, userId],
        )
      }

      const timestamps = [
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:01:00.000Z',
        '2026-01-01T00:02:00.000Z',
        '2026-01-01T00:03:00.000Z',
        '2026-01-01T00:04:00.000Z',
      ]
      const setupsToSeed: Array<[string, string | null, string]> = [
        [excludedNullSetupCh, null, timestamps[0]],
        [allowedOrgBCh, orgB, timestamps[1]],
        [excludedOrgASetupCh, orgA, timestamps[2]],
        [allowedNullOrgCh, null, timestamps[3]],
        [missingChannelSetupId, null, timestamps[4]],
      ]
      for (const [chId, orgId, createdAt] of setupsToSeed) {
        await transaction.execute(
          `insert into calendar_sync_channel_setups (channel_id, tenant_id, organization_id, user_id, attempts, created_at, updated_at)
           values (?, ?, ?, ?, 1, ?::timestamptz, ?::timestamptz)`,
          [chId, tenantId, orgId, userId, createdAt, createdAt],
        )
      }

      for (const [connId, chId, createdAt] of [
        [connExcludedId, excludedNullSetupCh, timestamps[0]],
        [connAllowedNullId, allowedNullOrgCh, timestamps[1]],
        [connMissingChId, missingChannelSetupId, timestamps[2]],
      ] as const) {
        await transaction.execute(
          `insert into calendar_sync_connections (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id, status, created_at, updated_at)
           values (?, ?, null, ?, ?, 'fixture', ?, 'active', ?::timestamptz, ?::timestamptz)`,
          [connId, tenantId, userId, chId, connId, createdAt, createdAt],
        )
      }

      const channelScopeCondition = buildAllowedChannelScopeCondition([orgB])
      const collected: string[] = []
      let cursor: { createdAt: Date; channelId: string } | null = null
      for (let page = 0; page < 10; page += 1) {
        const andConditions: Record<string, unknown>[] = [
          { $or: [{ organizationId: null }, { organizationId: { $in: [orgB] } }] },
          channelScopeCondition,
        ]
        if (cursor) {
          andConditions.push({
            $or: [
              { createdAt: { $gt: cursor.createdAt } },
              { createdAt: cursor.createdAt, channelId: { $gt: cursor.channelId } },
            ],
          })
        }
        const rows = await findWithDecryption(
          transaction,
          CalendarChannelSetup,
          { tenantId, userId, $and: andConditions },
          { orderBy: { createdAt: 'ASC', channelId: 'ASC' }, limit: 2 },
          { tenantId, organizationId: orgB },
        )
        const hasMore = rows.length > 1
        const pageRows = hasMore ? rows.slice(0, 1) : rows
        collected.push(...pageRows.map((row) => row.channelId))
        if (!hasMore || pageRows.length === 0) break
        const last = pageRows[pageRows.length - 1]
        cursor = { createdAt: last.createdAt, channelId: last.channelId }
      }

      expect(collected).toEqual([allowedOrgBCh, allowedNullOrgCh, missingChannelSetupId])

      const orgLessConnections = await findWithDecryption(
        transaction,
        CalendarConnection,
        { tenantId, userId, organizationId: null, deletedAt: null, $and: [channelScopeCondition] },
        { orderBy: { createdAt: 'ASC' } },
        { tenantId, organizationId: orgB },
      )
      expect(orgLessConnections.map((conn) => conn.id)).toEqual([connAllowedNullId, connMissingChId])
    })
  })
})
