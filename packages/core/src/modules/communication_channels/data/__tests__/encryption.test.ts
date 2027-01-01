import {
  decryptWithAesGcm,
  generateDek,
  hashForLookup,
  isEncryptedPayloadShape,
} from '@open-mercato/shared/lib/encryption/aes'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import {
  parseDecryptedFieldValue,
  TenantDataEncryptionService,
} from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import defaultEncryptionMaps from '../../encryption'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'

function createEncryptionService(dek: string) {
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      const entityId = /entity_id = \?/.test(sql) ? params[0] : null
      return defaultEncryptionMaps
        .filter((entry) => entityId === null || entry.entityId === entityId)
        .map((entry) => ({
          entity_id: entry.entityId,
          tenant_id: TENANT_ID,
          organization_id: ORG_ID,
          fields_json: entry.fields.map(({ field, hashField }) => (hashField ? { field, hashField } : { field })),
        }))
    }),
  }
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async (tenantId) => ({ tenantId, key: dek, fetchedAt: Date.now() }),
    createTenantDek: async (tenantId) => ({ tenantId, key: dek, fetchedAt: Date.now() }),
  }
  return new TenantDataEncryptionService(em as never, {
    kms,
    isolatedKeyCache: true,
    defaultEncryptionMaps,
  })
}

function clearLookupSecrets() {
  delete process.env.LOOKUP_HASH_PEPPER
  delete process.env.LOOKUP_HASH_OLD_PEPPER
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
}

describe('communication_channels encryption maps', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'yes' })
    clearLookupSecrets()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('declares maps for all five hub entities including keyed-only sender_identifier_hash', () => {
    expect(defaultEncryptionMaps).toEqual(
      expect.arrayContaining([
        {
          entityId: 'communication_channels:channel_ingest_dead_letter',
          fields: [{ field: 'raw_body' }],
        },
        {
          entityId: 'communication_channels:system_email_delivery',
          fields: [
            { field: 'recipient' },
            { field: 'subject' },
            { field: 'html_body' },
            { field: 'text_body' },
            { field: 'attachments' },
            { field: 'reply_to' },
          ],
        },
        {
          entityId: 'communication_channels:message_channel_link',
          fields: [{ field: 'channel_payload' }],
        },
        {
          entityId: 'communication_channels:external_conversation',
          fields: [{ field: 'subject' }],
        },
        {
          entityId: 'communication_channels:external_message',
          fields: [
            { field: 'sender_display_name' },
            { field: 'sender_identifier', hashField: 'sender_identifier_hash', requireKeyedHash: true },
          ],
        },
      ]),
    )
    expect(defaultEncryptionMaps).toHaveLength(5)
  })

  it('encrypts message_channel_link.channel_payload JSON while leaving channel_metadata plaintext', async () => {
    const dek = generateDek()
    const service = createEncryptionService(dek)
    const originalPayload = {
      subject: 'Confidential contract terms',
      from: { address: 'alice@example.com', name: 'Alice' },
      to: [{ address: 'bob@acme.test', name: 'Bob' }],
      html: '<p>Sensitive email body</p>',
      text: 'Sensitive email body',
    }
    const originalMetadata = {
      messageId: '<msg-123@example.com>',
      inReplyTo: '<msg-122@example.com>',
    }

    const encrypted = await service.encryptEntityPayload(
      'communication_channels:message_channel_link',
      {
        channel_payload: originalPayload,
        channel_metadata: originalMetadata,
      },
      TENANT_ID,
      ORG_ID,
    )

    expect(isEncryptedPayloadShape(encrypted.channel_payload)).toBe(true)
    expect(String(encrypted.channel_payload)).not.toContain('Confidential contract terms')
    expect(String(encrypted.channel_payload)).not.toContain('alice@example.com')
    expect(encrypted.channel_metadata).toEqual(originalMetadata)

    const decrypted = await service.decryptEntityPayload(
      'communication_channels:message_channel_link',
      encrypted,
      TENANT_ID,
      ORG_ID,
    )
    expect(typeof decrypted.channel_payload).toBe('string')
    expect(parseDecryptedFieldValue(decrypted.channel_payload as string)).toEqual(originalPayload)
    expect(decrypted.channel_metadata).toEqual(originalMetadata)
  })

  it('encrypts and decrypts external_conversation.subject', async () => {
    const dek = generateDek()
    const service = createEncryptionService(dek)

    const encrypted = await service.encryptEntityPayload(
      'communication_channels:external_conversation',
      { subject: 'Private board discussion' },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encrypted.subject)).toBe(true)
    expect(decryptWithAesGcm(String(encrypted.subject), dek)).toBe('Private board discussion')

    const decrypted = await service.decryptEntityPayload(
      'communication_channels:external_conversation',
      encrypted,
      TENANT_ID,
      ORG_ID,
    )
    expect(decrypted.subject).toBe('Private board discussion')
  })

  it('encrypts external_message sender fields and writes keyed v2: hash only when pepper is configured', async () => {
    const dek = generateDek()
    const service = createEncryptionService(dek)

    // Without pepper: requireKeyedHash clears sender_identifier_hash to null (never writes unkeyed SHA-256)
    const encryptedNoPepper = await service.encryptEntityPayload(
      'communication_channels:external_message',
      {
        sender_display_name: 'Alice Example',
        sender_identifier: ' Alice@Example.com ',
        sender_identifier_hash: 'stale-unkeyed-digest',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedNoPepper.sender_display_name)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedNoPepper.sender_identifier)).toBe(true)
    expect(encryptedNoPepper.sender_identifier_hash).toBeNull()

    // With pepper: writes keyed v2: HMAC digest
    process.env.LOOKUP_HASH_PEPPER = 'comm-channels-unit-pepper'
    const encryptedWithPepper = await service.encryptEntityPayload(
      'communication_channels:external_message',
      {
        sender_display_name: 'Alice Example',
        sender_identifier: ' Alice@Example.com ',
      },
      TENANT_ID,
      ORG_ID,
    )
    expect(isEncryptedPayloadShape(encryptedWithPepper.sender_display_name)).toBe(true)
    expect(isEncryptedPayloadShape(encryptedWithPepper.sender_identifier)).toBe(true)
    expect(encryptedWithPepper.sender_identifier_hash).toBe(hashForLookup('alice@example.com'))
    expect(String(encryptedWithPepper.sender_identifier_hash)).toMatch(/^v2:[0-9a-f]{64}$/)

    const decrypted = await service.decryptEntityPayload(
      'communication_channels:external_message',
      encryptedWithPepper,
      TENANT_ID,
      ORG_ID,
    )
    expect(decrypted.sender_display_name).toBe('Alice Example')
    expect(decrypted.sender_identifier).toBe(' Alice@Example.com ')
  })
})
