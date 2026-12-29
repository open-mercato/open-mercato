import { randomUUID } from 'node:crypto'
import { MigrationRunner } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import { Client } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import {
  hashForLookup,
  isEncryptedPayloadShape,
} from '@open-mercato/shared/lib/encryption/aes'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import {
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
  MessageReaction,
} from '../../data/entities'
import { defaultEncryptionMaps } from '../../encryption'
import { backfillCommunicationChannelsLookupHashes } from '../../lib/backfillLookupHashes'
import { createCommunicationChannelsPrivacyHandler, findExternalMessagesByLookup } from '../../lib/privacy'
import { Migration20261229140000_communication_channels_encryption } from '../Migration20261229140000_communication_channels_encryption'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const LINK_ENTITY = 'communication_channels:message_channel_link'
const CONV_ENTITY = 'communication_channels:external_conversation'
const MSG_ENTITY = 'communication_channels:external_message'

describeWithPostgres('communication_channels encryption migration, at-rest storage, lookup hash backfill & privacy (PG)', () => {
  let postgres: StartedTestContainer | undefined
  let client: Client | undefined
  let connectionConfig: { host: string; port: number; dbName: string; user: string; password: string }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'cc_encryption_test',
        POSTGRES_USER: 'cc_test',
        POSTGRES_PASSWORD: 'cc_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    connectionConfig = {
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'cc_encryption_test',
      user: 'cc_test',
      password: 'cc_test',
    }
    client = new Client({
      host: connectionConfig.host,
      port: connectionConfig.port,
      database: connectionConfig.dbName,
      user: connectionConfig.user,
      password: connectionConfig.password,
    })
    await client.connect()
  }, 120_000)

  afterAll(async () => {
    try {
      await client?.end()
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function runMigrationSql(db: Client): Promise<void> {
    const migration = Object.create(
      Migration20261229140000_communication_channels_encryption.prototype,
    ) as Migration20261229140000_communication_channels_encryption
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    migration.up()
    await db.query('begin')
    try {
      for (const statement of statements) {
        await db.query(statement)
      }
      await db.query('commit')
    } catch (error) {
      await db.query('rollback')
      throw error
    }
  }

  it('backfills encryption_maps, adds sender_identifier_hash + partial index, and purges legacy text search_tokens and entity_indexes', async () => {
    const db = client!
    const schema = `cc_enc_legacy_${randomUUID().replaceAll('-', '')}`
    await db.query(`create schema "${schema}"`)
    await db.query(`set search_path to "${schema}"`)
    try {
      await db.query(`
        create table external_messages (
          id uuid primary key default gen_random_uuid(),
          tenant_id uuid not null,
          organization_id uuid null,
          channel_id uuid not null,
          conversation_id uuid not null,
          external_message_id text not null,
          direction text not null,
          sender_identifier text null,
          sender_display_name text null,
          created_at timestamptz not null default now()
        );
        create table encryption_maps (
          id uuid primary key default gen_random_uuid(),
          entity_id text not null,
          tenant_id uuid null,
          organization_id uuid null,
          fields_json jsonb null,
          is_active boolean not null default true,
          created_at timestamptz not null default now(),
          updated_at timestamptz not null default now(),
          deleted_at timestamptz null
        );
        create table entity_indexes (
          id uuid primary key default gen_random_uuid(),
          entity_type text not null,
          entity_id text not null
        );
        create table entity_index_coverage (
          id uuid primary key default gen_random_uuid(),
          entity_type text not null
        );
        create table search_tokens (
          id uuid primary key default gen_random_uuid(),
          entity_type text not null,
          entity_id uuid not null,
          token_hash text not null
        );
      `)

      const tenantId = randomUUID()
      const activeOrgId = randomUUID()
      const inactiveOrgId = randomUUID()
      await db.query(
        `insert into encryption_maps (entity_id, tenant_id, organization_id, fields_json, is_active)
         values ('customers:customer_entity', $1, $2, '[{"field":"display_name"}]'::jsonb, true),
                ('customers:customer_entity', $1, $3, '[{"field":"display_name"}]'::jsonb, false)`,
        [tenantId, activeOrgId, inactiveOrgId],
      )

      for (const entityType of [LINK_ENTITY, CONV_ENTITY, MSG_ENTITY, 'customers:customer_entity']) {
        await db.query(`insert into entity_indexes (entity_type, entity_id) values ($1, $2)`, [entityType, randomUUID()])
        await db.query(`insert into entity_index_coverage (entity_type) values ($1)`, [entityType])
        await db.query(`insert into search_tokens (entity_type, entity_id, token_hash) values ($1, $2, 'tok')`, [
          entityType,
          randomUUID(),
        ])
      }

      // Run twice to confirm strict idempotency
      await runMigrationSql(db)
      await runMigrationSql(db)

      const col = await db.query(
        `select is_nullable, data_type from information_schema.columns
         where table_schema = $1 and table_name = 'external_messages' and column_name = 'sender_identifier_hash'`,
        [schema],
      )
      expect(col.rows).toEqual([{ is_nullable: 'YES', data_type: 'text' }])

      const idx = await db.query(
        `select indexdef from pg_indexes
         where schemaname = $1 and tablename = 'external_messages'
           and indexname = 'external_messages_tenant_sender_identifier_hash_idx'`,
        [schema],
      )
      expect(idx.rows).toHaveLength(1)
      expect(idx.rows[0].indexdef).toContain('WHERE (sender_identifier_hash IS NOT NULL)')

      const maps = await db.query(
        `select entity_id, organization_id, fields_json from encryption_maps
         where entity_id in ($1, $2, $3) order by entity_id`,
        [LINK_ENTITY, CONV_ENTITY, MSG_ENTITY],
      )
      expect(maps.rows).toEqual([
        { entity_id: CONV_ENTITY, organization_id: activeOrgId, fields_json: [{ field: 'subject' }] },
        {
          entity_id: MSG_ENTITY,
          organization_id: activeOrgId,
          fields_json: [
            { field: 'sender_display_name' },
            { field: 'sender_identifier', hashField: 'sender_identifier_hash' },
          ],
        },
        { entity_id: LINK_ENTITY, organization_id: activeOrgId, fields_json: [{ field: 'channel_payload' }] },
      ])

      expect((await db.query(`select entity_type from entity_indexes`)).rows).toEqual([
        { entity_type: 'customers:customer_entity' },
      ])
      expect((await db.query(`select entity_type from entity_index_coverage`)).rows).toEqual([
        { entity_type: 'customers:customer_entity' },
      ])
      expect((await db.query(`select entity_type from search_tokens`)).rows).toEqual([
        { entity_type: 'customers:customer_entity' },
      ])
    } finally {
      await db.query('set search_path to public')
      await db.query(`drop schema if exists "${schema}" cascade`)
    }
  })

  it('purges compact smallint search_tokens, search_tokens_v2, and search_tokens_legacy, and succeeds on fresh DB without query_index/encryption_maps', async () => {
    const db = client!
    const compactSchema = `cc_enc_compact_${randomUUID().replaceAll('-', '')}`
    await db.query(`create schema "${compactSchema}"`)
    await db.query(`set search_path to "${compactSchema}"`)
    try {
      await db.query(`
        create table external_messages (
          id uuid primary key default gen_random_uuid(),
          tenant_id uuid not null,
          sender_identifier text null
        );
        create table search_token_entity_types (
          id smallint generated by default as identity primary key,
          name text not null unique
        );
        create table search_tokens (
          token_hash bigint not null,
          entity_id uuid not null,
          entity_type smallint not null
        );
        create table search_tokens_v2 (
          token_hash bigint not null,
          entity_id uuid not null,
          entity_type smallint not null
        );
        create table search_tokens_legacy (
          id uuid primary key default gen_random_uuid(),
          entity_type text not null,
          entity_id uuid not null
        );
      `)

      const { rows: dictRows } = await db.query<{ id: number; name: string }>(
        `insert into search_token_entity_types (name) values ($1), ($2), ($3), ('customers:customer_entity') returning id, name`,
        [LINK_ENTITY, CONV_ENTITY, MSG_ENTITY],
      )
      const idByName = new Map(dictRows.map((row) => [row.name, row.id]))
      for (const name of [LINK_ENTITY, CONV_ENTITY, MSG_ENTITY, 'customers:customer_entity']) {
        const typeId = idByName.get(name)!
        await db.query(`insert into search_tokens (token_hash, entity_id, entity_type) values (1, $1, $2)`, [
          randomUUID(),
          typeId,
        ])
        await db.query(`insert into search_tokens_v2 (token_hash, entity_id, entity_type) values (2, $1, $2)`, [
          randomUUID(),
          typeId,
        ])
        await db.query(`insert into search_tokens_legacy (entity_type, entity_id) values ($1, $2)`, [name, randomUUID()])
      }

      await runMigrationSql(db)

      const keepId = idByName.get('customers:customer_entity')!
      expect((await db.query(`select entity_type from search_tokens`)).rows).toEqual([{ entity_type: keepId }])
      expect((await db.query(`select entity_type from search_tokens_v2`)).rows).toEqual([{ entity_type: keepId }])
      expect((await db.query(`select entity_type from search_tokens_legacy`)).rows).toEqual([
        { entity_type: 'customers:customer_entity' },
      ])
    } finally {
      await db.query('set search_path to public')
      await db.query(`drop schema if exists "${compactSchema}" cascade`)
    }

    // Fresh DB where encryption_maps and query_index tables do not exist yet
    const freshSchema = `cc_enc_fresh_${randomUUID().replaceAll('-', '')}`
    await db.query(`create schema "${freshSchema}"`)
    await db.query(`set search_path to "${freshSchema}"`)
    try {
      await db.query(`
        create table external_messages (
          id uuid primary key default gen_random_uuid(),
          tenant_id uuid not null,
          sender_identifier text null
        );
      `)
      await expect(runMigrationSql(db)).resolves.toBeUndefined()
    } finally {
      await db.query('set search_path to public')
      await db.query(`drop schema if exists "${freshSchema}" cascade`)
    }
  })

  it('encrypts at rest via MikroORM subscriber, restores JSON on findWithDecryption, backfills hashes (org + null-org), and erases privacy records', async () => {
    const prevIds = getEntityIds(false)
    const prevEnv = { ...process.env }
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const channelId = randomUUID()
    const personId = randomUUID()
    let orm: MikroORM | undefined

    try {
      process.env.TENANT_DATA_ENCRYPTION = 'yes'
      delete process.env.TENANT_DATA_ENCRYPTION_KEY
      process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'pg-integration-test-fallback-key'
      delete process.env.LOOKUP_HASH_OLD_PEPPER
      process.env.LOOKUP_HASH_PEPPER = 'pg-integration-lookup-pepper'

      orm = await MikroORM.init({
        host: connectionConfig.host,
        port: connectionConfig.port,
        dbName: connectionConfig.dbName,
        user: connectionConfig.user,
        password: connectionConfig.password,
        entities: [
          CommunicationChannel,
          ExternalConversation,
          ExternalMessage,
          MessageChannelLink,
          MessageReaction,
          EncryptionMap,
        ],
      })
      await orm.schema.create()
      await orm.em.getConnection().execute(`
        create table if not exists organizations (
          id uuid primary key,
          tenant_id uuid not null
        );
      `)
      await orm.em.getConnection().execute(
        `insert into organizations (id, tenant_id) values (?, ?)`,
        [orgId, tenantId],
      )

      // Seed baseline active encryption map at tenant level (inherited by both org-scoped & tenant-wide rows),
      // then run the migration to install the 3 communication_channels maps.
      await orm.em.getConnection().execute(
        `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
         values (?, 'customers:customer_entity', ?, null, '[{"field":"display_name"}]'::jsonb, true, now(), now())`,
        [randomUUID(), tenantId],
      )
      const driver = orm.em.getDriver()
      const runner = new MigrationRunner(driver, { transactional: true }, orm.config)
      await runner.run(new Migration20261229140000_communication_channels_encryption(driver, orm.config), 'up')

      registerEntityIds({
        communication_channels: {
          communication_channel: 'communication_channels:communication_channel',
          external_conversation: CONV_ENTITY,
          external_message: MSG_ENTITY,
          message_channel_link: LINK_ENTITY,
          message_reaction: 'communication_channels:message_reaction',
        },
      })
      const encryptionService = new TenantDataEncryptionService(orm.em, {
        defaultEncryptionMaps,
        isolatedKeyCache: true,
      })
      registerTenantEncryptionSubscriber(orm.em, encryptionService)

      const writeEm = orm.em.fork()
      const conv = writeEm.create(ExternalConversation, {
        id: randomUUID(),
        channelId,
        externalConversationId: 'thread-1',
        subject: 'Confidential Q4 forecast',
        contactPersonId: personId,
        tenantId,
        organizationId: orgId,
      })
      const orgMsg = writeEm.create(ExternalMessage, {
        id: randomUUID(),
        channelId,
        conversationId: conv.id,
        externalMessageId: 'ext-msg-org',
        direction: 'inbound',
        senderIdentifier: 'Alice@Example.com',
        senderDisplayName: 'Alice Example',
        tenantId,
        organizationId: orgId,
      })
      const nullOrgMsg = writeEm.create(ExternalMessage, {
        id: randomUUID(),
        channelId,
        conversationId: conv.id,
        externalMessageId: 'ext-msg-null-org',
        direction: 'inbound',
        senderIdentifier: 'Bob@Example.com',
        senderDisplayName: 'Bob TenantWide',
        tenantId,
        organizationId: null,
      })
      const link = writeEm.create(MessageChannelLink, {
        id: randomUUID(),
        messageId: randomUUID(),
        externalConversationId: conv.id,
        externalMessageId: orgMsg.id,
        providerKey: 'gmail',
        channelType: 'email',
        direction: 'inbound',
        deliveryStatus: 'received',
        channelPayload: {
          subject: 'Confidential Q4 forecast',
          text: 'Top secret email text',
          from: { address: 'alice@example.com', name: 'Alice' },
        },
        channelMetadata: { messageId: '<q4-forecast@example.com>' },
        tenantId,
        organizationId: orgId,
      })
      await writeEm.persist([conv, orgMsg, nullOrgMsg, link]).flush()

      // 1) Raw SQL confirms ciphertext at rest, plaintext channel_metadata, keyed v2: hash
      const [rawConv] = await orm.em.getConnection().execute<Array<{ subject: string; updated_at: Date }>>(
        `select subject, updated_at from external_conversations where id = ?`,
        [conv.id],
      )
      expect(isEncryptedPayloadShape(rawConv.subject)).toBe(true)
      expect(rawConv.subject).not.toContain('Confidential')

      // Partial-loaded assignment update must not touch or re-encrypt subject ciphertext
      const assignEm = orm.em.fork()
      const partialConv = await findOneWithDecryption(
        assignEm,
        ExternalConversation,
        { id: conv.id, tenantId, organizationId: orgId },
        { fields: ['id', 'assignedUserId', 'tenantId', 'organizationId', 'updatedAt'], refresh: true },
        { tenantId, organizationId: orgId, encryptionService },
      )
      expect(partialConv).toBeDefined()
      const assignedUserId = randomUUID()
      partialConv!.assignedUserId = assignedUserId
      await assignEm.flush()
      const [rawConvAfterAssign] = await orm.em.getConnection().execute<
        Array<{ subject: string; assigned_user_id: string | null; updated_at: Date }>
      >(
        `select subject, assigned_user_id, updated_at from external_conversations where id = ?`,
        [conv.id],
      )
      expect(rawConvAfterAssign.assigned_user_id).toBe(assignedUserId)
      expect(rawConvAfterAssign.subject).toBe(rawConv.subject)
      expect(new Date(rawConvAfterAssign.updated_at).getTime()).toBeGreaterThanOrEqual(
        new Date(rawConv.updated_at).getTime(),
      )

      const [rawMsg] = await orm.em.getConnection().execute<
        Array<{ sender_identifier: string; sender_display_name: string; sender_identifier_hash: string }>
      >(
        `select sender_identifier, sender_display_name, sender_identifier_hash from external_messages where id = ?`,
        [orgMsg.id],
      )
      expect(isEncryptedPayloadShape(rawMsg.sender_identifier)).toBe(true)
      expect(isEncryptedPayloadShape(rawMsg.sender_display_name)).toBe(true)
      expect(rawMsg.sender_identifier_hash).toBe(hashForLookup('alice@example.com'))

      const [rawLink] = await orm.em.getConnection().execute<
        Array<{ channel_payload: unknown; channel_metadata: unknown }>
      >(
        `select channel_payload, channel_metadata from message_channel_links where id = ?`,
        [link.id],
      )
      expect(typeof rawLink.channel_payload).toBe('string')
      expect(isEncryptedPayloadShape(rawLink.channel_payload)).toBe(true)
      expect(rawLink.channel_metadata).toEqual({ messageId: '<q4-forecast@example.com>' })

      // 2) ORM findWithDecryption / findOneWithDecryption decrypts strings & restores JSON object
      const readEm = orm.em.fork()
      const loadedConv = await findOneWithDecryption(
        readEm,
        ExternalConversation,
        { id: conv.id },
        undefined,
        { tenantId, organizationId: orgId, encryptionService },
      )
      expect(loadedConv?.subject).toBe('Confidential Q4 forecast')

      const loadedLink = await findOneWithDecryption(
        readEm,
        MessageChannelLink,
        { id: link.id },
        undefined,
        { tenantId, organizationId: orgId, encryptionService },
      )
      expect(loadedLink?.channelPayload).toEqual({
        subject: 'Confidential Q4 forecast',
        text: 'Top secret email text',
        from: { address: 'alice@example.com', name: 'Alice' },
      })

      const loadedMsgs = await findWithDecryption(
        readEm,
        ExternalMessage,
        { id: { $in: [orgMsg.id, nullOrgMsg.id] } },
        undefined,
        { tenantId, organizationId: orgId, encryptionService },
      )
      const byId = new Map(loadedMsgs.map((message) => [message.id, message]))
      expect(byId.get(orgMsg.id)?.senderIdentifier).toBe('Alice@Example.com')
      expect(byId.get(orgMsg.id)?.senderDisplayName).toBe('Alice Example')

      // 3) Simulate missing hashes on already-sealed rows and run fill-lookup-hashes backfill
      await orm.em.getConnection().execute(
        `update external_messages set sender_identifier_hash = null where id in (?, ?)`,
        [orgMsg.id, nullOrgMsg.id],
      )
      const backfillReports: Array<{ organizationId: string | null; status: string; changed?: number }> = []
      const ok = await backfillCommunicationChannelsLookupHashes(
        orm.em.fork(),
        encryptionService,
        { tenantId, dryRun: false },
        (report) => backfillReports.push(report),
      )
      expect(ok).toBe(true)
      expect(backfillReports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ organizationId: orgId, status: 'processed', changed: 1 }),
          expect.objectContaining({ organizationId: null, status: 'processed', changed: 1 }),
        ]),
      )

      const hashRows = await orm.em.getConnection().execute<Array<{ id: string; sender_identifier_hash: string }>>(
        `select id, sender_identifier_hash from external_messages where id in (?, ?)`,
        [orgMsg.id, nullOrgMsg.id],
      )
      const hashesById = new Map(hashRows.map((row) => [row.id, row.sender_identifier_hash]))
      expect(hashesById.get(orgMsg.id)).toBe(hashForLookup('alice@example.com'))
      expect(hashesById.get(nullOrgMsg.id)).toBe(hashForLookup('bob@example.com'))

      // 4) Privacy lookup finds orgMsg via indexed sender_identifier_hash and eraseSubject clears hash + encrypted columns
      const privacyEm = orm.em.fork()
      const lookupResult = await findExternalMessagesByLookup(
        privacyEm,
        { tenantId, organizationId: orgId },
        { emails: ['alice@example.com'], phones: [] },
      )
      expect(lookupResult.messages.map((message) => message.id)).toEqual([orgMsg.id])
      expect(lookupResult.stats).toMatchObject({
        hashScanned: 1,
        hashMatched: 1,
        fallbackScanned: 0,
        incomplete: false,
      })

      const handler = createCommunicationChannelsPrivacyHandler(orm.em.fork())
      await handler.eraseSubject!(
        {
          scope: { tenantId, organizationId: orgId },
          lookup: { emails: ['alice@example.com'] },
        },
        { dryRun: false, mode: 'anonymize' },
      )

      const [erasedMsg] = await orm.em.getConnection().execute<
        Array<{ sender_identifier: string | null; sender_identifier_hash: string | null; sender_display_name: string | null }>
      >(
        `select sender_identifier, sender_identifier_hash, sender_display_name from external_messages where id = ?`,
        [orgMsg.id],
      )
      expect(erasedMsg).toEqual({
        sender_identifier: null,
        sender_identifier_hash: null,
        sender_display_name: null,
      })

      const [erasedLink] = await orm.em.getConnection().execute<Array<{ channel_payload: unknown }>>(
        `select channel_payload from message_channel_links where id = ?`,
        [link.id],
      )
      expect(erasedLink.channel_payload).toBeNull()

      // 5) With tenant data encryption disabled, newly written rows remain plaintext unchanged and sender_identifier_hash stays null
      process.env.TENANT_DATA_ENCRYPTION = 'no'
      const plainEm = orm.em.fork()
      const plainConv = plainEm.create(ExternalConversation, {
        id: randomUUID(),
        channelId,
        externalConversationId: 'thread-plain',
        subject: 'Plaintext subject',
        tenantId,
        organizationId: orgId,
      })
      const plainMsg = plainEm.create(ExternalMessage, {
        id: randomUUID(),
        channelId,
        conversationId: plainConv.id,
        externalMessageId: 'ext-msg-plain',
        direction: 'inbound',
        senderIdentifier: 'plain@example.com',
        senderDisplayName: 'Plain User',
        tenantId,
        organizationId: orgId,
      })
      const plainLink = plainEm.create(MessageChannelLink, {
        id: randomUUID(),
        messageId: randomUUID(),
        externalConversationId: plainConv.id,
        externalMessageId: plainMsg.id,
        providerKey: 'gmail',
        channelType: 'email',
        direction: 'inbound',
        deliveryStatus: 'received',
        channelPayload: { subject: 'Plaintext subject', text: 'Plain body' },
        channelMetadata: { messageId: '<plain@example.com>' },
        tenantId,
        organizationId: orgId,
      })
      await plainEm.persist([plainConv, plainMsg, plainLink]).flush()

      const [rawPlainConv] = await orm.em.getConnection().execute<Array<{ subject: string }>>(
        `select subject from external_conversations where id = ?`,
        [plainConv.id],
      )
      expect(rawPlainConv.subject).toBe('Plaintext subject')

      const [rawPlainMsg] = await orm.em.getConnection().execute<
        Array<{ sender_identifier: string; sender_display_name: string; sender_identifier_hash: string | null }>
      >(
        `select sender_identifier, sender_display_name, sender_identifier_hash from external_messages where id = ?`,
        [plainMsg.id],
      )
      expect(rawPlainMsg).toEqual({
        sender_identifier: 'plain@example.com',
        sender_display_name: 'Plain User',
        sender_identifier_hash: null,
      })

      const [rawPlainLink] = await orm.em.getConnection().execute<Array<{ channel_payload: unknown }>>(
        `select channel_payload from message_channel_links where id = ?`,
        [plainLink.id],
      )
      expect(rawPlainLink.channel_payload).toEqual({ subject: 'Plaintext subject', text: 'Plain body' })
    } finally {
      registerEntityIds(prevIds)
      process.env = prevEnv
      await orm?.close(true)
    }
  }, 60_000)
})
