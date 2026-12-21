/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS } from '@open-mercato/shared/lib/retention/windows'
import {
  ChannelIngestDeadLetter,
  ChannelThreadMapping,
  ChannelThreadToken,
  CommunicationChannel,
  CommunicationChannelFolderCursor,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
  MessageReaction,
  SystemEmailDelivery,
} from '../../data/entities'
import {
  CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR,
  CHANNEL_INGEST_DEAD_LETTERS_TABLE,
  COMMUNICATION_CHANNELS_MODULE_ID,
  COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY,
  DEFAULT_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS,
  DEFAULT_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS,
  MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR,
  MESSAGE_CHANNEL_LINKS_TABLE,
} from '../../lib/retention'
import {
  COMMUNICATION_CHANNELS_RETENTION_INDEXES,
  Migration20261214233000_communication_channels_retention_indexes,
} from '../../migrations/Migration20261214233000_communication_channels_retention_indexes'
import { setup as communicationChannelsSetup } from '../../setup'
import communicationChannelsRetentionHandle, {
  handleCommunicationChannelsRetentionPruneJob,
} from '../retention-prune'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const HOUR_MS = 3_600_000
const DEAD_LETTER_WINDOW_MS = DEFAULT_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS * DAY_MS
const LINK_WINDOW_MS = DEFAULT_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS * DAY_MS

function collectMigrationSql(
  migrationClass: { prototype: { up: () => void; down: () => void } },
  direction: 'up' | 'down',
): string[] {
  const instance = Object.create(migrationClass.prototype) as {
    up: () => void
    down: () => void
  }
  const statements: string[] = []
  Object.defineProperty(instance, 'addSql', {
    value: (sql: string) => statements.push(sql),
  })
  instance[direction]()
  return statements
}

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: `pg-comm-channels-ret-${randomUUID()}`,
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

interface TenantTransportFixture {
  tenantId: string
  organizationId: string
  channelId: string
  folderCursorId: string
  externalConversationId: string
  externalMessageId: string
  threadMappingId: string
  threadTokenId: string
  reactionId: string
  systemEmailDeliveryId: string
}

interface LinkRowSnapshot {
  id: string
  direction: string
  delivery_status: string
  channel_payload: Record<string, unknown> | null
  channel_metadata: Record<string, unknown> | null
  interactive_state: Record<string, unknown> | null
  channel_content_type: string | null
  external_message_id: string | null
}

describeWithPostgres('TC-COMMUNICATION-CHANNELS-RET-001 against disposable real PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | undefined

  const savedEnv = {
    deadLetters: process.env[CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR],
    links: process.env[MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR],
  }

  function em(): EntityManager {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM not initialized')
    return orm.em
  }

  function fork(): EntityManager {
    return em().fork()
  }

  function makeContext() {
    return {
      jobId: `pg-comm-channels-ret-${randomUUID()}`,
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return em() as unknown as T
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }
  }

  async function seedTenantTransport(
    label: string,
    createdAt: Date,
  ): Promise<TenantTransportFixture> {
    const f = fork()
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const channelId = randomUUID()
    const folderCursorId = randomUUID()
    const externalConversationId = randomUUID()
    const externalMessageId = randomUUID()
    const threadMappingId = randomUUID()
    const threadTokenId = randomUUID()
    const reactionId = randomUUID()
    const systemEmailDeliveryId = randomUUID()
    const messageThreadId = randomUUID()
    const reactionMessageId = randomUUID()

    await f.execute(
      `insert into communication_channels
        (id, provider_key, channel_type, display_name, external_identifier, is_active, is_primary,
         visibility, status, channel_state, tenant_id, organization_id, created_at, updated_at)
       values (?, 'fixture_email', 'email', ?, ?, true, false,
         'shared', 'connected', '{"historyId":"12345"}'::jsonb, ?, ?, ?, ?)`,
      [
        channelId,
        `Fixture mailbox ${label}`,
        `mailbox-${label}@fixture.invalid`,
        tenantId,
        organizationId,
        createdAt,
        createdAt,
      ],
    )

    await f.execute(
      `insert into communication_channel_folder_cursors
        (id, channel_id, folder_id, cursor, version, updated_at)
       values (?, ?, 'INBOX', 'uidvalidity:1:uidnext:42', ?, ?)`,
      [folderCursorId, channelId, randomUUID(), createdAt],
    )

    await f.execute(
      `insert into external_conversations
        (id, channel_id, external_conversation_id, subject, tenant_id, organization_id, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        externalConversationId,
        channelId,
        `ext-conv-${label}-${externalConversationId.slice(0, 8)}`,
        `Fixture subject ${label}`,
        tenantId,
        organizationId,
        createdAt,
        createdAt,
      ],
    )

    await f.execute(
      `insert into external_messages
        (id, channel_id, conversation_id, external_message_id, direction, sender_identifier,
         tenant_id, organization_id, created_at)
       values (?, ?, ?, ?, 'inbound', ?, ?, ?, ?)`,
      [
        externalMessageId,
        channelId,
        externalConversationId,
        `ext-msg-${label}-${externalMessageId.slice(0, 8)}`,
        `sender-${label}@fixture.invalid`,
        tenantId,
        organizationId,
        createdAt,
      ],
    )

    await f.execute(
      `insert into channel_thread_mappings
        (id, external_conversation_id, message_thread_id, channel_id, provider_key,
         external_thread_ref, tenant_id, organization_id, created_at, updated_at)
       values (?, ?, ?, ?, 'fixture_email', ?, ?, ?, ?, ?)`,
      [
        threadMappingId,
        externalConversationId,
        messageThreadId,
        channelId,
        `thread-ref-${label}`,
        tenantId,
        organizationId,
        createdAt,
        createdAt,
      ],
    )

    await f.execute(
      `insert into channel_thread_tokens
        (id, tenant_id, organization_id, message_thread_id, token, created_at)
       values (?, ?, ?, ?, ?, ?)`,
      [
        threadTokenId,
        tenantId,
        organizationId,
        messageThreadId,
        `om_fixture_${label}_${threadTokenId.slice(0, 8)}`,
        createdAt,
      ],
    )

    await f.execute(
      `insert into message_reactions
        (id, message_id, emoji, reacted_by_external_id, provider_key, tenant_id, organization_id, created_at)
       values (?, ?, 'thumbsup', ?, 'fixture_email', ?, ?, ?)`,
      [
        reactionId,
        reactionMessageId,
        `ext-actor-${label}`,
        tenantId,
        organizationId,
        createdAt,
      ],
    )

    await f.execute(
      `insert into system_email_deliveries
        (id, tenant_id, organization_id, status, attempts, from_address, from_is_instance_default,
         provider_key, created_at, updated_at)
       values (?, ?, ?, 'pending', 1, 'noreply@fixture.invalid', false, 'fixture_email', ?, ?)`,
      [systemEmailDeliveryId, tenantId, organizationId, createdAt, createdAt],
    )

    return {
      tenantId,
      organizationId,
      channelId,
      folderCursorId,
      externalConversationId,
      externalMessageId,
      threadMappingId,
      threadTokenId,
      reactionId,
      systemEmailDeliveryId,
    }
  }

  async function insertDeadLetter(input: {
    tenantId: string
    organizationId: string
    channelId: string
    createdAt: Date
  }): Promise<string> {
    const id = randomUUID()
    await fork().execute(
      `insert into channel_ingest_dead_letters
        (id, tenant_id, organization_id, channel_id, provider_key, external_uid,
         external_message_id, error_class, error_message, raw_body, created_at)
       values (?, ?, ?, ?, 'fixture_email', ?, ?, 'ParseError', 'Malformed MIME', ?, ?)`,
      [
        id,
        input.tenantId,
        input.organizationId,
        input.channelId,
        `uid-${id.slice(0, 8)}`,
        `dl-msg-${id.slice(0, 8)}`,
        `placeholder-raw-body-${id.slice(0, 8)}`,
        input.createdAt,
      ],
    )
    return id
  }

  async function insertLink(input: {
    tenantId: string
    organizationId: string
    externalConversationId: string
    externalMessageId?: string | null
    direction: 'inbound' | 'outbound'
    deliveryStatus: string
    channelPayload: Record<string, unknown> | null
    channelMetadata?: Record<string, unknown> | null
    interactiveState?: Record<string, unknown> | null
    channelContentType?: string | null
    createdAt: Date
  }): Promise<string> {
    const id = randomUUID()
    const messageId = randomUUID()
    await fork().execute(
      `insert into message_channel_links
        (id, message_id, external_conversation_id, external_message_id, provider_key, channel_type,
         direction, delivery_status, channel_payload, channel_content_type, interactive_state,
         channel_metadata, tenant_id, organization_id, created_at)
       values (?, ?, ?, ?, 'fixture_email', 'email', ?, ?, ?::jsonb, ?, ?::jsonb, ?::jsonb, ?, ?, ?)`,
      [
        id,
        messageId,
        input.externalConversationId,
        input.externalMessageId ?? null,
        input.direction,
        input.deliveryStatus,
        input.channelPayload === null ? null : JSON.stringify(input.channelPayload),
        input.channelContentType ?? 'email/mime',
        input.interactiveState === undefined
          ? JSON.stringify({ step: 'kept' })
          : input.interactiveState === null
            ? null
            : JSON.stringify(input.interactiveState),
        input.channelMetadata === undefined
          ? JSON.stringify({ messageId: `<${id}@fixture.invalid>`, threadId: 'thr-1' })
          : input.channelMetadata === null
            ? null
            : JSON.stringify(input.channelMetadata),
        input.tenantId,
        input.organizationId,
        input.createdAt,
      ],
    )
    return id
  }

  async function readIds(table: string): Promise<string[]> {
    const rows = await fork().execute<Array<{ id: string }>>(
      `select id from ${table} order by id asc`,
    )
    return rows.map((row) => row.id)
  }

  async function readLinkMap(): Promise<Map<string, LinkRowSnapshot>> {
    const rows = await fork().execute<LinkRowSnapshot[]>(
      `select id, direction, delivery_status, channel_payload, channel_metadata,
              interactive_state, channel_content_type, external_message_id
       from message_channel_links`,
    )
    return new Map(rows.map((row) => [row.id, row]))
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'comm_channels_ret_pg_test',
        POSTGRES_USER: 'comm_channels_ret_pg_test',
        POSTGRES_PASSWORD: 'comm_channels_ret_pg_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'comm_channels_ret_pg_test',
      user: 'comm_channels_ret_pg_test',
      password: 'comm_channels_ret_pg_test',
      entities: [
        CommunicationChannel,
        CommunicationChannelFolderCursor,
        ExternalConversation,
        ExternalMessage,
        MessageChannelLink,
        ChannelThreadMapping,
        MessageReaction,
        ChannelThreadToken,
        ChannelIngestDeadLetter,
        SystemEmailDelivery,
      ],
      debug: false,
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(async () => {
    delete process.env[CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]
    delete process.env[MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]
    const f = fork()
    await f.execute('delete from channel_ingest_dead_letters')
    await f.execute('delete from message_channel_links')
    await f.execute('delete from message_reactions')
    await f.execute('delete from channel_thread_tokens')
    await f.execute('delete from channel_thread_mappings')
    await f.execute('delete from external_messages')
    await f.execute('delete from external_conversations')
    await f.execute('delete from communication_channel_folder_cursors')
    await f.execute('delete from system_email_deliveries')
    await f.execute('delete from communication_channels')
  })

  afterAll(async () => {
    if (savedEnv.deadLetters === undefined) {
      delete process.env[CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]
    } else {
      process.env[CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR] = savedEnv.deadLetters
    }
    if (savedEnv.links === undefined) {
      delete process.env[MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]
    } else {
      process.env[MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR] = savedEnv.links
    }

    await orm?.close(true)
    await postgres?.stop()
  }, 30_000)

  it('prunes old dead letters and clears eligible link payloads across two tenants while preserving retry/active/unrelated data and idempotency', async () => {
    const now = Date.now()
    const veryOld = new Date(now - 180 * DAY_MS)
    const pastDeadLetterWindow = new Date(now - DEAD_LETTER_WINDOW_MS - HOUR_MS)
    const insideDeadLetterWindow = new Date(now - DEAD_LETTER_WINDOW_MS + HOUR_MS)
    const pastLinkWindow = new Date(now - LINK_WINDOW_MS - HOUR_MS)
    const insideLinkWindow = new Date(now - LINK_WINDOW_MS + HOUR_MS)

    const tenantA = await seedTenantTransport('a', veryOld)
    const tenantB = await seedTenantTransport('b', veryOld)

    const seedPerTenant = async (t: TenantTransportFixture) => {
      // Dead letters: 1 old (deleted) + 1 young (kept)
      await insertDeadLetter({ ...t, createdAt: pastDeadLetterWindow })
      const youngDeadLetter = await insertDeadLetter({ ...t, createdAt: insideDeadLetterWindow })

      // Message channel links past 90d that MUST have channel_payload cleared (row & metadata kept)
      const oldInboundReceived = await insertLink({
        ...t,
        direction: 'inbound',
        deliveryStatus: 'received',
        channelPayload: { html: '<p>old inbound</p>', from: 'a@fixture.invalid' },
        createdAt: pastLinkWindow,
      })
      const oldInboundPending = await insertLink({
        ...t,
        direction: 'inbound',
        deliveryStatus: 'pending',
        channelPayload: { html: '<p>old inbound pending</p>' },
        createdAt: pastLinkWindow,
      })
      const oldOutboundSent = await insertLink({
        ...t,
        direction: 'outbound',
        deliveryStatus: 'sent',
        channelPayload: { text: 'old sent' },
        createdAt: pastLinkWindow,
      })
      const oldOutboundDelivered = await insertLink({
        ...t,
        direction: 'outbound',
        deliveryStatus: 'delivered',
        channelPayload: { text: 'old delivered' },
        createdAt: pastLinkWindow,
      })
      const oldOutboundRead = await insertLink({
        ...t,
        direction: 'outbound',
        deliveryStatus: 'read',
        channelPayload: { text: 'old read' },
        createdAt: pastLinkWindow,
      })
      const oldOutboundFailed = await insertLink({
        ...t,
        direction: 'outbound',
        deliveryStatus: 'failed',
        channelPayload: { text: 'old failed' },
        createdAt: pastLinkWindow,
      })
      const oldInboundAlreadyNull = await insertLink({
        ...t,
        direction: 'inbound',
        deliveryStatus: 'received',
        channelPayload: null,
        createdAt: pastLinkWindow,
      })

      // Message channel links that MUST keep channel_payload intact
      const oldOutboundPending = await insertLink({
        ...t,
        direction: 'outbound',
        deliveryStatus: 'pending',
        channelPayload: { text: 'retry pending payload', to: ['retry@fixture.invalid'] },
        createdAt: veryOld,
      })
      const oldOutboundQueued = await insertLink({
        ...t,
        direction: 'outbound',
        deliveryStatus: 'queued',
        channelPayload: { text: 'queued payload', to: ['queued@fixture.invalid'] },
        createdAt: veryOld,
      })
      const youngInbound = await insertLink({
        ...t,
        direction: 'inbound',
        deliveryStatus: 'received',
        channelPayload: { html: '<p>young inbound</p>' },
        createdAt: insideLinkWindow,
      })
      const youngOutboundDelivered = await insertLink({
        ...t,
        direction: 'outbound',
        deliveryStatus: 'delivered',
        channelPayload: { text: 'young delivered' },
        createdAt: insideLinkWindow,
      })

      return {
        youngDeadLetter,
        clearedLinks: [
          oldInboundReceived,
          oldInboundPending,
          oldOutboundSent,
          oldOutboundDelivered,
          oldOutboundRead,
          oldOutboundFailed,
        ],
        alreadyNullLink: oldInboundAlreadyNull,
        preservedPayloadLinks: [
          oldOutboundPending,
          oldOutboundQueued,
          youngInbound,
          youngOutboundDelivered,
        ],
      }
    }

    const a = await seedPerTenant(tenantA)
    const b = await seedPerTenant(tenantB)
    const ctx = makeContext()

    // Cross-module payload isolation: another module's job must touch nothing.
    await communicationChannelsRetentionHandle(makeJob({ module: 'auth' }), ctx)
    expect(await readIds('channel_ingest_dead_letters')).toHaveLength(4)

    // First real run.
    const firstRun = await handleCommunicationChannelsRetentionPruneJob(
      makeJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
      ctx,
      { continuationQueue: null, logReport: false },
    )

    expect(firstRun?.errors).toEqual([])
    expect(firstRun?.results).toEqual([
      expect.objectContaining({
        table: CHANNEL_INGEST_DEAD_LETTERS_TABLE,
        action: 'delete',
        affected: 2,
      }),
      expect.objectContaining({
        table: MESSAGE_CHANNEL_LINKS_TABLE,
        action: 'clear',
        affected: 12,
      }),
    ])

    // Only young dead letters remain in both tenants.
    expect(await readIds('channel_ingest_dead_letters')).toEqual(
      [a.youngDeadLetter, b.youngDeadLetter].sort(),
    )

    // All message_channel_links rows stay; only eligible rows have channel_payload = null.
    const linksAfter = await readLinkMap()
    expect(linksAfter.size).toBe(22)

    for (const id of [...a.clearedLinks, ...b.clearedLinks]) {
      const row = linksAfter.get(id)
      expect(row).toBeDefined()
      expect(row?.channel_payload).toBeNull()
      expect(row?.channel_metadata).toEqual({
        messageId: `<${id}@fixture.invalid>`,
        threadId: 'thr-1',
      })
      expect(row?.interactive_state).toEqual({ step: 'kept' })
      expect(row?.channel_content_type).toBe('email/mime')
      expect(row?.external_message_id).toBeTruthy()
    }

    for (const id of [a.alreadyNullLink, b.alreadyNullLink]) {
      const row = linksAfter.get(id)
      expect(row?.channel_payload).toBeNull()
      expect(row?.channel_metadata).toEqual({
        messageId: `<${id}@fixture.invalid>`,
        threadId: 'thr-1',
      })
    }

    for (const id of [...a.preservedPayloadLinks, ...b.preservedPayloadLinks]) {
      const row = linksAfter.get(id)
      expect(row).toBeDefined()
      expect(row?.channel_payload).not.toBeNull()
      expect(row?.channel_metadata).toEqual({
        messageId: `<${id}@fixture.invalid>`,
        threadId: 'thr-1',
      })
    }

    // Active transport and retry tables remain completely untouched in both tenants.
    expect(await readIds('communication_channels')).toEqual(
      [tenantA.channelId, tenantB.channelId].sort(),
    )
    expect(await readIds('communication_channel_folder_cursors')).toEqual(
      [tenantA.folderCursorId, tenantB.folderCursorId].sort(),
    )
    expect(await readIds('external_conversations')).toEqual(
      [tenantA.externalConversationId, tenantB.externalConversationId].sort(),
    )
    expect(await readIds('external_messages')).toEqual(
      [tenantA.externalMessageId, tenantB.externalMessageId].sort(),
    )
    expect(await readIds('channel_thread_mappings')).toEqual(
      [tenantA.threadMappingId, tenantB.threadMappingId].sort(),
    )
    expect(await readIds('channel_thread_tokens')).toEqual(
      [tenantA.threadTokenId, tenantB.threadTokenId].sort(),
    )
    expect(await readIds('message_reactions')).toEqual(
      [tenantA.reactionId, tenantB.reactionId].sort(),
    )
    expect(await readIds('system_email_deliveries')).toEqual(
      [tenantA.systemEmailDeliveryId, tenantB.systemEmailDeliveryId].sort(),
    )

    // Idempotency: second run changes nothing.
    const secondRun = await handleCommunicationChannelsRetentionPruneJob(
      makeJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(secondRun?.errors).toEqual([])
    expect(secondRun?.totalAffected).toBe(0)
    expect(await readIds('channel_ingest_dead_letters')).toEqual(
      [a.youngDeadLetter, b.youngDeadLetter].sort(),
    )
  })

  it('honors 0 opt-off independently per table and when both are disabled', async () => {
    const now = Date.now()
    const veryOld = new Date(now - 180 * DAY_MS)
    const tenantA = await seedTenantTransport('opt-a', veryOld)
    const tenantB = await seedTenantTransport('opt-b', veryOld)

    const dlA = await insertDeadLetter({ ...tenantA, createdAt: veryOld })
    const dlB = await insertDeadLetter({ ...tenantB, createdAt: veryOld })
    const linkA = await insertLink({
      ...tenantA,
      direction: 'inbound',
      deliveryStatus: 'received',
      channelPayload: { html: '<p>opt-off a</p>' },
      createdAt: veryOld,
    })
    const linkB = await insertLink({
      ...tenantB,
      direction: 'outbound',
      deliveryStatus: 'delivered',
      channelPayload: { text: 'opt-off b' },
      createdAt: veryOld,
    })

    const ctx = makeContext()

    // Both disabled -> nothing changes.
    process.env[CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR] = '0'
    process.env[MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR] = '0'
    const bothOff = await handleCommunicationChannelsRetentionPruneJob(
      makeJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(bothOff?.totalAffected).toBe(0)
    expect(bothOff?.results.every((r) => r.disabled)).toBe(true)
    expect(await readIds('channel_ingest_dead_letters')).toEqual([dlA, dlB].sort())
    let links = await readLinkMap()
    expect(links.get(linkA)?.channel_payload).not.toBeNull()
    expect(links.get(linkB)?.channel_payload).not.toBeNull()

    // Dead letters disabled, links enabled -> only links cleared.
    process.env[CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR] = '0'
    delete process.env[MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]
    const deadLettersOff = await handleCommunicationChannelsRetentionPruneJob(
      makeJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(deadLettersOff?.results[0]?.disabled).toBe(true)
    expect(deadLettersOff?.results[1]?.affected).toBe(2)
    expect(await readIds('channel_ingest_dead_letters')).toEqual([dlA, dlB].sort())
    links = await readLinkMap()
    expect(links.get(linkA)?.channel_payload).toBeNull()
    expect(links.get(linkB)?.channel_payload).toBeNull()

    // Links disabled, dead letters enabled -> dead letters deleted, newly seeded link preserved.
    const linkC = await insertLink({
      ...tenantA,
      direction: 'inbound',
      deliveryStatus: 'received',
      channelPayload: { html: '<p>kept when links off</p>' },
      createdAt: veryOld,
    })
    delete process.env[CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]
    process.env[MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR] = '0'
    const linksOff = await handleCommunicationChannelsRetentionPruneJob(
      makeJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
      ctx,
      { continuationQueue: null, logReport: false },
    )
    expect(linksOff?.results[0]?.affected).toBe(2)
    expect(linksOff?.results[1]?.disabled).toBe(true)
    expect(await readIds('channel_ingest_dead_letters')).toEqual([])
    links = await readLinkMap()
    expect(links.get(linkC)?.channel_payload).toEqual({ html: '<p>kept when links off</p>' })
  })

  it('bounds batches, enqueues one coalesced continuation when capped, and drains remaining rows on follow-up', async () => {
    const now = Date.now()
    const veryOld = new Date(now - 180 * DAY_MS)
    const tenant = await seedTenantTransport('batch', veryOld)

    for (let i = 0; i < 5; i += 1) {
      await insertDeadLetter({ ...tenant, createdAt: veryOld })
      await insertLink({
        ...tenant,
        direction: 'inbound',
        deliveryStatus: 'received',
        channelPayload: { seq: i },
        createdAt: veryOld,
      })
    }

    const enqueue = jest.fn(async () => 'cont-1')
    const ctx = makeContext()

    const firstPass = await handleCommunicationChannelsRetentionPruneJob(
      makeJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
      ctx,
      {
        batchSize: 2,
        maxBatches: 1,
        continuationQueue: { enqueue },
        logReport: false,
      },
    )

    expect(firstPass?.hasMore).toBe(true)
    expect(firstPass?.continuationQueued).toBe(true)
    expect(firstPass?.results[0]?.affected).toBe(2)
    expect(firstPass?.results[1]?.affected).toBe(2)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(
      { module: COMMUNICATION_CHANNELS_MODULE_ID },
      { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${COMMUNICATION_CHANNELS_MODULE_ID}` } },
    )

    const followUp = await handleCommunicationChannelsRetentionPruneJob(
      makeJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }),
      ctx,
      {
        batchSize: 2,
        continuationQueue: { enqueue },
        logReport: false,
      },
    )

    expect(followUp?.hasMore).toBe(false)
    expect(followUp?.results[0]?.affected).toBe(3)
    expect(followUp?.results[1]?.affected).toBe(3)
    expect(await readIds('channel_ingest_dead_letters')).toEqual([])
    const links = await readLinkMap()
    expect(Array.from(links.values()).every((row) => row.channel_payload === null)).toBe(true)
  })

  it('runs the non-transactional CONCURRENTLY index migration cleanly up/down/up and leaves valid indexes', async () => {
    const upStatements = collectMigrationSql(
      Migration20261214233000_communication_channels_retention_indexes,
      'up',
    )
    const downStatements = collectMigrationSql(
      Migration20261214233000_communication_channels_retention_indexes,
      'down',
    )

    const conn = em().getConnection()
    for (const sql of downStatements) {
      await conn.execute(sql)
    }
    for (const sql of upStatements) {
      await conn.execute(sql)
    }

    const indexNames = COMMUNICATION_CHANNELS_RETENTION_INDEXES.map((idx) => idx.name)
    const rows = await conn.execute<Array<{ indexname: string; indisvalid: boolean }>>(
      `select i.indexname, pg_idx.indisvalid
       from pg_indexes i
       join pg_class c on c.relname = i.indexname
       join pg_index pg_idx on pg_idx.indexrelid = c.oid
       where i.schemaname = 'public'
         and i.indexname in (?, ?)
       order by i.indexname asc`,
      indexNames,
    )

    expect(rows).toEqual(
      [...indexNames].sort().map((indexname) => ({ indexname, indisvalid: true })),
    )

    // Repeat up() to verify idempotent drop-before-create recovery.
    for (const sql of upStatements) {
      await conn.execute(sql)
    }
  })

  it('registers the daily system retention schedule in setup.seedDefaults while preserving admin-disabled state', async () => {
    const stored = new Map<string, Record<string, unknown> & { isEnabled: boolean }>()
    const register = jest.fn(async (registration: Record<string, unknown> & { id: string; isEnabled?: boolean }) => {
      const existing = stored.get(registration.id)
      const nextIsEnabled = registration.isEnabled !== undefined
        ? registration.isEnabled
        : (existing?.isEnabled ?? true)
      stored.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
    })
    const container = {
      hasRegistration: (name: string) => name === 'schedulerService',
      resolve: (name: string) => {
        if (name === 'schedulerService') return { register }
        throw new Error(`[internal] unexpected resolve(${name})`)
      },
    }

    await communicationChannelsSetup.seedDefaults?.({
      container,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    const scheduleId = stableScheduleUuid(COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY)
    expect(stored.get(scheduleId)?.isEnabled).toBe(true)

    stored.get(scheduleId)!.isEnabled = false
    await communicationChannelsSetup.seedDefaults?.({
      container,
      tenantId: randomUUID(),
      organizationId: randomUUID(),
    } as never)

    expect(stored.get(scheduleId)?.isEnabled).toBe(false)
  })
})
