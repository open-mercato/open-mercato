import {
  buildEncryptionAad,
  DEFAULT_ENVELOPE_V2_KEY_ID,
  decryptEntityFieldWithAesGcm,
  decryptEntityFieldWithAesGcmStrict,
  decryptWithAesGcm,
  decryptWithAesGcmStrict,
  encryptWithAesGcm,
  extractEncryptedPayloadKeyId,
  isEncryptedPayloadShape,
  isRotationCiphertextShape,
  looksLikeEncryptedPayload,
  parseEncryptedPayload,
  TenantDataEncryptionError,
  TenantDataEncryptionErrorCode,
  type AesGcmAadContext,
} from '../aes'

const key = Buffer.alloc(32, 41).toString('base64')
const otherKey = Buffer.alloc(32, 73).toString('base64')

describe('AES-GCM v2 envelope with AAD and keyId (#14953, #13080)', () => {
  const baseContext: AesGcmAadContext = {
    tenantId: 'tenant-1',
    entityId: 'customers:customer_entity',
    field: 'description',
    recordId: '11111111-1111-4111-8111-111111111111',
  }

  it.each(['', 'secret text', 'Zażółć gęślą jaźń'])('round-trips %j in v2 envelope with AAD and default keyId', (plaintext) => {
    const encrypted = encryptWithAesGcm(plaintext, key, { version: 'v2', aad: baseContext })
    expect(encrypted.version).toBe('v2')
    expect(encrypted.raw.startsWith(`${DEFAULT_ENVELOPE_V2_KEY_ID}:`)).toBe(true)
    expect(encrypted.raw.endsWith(':v2')).toBe(true)
    expect(encrypted.raw.split(':')).toHaveLength(5)

    expect(parseEncryptedPayload(encrypted.raw)).toMatchObject({
      version: 'v2',
      keyId: DEFAULT_ENVELOPE_V2_KEY_ID,
    })
    expect(extractEncryptedPayloadKeyId(encrypted.raw)).toBeNull()
    expect(isEncryptedPayloadShape(encrypted.raw)).toBe(true)
    expect(looksLikeEncryptedPayload(encrypted.raw)).toBe(true)
    expect(isRotationCiphertextShape(encrypted.raw)).toBe(true)

    expect(decryptWithAesGcm(encrypted.raw, key, { aad: baseContext })).toBe(plaintext)
    expect(decryptWithAesGcmStrict(encrypted.raw, key, { aad: baseContext })).toBe(plaintext)
  })

  it('carries and authenticates a versioned keyId slot shared with #13080', () => {
    const encrypted = encryptWithAesGcm('top-secret', key, { keyId: 'kv2-7', aad: baseContext })
    expect(encrypted.version).toBe('v2')
    expect(encrypted.raw.startsWith('kv2-7:')).toBe(true)
    expect(extractEncryptedPayloadKeyId(encrypted.raw)).toBe('kv2-7')
    expect(decryptWithAesGcm(encrypted.raw, key, { aad: baseContext })).toBe('top-secret')

    // Tampering with the keyId segment must invalidate the GCM authentication tag.
    const parts = encrypted.raw.split(':')
    parts[0] = 'kv2-8'
    const tampered = parts.join(':')
    expect(isEncryptedPayloadShape(tampered)).toBe(true)
    expect(decryptWithAesGcm(tampered, key, { aad: baseContext })).toBeNull()
    expect(() => decryptWithAesGcmStrict(tampered, key, { aad: baseContext }))
      .toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.AUTH_FAILED }))
  })

  it('normalizes camelCase and snake_case field names and casing for tenant/entity in AAD', () => {
    const camelContext: AesGcmAadContext = {
      tenantId: 'TENANT-1',
      entityId: 'Customers:Customer_Entity',
      field: 'primaryEmail',
      recordId: 'rec-1',
    }
    const snakeContext: AesGcmAadContext = {
      tenantId: 'tenant-1',
      entityId: 'customers:customer_entity',
      field: 'primary_email',
      recordId: 'rec-1',
    }

    expect(buildEncryptionAad(camelContext)).toBe(buildEncryptionAad(snakeContext))
    const sealed = encryptWithAesGcm('alice@example.com', key, { aad: camelContext }).raw
    expect(decryptWithAesGcm(sealed, key, { aad: snakeContext })).toBe('alice@example.com')
  })

  it.each<[string, AesGcmAadContext | null | undefined]>([
    ['omitted AAD', undefined],
    ['null AAD', null],
    ['different tenantId', { ...baseContext, tenantId: 'tenant-2' }],
    ['different entityId', { ...baseContext, entityId: 'customer_accounts:customer_user' }],
    ['different field', { ...baseContext, field: 'display_name' }],
    ['different recordId', { ...baseContext, recordId: '22222222-2222-4222-8222-222222222222' }],
    ['missing recordId when sealed with recordId', { ...baseContext, recordId: null }],
  ])('fails authentication on %s', (_label, wrongAad) => {
    const sealed = encryptWithAesGcm('confidential', key, { aad: baseContext }).raw
    expect(decryptWithAesGcm(sealed, key, { aad: wrongAad })).toBeNull()
    expect(() => decryptWithAesGcmStrict(sealed, key, { aad: wrongAad }))
      .toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.AUTH_FAILED }))
  })

  it('rejects wrong key on v2 even with matching AAD', () => {
    const sealed = encryptWithAesGcm('confidential', key, { aad: baseContext }).raw
    expect(decryptWithAesGcm(sealed, otherKey, { aad: baseContext })).toBeNull()
    expect(() => decryptWithAesGcmStrict(sealed, otherKey, { aad: baseContext }))
      .toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.AUTH_FAILED }))
  })

  it('opens legacy v1, record-bound v2, and record-less v2 via decryptEntityFieldWithAesGcm while blocking cross-record replay', () => {
    const legacyV1 = encryptWithAesGcm('legacy-v1-secret', key).raw
    const recordBoundV2 = encryptWithAesGcm('record-bound-secret', key, { aad: baseContext }).raw
    const fieldOnlyV2 = encryptWithAesGcm('field-only-secret', key, { aad: { ...baseContext, recordId: null } }).raw

    // Legacy v1 remains readable for backward compatibility.
    expect(decryptEntityFieldWithAesGcm(legacyV1, key, baseContext)).toBe('legacy-v1-secret')
    expect(decryptEntityFieldWithAesGcmStrict(legacyV1, key, baseContext)).toBe('legacy-v1-secret')

    // Record-bound v2 opens for the exact record, and FAILS for any other record or field.
    expect(decryptEntityFieldWithAesGcm(recordBoundV2, key, baseContext)).toBe('record-bound-secret')
    expect(decryptEntityFieldWithAesGcmStrict(recordBoundV2, key, baseContext)).toBe('record-bound-secret')
    expect(decryptEntityFieldWithAesGcm(recordBoundV2, key, { ...baseContext, recordId: 'other-record' })).toBeNull()
    expect(decryptEntityFieldWithAesGcm(recordBoundV2, key, { ...baseContext, field: 'other_field' })).toBeNull()
    expect(decryptEntityFieldWithAesGcm(recordBoundV2, key, { ...baseContext, entityId: 'other:entity' })).toBeNull()
    expect(() => decryptEntityFieldWithAesGcmStrict(recordBoundV2, key, { ...baseContext, recordId: 'other-record' }))
      .toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.AUTH_FAILED }))

    // Record-less v2 opens when read back with a recordId (same tenant/entity/field),
    // but still fails for a different field, entity, or tenant.
    expect(decryptEntityFieldWithAesGcm(fieldOnlyV2, key, baseContext)).toBe('field-only-secret')
    expect(decryptEntityFieldWithAesGcmStrict(fieldOnlyV2, key, baseContext)).toBe('field-only-secret')
    expect(decryptEntityFieldWithAesGcm(fieldOnlyV2, key, { ...baseContext, field: 'other_field' })).toBeNull()
    expect(decryptEntityFieldWithAesGcm(fieldOnlyV2, key, { ...baseContext, entityId: 'other:entity' })).toBeNull()
    expect(decryptEntityFieldWithAesGcm(fieldOnlyV2, key, { ...baseContext, tenantId: 'other-tenant' })).toBeNull()
  })

  it('rejects malformed v2 shapes and invalid options', () => {
    const sealed = encryptWithAesGcm('hello', key, { aad: baseContext }).raw
    const [, iv, ct, tag] = sealed.split(':')
    const invalidCases = [
      `:${iv}:${ct}:${tag}:v2`, // empty keyId
      `bad key:${iv}:${ct}:${tag}:v2`, // whitespace in keyId
      `${'a'.repeat(33)}:${iv}:${ct}:${tag}:v2`, // keyId > 32 chars
      `${iv}:${ct}:${tag}:v2`, // 4-part v2 missing keyId
      `-:${iv}:${ct}:${tag}:v3`, // unknown version
      `-:short:${ct}:${tag}:v2`, // short iv
      `-:${iv}:${ct}:short:v2`, // short tag
      `-:${iv}:!!!:${tag}:v2`, // invalid base64 ct
    ]
    for (const malformed of invalidCases) {
      expect(isEncryptedPayloadShape(malformed)).toBe(false)
      expect(looksLikeEncryptedPayload(malformed)).toBe(false)
      expect(decryptWithAesGcm(malformed, key, { aad: baseContext })).toBeNull()
    }

    expect(() => encryptWithAesGcm('x', key, { version: 'v1', aad: baseContext }))
      .toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD }))
    expect(() => encryptWithAesGcm('x', key, { version: 'v2', keyId: 'bad:id' }))
      .toThrow(expect.objectContaining({ code: TenantDataEncryptionErrorCode.MALFORMED_PAYLOAD }))
  })

  it('enforces strict base64 symmetry to block space-smuggling bypasses and URN false positives', () => {
    const aad = { tenantId: 't-1', entityId: 'customers:customer_entity', field: 'description', recordId: null }
    const v2 = encryptWithAesGcm('victim-secret', key, { version: 'v2', aad }).value
    const v1 = encryptWithAesGcm('victim-v1', key).value
    const partsV2 = v2.split(':')
    const smuggledV2 = `${partsV2[0]}:${partsV2[1]} :${partsV2[2]}:${partsV2[3]}:v2`
    const partsV1 = v1.split(':')
    const smuggledV1 = `${partsV1[0]} :${partsV1[1]}:${partsV1[2]}:v1`

    expect(isEncryptedPayloadShape(smuggledV2)).toBe(false)
    expect(decryptWithAesGcm(smuggledV2, key, { aad })).toBeNull()
    expect(() => decryptWithAesGcmStrict(smuggledV2, key, { aad })).toThrow(TenantDataEncryptionError)

    expect(isEncryptedPayloadShape(smuggledV1)).toBe(false)
    expect(decryptWithAesGcm(smuggledV1, key)).toBeNull()
    expect(() => decryptWithAesGcmStrict(smuggledV1, key)).toThrow(TenantDataEncryptionError)

    // Non-base64 colon-delimited URNs must not false-positive as v1 envelopes
    expect(isEncryptedPayloadShape('arn-aws-services-01:resource-group:account-identifier-12345:v1')).toBe(false)
    expect(buildEncryptionAad({ tenantId: 'T', entityId: 'E', field: 'Email', recordId: 'r1' }))
      .toBe(buildEncryptionAad({ tenantId: 't', entityId: 'e', field: 'email', recordId: 'r1' }))
    expect(buildEncryptionAad({ tenantId: 'T', entityId: 'E', field: 'userID', recordId: 'r1' }))
      .toBe(buildEncryptionAad({ tenantId: 't', entityId: 'e', field: 'user_id', recordId: 'r1' }))
  })
})
