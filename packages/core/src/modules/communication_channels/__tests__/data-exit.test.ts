import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import channelsDataExit from '../data-exit'
import channelsEncryptionMaps from '../encryption'
import channelsPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_EXCLUDED_ENTITIES = ['communication_channels:channel_thread_token']

type SnapshotTable = {
  name: string
  columns: Record<string, { type: string }>
}

function toSnake(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .replace(/__+/g, '_')
    .toLowerCase()
}

function loadChannelsOrmAndSnapshot() {
  const entitiesPath = path.resolve(__dirname, '../data/entities.ts')
  const snapshotPath = path.resolve(__dirname, '../migrations/.snapshot-open-mercato.json')
  const src = fs.readFileSync(entitiesPath, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as { tables: SnapshotTable[] }
  const snapshotByTable = new Map(snapshot.tables.map((table) => [table.name, table]))

  const entityRe = /@Entity\(\{\s*tableName:\s*['"]([^'"]+)['"]\s*\}\)[\s\S]*?export class (\w+)/g
  const entities: Array<{ entityId: string; className: string; tableName: string; table: SnapshotTable }> = []
  let match: RegExpExecArray | null
  while ((match = entityRe.exec(src)) !== null) {
    const [, tableName, className] = match
    const table = snapshotByTable.get(tableName)
    if (!table) {
      throw new Error(`Missing migration snapshot table for ${className} (${tableName})`)
    }
    entities.push({
      entityId: `communication_channels:${toSnake(className)}`,
      className,
      tableName,
      table,
    })
  }
  return { entities, snapshotTables: snapshot.tables }
}

function createEncryptionService() {
  const key = crypto.randomBytes(32).toString('base64')
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      const entityId = /entity_id = \?/.test(sql) ? params[0] : null
      return channelsEncryptionMaps
        .filter((entry) => entityId === null || entry.entityId === entityId)
        .map((entry) => ({ entity_id: entry.entityId, fields_json: entry.fields }))
    }),
  }
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId) => ({ tenantId, key, fetchedAt: Date.now() }),
  }
  return new TenantDataEncryptionService(em as never, { kms })
}

describe('communication_channels data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit and erasure registration', () => {
    const validated = validateDataExitDeclaration('communication_channels', channelsDataExit)
    const collected = collectDataExitDeclarations([
      { moduleId: 'communication_channels', declaration: channelsDataExit },
    ])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('communication_channels')

    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(validated.denyFields).toBeUndefined()

    expect(channelsPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'communication_channels.conversations',
        handler: 'communicationChannelsPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of communication_channels ORM entities and migration snapshot tables with safe projections', () => {
    const { entities, snapshotTables } = loadChannelsOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(10)

    const declaredEntities = channelsDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = channelsDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      if (entry.entityId in excludedEntities) {
        expect(excludedEntities[entry.entityId].reason.length).toBeGreaterThan(10)
        continue
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('credentials_ref')
        expect(field).not.toBe('cursor')
        expect(field).not.toBe('raw_body')
        expect(field).not.toBe('html_body')
        expect(field).not.toBe('text_body')
        expect(SECRET_COLUMN_PATTERN.test(field)).toBe(false)
        expect(entry.table.columns[field].type).not.toMatch(/^jsonb?$/)
      }

      for (const [column, paths] of Object.entries(policy.allowNestedPaths ?? {})) {
        expect(physicalColumns.has(column)).toBe(true)
        expect(entry.table.columns[column].type).toMatch(/^jsonb?$/)
        expect(paths.length).toBeGreaterThan(0)
        for (const leafPath of paths) {
          for (const segment of leafPath.split('.')) {
            expect(SECRET_COLUMN_PATTERN.test(segment)).toBe(false)
          }
        }
      }
    }
  })

  it('projects safe leaves on communication_channel and message_channel_link while omitting opaque state, raw headers, and credential refs', () => {
    const channelProjected = projectGdprReturnRecord(
      {
        id: '10000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        provider_key: 'gmail',
        channel_type: 'email',
        display_name: 'Support Inbox',
        external_identifier: 'support@example.com',
        credentials_ref: '99999999-9999-4999-8999-999999999999',
        capabilities: {
          threading: true,
          richText: true,
          fileSharing: true,
          supportedBodyFormats: ['text', 'html'],
          recipientFormat: 'email',
          secretProviderHook: 'https://hooks.internal/token=secret',
        },
        channel_state: { historyId: '987654', pushWatchToken: 'secret-watch-token' },
        is_active: true,
        user_id: '20000000-0000-4000-8000-000000000001',
        is_primary: true,
        visibility: 'shared',
        poll_interval_seconds: 60,
        last_polled_at: '2026-12-10T10:00:00.000Z',
        connected_at: '2026-12-01T08:00:00.000Z',
        status: 'connected',
        last_error: 'OAuth refresh failed: invalid_grant details',
        created_at: '2026-12-01T08:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
        deleted_at: null,
      },
      channelsDataExit.gdprReturn!.entities!['communication_channels:communication_channel'],
    )

    expect(channelProjected.projected).toMatchObject({
      id: '10000000-0000-4000-8000-000000000001',
      organization_id: ORG_ID,
      provider_key: 'gmail',
      channel_type: 'email',
      display_name: 'Support Inbox',
      external_identifier: 'support@example.com',
      capabilities: {
        threading: true,
        richText: true,
        fileSharing: true,
        supportedBodyFormats: ['text', 'html'],
        recipientFormat: 'email',
      },
    })
    expect(channelProjected.omittedFields).toEqual([
      'channel_state',
      'credentials_ref',
      'last_error',
      'tenant_id',
    ])
    expect(channelProjected.omittedNestedPaths).toEqual(['capabilities.secretProviderHook'])

    const linkProjected = projectGdprReturnRecord(
      {
        id: '30000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        message_id: '40000000-0000-4000-8000-000000000001',
        external_conversation_id: '50000000-0000-4000-8000-000000000001',
        external_message_id: '60000000-0000-4000-8000-000000000001',
        provider_key: 'gmail',
        channel_type: 'email',
        direction: 'inbound',
        delivery_status: 'received',
        channel_content_type: 'email/mime',
        channel_payload: {
          subject: 'Invoice question',
          from: { address: 'alice@example.com', name: 'Alice', rawHeader: 'x' },
          to: [{ address: 'support@example.com', name: 'Support' }],
          html: '<p>Hello</p>',
          text: 'Hello',
          messageId: 'msg-1@example.com',
          providerRawDump: { authHeader: 'Bearer secret' },
        },
        channel_metadata: {
          messageId: 'msg-1@example.com',
          inReplyTo: 'msg-0@example.com',
          references: ['msg-0@example.com'],
          threadMatchStrategy: 'in-reply-to',
          threadMatchConfidence: 'high',
          subject: 'Invoice question',
          from: 'alice@example.com',
          to: ['support@example.com'],
          cc: [],
          bcc: [],
          headers: { 'authentication-results': 'dkim=pass', 'x-secret': '1' },
          outboundAttachments: [{ attachmentId: 'att-1' }],
          lastError: 'SMTP 421',
        },
        interactive_state: { buttonClicked: true, opaqueCallback: 'secret' },
        created_at: '2026-12-10T10:00:00.000Z',
      },
      channelsDataExit.gdprReturn!.entities!['communication_channels:message_channel_link'],
    )

    expect(linkProjected.projected).toEqual({
      id: '30000000-0000-4000-8000-000000000001',
      organization_id: ORG_ID,
      message_id: '40000000-0000-4000-8000-000000000001',
      external_conversation_id: '50000000-0000-4000-8000-000000000001',
      external_message_id: '60000000-0000-4000-8000-000000000001',
      provider_key: 'gmail',
      channel_type: 'email',
      direction: 'inbound',
      delivery_status: 'received',
      channel_content_type: 'email/mime',
      channel_payload: {
        subject: 'Invoice question',
        from: { address: 'alice@example.com', name: 'Alice' },
        html: '<p>Hello</p>',
        text: 'Hello',
        messageId: 'msg-1@example.com',
      },
      channel_metadata: {
        messageId: 'msg-1@example.com',
        inReplyTo: 'msg-0@example.com',
        references: ['msg-0@example.com'],
        threadMatchStrategy: 'in-reply-to',
        threadMatchConfidence: 'high',
        subject: 'Invoice question',
        from: 'alice@example.com',
        to: ['support@example.com'],
        cc: [],
        bcc: [],
      },
      created_at: '2026-12-10T10:00:00.000Z',
    })
    expect(linkProjected.omittedFields).toEqual(['interactive_state', 'tenant_id'])
    expect(linkProjected.omittedNestedPaths).toEqual(
      expect.arrayContaining([
        'channel_metadata.headers.authentication-results',
        'channel_metadata.headers.x-secret',
        'channel_metadata.lastError',
        'channel_metadata.outboundAttachments',
        'channel_payload.from.rawHeader',
        'channel_payload.providerRawDump.authHeader',
        'channel_payload.to',
      ]),
    )
  })

  it('omits one-time-link email bodies on system_email_delivery and raw MIME payloads on channel_ingest_dead_letter', async () => {
    const encryption = createEncryptionService()

    const encryptedDelivery = await encryption.encryptEntityPayload(
      'communication_channels:system_email_delivery',
      {
        id: '70000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        status: 'pending',
        attempts: 1,
        recipient: 'user@example.com',
        subject: 'Reset your password',
        html_body: '<a href="https://app.example/reset?token=LIVE_ONE_TIME_TOKEN">Reset</a>',
        text_body: 'Reset: https://app.example/reset?token=LIVE_ONE_TIME_TOKEN',
        attachments: '[{"filename":"secret.pdf","content":"base64"}]',
        from_address: 'noreply@example.com',
        from_is_instance_default: true,
        reply_to: 'support@example.com',
        provider_key: 'resend',
        last_error: 'HTTP 429 rate limit',
        sent_at: null,
        created_at: '2026-12-10T10:00:00.000Z',
        updated_at: '2026-12-10T10:00:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedDelivery.recipient)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedDelivery.html_body)).toBe(true)

    const decryptedDelivery = await encryption.decryptEntityPayload(
      'communication_channels:system_email_delivery',
      encryptedDelivery,
      TENANT_ID,
      ORG_ID,
    )
    const deliveryProjected = projectGdprReturnRecord(
      decryptedDelivery,
      channelsDataExit.gdprReturn!.entities!['communication_channels:system_email_delivery'],
    )
    expect(deliveryProjected.projected).toEqual({
      id: '70000000-0000-4000-8000-000000000001',
      organization_id: ORG_ID,
      status: 'pending',
      attempts: 1,
      recipient: 'user@example.com',
      subject: 'Reset your password',
      from_address: 'noreply@example.com',
      from_is_instance_default: true,
      reply_to: 'support@example.com',
      provider_key: 'resend',
      sent_at: null,
      created_at: '2026-12-10T10:00:00.000Z',
      updated_at: '2026-12-10T10:00:00.000Z',
    })
    expect(deliveryProjected.omittedFields).toEqual([
      'attachments',
      'html_body',
      'last_error',
      'tenant_id',
      'text_body',
    ])

    const encryptedDeadLetter = await encryption.encryptEntityPayload(
      'communication_channels:channel_ingest_dead_letter',
      {
        id: '80000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        channel_id: '10000000-0000-4000-8000-000000000001',
        provider_key: 'imap',
        external_uid: '4421',
        external_message_id: 'msg-bad@example.com',
        error_class: 'MimeParseError',
        error_message: 'Malformed MIME boundary near Authorization: Bearer xyz',
        raw_body: 'Return-Path: <a@b>\r\nDKIM-Signature: ...',
        created_at: '2026-12-10T10:00:00.000Z',
      },
      TENANT_ID,
      ORG_ID,
    )
    const decryptedDeadLetter = await encryption.decryptEntityPayload(
      'communication_channels:channel_ingest_dead_letter',
      encryptedDeadLetter,
      TENANT_ID,
      ORG_ID,
    )
    const deadLetterProjected = projectGdprReturnRecord(
      decryptedDeadLetter,
      channelsDataExit.gdprReturn!.entities!['communication_channels:channel_ingest_dead_letter'],
    )
    expect(deadLetterProjected.omittedFields).toEqual(['error_message', 'raw_body', 'tenant_id'])

    const cursorProjected = projectGdprReturnRecord(
      {
        id: '90000000-0000-4000-8000-000000000001',
        channel_id: '10000000-0000-4000-8000-000000000001',
        folder_id: 'INBOX',
        cursor: 'eyJ1aWRWYWxpZGl0eSI6MX0=',
        version: '90000000-0000-4000-8000-000000000002',
        updated_at: '2026-12-10T10:00:00.000Z',
      },
      channelsDataExit.gdprReturn!.entities!['communication_channels:communication_channel_folder_cursor'],
    )
    expect(cursorProjected.omittedFields).toEqual(['cursor'])
  })
})
