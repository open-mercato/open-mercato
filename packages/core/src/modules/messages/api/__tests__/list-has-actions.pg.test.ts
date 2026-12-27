/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { Client, Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { Kysely, PostgresDialect } from 'kysely'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import messageEntities, { Message, MessageObject } from '../../data/entities'
import type { MessagesParticipantScopeDatabase } from '../../lib/participantScope'
import { GET as list } from '../route'

const resolveMessageContextMock = jest.fn<(...args: unknown[]) => Promise<unknown>>()
const findWithDecryptionMock = jest.fn<(
  em: unknown,
  entity: unknown,
  where: { id?: { $in?: string[] } },
) => Promise<unknown[]>>()

jest.mock('@open-mercato/core/modules/messages/lib/routeHelpers', () => ({
  ...jest.requireActual<typeof import('../../lib/routeHelpers')>('@open-mercato/core/modules/messages/lib/routeHelpers'),
  resolveMessageContext: (...args: unknown[]) => resolveMessageContextMock(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/encryption/find')>('@open-mercato/shared/lib/encryption/find'),
  findWithDecryption: (...args: Parameters<typeof findWithDecryptionMock>) => findWithDecryptionMock(...args),
}))

const describePg = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const tenantA = randomUUID()
const tenantB = randomUUID()
const orgA = randomUUID()
const orgB = randomUUID()
const userA = randomUUID()
const senderA = randomUUID()
const schema = `msg_has_actions_${randomUUID().replace(/-/g, '')}`

type ListResponse = {
  items: Array<{ id: string; hasActions: boolean }>
  total: number
  totalPages: number
}

describePg('messages GET hasActions filter with PostgreSQL (#2061)', () => {
  const originalCacheFlag = process.env.ENABLE_CRUD_API_CACHE
  let postgres: StartedTestContainer | undefined
  let client: Client
  let orm: Awaited<ReturnType<typeof MikroORM.init>>
  let db: Kysely<MessagesParticipantScopeDatabase>
  let created = false

  const em = {
    getKysely: () => db,
    find: jest.fn(async (entity: unknown, where: { messageId?: { $in?: string[] } }) => {
      if (entity !== MessageObject) return []
      const ids = where.messageId?.$in ?? []
      if (ids.length === 0) return []
      const result = await client.query<{
        id: string
        message_id: string
        entity_module: string
        entity_type: string
        entity_id: string
        action_required: boolean
        action_type: string | null
      }>(
        'select id, message_id, entity_module, entity_type, entity_id, action_required, action_type from message_objects where message_id = any($1::uuid[])',
        [ids],
      )
      return result.rows.map((row) => ({
        id: row.id,
        messageId: row.message_id,
        entityModule: row.entity_module,
        entityType: row.entity_type,
        entityId: row.entity_id,
        actionRequired: row.action_required,
        actionType: row.action_type,
      }))
    }),
  }

  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      return null
    },
  }

  async function seedMessage(opts: {
    id?: string
    tenantId?: string
    organizationId?: string | null
    type?: string
    actionData?: unknown
    objects?: Array<{ actionRequired: boolean; actionType: string | null }>
  }): Promise<string> {
    const id = opts.id ?? randomUUID()
    const tId = opts.tenantId ?? tenantA
    const oId = opts.organizationId === undefined ? orgA : opts.organizationId
    const type = opts.type ?? 'default'
    const actionDataParam = opts.actionData === undefined || opts.actionData === null
      ? null
      : JSON.stringify(opts.actionData)

    await client.query(
      `insert into messages (
         id, type, sender_user_id, subject, body, body_format, priority, status, is_draft,
         sent_at, action_data, tenant_id, organization_id, created_at, updated_at
       ) values ($1, $2, $3, $4, 'Body', 'text', 'normal', 'sent', false, now(), $5::jsonb, $6, $7, now(), now())`,
      [id, type, senderA, `Subject ${id}`, actionDataParam, tId, oId],
    )

    await client.query(
      `insert into message_recipients (
         id, message_id, recipient_user_id, recipient_type, status, created_at
       ) values ($1, $2, $3, 'to', 'unread', now())`,
      [randomUUID(), id, userA],
    )

    for (const obj of opts.objects ?? []) {
      await client.query(
        `insert into message_objects (
           id, message_id, entity_module, entity_type, entity_id, action_required, action_type, created_at
         ) values ($1, $2, 'staff', 'leave_request', $3, $4, $5, now())`,
        [randomUUID(), id, randomUUID(), obj.actionRequired, obj.actionType],
      )
    }

    return id
  }

  async function queryIds(hasActions?: 'true' | 'false'): Promise<ListResponse> {
    const qs = hasActions === undefined ? 'folder=inbox&pageSize=100' : `folder=inbox&pageSize=100&hasActions=${hasActions}`
    const res = await list(new Request(`http://localhost/api/messages?${qs}`))
    expect(res.status).toBe(200)
    return (await res.json()) as ListResponse
  }

  beforeAll(async () => {
    process.env.ENABLE_CRUD_API_CACHE = 'false'
    let connectionString = process.env.OM_PG_TEST_URL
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
      driver: PostgreSqlDriver,
      clientUrl: connectionString,
      schema,
      entities: messageEntities,
      driverOptions: { options: `-c search_path=${schema}` },
    })
    await orm.schema.create()
    await client.query('create table attachments (record_id text, entity_id text)')

    const scopedUrl = new URL(connectionString)
    const existingOpts = scopedUrl.searchParams.get('options')
    scopedUrl.searchParams.set('options', [existingOpts, `-c search_path=${schema}`].filter(Boolean).join(' '))
    db = new Kysely<MessagesParticipantScopeDatabase>({
      dialect: new PostgresDialect({
        pool: new Pool({
          connectionString: scopedUrl.toString(),
          max: 1,
          connectionTimeoutMillis: 5000,
          statement_timeout: 10000,
        }),
      }),
    })

    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: { id?: { $in?: string[] } }) => {
      if (entity !== Message) return []
      const ids = where.id?.$in ?? []
      if (ids.length === 0) return []
      const result = await client.query<{
        id: string
        type: string
        subject: string
        body: string
        sender_user_id: string
        action_data: unknown
        sent_at: Date
      }>(
        'select id, type, subject, body, sender_user_id, action_data, sent_at from messages where id = any($1::uuid[])',
        [ids],
      )
      return result.rows.map((row) => ({
        id: row.id,
        type: row.type,
        subject: row.subject,
        body: row.body,
        senderUserId: row.sender_user_id,
        priority: 'normal',
        visibility: 'internal',
        actionData: row.action_data,
        actionTaken: null,
        sentAt: row.sent_at,
        threadId: row.id,
      }))
    })
  }, 120_000)

  beforeEach(async () => {
    await client.query('truncate messages, message_external_participants, message_recipients, message_objects')
    resolveMessageContextMock.mockResolvedValue({
      ctx: { container },
      scope: { tenantId: tenantA, organizationId: orgA, userId: userA },
    })
  })

  afterAll(async () => {
    process.env.ENABLE_CRUD_API_CACHE = originalCacheFlag
    await db?.destroy()
    await orm?.close(true)
    if (created && client) {
      await client.query(`drop schema if exists "${schema}" cascade`)
    }
    await client?.end()
    await postgres?.stop()
  })

  it('filters messages with actionable attached objects, defaultActions, and action_data accurately', async () => {
    const withActionableObject = await seedMessage({
      objects: [{ actionRequired: true, actionType: 'approve' }],
    })
    const withDefaultActions = await seedMessage({
      type: 'messages.confirmation',
    })
    const withDirectActionData = await seedMessage({
      actionData: { actions: [{ id: 'ack', label: 'Acknowledge' }] },
    })
    const withEmptyActionsAndActionableObject = await seedMessage({
      actionData: { actions: [] },
      objects: [{ actionRequired: true, actionType: 'review' }],
    })
    const withEncryptedActionData = await seedMessage({
      actionData: 'iv:ciphertext:tag:v1',
    })

    const plain = await seedMessage({})
    const withEmptyActions = await seedMessage({ actionData: { actions: [] } })
    const withEmptyObjectActionData = await seedMessage({ actionData: {} })
    const withObjectWithoutActionType = await seedMessage({
      objects: [{ actionRequired: true, actionType: null }],
    })
    const withObjectWithBlankActionType = await seedMessage({
      objects: [{ actionRequired: true, actionType: '' }],
    })
    const withObjectNotRequired = await seedMessage({
      objects: [{ actionRequired: false, actionType: 'approve' }],
    })
    // JSON literal null ('null'::jsonb) and empty string ('""'::jsonb)
    const withJsonNull = randomUUID()
    await seedMessage({ id: withJsonNull })
    await client.query("update messages set action_data = 'null'::jsonb where id = $1", [withJsonNull])
    const withEmptyJsonString = await seedMessage({ actionData: '' })
    const withWhitespaceJsonString = await seedMessage({ actionData: '   ' })
    const withStringifiedEmptyObject = await seedMessage({ actionData: '{}' })
    const withStringifiedEmptyArray = await seedMessage({ actionData: '[]' })
    const withStringifiedNull = await seedMessage({ actionData: 'null' })
    const withEmptyJsonArray = await seedMessage({ actionData: [] })

    // Cross-tenant and cross-org actionable messages must never leak
    const otherTenantMsg = await seedMessage({
      tenantId: tenantB,
      organizationId: orgA,
      objects: [{ actionRequired: true, actionType: 'approve' }],
    })
    const otherOrgMsg = await seedMessage({
      tenantId: tenantA,
      organizationId: orgB,
      objects: [{ actionRequired: true, actionType: 'approve' }],
    })
    const nullOrgMsg = await seedMessage({
      tenantId: tenantA,
      organizationId: null,
      objects: [{ actionRequired: true, actionType: 'approve' }],
    })

    const expectedTrue = [
      withActionableObject,
      withDefaultActions,
      withDirectActionData,
      withEmptyActionsAndActionableObject,
      withEncryptedActionData,
    ].sort()
    const expectedFalse = [
      plain,
      withEmptyActions,
      withEmptyObjectActionData,
      withObjectWithoutActionType,
      withObjectWithBlankActionType,
      withObjectNotRequired,
      withJsonNull,
      withEmptyJsonString,
      withWhitespaceJsonString,
      withStringifiedEmptyObject,
      withStringifiedEmptyArray,
      withStringifiedNull,
      withEmptyJsonArray,
    ].sort()

    const trueRes = await queryIds('true')
    const trueIds = trueRes.items.map((item) => item.id).sort()
    expect(trueIds).toEqual(expectedTrue)
    expect(trueRes.total).toBe(expectedTrue.length)
    expect(trueIds).not.toContain(otherTenantMsg)
    expect(trueIds).not.toContain(otherOrgMsg)
    expect(trueIds).not.toContain(nullOrgMsg)
    for (const item of trueRes.items) {
      if (item.id !== withEncryptedActionData) {
        expect(item.hasActions).toBe(true)
      }
    }

    // DB-side pagination stays consistent with filtered total
    const pagedRes = await (await list(new Request('http://localhost/api/messages?folder=inbox&page=1&pageSize=2&hasActions=true'))).json() as ListResponse
    expect(pagedRes.items).toHaveLength(2)
    expect(pagedRes.total).toBe(expectedTrue.length)
    expect(pagedRes.totalPages).toBe(Math.ceil(expectedTrue.length / 2))

    const falseRes = await queryIds('false')
    const falseIds = falseRes.items.map((item) => item.id).sort()
    expect(falseIds).toEqual(expectedFalse)
    expect(falseRes.total).toBe(expectedFalse.length)
    expect(falseIds).not.toContain(otherTenantMsg)
    expect(falseIds).not.toContain(otherOrgMsg)
    expect(falseIds).not.toContain(nullOrgMsg)
    for (const item of falseRes.items) {
      expect(item.hasActions).toBe(false)
    }

    // Null-organization scope returns only its own actionable row
    resolveMessageContextMock.mockResolvedValueOnce({
      ctx: { container },
      scope: { tenantId: tenantA, organizationId: null, userId: userA },
    })
    const nullOrgRes = await queryIds('true')
    expect(nullOrgRes.items.map((item) => item.id)).toEqual([nullOrgMsg])
    expect(nullOrgRes.total).toBe(1)
  })
})
