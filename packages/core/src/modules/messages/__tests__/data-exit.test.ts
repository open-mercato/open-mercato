import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectDataExitDeclarations,
  projectGdprReturnRecord,
  validateDataExitDeclaration,
} from '@open-mercato/shared/modules/data-exit'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import {
  parseDecryptedFieldValue,
  TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import messagesDataExit from '../data-exit'
import messagesEncryptionMaps from '../encryption'
import messagesPrivacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECRET_COLUMN_PATTERN = /(password|secret|token|hash|private_key|credential|salt)/

const EXPECTED_EXCLUDED_ENTITIES = ['messages:message_access_token']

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

function loadMessagesOrmAndSnapshot() {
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
      entityId: `messages:${toSnake(className)}`,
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
      return messagesEncryptionMaps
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

describe('messages data-exit GDPR return declaration', () => {
  const previousEnabled = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (previousEnabled === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEnabled
  })

  it('validates against the shared Data Exit contract and preserves standard Data Exit and erasure registration', () => {
    const validated = validateDataExitDeclaration('messages', messagesDataExit)
    const collected = collectDataExitDeclarations([{ moduleId: 'messages', declaration: messagesDataExit }])
    expect(collected).toHaveLength(1)
    expect(collected[0].moduleId).toBe('messages')

    expect(validated.strategies).toBeUndefined()
    expect(validated.includeTenantSharedRowsInOrgScope).toBeUndefined()
    expect(Object.keys(validated.exclude ?? {}).sort()).toEqual(EXPECTED_EXCLUDED_ENTITIES)
    expect(validated.denyFields).toEqual({
      'messages:message': ['external_email_hash'],
      'messages:message_external_recipient_day': ['recipient_hash'],
    })

    expect(messagesPrivacy.dataClasses).toEqual([
      expect.objectContaining({
        id: 'messages.messages',
        handler: 'messagesPrivacyHandler',
        capabilities: ['export', 'erase'],
      }),
    ])
  })

  it('covers 100% of messages ORM entities and migration snapshot tables with disjoint policies and safe columns', () => {
    const { entities, snapshotTables } = loadMessagesOrmAndSnapshot()
    expect(entities).toHaveLength(snapshotTables.length)
    expect(entities).toHaveLength(8)

    const declaredEntities = messagesDataExit.gdprReturn?.entities ?? {}
    const excludedEntities = messagesDataExit.exclude ?? {}
    const declaredIds = Object.keys(declaredEntities)
    const excludedIds = Object.keys(excludedEntities)

    expect(declaredIds.filter((id) => id in excludedEntities)).toEqual([])
    expect([...declaredIds, ...excludedIds].sort()).toEqual(entities.map((entry) => entry.entityId).sort())

    const hashFieldsByEntity = new Map<string, Set<string>>()
    for (const map of messagesEncryptionMaps) {
      hashFieldsByEntity.set(
        map.entityId,
        new Set(map.fields.flatMap((field) => (field.hashField ? [field.hashField] : []))),
      )
    }

    for (const entry of entities) {
      const physicalColumns = new Set(Object.keys(entry.table.columns))

      for (const denied of messagesDataExit.denyFields?.[entry.entityId] ?? []) {
        expect(physicalColumns.has(denied)).toBe(true)
      }

      if (entry.entityId in excludedEntities) {
        expect(excludedEntities[entry.entityId].reason.length).toBeGreaterThan(10)
        continue
      }

      const policy = declaredEntities[entry.entityId]
      expect(policy).toBeDefined()
      const entityHashes = hashFieldsByEntity.get(entry.entityId) ?? new Set<string>()

      for (const field of policy.allowFields) {
        expect(physicalColumns.has(field)).toBe(true)
        expect(field).not.toBe('tenant_id')
        expect(field).not.toBe('idempotency_key')
        expect(entityHashes.has(field)).toBe(false)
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

  it('projects decrypted messages:message fields and safe action_data leaves while omitting hashes, tokens, idempotency_key, and opaque payloads', async () => {
    const encryption = createEncryptionService()
    const encryptedMessage = await encryption.encryptEntityPayload(
      'messages:message',
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        tenant_id: TENANT_ID,
        organization_id: ORG_ID,
        type: 'default',
        thread_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        parent_message_id: null,
        sender_user_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        subject: 'Order #42 confirmation',
        body: 'Hello Anna, your order is confirmed.',
        body_format: 'text',
        priority: 'normal',
        status: 'sent',
        is_draft: false,
        sent_at: '2026-12-10T10:00:00.000Z',
        action_data: {
          primaryActionId: 'confirm',
          expiresAt: '2026-12-20T00:00:00.000Z',
          actions: [{ id: 'confirm', label: 'Confirm', href: 'https://internal.local/secret?token=abc' }],
        },
        action_result: { internalSecret: 'do-not-export', ok: true },
        action_taken: 'confirm',
        action_taken_by_user_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        action_taken_at: '2026-12-10T11:00:00.000Z',
        send_via_email: true,
        visibility: 'public',
        source_entity_type: 'sales:sales_order',
        source_entity_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        external_email: 'anna@example.com',
        external_name: 'Anna Customer',
        idempotency_key: 'inbound:ch1:msg-42',
        external_email_sent_at: '2026-12-10T10:01:00.000Z',
        external_email_failed_at: null,
        external_email_error: 'SMTP 550 relay token=xyz',
        created_at: '2026-12-10T09:59:00.000Z',
        updated_at: '2026-12-10T11:00:00.000Z',
        deleted_at: null,
      },
      TENANT_ID,
      ORG_ID,
    )

    expect(isEncryptedPayloadShape(encryptedMessage.subject)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedMessage.body)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedMessage.external_email)).toBe(true)
    expect(typeof encryptedMessage.external_email_hash).toBe('string')

    const decrypted = await encryption.decryptEntityPayload('messages:message', encryptedMessage, TENANT_ID, ORG_ID)
    const normalizedRow = {
      ...decrypted,
      action_data: typeof decrypted.action_data === 'string'
        ? parseDecryptedFieldValue(decrypted.action_data)
        : decrypted.action_data,
    }
    const result = projectGdprReturnRecord(normalizedRow, messagesDataExit.gdprReturn!.entities!['messages:message'])

    expect(result.projected).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      organization_id: ORG_ID,
      type: 'default',
      thread_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      parent_message_id: null,
      sender_user_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      subject: 'Order #42 confirmation',
      body: 'Hello Anna, your order is confirmed.',
      body_format: 'text',
      priority: 'normal',
      status: 'sent',
      is_draft: false,
      sent_at: '2026-12-10T10:00:00.000Z',
      action_data: {
        primaryActionId: 'confirm',
        expiresAt: '2026-12-20T00:00:00.000Z',
      },
      action_taken: 'confirm',
      action_taken_by_user_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      action_taken_at: '2026-12-10T11:00:00.000Z',
      send_via_email: true,
      visibility: 'public',
      source_entity_type: 'sales:sales_order',
      source_entity_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
      external_email: 'anna@example.com',
      external_name: 'Anna Customer',
      external_email_sent_at: '2026-12-10T10:01:00.000Z',
      external_email_failed_at: null,
      created_at: '2026-12-10T09:59:00.000Z',
      updated_at: '2026-12-10T11:00:00.000Z',
      deleted_at: null,
    })
    expect(result.omittedFields).toEqual([
      'action_result',
      'external_email_error',
      'external_email_hash',
      'idempotency_key',
      'tenant_id',
    ])
    expect(result.omittedNestedPaths).toEqual(['action_data.actions'])
  })

  it('returns channel inbox status and timestamps without tenant metadata', () => {
    const state = {
      id: '30000000-0000-4000-8000-000000000001',
      organization_id: ORG_ID,
      message_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      recipient_user_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      status: 'archived',
      read_at: '2026-12-10T10:05:00.000Z',
      archived_at: '2026-12-10T10:10:00.000Z',
      deleted_at: null,
      created_at: '2026-12-10T10:00:00.000Z',
      updated_at: '2026-12-10T10:10:00.000Z',
    }
    const result = projectGdprReturnRecord(
      { ...state, tenant_id: TENANT_ID },
      messagesDataExit.gdprReturn!.entities!['messages:message_channel_inbox_state'],
    )
    expect(result.projected).toEqual(state)
    expect(result.omittedFields).toEqual(['tenant_id'])
  })

  it('omits opaque entity_snapshot, transport errors, and recipient_hash on secondary messages tables', () => {
    const objectProjection = projectGdprReturnRecord(
      {
        id: '10000000-0000-4000-8000-000000000001',
        message_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        entity_module: 'sales',
        entity_type: 'sales_order',
        entity_id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
        action_required: true,
        action_type: 'approve',
        action_label: 'Approve order',
        entity_snapshot: { customerEmail: 'secret@example.com', arbitrary: true },
        created_at: '2026-12-10T10:00:00.000Z',
      },
      messagesDataExit.gdprReturn!.entities!['messages:message_object'],
    )
    expect(objectProjection.projected).not.toHaveProperty('entity_snapshot')
    expect(objectProjection.omittedFields).toEqual(['entity_snapshot'])

    const recipientProjection = projectGdprReturnRecord(
      {
        id: '20000000-0000-4000-8000-000000000001',
        message_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        recipient_user_id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
        recipient_type: 'to',
        status: 'read',
        read_at: '2026-12-10T10:05:00.000Z',
        archived_at: null,
        deleted_at: null,
        email_sent_at: '2026-12-10T10:00:00.000Z',
        email_delivered_at: '2026-12-10T10:01:00.000Z',
        email_opened_at: null,
        email_failed_at: null,
        email_error: '550 diagnostic banner',
        created_at: '2026-12-10T10:00:00.000Z',
      },
      messagesDataExit.gdprReturn!.entities!['messages:message_recipient'],
    )
    expect(recipientProjection.omittedFields).toEqual(['email_error'])

    const budgetProjection = projectGdprReturnRecord(
      {
        id: '30000000-0000-4000-8000-000000000001',
        tenant_id: TENANT_ID,
        utc_day: '2026-12-10',
        recipient_hash: 'hmac-sha256-recipient-digest',
        created_at: '2026-12-10T10:00:00.000Z',
      },
      messagesDataExit.gdprReturn!.entities!['messages:message_external_recipient_day'],
    )
    expect(budgetProjection.projected).toEqual({
      id: '30000000-0000-4000-8000-000000000001',
      utc_day: '2026-12-10',
      created_at: '2026-12-10T10:00:00.000Z',
    })
    expect(budgetProjection.omittedFields).toEqual(['recipient_hash', 'tenant_id'])
  })
})
