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
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { createAutoCreatePeopleHandler } from '../auto-create-people'
import type { HubCommandRunner } from '../demotion'
import { runFencedConnectionCleanup } from '../lifecycle'
import { runInboundSync } from '../inbound-runner'
import { FakeCalendarProviderAdapter } from '../provider/fake-adapter'

const postgresUrl = process.env.OM_CALENDAR_SYNC_PG_URL
const describePostgres = postgresUrl ? describe : describe.skip

describePostgres('calendar sync on PostgreSQL', () => {
  let orm: MikroORM
  const schema = `calendar_test_${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    orm = await MikroORM.init({
      clientUrl: postgresUrl,
      entities: [CalendarSyncSettings, CalendarChannelSetup, CalendarConnection, CalendarEventLink, CalendarExternalEvent, CalendarSeriesIdentity, CommunicationChannel],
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

  it('hard-deletes copied calendar_sync_external_events on disconnect cleanup and retention sweep (#13939)', async () => {
    const localSchema = `calendar_cleanup_${randomUUID().replaceAll('-', '')}`
    await orm.em.execute(`create schema "${localSchema}"`)
    const scopedOrm = await MikroORM.init({
      clientUrl: postgresUrl,
      schema: localSchema,
      entities: [CalendarSyncSettings, CalendarChannelSetup, CalendarConnection, CalendarEventLink, CalendarExternalEvent, CalendarSeriesIdentity, CommunicationChannel, User],
    })
    try {
      const f = scopedOrm.em.fork()
      await f.execute(`set search_path to "${localSchema}"`)
      const migration = new Migration20261215123000_calendar_sync(f.getDriver(), scopedOrm.config)
      migration.up()
      for (const statement of migration.getQueries()) await f.execute(statement)
      await f.execute(`create table "${localSchema}".communication_channels (
        id uuid primary key,
        provider_key text not null,
        channel_type text not null default 'calendar',
        display_name text not null default 'Calendar',
        external_identifier text null,
        credentials_ref uuid null,
        capabilities json null,
        is_active boolean not null default true,
        user_id uuid null,
        is_primary boolean not null default false,
        visibility text not null default 'private',
        poll_interval_seconds int null,
        last_polled_at timestamptz null,
        connected_at timestamptz null,
        status text not null,
        last_error text null,
        channel_state json null,
        inbound_sources json null,
        inbound_sources_updated_at timestamptz null,
        lifecycle_generation bigint not null default 0,
        tenant_id uuid not null,
        organization_id uuid null,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        deleted_at timestamptz null
      )`)

      await f.execute(`create table "${localSchema}".users (
        id uuid primary key,
        tenant_id uuid null,
        organization_id uuid null,
        email text not null,
        email_hash text null,
        name text null,
        password_hash text null,
        is_confirmed boolean not null default true,
        kind varchar(20) not null default 'human',
        timezone text null,
        last_login_at timestamptz null,
        created_at timestamptz not null default now(),
        updated_at timestamptz null,
        deleted_at timestamptz null,
        anonymized_at timestamptz null
      )`)

      const tenantId = randomUUID()
      const organizationId = randomUUID()
      const userId = randomUUID()
      const channelId = randomUUID()
      const connectionId = randomUUID()
      const linkId = randomUUID()

      await f.execute(
        `insert into "${localSchema}".users (id, tenant_id, organization_id, email, is_confirmed)
         values (?, ?, ?, 'owner@example.com', true)`,
        [userId, tenantId, organizationId],
      )

      await f.execute(
        `insert into "${localSchema}".communication_channels (id, tenant_id, organization_id, user_id, provider_key, status, is_active, lifecycle_generation)
         values (?, ?, ?, ?, 'fake_cal', 'disconnected', false, 2)`,
        [channelId, tenantId, organizationId, userId],
      )
      await f.execute(
        `insert into "${localSchema}".calendar_sync_connections (id, tenant_id, organization_id, provider_key, channel_id, user_id, external_calendar_id, status, lease_epoch, paused_reason)
         values (?, ?, ?, 'fake_cal', ?, ?, 'primary', 'paused', 5, 'disconnect')`,
        [connectionId, tenantId, organizationId, channelId, userId],
      )
      await f.execute(
        `insert into "${localSchema}".calendar_sync_event_links (id, tenant_id, organization_id, connection_id, provider_key, placement, origin, state, ical_uid)
         values (?, ?, ?, ?, 'fake_cal', 'external', 'provider', 'linked', 'uid-1')`,
        [linkId, tenantId, organizationId, connectionId],
      )
      await f.execute(
        `insert into "${localSchema}".calendar_sync_external_events (id, tenant_id, organization_id, link_id, connection_id, owner_user_id, provider_key, kind, starts_at, ends_at, title)
         values (gen_random_uuid(), ?, ?, ?, ?, ?, 'fake_cal', 'meeting', now(), now() + interval '1 hour', 'Private Meeting')`,
        [tenantId, organizationId, linkId, connectionId, userId],
      )

      const cleanupResult = await runFencedConnectionCleanup(
        { em: scopedOrm.em.fork(), now: () => new Date() },
        { connectionId, tenantId },
      )
      expect(cleanupResult).toEqual({ completed: true, capped: false })

      const remainingAfterDisconnect = await scopedOrm.em.fork().execute<Array<{ cnt: string }>>(
        `select count(*)::text as cnt from "${localSchema}".calendar_sync_external_events where connection_id = ?`,
        [connectionId],
      )
      expect(Number(remainingAfterDisconnect[0]?.cnt)).toBe(0)

      // Retention sweep also hard-deletes expired external events on an active connection
      const activeChannelId = randomUUID()
      const activeConnId = randomUUID()
      const expiredLinkId = randomUUID()
      const freshLinkId = randomUUID()
      const credRef = randomUUID()

      await f.execute(
        `insert into "${localSchema}".communication_channels (id, tenant_id, organization_id, user_id, provider_key, status, is_active, credentials_ref, lifecycle_generation)
         values (?, ?, ?, ?, 'fake_cal', 'connected', true, ?, 1)`,
        [activeChannelId, tenantId, organizationId, userId, credRef],
      )
      await f.execute(
        `insert into "${localSchema}".calendar_sync_connections (id, tenant_id, organization_id, provider_key, channel_id, user_id, external_calendar_id, status, lease_epoch, channel_generation)
         values (?, ?, ?, 'fake_cal', ?, ?, 'primary', 'active', 1, 1)`,
        [activeConnId, tenantId, organizationId, activeChannelId, userId],
      )
      await f.execute(
        `insert into "${localSchema}".calendar_sync_event_links (id, tenant_id, organization_id, connection_id, provider_key, placement, origin, state, ical_uid)
         values (?, ?, ?, ?, 'fake_cal', 'external', 'provider', 'linked', 'uid-expired'),
                (?, ?, ?, ?, 'fake_cal', 'external', 'provider', 'linked', 'uid-fresh')`,
        [expiredLinkId, tenantId, organizationId, activeConnId, freshLinkId, tenantId, organizationId, activeConnId],
      )
      await f.execute(
        `insert into "${localSchema}".calendar_sync_external_events (id, tenant_id, organization_id, link_id, connection_id, owner_user_id, provider_key, kind, starts_at, ends_at, title)
         values (gen_random_uuid(), ?, ?, ?, ?, ?, 'fake_cal', 'meeting', now() - interval '400 days', now() - interval '399 days', 'Old Event'),
                (gen_random_uuid(), ?, ?, ?, ?, ?, 'fake_cal', 'meeting', now(), now() + interval '1 hour', 'Current Event')`,
        [tenantId, organizationId, expiredLinkId, activeConnId, userId, tenantId, organizationId, freshLinkId, activeConnId, userId],
      )

      const fake = new FakeCalendarProviderAdapter({ providerKey: 'fake_cal' })
      const syncResult = await runInboundSync(
        {
          em: scopedOrm.em.fork(),
          applyDeps: { em: scopedOrm.em.fork() } as never,
          getAdapter: () => fake,
          credentialsService: { resolveById: async () => ({ accessToken: 'tok' }), resolve: async () => ({ accessToken: 'tok' }) } as never,
          enqueueWork: jest.fn(),
        },
        { connectionId: activeConnId, tenantId },
      )
      expect(syncResult.outcome).toBe('completed')

      const remainingAfterRetention = await scopedOrm.em.fork().execute<Array<{ title: string }>>(
        `select title from "${localSchema}".calendar_sync_external_events where connection_id = ?`,
        [activeConnId],
      )
      expect(remainingAfterRetention).toEqual([{ title: 'Current Event' }])
    } finally {
      await scopedOrm.close(true)
      await orm.em.execute(`drop schema if exists "${localSchema}" cascade`)
    }
  })
})
