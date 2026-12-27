import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { Client, Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely'
import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import { buildChannelInboxPredicate } from '../../../communication_channels/lib/channel-inbox-predicate'
import {
  buildInboundMessagePredicate,
  findInboundChannelMessageIds,
} from '../../../communication_channels/lib/inbound-message-predicate'
import { enrichers } from '../../../communication_channels/data/enrichers'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import messageEntities, { Message } from '../../data/entities'
import { GET as openMessage, DELETE as deleteMessage } from '../[id]/route'
import { PUT as markRead, DELETE as markUnread } from '../[id]/read/route'
import { PUT as archive, DELETE as unarchive } from '../[id]/archive/route'
import '../../commands/messages'
import '../../commands/recipients'
import { listMessagesSchema } from '../../data/validators'
import { ChannelThreadMapping, CommunicationChannel, MessageReaction } from '../../../communication_channels/data/entities'
import type { MessagesParticipantScopeDatabase } from '../../lib/participantScope'
import { GET as list } from '../route'
import { GET as unread } from '../unread-count/route'

const resolveMessageContextMock = jest.fn<(...args: unknown[]) => Promise<unknown>>()
const findWithDecryptionMock = jest.fn<(
  em: unknown,
  entity: unknown,
  where: { id?: { $in?: string[] }; messageId?: { $in?: string[] } },
) => Promise<unknown[]>>()

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => ({
  ...jest.requireActual<typeof import('../../lib/routeHelpers')>('@open-mercato/core/modules/messages/lib/routeHelpers'),
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/find')>('@open-mercato/shared/lib/encryption/find'),
  findOneWithDecryption: (manager: { findOne: (entity: unknown, where: unknown) => Promise<unknown> }, entity: { name: string }, where: unknown) =>
    entity.name === 'User' ? null : manager.findOne(entity, where),
  findWithDecryption: (...args: Parameters<typeof findWithDecryptionMock>) => findWithDecryptionMock(...args),
}))

jest.mock('../../events', () => ({ emitMessagesEvent: jest.fn() }))

const describePg = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const tenantId = randomUUID()
const organizationId = randomUUID()
const userId = randomUUID()
const senderId = randomUUID()
const channelId = randomUUID()
const conversationId = randomUUID()
const threadId = randomUUID()
const widenedId = randomUUID()
const recipientId = randomUUID()
const schema = `inbox_routes_${randomUUID().replace(/-/g, '')}`
const request = (folder: string) => new Request(`http://localhost/api/messages?folder=${folder}`)
const countRequest = () => new Request('http://localhost/api/messages/unread-count')

type ListPayload = { items: Array<{ id: string; status: string; readAt: string | null }>; total: number; page: number; pageSize: number; totalPages: number }

function legacyListKey(folder: string) {
  const input = listMessagesSchema.parse({ folder })
  const canonical = Object.entries(input).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => [key, value ?? null])
  const signature = createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 32)
  return `messages:list:v1|tenant:${tenantId}|org:${organizationId}|user:${userId}|filters:${signature}`
}

describePg('actual inbox routes with PostgreSQL and warm legacy caches', () => {
  const originalCacheFlag = process.env.ENABLE_CRUD_API_CACHE
  let postgres: StartedTestContainer | undefined
  let client: Client
  let orm: Awaited<ReturnType<typeof MikroORM.init>>
  let db: Kysely<MessagesParticipantScopeDatabase>
  let created = false
  let featuresGranted = true
  let afterAggregate: (() => Promise<void>) | undefined
  const statements: CompiledQuery[] = []
  const cache = createCacheService({ strategy: 'memory' })
  const cacheGet = jest.spyOn(cache, 'get')
  const cacheSet = jest.spyOn(cache, 'set')
  const rbac = { userHasAllFeatures: jest.fn(async (
    _userId: string,
    _required: string[],
    _scope: { tenantId: string | null; organizationId: string | null },
  ) => featuresGranted) }
  const em = { getKysely: () => db, find: jest.fn(async () => []) }
  const container = { resolve: (name: string) => {
    if (name === 'em') return em
    if (name === 'cache') return cache
    if (name === 'rbacService') return rbac
    if (name === 'communicationChannelsBuildChannelInboxPredicate') return buildChannelInboxPredicate
    if (name === 'communicationChannelsBuildInboundMessagePredicate') return buildInboundMessagePredicate
    if (name === 'communicationChannelsIsInboundMessage') return findInboundChannelMessageIds
    throw new Error(`[internal] Unexpected test dependency ${name}`)
  } }

  beforeAll(async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    let connectionString = process.env.OM_CHANNEL_INBOX_PG_URL
    if (!connectionString) {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16')
        .withEnvironment({ POSTGRES_PASSWORD: 'postgres' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start()
      connectionString = `postgresql://postgres:postgres@${postgres.getHost()}:${postgres.getMappedPort(5432)}/postgres`
    }
    client = new Client({ connectionString, connectionTimeoutMillis: 5000, query_timeout: 10000 })
    await client.connect()
    await client.query(`create schema "${schema}"`)
    created = true
    await client.query(`set search_path to "${schema}"`)
    orm = await MikroORM.init({
      driver: PostgreSqlDriver, clientUrl: connectionString, schema,
      entities: messageEntities,
      driverOptions: { options: `-c search_path=${schema}` },
    })
    await orm.schema.create()
    await client.query(`
      alter table messages alter column subject set default 'Subject', alter column body set default 'Body',
        alter column is_draft set default false, alter column visibility set default 'public',
        alter column source_entity_type set default 'communication_channels.external_conversation',
        alter column sent_at set default now(), alter column created_at set default now(), alter column updated_at set default now();
      alter table message_recipients alter column created_at set default now();
      create table attachments (record_id text, entity_id text);
      create table communication_channels (id uuid, tenant_id uuid, organization_id uuid, user_id uuid, deleted_at timestamptz);
      create table external_conversations (id uuid, channel_id uuid, tenant_id uuid, organization_id uuid);
      create table channel_thread_mappings (external_conversation_id uuid, message_thread_id uuid, channel_id uuid, tenant_id uuid, organization_id uuid, assigned_user_id uuid);
      create table message_channel_links (message_id uuid, external_conversation_id uuid, direction text, tenant_id uuid, organization_id uuid);
    `)
    const scopedUrl = new URL(connectionString)
    const connectionOptions = scopedUrl.searchParams.get('options')
    scopedUrl.searchParams.set('options', [connectionOptions, `-c search_path=${schema}`].filter(Boolean).join(' '))
    db = new Kysely<MessagesParticipantScopeDatabase>({
      dialect: new PostgresDialect({ pool: new Pool({ connectionString: scopedUrl.toString(), max: 1, connectionTimeoutMillis: 5000, statement_timeout: 10000 }) }),
      log: async (event) => {
        if (event.level !== 'query') return
        statements.push(event.query)
        if (afterAggregate && event.query.sql.includes('count(*)') && event.query.sql.includes('"messages" as "m"')) {
          const materialize = afterAggregate
          afterAggregate = undefined
          await materialize()
        }
      },
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: { $in?: string[] }; messageId?: { $in?: string[] } }) => {
      if (entity === Message) return (where.id?.$in ?? []).map(id => ({ id, senderUserId: senderId, type: 'default', visibility: 'public', subject: id, body: `fixture preview ${id}`, threadId, sentAt: new Date('2026-01-01T00:00:00Z') }))
      if (entity === MessageReaction) return (where.messageId?.$in ?? []).map(messageId => ({ messageId, emoji: 'test', reactedByUserId: userId, providerKey: 'test' }))
      return []
    })
  }, 120_000)

  beforeEach(async () => {
    featuresGranted = true
    afterAggregate = undefined
    statements.length = 0
    await runWithCacheTenant(tenantId, () => cache.clear())
    cacheGet.mockClear()
    cacheSet.mockClear()
    rbac.userHasAllFeatures.mockClear()
    resolveMessageContextMock.mockResolvedValue({ ctx: { container }, scope: { userId, tenantId, organizationId } })
    await client.query('truncate messages, message_external_participants, message_channel_inbox_states, message_recipients, message_channel_links, channel_thread_mappings, external_conversations, communication_channels')
    await client.query('insert into communication_channels values ($1,$2,$3,null,null)', [channelId, tenantId, organizationId])
    await client.query('insert into external_conversations values ($1,$2,$3,$4)', [conversationId, channelId, tenantId, organizationId])
    await client.query('insert into channel_thread_mappings values ($1,$2,$3,$4,$5,null)', [conversationId, threadId, channelId, tenantId, organizationId])
    for (const id of [widenedId, recipientId]) {
      await client.query('insert into messages(id,thread_id,sender_user_id,tenant_id,organization_id) values ($1,$2,$3,$4,$5)', [id, threadId, senderId, tenantId, organizationId])
      await client.query('insert into message_channel_links values ($1,$2,\'inbound\',$3,$4)', [id, conversationId, tenantId, organizationId])
    }
    await client.query('insert into message_recipients(message_id,recipient_user_id) values ($1,$2)', [recipientId, userId])
  })

  afterAll(async () => {
    try {
      if (orm) await orm.close(true)
      if (db) await db.destroy()
      if (created) await client.query(`drop schema "${schema}" cascade`)
    } finally {
      if (originalCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
      else process.env.ENABLE_CRUD_API_CACHE = originalCacheFlag
      try {
        await client?.end()
      } finally {
        await postgres?.stop()
      }
    }
  })

  it('rechecks both operators after each channel action without granting recipient access', async () => {
    const second = randomUUID()
    const params = { id: widenedId }
    const actions = [
      [openMessage, 'GET', 'read'], [markUnread, 'DELETE', 'unread'], [markRead, 'PUT', 'read'],
      [archive, 'PUT', 'archived'], [unarchive, 'DELETE', 'read'], [deleteMessage, 'DELETE', 'deleted'],
    ] as const
    let undoLast: () => Promise<void> = async () => { throw new Error('[internal] No command to undo') }
    const commandBus = {
      async execute(id: string, { input, ctx }: { input: unknown; ctx: CommandRuntimeContext }) {
        const handler = commandRegistry.get(id)
        if (!handler) throw new Error('[internal] Missing message command')
        const before = await handler.prepare?.(input, ctx)
        const result = await handler.execute(input, ctx)
        const after = await handler.captureAfter?.(input, result, ctx)
        const log = await handler.buildLog?.({ input, ctx, result, snapshots: { before: before?.before, after } })
        expect(log?.snapshotBefore).toMatchObject({ messageId: widenedId })
        expect(log?.snapshotAfter).toMatchObject({ messageId: widenedId })
        undoLast = async () => {
          if (!handler.undo || !log) throw new Error('[internal] Missing undo')
          await handler.undo({ input, ctx, logEntry: { snapshotBefore: log.snapshotBefore, snapshotAfter: log.snapshotAfter } })
        }
        return { result, logEntry: null }
      },
    }
    const setOperatorContext = (actor: string, canAccess = true) => {
      const session = orm.em.fork()
      const scoped = { resolve(name: string) {
        if (name === 'em') return session
        if (name === 'commandBus') return commandBus
        if (name === 'communicationChannelsResolveChannelThreadAccess') return async () => ({ canAccess })
        return container.resolve(name)
      } }
      resolveMessageContextMock.mockResolvedValue({
        ctx: { container: scoped }, scope: { userId: actor, tenantId, organizationId },
      })
    }
    const items = async (folder: string) => ((await (await list(request(folder))).json()) as ListPayload).items
    const saved = async () => (await items('all')).find(item => item.id === widenedId)?.status
    const call = (handler: typeof openMessage, method: string) =>
      handler(new Request(`http://localhost/api/messages/${widenedId}`, { method }), { params })

    const preview = () => openMessage(new Request(`http://localhost/api/messages/${widenedId}?skipMarkRead=1`), { params })
    setOperatorContext(userId, false)
    expect((await preview()).status).toBe(403)
    setOperatorContext(userId)
    await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 2 })
    expect(await (await preview()).json()).toMatchObject({ isRead: false, canArchive: true, isArchived: false, recipients: [] })
    expect((await client.query('select * from message_channel_inbox_states')).rowCount).toBe(0)
    expect((await client.query('select * from message_recipients where message_id=$1', [widenedId])).rowCount).toBe(0)
    await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 2 })

    setOperatorContext(second)
    expect((await call(archive, 'PUT')).status).toBe(200)
    expect(await saved()).toBe('archived')
    await undoLast()
    expect(await saved()).toBe('unread')
    expect((await call(archive, 'PUT')).status).toBe(200)

    for (const [action, method] of actions) {
      for (const revoke of ['assignment', 'mailbox', 'feature']) {
        setOperatorContext(userId)
        expect((await call(action, method)).status).toBe(200)
        expect((await client.query('select * from message_recipients where message_id=$1', [widenedId])).rowCount).toBe(0)
        if (revoke === 'assignment') await client.query('update channel_thread_mappings set assigned_user_id=$1', [second])
        if (revoke === 'mailbox') await client.query('update communication_channels set user_id=$1', [second])
        if (revoke === 'feature') featuresGranted = false
        setOperatorContext(userId, false)
        for (const folder of ['all', 'inbox', 'archived']) {
          expect((await items(folder)).map(item => item.id)).toEqual(folder === 'archived' ? [] : [recipientId])
        }
        await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 1 })
        for (const [denied, verb] of actions) expect((await call(denied, verb)).status).toBe(403)
        expect((await openMessage(request('inbox&skipMarkRead=1'), { params: { id: recipientId } })).status).toBe(200)
        await expect(undoLast()).rejects.toThrow('Channel state unavailable')
        featuresGranted = true
        await client.query('update channel_thread_mappings set assigned_user_id=null; update communication_channels set user_id=null')
        setOperatorContext(second)
        expect(await saved()).toBe('archived')
        setOperatorContext(userId)
        expect(await saved()).toBe('unread')
        expect((await items('archived')).map(item => item.id)).toEqual([])
        await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 2 })
        expect((await items('inbox')).some(item => item.id === widenedId)).toBe(true)
        await expect(undoLast()).rejects.toThrow('Channel state unavailable')
      }
    }
    setOperatorContext(userId)
    expect((await call(openMessage, 'GET')).status).toBe(200)
    expect((await call(deleteMessage, 'DELETE')).status).toBe(200)
    expect(await (await preview()).json()).toMatchObject({ canArchive: false, isArchived: false })
    expect(await saved()).toBeUndefined()
    await undoLast()
    expect(await saved()).toBe('read')
    setOperatorContext(second)
    expect(await saved()).toBe('archived')
  })

  it.each(['sharing', 'assignment', 'effective feature'])('denies widened previews and counts after %s revocation despite warmed caches', async (revocation) => {
    const payloads = new Map<string, ListPayload>()
    for (const folder of ['inbox', 'all']) {
      const payload: ListPayload = await (await list(request(folder))).json()
      expect(payload.items.map(item => item.id).sort()).toEqual([widenedId, recipientId].sort())
      payloads.set(folder, payload)
      await runWithCacheTenant(tenantId, () => cache.set(legacyListKey(folder), payload))
    }
    await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 2 })
    await runWithCacheTenant(tenantId, () => cache.set(`messages:unread-count:u=${userId}:org=${organizationId}`, 2))
    if (revocation === 'sharing') await client.query('update communication_channels set user_id=$1', [senderId])
    if (revocation === 'assignment') await client.query('update channel_thread_mappings set assigned_user_id=$1', [senderId])
    if (revocation === 'effective feature') featuresGranted = false
    cacheGet.mockClear()
    cacheSet.mockClear()
    for (const folder of ['inbox', 'all']) {
      const payload: ListPayload = await (await list(request(folder))).json()
      expect(payload.items.map(item => item.id)).toEqual([recipientId])
      expect(payload.total).toBe(1)
    }
    await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 1 })
    if (revocation === 'effective feature') {
      expect(cacheGet).toHaveBeenCalledTimes(3)
      expect(cacheSet).toHaveBeenCalledTimes(3)
      const executed = statements.length
      await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 1 })
      for (const folder of ['inbox', 'all']) {
        const cached: ListPayload = await (await list(request(folder))).json()
        expect(cached.items.map(item => item.id)).toEqual([recipientId])
      }
      expect(statements).toHaveLength(executed)
    } else {
      expect(cacheGet).not.toHaveBeenCalled()
      expect(cacheSet).not.toHaveBeenCalled()
    }
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(userId, ['messages.view'], { tenantId, organizationId })
    for (const folder of ['inbox', 'all']) {
      expect(await runWithCacheTenant(tenantId, () => cache.get(legacyListKey(folder)))).toEqual(payloads.get(folder))
    }
  })

  it.each(['sharing', 'assignment', 'effective feature'])('preserves explicit read state across %s revocation and restoration', async (revocation) => {
    const readAt = '2026-01-02T00:00:00.000Z'
    await client.query("update message_recipients set status='read',read_at=$1 where message_id=$2 and recipient_user_id=$3", [readAt, recipientId, userId])

    async function expectInbox(eligible: boolean) {
      for (const folder of ['inbox', 'all']) {
        const payload: ListPayload = await (await list(request(folder))).json()
        expect(payload.items.find(item => item.id === recipientId)).toMatchObject({ status: 'read', readAt })
        expect(payload.items.map(item => item.id).sort()).toEqual(eligible ? [recipientId, widenedId].sort() : [recipientId])
      }
      await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: eligible ? 1 : 0 })
    }

    async function setEligible(eligible: boolean) {
      const otherUser = eligible ? null : senderId
      if (revocation === 'sharing') await client.query('update communication_channels set user_id=$1', [otherUser])
      if (revocation === 'assignment') await client.query('update channel_thread_mappings set assigned_user_id=$1', [otherUser])
      if (revocation === 'effective feature') featuresGranted = eligible
    }

    await expectInbox(true)
    await setEligible(false)
    await expectInbox(false)
    await setEligible(true)
    await expectInbox(true)
  })

  it('executes one count statement while an independent connection materializes an unread recipient at the old statement boundary', async () => {
    await client.query('delete from message_recipients')
    await client.query('delete from messages where id=$1', [recipientId])
    await client.query('delete from message_channel_links where message_id=$1', [recipientId])
    let materialized = false
    afterAggregate = async () => {
      await client.query('insert into message_recipients(message_id,recipient_user_id) values ($1,$2)', [widenedId, userId])
      materialized = true
    }
    statements.length = 0
    await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 1 })
    expect(materialized).toBe(true)
    expect(statements).toHaveLength(1)
    await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 1 })
  })

  it.each([
    ['unopened', '', 1],
    ['unread recipient counted once', 'insert into message_recipients(message_id,recipient_user_id) values ($1,$2)', 1],
    ['read', "insert into message_recipients(message_id,recipient_user_id,status) values ($1,$2,'read')", 0],
    ['archived', 'insert into message_recipients(message_id,recipient_user_id,archived_at) values ($1,$2,now())', 0],
    ['deleted recipient', 'insert into message_recipients(message_id,recipient_user_id,deleted_at) values ($1,$2,now())', 0],
    ['unopened draft', 'update messages set is_draft=true where id=$1', 0],
    ['deleted message', 'update messages set deleted_at=now() where id=$1', 0],
    ['other tenant', 'update messages set tenant_id=gen_random_uuid() where id=$1', 0],
    ['other organization', 'update messages set organization_id=gen_random_uuid() where id=$1', 0],
    ['internal note', "update messages set visibility='internal' where id=$1", 0],
  ])('retains count filter: %s', async (_name, mutation, expected) => {
    await client.query('delete from message_recipients')
    await client.query('delete from messages where id=$1', [recipientId])
    if (mutation) await client.query(mutation, mutation.includes('$2') ? [widenedId, userId] : [widenedId])
    statements.length = 0
    await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: expected })
    expect(statements).toHaveLength(1)
  })

  it('excludes drafts from the recipient unread count', async () => {
    featuresGranted = false
    await client.query('update messages set is_draft=true')
    await expect((await unread(countRequest())).json()).resolves.toEqual({ unreadCount: 0 })
  })

  it('reflects an out-of-band recipient read update immediately despite a warmed Inbox payload', async () => {
    const cold: ListPayload = await (await list(request('inbox'))).json()
    await runWithCacheTenant(tenantId, () => cache.set(legacyListKey('inbox'), cold))
    const readAt = '2026-01-02T00:00:00.000Z'
    await client.query("update message_recipients set status='read',read_at=$1 where message_id=$2 and recipient_user_id=$3", [readAt, recipientId, userId])
    const refreshed: ListPayload = await (await list(request('inbox'))).json()
    expect(refreshed.total).toBe(cold.total)
    expect(refreshed.items.find(item => item.id === recipientId)).toMatchObject({ status: 'read', readAt })
    expect(refreshed.items.find(item => item.id === widenedId)).toMatchObject({ status: 'unread', readAt: null })
  })

  it.each(['sent', 'drafts', 'archived'])('retains cache hits for unaffected %s folder', async (folder) => {
    featuresGranted = false
    if (folder === 'archived') await client.query('update message_recipients set archived_at=now()')
    else {
      // Clear the inbound channel link when repurposing widenedId as a user-authored
      // sent/draft message: inbound channel rows are excluded from sent/drafts (#13873).
      await client.query('delete from message_channel_links where message_id=$1', [widenedId])
      await client.query('update messages set sender_user_id=$1,is_draft=$2 where id=$3', [userId, folder === 'drafts', widenedId])
    }
    const expectedId = folder === 'archived' ? recipientId : widenedId
    const payload: ListPayload = await (await list(request(folder))).json()
    expect(payload.items.map(item => item.id)).toEqual([expectedId])
    expect(cacheSet).toHaveBeenCalledTimes(1)
    const statementCount = statements.length
    cacheGet.mockClear()
    const cached: ListPayload = await (await list(request(folder))).json()
    expect(cached).toEqual(payload)
    expect(cacheGet).toHaveBeenCalledTimes(1)
    const hitQueries = statements.slice(statementCount)
    expect(hitQueries).toHaveLength(folder === 'archived' ? 1 : 0)
    if (folder === 'archived') expect(hitQueries[0]?.sql).toContain('from "message_channel_inbox_states"')
  })

  it('caches participant-only archives with messages.view and bypasses them as channel archives change', async () => {
    const archived = async (): Promise<ListPayload> => (await list(request('archived'))).json()
    await client.query('update message_recipients set archived_at=now()')
    const cold = await archived()
    expect(cold.items).toMatchObject([{ id: recipientId, status: 'unread' }])
    expect(cacheSet).toHaveBeenCalledWith(expect.stringMatching(/^messages:list:archived-participants:v1\|/), cold, expect.anything())
    await client.query("update message_recipients set status='read', read_at=now()")
    expect(await archived()).toEqual(cold)
    const insertState = async (operator: string, tenant: string, org: string | null) => {
      await client.query(`insert into message_channel_inbox_states
        (message_id, recipient_user_id, tenant_id, organization_id, status, archived_at, created_at, updated_at)
        values ($1,$2,$3,$4,'archived',now(),now(),now())`, [randomUUID(), operator, tenant, org])
    }
    await insertState(randomUUID(), tenantId, organizationId)
    await insertState(userId, randomUUID(), organizationId)
    await insertState(userId, tenantId, null)
    expect(await archived()).toEqual(cold)
    cacheGet.mockClear()
    cacheSet.mockClear()
    await client.query(`insert into message_channel_inbox_states
      (message_id, recipient_user_id, tenant_id, organization_id, status, archived_at, created_at, updated_at)
      values ($1,$2,$3,$4,'archived',now(),now(),now())`, [widenedId, userId, tenantId, organizationId])
    const mixed = await archived()
    expect(mixed.items.map(item => item.id).sort()).toEqual([widenedId, recipientId].sort())
    expect(mixed.items.find(item => item.id === recipientId)?.status).toBe('read')
    featuresGranted = false
    expect((await archived()).items).toMatchObject([{ id: recipientId, status: 'read' }])
    featuresGranted = true
    expect(await archived()).toEqual(cold)
    await client.query(`insert into message_channel_inbox_states
      (message_id, recipient_user_id, tenant_id, organization_id, status, archived_at, deleted_at, created_at, updated_at)
      values ($1,$2,$3,$4,'deleted',now(),now(),now(),now())`, [widenedId, userId, tenantId, organizationId])
    cacheGet.mockClear()
    cacheSet.mockClear()
    expect((await archived()).items).toMatchObject([{ id: recipientId, status: 'read' }])
    expect(cacheGet).not.toHaveBeenCalled()
    expect(cacheSet).not.toHaveBeenCalled()
  })

  it('runs the actual reaction enricher against the same typed participant boundary after revocation', async () => {
    const enricher = enrichers.find(entry => entry.id === 'communication_channels.message-reactions')
    if (!enricher?.enrichMany) throw new Error('[internal] Missing reaction enricher')
    const ctx = { container, em, userId, tenantId, organizationId }
    const records = [{ id: widenedId }, { id: recipientId }]
    const allowed = await enricher.enrichMany(records, ctx)
    expect(allowed.every(row => Array.isArray(row._reactions) && row._reactions.length === 1)).toBe(true)
    await client.query('update channel_thread_mappings set assigned_user_id=$1', [randomUUID()])
    const reassigned = await enricher.enrichMany(records, ctx)
    expect(reassigned.find(row => row.id === widenedId)?._reactions).toEqual([])
    expect(reassigned.find(row => row.id === recipientId)?._reactions).toHaveLength(1)
    await client.query('update channel_thread_mappings set assigned_user_id=null')
    featuresGranted = false
    const denied = await enricher.enrichMany(records, ctx)
    expect(denied.find(row => row.id === widenedId)?._reactions).toEqual([])
    expect(denied.find(row => row.id === recipientId)?._reactions).toHaveLength(1)
  })

  it('keeps participant-only enrichment when the container has no resolver', async () => {
    const enricher = enrichers.find(entry => entry.id === 'communication_channels.message-reactions')
    if (!enricher?.enrichMany) throw new Error('[internal] Missing reaction enricher')
    const result = await enricher.enrichMany([{ id: widenedId }, { id: recipientId }], { container: null, em, userId, tenantId, organizationId })
    expect(result.find(row => row.id === widenedId)?._reactions).toEqual([])
    expect(result.find(row => row.id === recipientId)?._reactions).toHaveLength(1)
  })

  it('excludes an inbound-linked channel message from sent, drafts, all, and enrichers for its technical sender (#13873)', async () => {
    featuresGranted = false
    await client.query('update messages set sender_user_id=$1 where id=$2', [userId, widenedId])
    for (const folder of ['sent', 'drafts', 'all'] as const) {
      const payload: ListPayload = await (await list(request(folder))).json()
      expect(payload.items.map(item => item.id)).not.toContain(widenedId)
    }
    const enricher = enrichers.find(entry => entry.id === 'communication_channels.message-reactions')
    if (!enricher?.enrichMany) throw new Error('[internal] Missing reaction enricher')
    const enriched = await enricher.enrichMany([{ id: widenedId }, { id: recipientId }], { container, em, userId, tenantId, organizationId })
    expect(enriched.find(row => row.id === widenedId)?._reactions).toEqual([])
    expect(enriched.find(row => row.id === recipientId)?._reactions).toHaveLength(1)
  })

  it('hides an unsent draft from a named recipient in folder=all, inbox, drafts, detail, actions and enrichers until sent (#13912)', async () => {
    const draftId = randomUUID()
    await client.query(
      `insert into messages (id, tenant_id, organization_id, sender_user_id, thread_id, is_draft, status, visibility, source_entity_type, sent_at)
       values ($1,$2,$3,$4,$5,true,'draft','internal',null,null)`,
      [draftId, tenantId, organizationId, senderId, draftId],
    )
    await client.query(
      `insert into message_recipients (id, message_id, recipient_user_id, recipient_type, status)
       values ($1,$2,$3,'to','unread')`,
      [randomUUID(), draftId, userId],
    )

    for (const folder of ['all', 'inbox', 'drafts', 'archived'] as const) {
      const payload: ListPayload = await (await list(request(folder))).json()
      expect(payload.items.map(item => item.id)).not.toContain(draftId)
    }

    const enricher = enrichers.find(entry => entry.id === 'communication_channels.message-reactions')
    if (!enricher?.enrichMany) throw new Error('[internal] Missing reaction enricher')
    const enrichedBeforeSend = await enricher.enrichMany([{ id: draftId }], { container, em, userId, tenantId, organizationId })
    expect(enrichedBeforeSend[0]?._reactions).toEqual([])

    const liveEm = orm.em.fork()
    const liveContainer = {
      resolve: (name: string) => {
        if (name === 'em') return liveEm
        if (name === 'rbacService') return rbac
        if (name === 'commandBus') return { execute: jest.fn(async () => ({ result: { ok: true }, logEntry: null })) }
        return null
      },
    }
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container: liveContainer, auth: { sub: userId, tenantId, orgId: organizationId } },
      scope: { tenantId, organizationId, userId },
    })

    expect((await openMessage(new Request(`http://localhost/api/messages/${draftId}`), { params: { id: draftId } })).status).toBe(403)
    expect((await markRead(new Request(`http://localhost/api/messages/${draftId}/read`, { method: 'PUT' }), { params: { id: draftId } })).status).toBe(403)
    expect((await archive(new Request(`http://localhost/api/messages/${draftId}/archive`, { method: 'PUT' }), { params: { id: draftId } })).status).toBe(403)
    expect((await deleteMessage(new Request(`http://localhost/api/messages/${draftId}`, { method: 'DELETE' }), { params: { id: draftId } })).status).toBe(403)

    await client.query(`update messages set is_draft=false, status='sent', sent_at=now() where id=$1`, [draftId])
    await runWithCacheTenant(tenantId, () => cache.clear())

    resolveMessageContextMock.mockResolvedValue({
      ctx: { container, auth: { sub: userId, tenantId, orgId: organizationId } },
      scope: { tenantId, organizationId, userId },
    })
    const allAfterSend: ListPayload = await (await list(request('all'))).json()
    expect(allAfterSend.items.map(item => item.id)).toContain(draftId)
    const inboxAfterSend: ListPayload = await (await list(request('inbox'))).json()
    expect(inboxAfterSend.items.map(item => item.id)).toContain(draftId)

    const enrichedAfterSend = await enricher.enrichMany([{ id: draftId }], { container, em, userId, tenantId, organizationId })
    expect(enrichedAfterSend[0]?._reactions).toHaveLength(1)

    // Also verify a public external-conversation draft stays hidden from both
    // channelInboxWideningClause (list + participant enricher) and
    // loadChannelReadableMessageIds (channel-thread enricher fallback), then
    // becomes visible after flipping is_draft = false (non-vacuous positive control).
    const channelDraftId = randomUUID()
    await client.query(
      `insert into messages (id, tenant_id, organization_id, sender_user_id, thread_id, is_draft, status, visibility, source_entity_type, sent_at)
       values ($1,$2,$3,$4,$5,true,'draft','public','communication_channels.external_conversation',null)`,
      [channelDraftId, tenantId, organizationId, senderId, threadId],
    )
    await client.query(
      `insert into message_channel_links values ($1,$2,'inbound',$3,$4)`,
      [channelDraftId, conversationId, tenantId, organizationId],
    )
    await runWithCacheTenant(tenantId, () => cache.clear())

    for (const folder of ['all', 'inbox'] as const) {
      const payload: ListPayload = await (await list(request(folder))).json()
      expect(payload.items.map(item => item.id)).not.toContain(channelDraftId)
    }

    const previousFindWithDecryption = findWithDecryptionMock.getMockImplementation()
    try {
      findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
        if (entity === Message) {
          return orm.em.fork().find(Message, where as never)
        }
        if (entity === ChannelThreadMapping) {
          return [{ messageThreadId: threadId, channelId, assignedUserId: null }]
        }
        if (entity === CommunicationChannel) {
          return [{ id: channelId, tenantId, organizationId, userId: null, deletedAt: null }]
        }
        if (entity === MessageReaction) {
          const ids = (where.messageId as { $in?: string[] } | undefined)?.$in ?? []
          return ids.map(messageId => ({ messageId, emoji: 'test', reactedByUserId: userId, providerKey: 'test' }))
        }
        return []
      })

      const draftEnriched = await enricher.enrichMany([{ id: channelDraftId }], { container, em, userId, tenantId, organizationId })
      expect(draftEnriched[0]?._reactions).toEqual([])

      // Positive control: once sent, both channelInboxWideningClause and loadChannelReadableMessageIds admit the message
      await client.query(`update messages set is_draft=false, status='sent', sent_at=now() where id=$1`, [channelDraftId])
      await runWithCacheTenant(tenantId, () => cache.clear())
      expect((await (await list(request('all'))).json() as ListPayload).items.map(item => item.id)).toContain(channelDraftId)
      expect((await (await list(request('inbox'))).json() as ListPayload).items.map(item => item.id)).toContain(channelDraftId)

      // Remove message_channel_links so participant widening returns empty and ONLY loadChannelReadableMessageIds runs
      await client.query(`delete from message_channel_links where message_id=$1`, [channelDraftId])
      const sentViaChannelFallback = await enricher.enrichMany([{ id: channelDraftId }], { container, em, userId, tenantId, organizationId })
      expect(sentViaChannelFallback[0]?._reactions).toHaveLength(1)
    } finally {
      if (previousFindWithDecryption) findWithDecryptionMock.mockImplementation(previousFindWithDecryption)
    }
  })
})
