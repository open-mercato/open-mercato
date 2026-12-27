import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { CommunicationChannel } from '../../data/entities'
import { Migration20261129120000_communication_channels } from '../Migration20261129120000_communication_channels'
import { createConnectedChannelRow } from '../../lib/connect-channel'
import { assertInboundSourcesVersion, isInboundSourcesChangedError } from '../../lib/inbound-sources-fence'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

/**
 * The statements of the rollback procedure in
 * .ai/specs/2026-11-29-channel-inbound-sources.md (steps 1, 2, 4, 6 and 7, with
 * the reactivation gate of step 2); keep
 * them in step with the spec so the documented procedure is what this test runs.
 */
const ROLLBACK = {
  lock: `lock table communication_channels in exclusive mode`,
  freezeHeld: `do $$ begin
      if pg_try_advisory_xact_lock_shared(hashtextextended('communication_channels:inbound_sources:writes', 0)) then
        raise exception 'the inbound sources freeze of step 0 is not held';
      end if;
    end $$`,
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
     where c.id = b.id and c.inbound_sources is null and c.inbound_sources_updated_at is null`,
  resume: `update communication_channels c
       set is_active = true, last_error = null
      from communication_channels_inbound_sources_backup b
     where c.id = b.id and b.paused_by_rollback
       and c.inbound_sources is not null and c.last_error = 'inbound_sources_paused_for_rollback'`,
  drop: `drop table communication_channels_inbound_sources_backup`,
  gateTable: `create table communication_channels_inbound_sources_gate as
    select c.id, c.tenant_id, c.organization_id, c.user_id, c.provider_key, c.external_identifier,
           (c.deleted_at is null) as match_mailbox
      from communication_channels c
      join communication_channels_inbound_sources_backup b on b.id = c.id
     where not (b.inbound_sources @> '["INBOX"]'::jsonb)`,
  gateFunction: `create function communication_channels_inbound_sources_gate() returns trigger language plpgsql as $$
    begin
      if new.is_active and exists (
        select 1 from communication_channels_inbound_sources_gate g
         where g.id = new.id
            or (g.match_mailbox and g.external_identifier is not null and g.tenant_id = new.tenant_id
                and g.organization_id is not distinct from new.organization_id
                and g.user_id is not distinct from new.user_id and g.provider_key = new.provider_key
                and g.external_identifier = new.external_identifier)
      ) then
        new.is_active := false;
        new.last_error := 'inbound_sources_paused_for_rollback';
      end if;
      return new;
    end $$`,
  gateTrigger: `create trigger communication_channels_inbound_sources_gate before insert or update of is_active on communication_channels
    for each row execute function communication_channels_inbound_sources_gate()`,
  liftRestored: `delete from communication_channels_inbound_sources_gate g using communication_channels c
     where c.id = g.id and c.inbound_sources is not null and (c.deleted_at is null or not g.match_mailbox)`,
  listHeld: `select c.id as channel_id, g.id as gate_entry
      from communication_channels c
      left join communication_channels_inbound_sources_gate g
        on g.id = c.id
        or (g.match_mailbox and g.external_identifier is not null and g.tenant_id = c.tenant_id
            and g.organization_id is not distinct from c.organization_id and g.user_id is not distinct from c.user_id
            and g.provider_key = c.provider_key and g.external_identifier = c.external_identifier)
     where c.is_active = false
       and (c.last_error = 'inbound_sources_paused_for_rollback'
            or c.id in (select id from communication_channels_inbound_sources_backup where paused_by_rollback))
     union select g.id, g.id from communication_channels_inbound_sources_gate g`,
  resnapshot: [
    `create temp table inbound_sources_resnapshot on commit drop as
       select c.id from communication_channels c
       left join communication_channels_inbound_sources_backup b on b.id = c.id
      where c.inbound_sources is not null
        and (b.id is null or c.inbound_sources is distinct from b.inbound_sources
             or c.inbound_sources_updated_at is distinct from b.inbound_sources_updated_at)`,
    `update communication_channels_inbound_sources_backup b
        set inbound_sources = c.inbound_sources, inbound_sources_updated_at = c.inbound_sources_updated_at
       from communication_channels c
      where c.id = b.id and b.id in (select id from inbound_sources_resnapshot)`,
    `insert into communication_channels_inbound_sources_backup
     select c.id, c.tenant_id, c.organization_id, c.user_id, c.provider_key, c.is_active, c.inbound_sources, c.inbound_sources_updated_at, false
       from communication_channels c
      where c.id in (select id from inbound_sources_resnapshot)
        and c.id not in (select id from communication_channels_inbound_sources_backup)`,
    `insert into communication_channels_inbound_sources_gate
     select c.id, c.tenant_id, c.organization_id, c.user_id, c.provider_key, c.external_identifier, true
       from communication_channels c
      where c.id in (select id from inbound_sources_resnapshot)
        and not (c.inbound_sources @> '["INBOX"]'::jsonb)
        and c.id not in (select id from communication_channels_inbound_sources_gate)`,
  ],
  dropGate: [
    `drop trigger communication_channels_inbound_sources_gate on communication_channels`,
    `drop function communication_channels_inbound_sources_gate()`,
    `drop table communication_channels_inbound_sources_gate`,
  ],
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
    expect(byId[deleted.id]).toMatchObject({ is_active: true, last_error: null, inbound_sources: ['Offers'] })

    await connection.execute('update communication_channels set deleted_at = null where id = ?', [deleted.id])
    const [undeleted] = await connection.execute(`select is_active, inbound_sources from communication_channels where id = ?`, [deleted.id])
    expect(undeleted).toMatchObject({ is_active: true, inbound_sources: ['Offers'] })
    expect(byId[inactive.id]).toMatchObject({ is_active: false, last_error: 'disconnected by its owner', inbound_sources: ['Offers'] })
    expect(byId[defaults.id]).toMatchObject({ is_active: true, inbound_sources: null, inbound_sources_updated_at: null })
  }, 60_000)

  it('keeps narrowed channels paused across reconnects during the rollback until their selection is restored or the owner accepts INBOX', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const connection = orm.em.getConnection()
    await connection.execute('delete from communication_channels')
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const version = new Date('2026-11-01T00:00:00.000Z')
    const make = (displayName: string, mailbox: string, inboundSources: string[] | null, isActive: boolean, userId: string = randomUUID()) =>
      em.create(CommunicationChannel, {
        tenantId, organizationId: null, userId, providerKey: 'imap', channelType: 'email', displayName,
        externalIdentifier: mailbox, inboundSources, inboundSourcesUpdatedAt: inboundSources ? version : null, isActive,
        lastError: isActive ? null : 'disconnected by its owner',
      })
    const paused = make('Offers only', 'offers@example.com', ['Offers'], true)
    const alreadyInactive = make('Inactive Offers', 'inactive@example.com', ['Offers'], false)
    const mixed = make('Offers and INBOX', 'mixed@example.com', ['INBOX', 'Offers'], true)
    const deletedDuring = make('Deleted during the rollback', 'during@example.com', ['Offers'], true)
    const deletedBefore = make('Deleted before the rollback', 'before@example.com', ['Offers'], true)
    deletedBefore.deletedAt = new Date()
    const successor = make('Connected again before the rollback', 'before@example.com', null, false, deletedBefore.userId ?? undefined)
    const unrestored = make('Unrestored Offers', 'unrestored@example.com', ['Offers'], true)
    await em.flush()

    await connection.execute(ROLLBACK.backup)
    await connection.execute(ROLLBACK.gateTable)
    await connection.execute(ROLLBACK.gateFunction)
    await connection.execute(ROLLBACK.gateTrigger)
    await connection.execute(ROLLBACK.pause)
    const gated = await connection.execute('select id from communication_channels_inbound_sources_gate')
    expect(gated.map((row: { id: string }) => row.id).sort()).toEqual(
      [paused.id, alreadyInactive.id, deletedDuring.id, deletedBefore.id, unrestored.id].sort(),
    )

    const state = async (id: string) =>
      (await connection.execute('select is_active, last_error from communication_channels where id = ?', [id]))[0]
    const reconnectWithConnectCode = async (channel: CommunicationChannel) =>
      createConnectedChannelRow({
        em: orm!.em.fork(),
        adapter: { channelType: 'email', capabilities: {} as CommunicationChannel['capabilities'] } as never,
        providerKey: 'imap',
        displayName: channel.displayName,
        externalIdentifier: channel.externalIdentifier ?? null,
        credentialsRefId: randomUUID(),
        userId: channel.userId ?? null,
        scope: { tenantId, organizationId: null },
      })
    const healed = await reconnectWithConnectCode(paused)
    expect(healed.id).toBe(paused.id)
    expect(await state(paused.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })

    const reconnect = `update communication_channels set is_active = true, status = 'connected', last_error = null, connected_at = now() where id = ?`
    await connection.execute(reconnect, [mixed.id])
    expect(await state(mixed.id)).toEqual({ is_active: true, last_error: null })

    await connection.execute(`update communication_channels set deleted_at = now() where id = ?`, [deletedDuring.id])
    const replacement = await reconnectWithConnectCode(deletedDuring)
    expect(replacement.id).not.toBe(deletedDuring.id)
    expect(await state(replacement.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })

    await connection.execute(reconnect, [successor.id])
    expect(await state(successor.id)).toEqual({ is_active: true, last_error: null })

    await connection.execute(`create role om_gate_app_writer`)
    await connection.execute(`grant select, insert, update on communication_channels to om_gate_app_writer`)
    const asApplicationRole = (sql: string, params: unknown[]) =>
      orm!.em.fork().transactional(async (trx) => {
        const trxConnection = trx.getConnection()
        const context = trx.getTransactionContext()
        await trxConnection.execute('set local role om_gate_app_writer', [], 'all', context)
        await trxConnection.execute(sql, params, 'all', context)
      })
    await expect(asApplicationRole(reconnect, [alreadyInactive.id])).rejects.toThrow(/permission denied/)
    await connection.execute(`grant select on communication_channels_inbound_sources_gate to om_gate_app_writer`)
    await asApplicationRole(reconnect, [alreadyInactive.id])
    expect(await state(alreadyInactive.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })

    await connection.execute(ROLLBACK.clear)
    await run('down')
    await connection.execute(reconnect, [paused.id])
    await connection.execute(reconnect, [unrestored.id])
    expect(await state(paused.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })
    expect(await state(unrestored.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })
    await run('up')
    await connection.execute(`update communication_channels set inbound_sources_updated_at = now() where id = ?`, [unrestored.id])
    await connection.execute(`update communication_channels set inbound_sources = null, inbound_sources_updated_at = now() where id = ?`, [mixed.id])
    await connection.execute(ROLLBACK.restore)
    await connection.execute(ROLLBACK.liftRestored)
    await connection.execute(ROLLBACK.resume)

    const [mixedAfter] = await connection.execute('select inbound_sources from communication_channels where id = ?', [mixed.id])
    expect(mixedAfter).toEqual({ inbound_sources: null })
    expect(await state(paused.id)).toEqual({ is_active: true, last_error: null })
    expect(await state(alreadyInactive.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })
    await connection.execute(reconnect, [unrestored.id])
    expect(await state(unrestored.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })
    const [unrestoredBackup] = await connection.execute('select paused_by_rollback from communication_channels_inbound_sources_backup where id = ?', [unrestored.id])
    expect(unrestoredBackup).toEqual({ paused_by_rollback: true })
    expect(await state(unrestored.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })
    const held = (await connection.execute(ROLLBACK.listHeld)) as Array<{ channel_id: string; gate_entry: string | null }>
    const holders = new Map<string, Array<string | null>>()
    for (const row of held) holders.set(row.channel_id, [...(holders.get(row.channel_id) ?? []), row.gate_entry])
    expect(Array.from(holders.keys()).sort()).toEqual([alreadyInactive.id, unrestored.id, replacement.id, deletedDuring.id].sort())
    expect(holders.get(replacement.id)).toEqual([deletedDuring.id])
    expect(holders.get(unrestored.id)).toEqual([unrestored.id])
    expect(holders.get(alreadyInactive.id)).toEqual([null])
    await connection.execute(reconnect, [replacement.id])
    expect(await state(replacement.id)).toEqual({ is_active: false, last_error: 'inbound_sources_paused_for_rollback' })

    await connection.execute('delete from communication_channels_inbound_sources_gate where id = ?', [unrestored.id])
    await connection.execute(reconnect, [unrestored.id])
    expect(await state(unrestored.id)).toEqual({ is_active: true, last_error: null })
    await connection.execute(reconnect, [alreadyInactive.id])
    expect(await state(alreadyInactive.id)).toEqual({ is_active: true, last_error: null })
    await connection.execute('delete from communication_channels_inbound_sources_gate where id = ?', [deletedDuring.id])
    await connection.execute(reconnect, [replacement.id])
    expect(await state(replacement.id)).toEqual({ is_active: true, last_error: null })

    expect(await connection.execute('select id from communication_channels_inbound_sources_gate')).toEqual([])
    for (const statement of ROLLBACK.dropGate) await connection.execute(statement)
    await connection.execute(ROLLBACK.drop)
    await connection.execute(`drop owned by om_gate_app_writer`)
    await connection.execute(`drop role om_gate_app_writer`)
    expect(await connection.execute(`select tgname from pg_trigger where tgname = 'communication_channels_inbound_sources_gate'`)).toEqual([])
  }, 60_000)

  it('makes a delete and reconnect during the snapshot wait for the gate, so the successor of a channel live at the start stays paused, and lets a poll cursor commit finish without a deadlock', async () => {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    const connection = orm.em.getConnection()
    await connection.execute('delete from communication_channels')
    const em = orm.em.fork()
    const tenantId = randomUUID()
    const polledVersion = new Date('2026-11-01T00:00:00.000Z')
    const live = em.create(CommunicationChannel, {
      tenantId, organizationId: null, userId: randomUUID(), providerKey: 'imap', channelType: 'email', displayName: 'Live Offers',
      externalIdentifier: 'live@example.com', inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date('2026-11-01T00:00:00.000Z'), isActive: true,
    })
    const withInbox = em.create(CommunicationChannel, {
      tenantId, organizationId: null, userId: randomUUID(), providerKey: 'imap', channelType: 'email', displayName: 'Offers and INBOX',
      externalIdentifier: 'with-inbox@example.com', inboundSources: ['INBOX', 'Offers'], inboundSourcesUpdatedAt: polledVersion, isActive: true,
    })
    const polled = em.create(CommunicationChannel, {
      tenantId, organizationId: null, userId: randomUUID(), providerKey: 'imap', channelType: 'email', displayName: 'Polled Offers',
      externalIdentifier: 'polled@example.com', inboundSources: ['Offers'], inboundSourcesUpdatedAt: polledVersion, isActive: true,
    })
    await em.flush()

    await expect(
      orm.em.fork().transactional(async (trx) => {
        await trx.getConnection().execute(ROLLBACK.freezeHeld, [], 'all', trx.getTransactionContext())
      }),
    ).rejects.toThrow(/freeze of step 0 is not held/)

    let releaseFreeze: () => void = () => undefined
    let freezeTaken: () => void = () => undefined
    const freezeHeld = new Promise<void>((resolve) => { freezeTaken = resolve })
    const freeze = orm.em.fork().transactional(async (freezeTrx) => {
      await freezeTrx.getConnection().execute(
        `select pg_advisory_xact_lock(hashtextextended('communication_channels:inbound_sources:writes', 0))`,
        [],
        'all',
        freezeTrx.getTransactionContext(),
      )
      freezeTaken()
      await new Promise<void>((resolve) => { releaseFreeze = resolve })
    })
    await freezeHeld

    let pollLocked: () => void = () => undefined
    const pollHoldsRow = new Promise<void>((resolve) => { pollLocked = resolve })
    const poll = orm.em.fork().transactional(async (pollTrx) => {
      const pollConnection = pollTrx.getConnection()
      const pollContext = pollTrx.getTransactionContext()
      await pollConnection.execute('select id from communication_channels where id = ? for update', [polled.id], 'all', pollContext)
      pollLocked()
      await new Promise((resolve) => setTimeout(resolve, 600))
      await pollConnection.execute('update communication_channels set last_polled_at = now() where id = ?', [polled.id], 'all', pollContext)
    })
    await pollHoldsRow

    let concurrentDone = false
    let concurrent: Promise<CommunicationChannel> | undefined
    let ingestDone = false
    let ingest: Promise<unknown> | undefined
    await orm.em.fork().transactional(async (trx) => {
      const trxConnection = trx.getConnection()
      const context = trx.getTransactionContext()
      const inTransaction = (sql: string) => trxConnection.execute(sql, [], 'all', context)
      await inTransaction(ROLLBACK.lock)
      await inTransaction(ROLLBACK.freezeHeld)
      ingest = orm!.em.fork().transactional(async (ingestTrx) => {
        await assertInboundSourcesVersion(ingestTrx as never, polled, polledVersion.getTime())
      }).then(
        () => { ingestDone = true; return null },
        (error: unknown) => { ingestDone = true; return error },
      )
      concurrent = (async () => {
        await connection.execute('update communication_channels set deleted_at = now() where id = ?', [live.id])
        const successor = await createConnectedChannelRow({
          em: orm!.em.fork(),
          adapter: { channelType: 'email', capabilities: {} as CommunicationChannel['capabilities'] } as never,
          providerKey: 'imap',
          displayName: 'Live Offers',
          externalIdentifier: 'live@example.com',
          credentialsRefId: randomUUID(),
          userId: live.userId ?? null,
          scope: { tenantId, organizationId: null },
        })
        concurrentDone = true
        return successor
      })()
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(concurrentDone).toBe(false)
      expect(ingestDone).toBe(false)
      await inTransaction(ROLLBACK.backup)
      await inTransaction(ROLLBACK.gateTable)
      await inTransaction(ROLLBACK.gateFunction)
      await inTransaction(ROLLBACK.gateTrigger)
      await inTransaction(ROLLBACK.pause)
    })
    releaseFreeze()
    await freeze
    await poll
    const ingestError = await ingest!
    expect(isInboundSourcesChangedError(ingestError)).toBe(true)
    expect((ingestError as { reason?: string }).reason).toBe('missing')
    const successor = await concurrent!
    expect(await connection.execute('select is_active, last_error from communication_channels where id = ?', [polled.id])).toEqual([
      { is_active: false, last_error: 'inbound_sources_paused_for_rollback' },
    ])
    expect(successor.id).not.toBe(live.id)
    const rows = await connection.execute(
      'select id, is_active, last_error, deleted_at is not null as deleted from communication_channels where external_identifier = ? order by created_at',
      ['live@example.com'],
    )
    const byId = Object.fromEntries(rows.map((row: { id: string }) => [row.id, row]))
    expect(byId[live.id]).toMatchObject({ is_active: false, last_error: 'inbound_sources_paused_for_rollback', deleted: true })
    expect(byId[successor.id]).toMatchObject({ is_active: false, last_error: 'inbound_sources_paused_for_rollback', deleted: false })
    const [gate] = await connection.execute('select match_mailbox from communication_channels_inbound_sources_gate where id = ?', [live.id])
    expect(gate).toEqual({ match_mailbox: true })

    await connection.execute(
      `update communication_channels set inbound_sources = '["Offers"]'::jsonb, inbound_sources_updated_at = now() where id = ?`,
      [withInbox.id],
    )
    const late = orm.em.fork()
    const lateNarrowed = late.create(CommunicationChannel, {
      tenantId, organizationId: null, userId: randomUUID(), providerKey: 'imap', channelType: 'email', displayName: 'Narrowed after the snapshot',
      externalIdentifier: 'late@example.com', inboundSources: ['Offers'], inboundSourcesUpdatedAt: new Date(), isActive: true,
    })
    await late.flush()
    let releaseSecondFreeze: () => void = () => undefined
    let secondFreezeTaken: () => void = () => undefined
    const secondFreezeHeld = new Promise<void>((resolve) => { secondFreezeTaken = resolve })
    const secondFreeze = orm.em.fork().transactional(async (freezeTrx) => {
      await freezeTrx.getConnection().execute(
        `select pg_advisory_xact_lock(hashtextextended('communication_channels:inbound_sources:writes', 0))`,
        [],
        'all',
        freezeTrx.getTransactionContext(),
      )
      secondFreezeTaken()
      await new Promise<void>((resolve) => { releaseSecondFreeze = resolve })
    })
    await secondFreezeHeld
    await orm.em.fork().transactional(async (trx) => {
      const run = (sql: string) => trx.getConnection().execute(sql, [], 'all', trx.getTransactionContext())
      await run(ROLLBACK.lock)
      await run(ROLLBACK.freezeHeld)
      for (const statement of ROLLBACK.resnapshot) await run(statement)
      await run(ROLLBACK.pause)
    })
    releaseSecondFreeze()
    await secondFreeze
    for (const channel of [withInbox, lateNarrowed]) {
      const backupRows = await connection.execute(
        'select inbound_sources, paused_by_rollback from communication_channels_inbound_sources_backup where id = ?',
        [channel.id],
      )
      expect(backupRows).toEqual([{ inbound_sources: ['Offers'], paused_by_rollback: true }])
      expect(await connection.execute('select match_mailbox from communication_channels_inbound_sources_gate where id = ?', [channel.id])).toEqual([
        { match_mailbox: true },
      ])
      expect(await connection.execute('select is_active, last_error from communication_channels where id = ?', [channel.id])).toEqual([
        { is_active: false, last_error: 'inbound_sources_paused_for_rollback' },
      ])
    }

    for (const statement of ROLLBACK.dropGate) await connection.execute(statement)
    await connection.execute(ROLLBACK.drop)
  }, 60_000)
})
