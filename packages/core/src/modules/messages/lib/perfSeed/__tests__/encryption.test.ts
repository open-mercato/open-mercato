import { createHash } from 'node:crypto'
import {
  decryptWithAesGcm,
  encryptWithAesGcm,
  generateDek,
  hashForLookup,
  isEncryptedPayloadShape,
} from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createRowEncryptor, type TableSchemaInfo } from '@open-mercato/shared/lib/perfSeed'
import { buildBatch, parseAnchorDate } from '../generator'
import { PERF_PROFILES } from '../profile'
import { ENCRYPTION_ENTITY_BY_TABLE, MESSAGES_JSONB_COLUMNS, type GeneratorContext } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

const OWNERS = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
]

const ORIGINAL_ENCRYPTION = process.env.TENANT_DATA_ENCRYPTION

function buildMockEncryptionService(dek: string): TenantDataEncryptionService {
  const fieldMap: Record<string, Array<{ field: string; hashField?: string }>> = {
    'messages:message': [
      { field: 'subject' },
      { field: 'body' },
      { field: 'external_email', hashField: 'external_email_hash' },
      { field: 'external_name' },
      { field: 'action_data' },
      { field: 'action_result' },
    ],
    'messages:message_external_participant': [
      { field: 'email', hashField: 'email_hash' },
      { field: 'name' },
    ],
  }

  return {
    isEnabled: () => true,
    getEncryptedFieldNames: jest.fn(async (entityId: string) =>
      (fieldMap[entityId] ?? []).map((entry) => entry.field),
    ),
    encryptEntityPayload: jest.fn(async (entityId: string, payload: Record<string, unknown>) => {
      const rules = fieldMap[entityId] ?? []
      const clone = { ...payload }
      for (const rule of rules) {
        const value = clone[rule.field]
        if (value === null || value === undefined) continue
        const serialized = typeof value === 'string' ? value : JSON.stringify(value)
        clone[rule.field] = encryptWithAesGcm(serialized, dek).value
        if (rule.hashField) {
          clone[rule.hashField] = hashForLookup(serialized)
        }
      }
      return clone
    }),
  } as unknown as TenantDataEncryptionService
}

function makeCtx(): GeneratorContext {
  return {
    profile: PERF_PROFILES['perf-v1'],
    tier: 'XS',
    seed: 42,
    anchor: parseAnchorDate('2026-11-26'),
    scope: SCOPE,
    threadCount: 16,
    refs: { owners: OWNERS },
    hashToken: (raw) => createHash('sha256').update(raw).digest('hex'),
  }
}

afterEach(() => {
  if (ORIGINAL_ENCRYPTION === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = ORIGINAL_ENCRYPTION
})

describe('messages perfSeed encryption', () => {
  it('seals messages text fields, JSON-encodes encrypted jsonb columns, preserves plaintext jsonb, and seals external participants', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const dek = generateDek()
    const service = buildMockEncryptionService(dek)
    const batch = buildBatch(makeCtx(), 0, 16)

    const schema: TableSchemaInfo = {
      columns: new Map([
        ['messages', new Set(Object.keys(batch.rows.messages[0]!))],
        [
          'message_external_participants',
          new Set(Object.keys(batch.rows.message_external_participants[0]!)),
        ],
      ]),
      jsonbColumns: new Map([
        ['messages', new Set(MESSAGES_JSONB_COLUMNS.messages)],
        ['message_objects', new Set(MESSAGES_JSONB_COLUMNS.message_objects)],
      ]),
      softDeleteTables: new Set(['messages']),
    }

    const encryptor = createRowEncryptor({
      service,
      scope: SCOPE,
      schema,
      fallbackJsonbColumns: MESSAGES_JSONB_COLUMNS,
    })

    const encryptedMessages = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.messages!,
      'messages',
      batch.rows.messages,
    )
    expect(encryptedMessages).toHaveLength(batch.rows.messages.length)

    let checkedActionData = 0
    let checkedActionResult = 0
    let checkedDeliveryOptions = 0
    for (let index = 0; index < encryptedMessages.length; index += 1) {
      const plain = batch.rows.messages[index]!
      const sealed = encryptedMessages[index]!

      expect(isEncryptedPayloadShape(sealed.subject)).toBe(true)
      expect(decryptWithAesGcm(String(sealed.subject), dek)).toBe(plain.subject)
      expect(isEncryptedPayloadShape(sealed.body)).toBe(true)
      expect(decryptWithAesGcm(String(sealed.body), dek)).toBe(plain.body)

      if (plain.action_data) {
        checkedActionData += 1
        // Encrypted jsonb MUST be JSON-encoded ciphertext string so Postgres accepts it into jsonb
        const decodedJson = JSON.parse(String(sealed.action_data)) as string
        expect(isEncryptedPayloadShape(decodedJson)).toBe(true)
        expect(decryptWithAesGcm(decodedJson, dek)).toBe(plain.action_data)
      }
      if (plain.action_result) {
        checkedActionResult += 1
        const decodedJson = JSON.parse(String(sealed.action_result)) as string
        expect(isEncryptedPayloadShape(decodedJson)).toBe(true)
        expect(decryptWithAesGcm(decodedJson, dek)).toBe(plain.action_result)
      }
      if (plain.sender_delivery_options) {
        checkedDeliveryOptions += 1
        // Non-encrypted jsonb MUST remain valid un-doubled JSON object string
        expect(sealed.sender_delivery_options).toBe(plain.sender_delivery_options)
        expect(typeof JSON.parse(String(sealed.sender_delivery_options))).toBe('object')
      }
    }

    expect(checkedActionData).toBeGreaterThan(0)
    expect(checkedActionResult).toBeGreaterThan(0)
    expect(checkedDeliveryOptions).toBeGreaterThan(0)

    const encryptedParticipants = await encryptor.encryptRows(
      ENCRYPTION_ENTITY_BY_TABLE.message_external_participants!,
      'message_external_participants',
      batch.rows.message_external_participants,
    )
    expect(encryptedParticipants.length).toBeGreaterThan(0)
    for (let index = 0; index < encryptedParticipants.length; index += 1) {
      const plain = batch.rows.message_external_participants[index]!
      const sealed = encryptedParticipants[index]!
      expect(isEncryptedPayloadShape(sealed.email)).toBe(true)
      expect(decryptWithAesGcm(String(sealed.email), dek)).toBe(plain.email)
      if (plain.name) {
        expect(isEncryptedPayloadShape(sealed.name)).toBe(true)
        expect(decryptWithAesGcm(String(sealed.name), dek)).toBe(plain.name)
      }
    }
  })

  it('fails closed when KMS rejects or leaves encrypted fields unsealed', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const batch = buildBatch(makeCtx(), 0, 2)

    await expect(
      createRowEncryptor({ service: null, scope: SCOPE }).encryptRows(
        ENCRYPTION_ENTITY_BY_TABLE.messages!,
        'messages',
        batch.rows.messages,
      ),
    ).rejects.toThrow(/TenantDataEncryptionService is unavailable/)

    const failingKms = {
      isEnabled: () => false,
      getEncryptedFieldNames: jest.fn().mockResolvedValue(['subject', 'action_data']),
      encryptEntityPayload: jest.fn().mockRejectedValue(new Error('KMS unreachable')),
    } as unknown as TenantDataEncryptionService

    await expect(
      createRowEncryptor({
        service: failingKms,
        scope: SCOPE,
        fallbackJsonbColumns: MESSAGES_JSONB_COLUMNS,
      }).encryptRows(ENCRYPTION_ENTITY_BY_TABLE.messages!, 'messages', batch.rows.messages),
    ).rejects.toThrow('KMS unreachable')

    const noopService = {
      isEnabled: () => true,
      getEncryptedFieldNames: jest.fn().mockResolvedValue(['subject']),
      encryptEntityPayload: jest.fn(async (_id: string, payload: Record<string, unknown>) => ({
        ...payload,
      })),
    } as unknown as TenantDataEncryptionService

    await expect(
      createRowEncryptor({
        service: noopService,
        scope: SCOPE,
        fallbackJsonbColumns: MESSAGES_JSONB_COLUMNS,
      }).encryptRows(ENCRYPTION_ENTITY_BY_TABLE.messages!, 'messages', batch.rows.messages),
    ).rejects.toThrow(/did not seal messages\.subject/)
  })
})
