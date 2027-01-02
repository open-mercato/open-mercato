import { getDefaultEncryptionMaps, type Module } from '../../../modules/registry'
import { registerModules, tryGetModules } from '../../modules/registry'
import {
  TenantDataEncryptionError,
  TenantDataEncryptionErrorCode,
  decryptWithAesGcm,
  encryptWithAesGcm,
  hashForLookup,
  isEncryptedPayloadShape,
} from '../aes'
import {
  SCOPE_ROWS_LIMIT,
  TenantDataEncryptionService,
  parseDecryptedFieldValue,
} from '../tenantDataEncryptionService'
import { forgetEncryptionPolicyMemo, getEncryptionPolicyMemo, resolveRequestPolicyMemoMaxAgeMs } from '../policyMemo'
import { isEncryptionDebugEnabled, isTenantDataEncryptionEnabled } from '../toggles'
import { TenantEncryptionSubscriber } from '../subscriber'
import { runInOwnedRequestScope } from '../../di/request-scope'
import { createEncryptionMapsExecutor, parseEncryptionMapRead, selectEncryptionMapRows } from './fixtures/encryptionMapsTable'

const fixedKey = Buffer.alloc(32, 1).toString('base64')

test('an isolated explicit provider never reuses or replaces another provider cached for the same tenant', async () => {
  const tenant = 'isolated-provider-cache-regression'
  const firstKey = Buffer.alloc(32, 31).toString('base64'), secondKey = Buffer.alloc(32, 32).toString('base64')
  const firstKms = { isHealthy: () => true, getTenantDek: jest.fn(async (id: string) => ({ tenantId: id, key: firstKey, fetchedAt: Date.now() })), createTenantDek: jest.fn() }
  const secondKms = { isHealthy: () => true, getTenantDek: jest.fn(async (id: string) => ({ tenantId: id, key: secondKey, fetchedAt: Date.now() })), createTenantDek: jest.fn() }
  const entity = 'test:isolated-cache'
  const { em } = makePolicyEm(() => [{ entity_id: entity, tenant_id: tenant, organization_id: null, fields_json: [{ field: 'secret' }] }])
  const original = new TenantDataEncryptionService(em as never, { kms: firstKms })
  expect((await original.getDek(tenant))?.key === firstKey).toBe(true)
  expect((await original.getDek('unrelated-cache-tenant'))?.key === firstKey).toBe(true)
  const isolated = new TenantDataEncryptionService(em as never, { kms: secondKms, isolatedKeyCache: true })
  expect((await isolated.getDek(tenant))?.key === secondKey).toBe(true)
  const enabled = jest.spyOn(isolated, 'isEnabled').mockReturnValue(true)
  try {
    const encrypted = await isolated.encryptEntityPayload(entity, { secret: 'synthetic value' }, tenant, null, { createMissingDek: false })
    const aad = { tenantId: tenant, entityId: entity, field: 'secret' }
    expect(decryptWithAesGcm(encrypted.secret as string, secondKey, { aad })).toBe('synthetic value')
    expect(decryptWithAesGcm(encrypted.secret as string, firstKey, { aad })).toBeNull()
    const thirdKey = Buffer.alloc(32, 33).toString('base64')
    const otherFixture = new TenantDataEncryptionService(em as never, { kms: { ...secondKms, getTenantDek: async id => ({ tenantId: id, key: thirdKey, fetchedAt: Date.now() }) }, isolatedKeyCache: true })
    expect((await otherFixture.getDek(tenant))?.key === thirdKey).toBe(true)
    expect((await isolated.getDek(tenant))?.key === secondKey).toBe(true)
  } finally { enabled.mockRestore() }
  expect((await original.getDek(tenant))?.key === firstKey).toBe(true)
  expect((await original.getDek('unrelated-cache-tenant'))?.key === firstKey).toBe(true)
  expect(firstKms.getTenantDek).toHaveBeenCalledTimes(2)
  expect(secondKms.getTenantDek).toHaveBeenCalledTimes(1)
})

test('an isolated provider resolves independently while another provider read is pending for the same tenant', async () => {
  const tenant = 'isolated-pending-read-regression'
  const oldKey = Buffer.alloc(32, 41).toString('base64'), newKey = Buffer.alloc(32, 42).toString('base64')
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const original = new TenantDataEncryptionService({} as never, { kms: { isHealthy: () => true, getTenantDek: async () => { await pending; return { tenantId: tenant, key: oldKey, fetchedAt: Date.now() } }, createTenantDek: async () => null } })
  const oldRead = original.getDek(tenant)
  const isolated = new TenantDataEncryptionService({} as never, { kms: { isHealthy: () => true, getTenantDek: async () => ({ tenantId: tenant, key: newKey, fetchedAt: Date.now() }), createTenantDek: async () => null }, isolatedKeyCache: true })
  try { expect((await isolated.getDek(tenant))?.key === newKey).toBe(true) }
  finally { release() }
  expect((await oldRead)?.key === oldKey).toBe(true)
  expect((await isolated.getDek(tenant))?.key === newKey).toBe(true)
})

test('isolated key creation does not join another provider pending process-global creation', async () => {
  const tenant = 'isolated-pending-create-regression', entity = 'test:isolated-create'
  const oldKey = Buffer.alloc(32, 51).toString('base64'), newKey = Buffer.alloc(32, 52).toString('base64')
  const { em } = makePolicyEm(() => [{ entity_id: entity, tenant_id: tenant, organization_id: null, fields_json: [{ field: 'secret' }] }])
  let started!: () => void, release!: () => void
  const oldStarted = new Promise<void>(resolve => { started = resolve })
  const oldPending = new Promise<void>(resolve => { release = resolve })
  const oldKms = { isHealthy: () => true, getTenantDek: async () => null, createTenantDek: async () => { started(); await oldPending; return { tenantId: tenant, key: oldKey, fetchedAt: Date.now() } } }
  const nextKms = { isHealthy: () => true, getTenantDek: async () => null, createTenantDek: async () => ({ tenantId: tenant, key: newKey, fetchedAt: Date.now() }) }
  const original = new TenantDataEncryptionService(em as never, { kms: oldKms })
  const isolated = new TenantDataEncryptionService(em as never, { kms: nextKms, isolatedKeyCache: true })
  const firstEnabled = jest.spyOn(original, 'isEnabled').mockReturnValue(true), nextEnabled = jest.spyOn(isolated, 'isEnabled').mockReturnValue(true)
  const oldEncryption = original.encryptEntityPayload(entity, { secret: 'synthetic value' }, tenant)
  await oldStarted
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const encrypted = await Promise.race([isolated.encryptEntityPayload(entity, { secret: 'synthetic value' }, tenant), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Different provider creation incorrectly joined')), 2000) })])
    const aad = { tenantId: tenant, entityId: entity, field: 'secret' }
    expect(decryptWithAesGcm(encrypted.secret as string, newKey, { aad })).toBe('synthetic value')
    expect(decryptWithAesGcm(encrypted.secret as string, oldKey, { aad })).toBeNull()
  } finally {
    if (timer) clearTimeout(timer)
    release(); firstEnabled.mockRestore(); nextEnabled.mockRestore()
  }
  const originalCiphertext = await oldEncryption
  expect(decryptWithAesGcm(originalCiphertext.secret as string, oldKey, { aad: { tenantId: tenant, entityId: entity, field: 'secret' } })).toBe('synthetic value')
  expect((await original.getDek(tenant))?.key === oldKey).toBe(true)
  expect((await isolated.getDek(tenant))?.key === newKey).toBe(true)
})

describe('parseDecryptedFieldValue', () => {
  it('keeps purely-numeric strings as strings (regression: issue #1734)', () => {
    expect(parseDecryptedFieldValue('123')).toBe('123')
    expect(parseDecryptedFieldValue('00042')).toBe('00042')
    expect(parseDecryptedFieldValue('-9.5')).toBe('-9.5')
  })

  it('keeps boolean-like and null-like text as strings', () => {
    expect(parseDecryptedFieldValue('true')).toBe('true')
    expect(parseDecryptedFieldValue('false')).toBe('false')
    expect(parseDecryptedFieldValue('null')).toBe('null')
  })

  it('keeps ordinary text untouched', () => {
    expect(parseDecryptedFieldValue('Acme Corp')).toBe('Acme Corp')
    expect(parseDecryptedFieldValue('')).toBe('')
  })

  it('parses JSON objects and arrays back to structured values', () => {
    expect(parseDecryptedFieldValue('{"a":1,"b":"x"}')).toEqual({ a: 1, b: 'x' })
    expect(parseDecryptedFieldValue('[1,2,3]')).toEqual([1, 2, 3])
    expect(parseDecryptedFieldValue('[]')).toEqual([])
  })

  it('returns the raw text when the JSON-looking payload fails to parse', () => {
    expect(parseDecryptedFieldValue('{not json')).toBe('{not json')
    expect(parseDecryptedFieldValue('[broken')).toBe('[broken')
  })
})

describe('TenantDataEncryptionService.decryptFields (issue #1734)', () => {
  function makeService() {
    type Anything = Record<string, unknown>
    const service = new TenantDataEncryptionService({} as never) as unknown as {
      decryptFields: (
        obj: Anything,
        fields: { field: string }[],
        deks: readonly { key: string }[],
      ) => Anything
    }
    return service
  }

  function encrypt(value: string): string {
    return encryptWithAesGcm(value, fixedKey).value as string
  }

  it('preserves a numeric-string display name through encrypt/decrypt round-trip', () => {
    const service = makeService()
    const obj = { display_name: encrypt('123') }
    const out = service.decryptFields(obj, [{ field: 'display_name' }], [{ key: fixedKey }] as never)
    expect(out.display_name).toBe('123')
    expect(typeof out.display_name).toBe('string')
  })

  it('preserves arbitrary text values through encrypt/decrypt round-trip', () => {
    const service = makeService()
    const obj = {
      display_name: encrypt('Acme Corp'),
      primary_email: encrypt('mail@example.com'),
    }
    const out = service.decryptFields(
      obj,
      [{ field: 'display_name' }, { field: 'primary_email' }],
      [{ key: fixedKey }] as never,
    )
    expect(out.display_name).toBe('Acme Corp')
    expect(out.primary_email).toBe('mail@example.com')
  })

  it('returns the raw JSON-string payload for JSON-object values (issue #1810 follow-up)', () => {
    // After the issue #1810 follow-up, decryptFields no longer auto-parses
    // decrypted entity-field strings — even when they happen to look like
    // JSON. Callers that legitimately need the parsed shape (audit_logs jsonb
    // columns, custom-field rotation, encryption CLI) MUST invoke
    // `parseDecryptedFieldValue` themselves on the decrypted payload.
    const service = makeService()
    const payload = { actor: 'user-1', changes: { name: 'old → new' } }
    const serialized = JSON.stringify(payload)
    const obj = { context_json: encrypt(serialized) }
    const out = service.decryptFields(obj, [{ field: 'context_json' }], [{ key: fixedKey }] as never)
    expect(out.context_json).toBe(serialized)
    expect(typeof out.context_json).toBe('string')
  })

  it('returns the raw JSON-string payload for JSON-array values', () => {
    const service = makeService()
    const arr = [{ id: 1 }, { id: 2 }]
    const serialized = JSON.stringify(arr)
    const obj = { thread_messages: encrypt(serialized) }
    const out = service.decryptFields(obj, [{ field: 'thread_messages' }], [{ key: fixedKey }] as never)
    expect(out.thread_messages).toBe(serialized)
    expect(typeof out.thread_messages).toBe('string')
  })

  it('preserves JSON-object-shaped display names as raw strings (regression: issue #1810)', () => {
    // Display names like `{"a":1,"qa":12345}` are typed as text and must remain
    // strings so React can render them safely in detail/list views. Auto-parsing
    // them used to throw "Objects are not valid as a React child".
    const service = makeService()
    const raw = '{"a":1,"qa":12345}'
    const obj = { display_name: encrypt(raw) }
    const out = service.decryptFields(obj, [{ field: 'display_name' }], [{ key: fixedKey }] as never)
    expect(out.display_name).toBe(raw)
    expect(typeof out.display_name).toBe('string')
  })

  it('keeps boolean-like and null-like text strings as strings', () => {
    const service = makeService()
    const obj = {
      display_name: encrypt('true'),
      description: encrypt('null'),
    }
    const out = service.decryptFields(
      obj,
      [{ field: 'display_name' }, { field: 'description' }],
      [{ key: fixedKey }] as never,
    )
    expect(out.display_name).toBe('true')
    expect(out.description).toBe('null')
  })
})

describe('isEncryptedPayloadShape (issue #5951)', () => {
  it('accepts a real AES-GCM envelope regardless of which key sealed it', () => {
    const otherKey = Buffer.alloc(32, 7).toString('base64')
    expect(isEncryptedPayloadShape(encryptWithAesGcm('x', fixedKey).value)).toBe(true)
    expect(isEncryptedPayloadShape(encryptWithAesGcm('x', otherKey).value)).toBe(true)
  })

  it('rejects the loose four-segment shapes a length-blind check would accept', () => {
    // The IV and tag decode to 3 and 3 bytes, not 12 and 16 — no AES-GCM payload looks like this.
    expect(isEncryptedPayloadShape('aaaa:bbbb:cccc:v1')).toBe(false)
    expect(isEncryptedPayloadShape('user:supplied:colon:v1')).toBe(false)
  })

  it('rejects plaintext, non-strings, and wrong-version payloads', () => {
    expect(isEncryptedPayloadShape('mail@example.com')).toBe(false)
    expect(isEncryptedPayloadShape('')).toBe(false)
    expect(isEncryptedPayloadShape(null)).toBe(false)
    expect(isEncryptedPayloadShape(42)).toBe(false)
    expect(isEncryptedPayloadShape((encryptWithAesGcm('x', fixedKey).value as string).replace(/:v1$/, ':v2'))).toBe(false)
  })

  it('recognizes the shape of an encrypted empty string', () => {
    const real = encryptWithAesGcm('', fixedKey).raw
    expect(isEncryptedPayloadShape(real)).toBe(true)
  })
})

describe('TenantDataEncryptionService.encryptFields (issue #2720)', () => {
  function makeService() {
    type Anything = Record<string, unknown>
    const service = new TenantDataEncryptionService({} as never) as unknown as {
      encryptFields: (
        obj: Anything,
        fields: { field: string; hashField?: string | null }[],
        dek: { key: string },
      ) => Anything
    }
    return service
  }

  it('encrypts a forged ciphertext-shaped value instead of storing it verbatim', () => {
    const service = makeService()
    const forged = 'aaaa:bbbb:cccc:v1'
    const out = service.encryptFields(
      { email: forged },
      [{ field: 'email', hashField: 'email_hash' }],
      { key: fixedKey } as never,
    )
    expect(out.email).not.toBe(forged)
    expect(typeof out.email).toBe('string')
    // The stored value must be real ciphertext that decrypts back to the forged input.
    expect(decryptWithAesGcm(out.email as string, fixedKey)).toBe(forged)
    // The lookup hash must be generated (the bypass previously skipped it).
    expect(out.email_hash).toBe(hashForLookup(forged))
  })

  it('does not re-encrypt a value that genuinely decrypts under the DEK', () => {
    const service = makeService()
    const real = encryptWithAesGcm('mail@example.com', fixedKey).value as string
    const out = service.encryptFields(
      { email: real },
      [{ field: 'email' }],
      { key: fixedKey } as never,
    )
    expect(out.email).toBe(real)
  })

  // Superseded by issue #5951: this case used to assert that a payload sealed under another
  // key gets encrypted again. That is what produced the undetectable nested envelope — the
  // value is real ciphertext (the previous DEK mid-rotation, or the derived key the KMS falls
  // back to during a Vault outage), not a forgery, and wrapping it destroys it. The write now
  // fails closed. #2720 is unaffected: nothing is stored verbatim on this path either way.
  it('refuses to re-encrypt a payload that was sealed with a different key', () => {
    const service = makeService()
    const otherKey = Buffer.alloc(32, 2).toString('base64')
    const sealedElsewhere = encryptWithAesGcm('secret', otherKey).value as string
    expect(() =>
      service.encryptFields(
        { email: sealedElsewhere },
        [{ field: 'email' }],
        { key: fixedKey } as never,
      ),
    ).toThrow(TenantDataEncryptionError)
  })

  it('reports the wrong-key case with a distinct error code and leaves the value out of the message', () => {
    const service = makeService()
    const otherKey = Buffer.alloc(32, 2).toString('base64')
    const sealedElsewhere = encryptWithAesGcm('secret@example.com', otherKey).value as string
    try {
      service.encryptFields(
        { email: sealedElsewhere },
        [{ field: 'email' }],
        { key: fixedKey } as never,
      )
      throw new Error('[internal] expected encryptFields to throw')
    } catch (err) {
      expect(err).toBeInstanceOf(TenantDataEncryptionError)
      expect((err as TenantDataEncryptionError).code).toBe(TenantDataEncryptionErrorCode.WRONG_KEY)
      // The ciphertext must never be echoed back into an error surfaced to a caller.
      expect((err as TenantDataEncryptionError).message).not.toContain(sealedElsewhere)
      expect((err as TenantDataEncryptionError).message).toContain('email')
    }
  })

  it('never emits a nested envelope or a hash of ciphertext when the DEK changed', () => {
    const service = makeService()
    const previousDek = Buffer.alloc(32, 2).toString('base64')
    const sealedUnderPreviousDek = encryptWithAesGcm('mail@example.com', previousDek).value as string
    const input = { email: sealedUnderPreviousDek, email_hash: hashForLookup('mail@example.com') }
    const inputSnapshot = { ...input }

    // encryptFields must reject the call outright rather than return a payload — a toBeNull()
    // check on a try/catch result would also pass if it threw for an unrelated reason, so assert
    // the throw directly.
    expect(() =>
      service.encryptFields(
        input,
        [{ field: 'email', hashField: 'email_hash' }],
        { key: fixedKey } as never,
      ),
    ).toThrow(TenantDataEncryptionError)

    // encryptFields clones before mutating, so a rejected call must leave the caller's object
    // untouched — no nested envelope, no hash overwritten with one computed over ciphertext.
    expect(input).toEqual(inputSnapshot)

    // Illustrative only (not an assertion on the code under test): before the fix, the case
    // above returned a writable payload containing one more AES-GCM layer whose plaintext was
    // the previous envelope, plus a lookup hash computed over ciphertext instead of over the
    // email — neither of which any read path could undo.
  })

  it('encrypts plaintext that happens to look like a v1 payload', () => {
    const service = makeService()
    const plaintext = 'user:supplied:colon:v1'
    const out = service.encryptFields(
      { email: plaintext },
      [{ field: 'email', hashField: 'email_hash' }],
      { key: fixedKey } as never,
    )
    expect(out.email).not.toBe(plaintext)
    expect(decryptWithAesGcm(out.email as string, fixedKey)).toBe(plaintext)
    expect(out.email_hash).toBe(hashForLookup(plaintext))
  })
})

describe('TenantDataEncryptionService system-scoped maps', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  it('encrypts tenant-less payloads with a stable entity-scoped KMS key', async () => {
    const entityId = 'onboarding:onboarding_request'
    const systemKeyId = `system:${entityId}`
    const getTenantDek = jest.fn(async (keyId: string) => (
      keyId === systemKeyId
        ? { tenantId: keyId, key: fixedKey, fetchedAt: new Date() }
        : null
    ))
    const service = new TenantDataEncryptionService(
      {
        execute: jest.fn(async () => []),
        getConnection: () => ({ execute: jest.fn(async () => []) }),
      } as never,
      {
        kms: {
          getTenantDek,
          createTenantDek: jest.fn(async () => null),
          isHealthy: () => true,
        },
        defaultEncryptionMaps: [
          {
            entityId,
            keyScope: 'system',
            fields: [
              { field: 'email', hashField: 'email_hash' },
              { field: 'password_hash' },
            ],
          },
        ],
      } as never,
    )

    const encrypted = await service.encryptEntityPayload(entityId, {
      email: 'person@example.com',
      email_hash: null,
      password_hash: 'bcrypt-value',
    }, null, null)

    expect(getTenantDek).toHaveBeenCalledWith(systemKeyId)
    expect(encrypted.email).not.toBe('person@example.com')
    expect(encrypted.password_hash).not.toBe('bcrypt-value')
    expect(encrypted.email_hash).toBe(hashForLookup('person@example.com'))
    expect(decryptWithAesGcm(encrypted.email as string, fixedKey, { aad: { tenantId: systemKeyId, entityId, field: 'email' } })).toBe('person@example.com')
    expect(decryptWithAesGcm(encrypted.password_hash as string, fixedKey, { aad: { tenantId: systemKeyId, entityId, field: 'password_hash' } })).toBe('bcrypt-value')
  })
})

type PolicyRow = {
  entity_id: string
  tenant_id: string | null
  organization_id: string | null
  fields_json: Array<{ field: string; hashField?: string | null }>
}

// Evaluates the scope predicate of the single policy statement against an in-memory table:
// `[entityId, tenantId]` selects every row of the tenant plus the global row (tenant-wide scope,
// including the all-organizations aggregate); `[entityId, tenantId, organizationId]` selects the
// exact, tenant-wide and global rows only.
function selectPolicyRows(table: readonly PolicyRow[], sql: string, params: readonly unknown[]): PolicyRow[] {
  return selectEncryptionMapRows(table, parseEncryptionMapRead(sql, params))
}

function makePolicyEm(readTable: () => readonly PolicyRow[]) {
  const execute = jest.fn(createEncryptionMapsExecutor(readTable))
  return { em: { execute }, execute }
}

describe('module-declared keyed lookup hashes', () => {
  const entityId = 'example:contact'
  const tenantId = 'tenant-keyed-hash'
  const originalEnv = process.env
  const alternateReadKey = Buffer.alloc(32, 4).toString('base64')

  beforeEach(() => {
    process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'true' }
    delete process.env.LOOKUP_HASH_PEPPER
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
  })

  afterEach(() => { process.env = originalEnv })

  function service(addressRule: { field: string; hashField?: string } = { field: 'address', hashField: 'addressHash' }) {
    const { em } = makePolicyEm(() => [{
      entity_id: entityId,
      tenant_id: tenantId,
      organization_id: null,
      fields_json: [addressRule, { field: 'name', hashField: 'name_hash' }],
    }])
    return new TenantDataEncryptionService(em as never, {
      kms: {
        isHealthy: () => true,
        getTenantDek: async () => ({ tenantId, key: fixedKey, fetchedAt: Date.now() }),
        getTenantReadDeks: async () => [{ tenantId, key: alternateReadKey, fetchedAt: Date.now() }],
        createTenantDek: async () => null,
      },
      isolatedKeyCache: true,
      defaultEncryptionMaps: getDefaultEncryptionMaps([{
        id: 'example',
        defaultEncryptionMaps: [{ entityId, fields: [{ field: 'address', hashField: 'address_hash', requireKeyedHash: true }] }],
      }]),
    })
  }

  it('clears the opted-in digest without a pepper and preserves legacy hash rules', async () => {
    const result = await service().encryptEntityPayload(entityId, {
      address: 'mail@example.com', addressHash: 'stale', name: 'Example',
    }, tenantId)
    expect(result.addressHash).toBeNull()
    expect(result.name_hash).toBe(hashForLookup('Example'))
    expect(decryptWithAesGcm(result.address as string, fixedKey, { aad: { tenantId, entityId, field: 'address' } })).toBe('mail@example.com')
  })

  it('waits for the scoped map to activate a declared hash', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'example-lookup-pepper'
    const written = await service({ field: 'address' }).encryptEntityPayload(entityId, { address: 'example.com' }, tenantId)
    expect(written).not.toHaveProperty('addressHash')
    expect(written).not.toHaveProperty('address_hash')
    expect(decryptWithAesGcm(written.address as string, fixedKey, { aad: { tenantId, entityId, field: 'address' } })).toBe('example.com')
  })

  it('writes keyed digests, clears explicit nulls, and respects omitted fields', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'example-lookup-pepper'
    const encryption = service()
    const written = await encryption.encryptEntityPayload(entityId, { address: 'mail@example.com' }, tenantId)
    expect(written.addressHash).toBe(hashForLookup('mail@example.com'))
    expect(written.addressHash).toMatch(/^v2:/)
    await expect(encryption.encryptEntityPayload(entityId, { address: null, addressHash: 'stale' }, tenantId))
      .resolves.toEqual({ address: null, addressHash: null })
    await expect(encryption.encryptEntityPayload(entityId, { metadata: 'untouched' }, tenantId))
      .resolves.toEqual({ metadata: 'untouched' })
  })

  it('applies the keyed-only policy when resealing a value under the current key', async () => {
    const address = 'mail@example.com'
    const stored = { address: encryptWithAesGcm(address, alternateReadKey).value, addressHash: 'stale' }
    const encryption = service()

    const missingPepper = await encryption.encryptEntityPayload(entityId, stored, tenantId)
    const addressAad = { tenantId, entityId, field: 'address' }
    expect(decryptWithAesGcm(missingPepper.address as string, fixedKey, { aad: addressAad })).toBe(address)
    expect(missingPepper.addressHash).toBeNull()

    process.env.LOOKUP_HASH_PEPPER = 'example-lookup-pepper'
    const withPepper = await encryption.encryptEntityPayload(entityId, stored, tenantId)
    expect(decryptWithAesGcm(withPepper.address as string, fixedKey, { aad: addressAad })).toBe(address)
    expect(withPepper.addressHash).toBe(hashForLookup(address))
  })
})

describe('TenantDataEncryptionService.getEncryptedFieldNamesBatch', () => {
  it('preserves canonical tenant, organization, duplicate and system-default policy decisions in one statement', async () => {
    const table: PolicyRow[] = [
      { entity_id: 'test:first', tenant_id: null, organization_id: null, fields_json: [{ field: 'global' }] },
      { entity_id: 'test:first', tenant_id: 'batch-tenant', organization_id: null, fields_json: [{ field: 'tenant' }] },
      { entity_id: 'test:first', tenant_id: 'batch-tenant', organization_id: null, fields_json: [{ field: 'duplicate' }] },
      { entity_id: 'test:first', tenant_id: 'batch-tenant', organization_id: 'org-a', fields_json: [{ field: 'org_a' }] },
      { entity_id: 'test:first', tenant_id: 'batch-tenant', organization_id: 'org-b', fields_json: [{ field: 'org_b' }] },
      { entity_id: 'test:first', tenant_id: 'foreign-tenant', organization_id: null, fields_json: [{ field: 'foreign' }] },
      { entity_id: 'test:second', tenant_id: null, organization_id: null, fields_json: [{ field: 'second_global' }] },
    ]
    const execute = jest.fn(createEncryptionMapsExecutor(() => table))
    const kms = { isHealthy: () => false, getTenantDek: jest.fn(), createTenantDek: jest.fn() }
    const service = new TenantDataEncryptionService({ execute } as never, { kms })
    const options = { ignoreRuntimeHealth: true }
    const fields = await service.getEncryptedFieldNamesBatch(['test:first', 'test:second', 'test:first'], 'batch-tenant', null, options)
    expect(fields.get('test:first')).toEqual(['tenant', 'duplicate', 'org_a', 'org_b'])
    expect(fields.get('test:second')).toEqual(['second_global'])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(parseEncryptionMapRead(execute.mock.calls[0][0], execute.mock.calls[0][1])).toMatchObject({ kind: 'batch', tenantId: 'batch-tenant', allOrganizations: true })
    for (const [entityId, expected] of fields) {
      expect(await service.getEncryptedFieldNames(entityId, 'batch-tenant', null, options)).toEqual(expected)
    }
    execute.mockClear()
    const scoped = await service.getEncryptedFieldNamesBatch(['test:first', 'test:second'], 'batch-tenant', 'org-a', options)
    expect(scoped.get('test:first')).toEqual(['org_a'])
    expect(scoped.get('test:second')).toEqual(['second_global'])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(parseEncryptionMapRead(execute.mock.calls[0][0], execute.mock.calls[0][1])).toMatchObject({ kind: 'batch', tenantId: 'batch-tenant', organizationId: 'org-a' })
    expect(kms.getTenantDek).not.toHaveBeenCalled()
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('shares diagnostic misses with canonical reads inside one request and refreshes on the next request', async () => {
    let field = 'first'
    const execute = jest.fn(async () => [{
      entity_id: 'test:request_memo', tenant_id: 'memo-tenant', organization_id: null,
      fields_json: [{ field }],
    }])
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
    })
    await runInOwnedRequestScope(async () => {
      expect((await service.getEncryptedFieldNamesBatch(['test:request_memo'], 'memo-tenant', null)).get('test:request_memo')).toEqual(['first'])
      expect((await service.getEncryptedFieldNamesBatch(['test:request_memo'], 'memo-tenant', null)).get('test:request_memo')).toEqual(['first'])
      expect(await service.getEncryptedFieldNames('test:request_memo', 'memo-tenant', null)).toEqual(['first'])
      expect(execute).toHaveBeenCalledTimes(1)
    })
    field = 'second'
    await runInOwnedRequestScope(async () => {
      expect(await service.getEncryptedFieldNames('test:request_memo', 'memo-tenant', null)).toEqual(['second'])
      expect((await service.getEncryptedFieldNamesBatch(['test:request_memo'], 'memo-tenant', null)).get('test:request_memo')).toEqual(['second'])
      expect(execute).toHaveBeenCalledTimes(2)
    })
  })

  it('serves the batch and later canonical reads from the scope rows one read loaded', async () => {
    const table: PolicyRow[] = ['test:cached', 'test:miss_a', 'test:miss_b'].map((entityId) => ({
      entity_id: entityId, tenant_id: 'partial-memo-tenant', organization_id: null, fields_json: [{ field: 'secret' }],
    }))
    const execute = jest.fn(createEncryptionMapsExecutor(() => table))
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
    })
    await runInOwnedRequestScope(async () => {
      await service.getEncryptedFieldNames('test:cached', 'partial-memo-tenant', null)
      const fields = await service.getEncryptedFieldNamesBatch(['test:cached', 'test:miss_a', 'test:miss_b'], 'partial-memo-tenant', null)
      expect([...fields.entries()]).toEqual([['test:cached', ['secret']], ['test:miss_a', ['secret']], ['test:miss_b', ['secret']]])
      expect(await service.getEncryptedFieldNames('test:miss_a', 'partial-memo-tenant', null)).toEqual(['secret'])
      expect(await service.getEncryptedFieldNames('test:miss_b', 'partial-memo-tenant', null)).toEqual(['secret'])
      expect(execute).toHaveBeenCalledTimes(1)
      expect(parseEncryptionMapRead(execute.mock.calls[0][0], execute.mock.calls[0][1])).toMatchObject({ kind: 'scope', tenantId: 'partial-memo-tenant' })
    })
  })

  it('falls back to one batched statement when the scope holds too many rows to read whole', async () => {
    const table: PolicyRow[] = [
      { entity_id: 'test:big_a', tenant_id: 'big-tenant', organization_id: null, fields_json: [{ field: 'a' }] },
      { entity_id: 'test:big_b', tenant_id: 'big-tenant', organization_id: 'org-7', fields_json: [{ field: 'b' }] },
      ...Array.from({ length: SCOPE_ROWS_LIMIT + 1 }, (_, index) => ({
        entity_id: `test:filler_${index}`, tenant_id: 'big-tenant', organization_id: `org-${index}`, fields_json: [{ field: 'filler' }],
      })),
    ]
    const execute = jest.fn(createEncryptionMapsExecutor(() => table))
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
    })
    await runInOwnedRequestScope(async () => {
      const fields = await service.getEncryptedFieldNamesBatch(['test:big_a', 'test:big_b'], 'big-tenant', null)
      expect([...fields.entries()]).toEqual([['test:big_a', ['a']], ['test:big_b', ['b']]])
    })
    const reads = execute.mock.calls.map(([sql, params]) => parseEncryptionMapRead(sql, params))
    expect(reads.map((read) => read.kind)).toEqual(['scope', 'batch'])
    expect(reads[1].entityIds).toEqual(['test:big_a', 'test:big_b'])
  })

  it('keeps a concurrent canonical read independent of a failed diagnostic batch', async () => {
    let started!: () => void
    let rejectBatch!: (error: Error) => void
    const began = new Promise<void>((resolve) => { started = resolve })
    const pending = new Promise<never>((_resolve, reject) => { rejectBatch = reject })
    const execute = jest.fn(async () => {
      if (execute.mock.calls.length === 1) { started(); return pending }
      return [{ entity_id: 'test:independent', tenant_id: 'independent-tenant', organization_id: null, fields_json: [{ field: 'canonical' }] }]
    })
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
    })
    await runInOwnedRequestScope(async () => {
      const diagnostic = service.getEncryptedFieldNamesBatch(['test:independent'], 'independent-tenant', null)
      await began
      const canonical = service.getEncryptedFieldNames('test:independent', 'independent-tenant', null)
      const assertions = Promise.all([
        expect(diagnostic).rejects.toThrow('synthetic diagnostic failure'),
        expect(canonical).resolves.toEqual(['canonical']),
      ])
      rejectBatch(new Error('synthetic diagnostic failure'))
      await assertions
      expect(await service.getEncryptedFieldNames('test:independent', 'independent-tenant', null)).toEqual(['canonical'])
      expect(execute).toHaveBeenCalledTimes(2)
    })
  })

  it('does not replace a concurrent canonical policy with an older successful diagnostic', async () => {
    let started!: () => void
    let resolveBatch!: (rows: Array<Record<string, unknown>>) => void
    const began = new Promise<void>((resolve) => { started = resolve })
    const pending = new Promise<Array<Record<string, unknown>>>((resolve) => { resolveBatch = resolve })
    const row = (field: string) => ({ entity_id: 'test:concurrent', tenant_id: 'concurrent-tenant', organization_id: null, fields_json: [{ field }] })
    const execute = jest.fn(async () => {
      if (execute.mock.calls.length === 1) { started(); return pending }
      return [row('canonical')]
    })
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
    })
    await runInOwnedRequestScope(async () => {
      const diagnostic = service.getEncryptedFieldNamesBatch(['test:concurrent'], 'concurrent-tenant', null)
      await began
      const canonical = service.getEncryptedFieldNames('test:concurrent', 'concurrent-tenant', null)
      resolveBatch([row('diagnostic')])
      await diagnostic
      expect(await canonical).toEqual(['canonical'])
      expect(await service.getEncryptedFieldNames('test:concurrent', 'concurrent-tenant', null)).toEqual(['canonical'])
      expect(execute).toHaveBeenCalledTimes(2)
    })
  })

  it.each(['forget', 'invalidate'] as const)('does not republish a diagnostic policy after %s retires its request memo', async (retire) => {
    let started!: () => void
    let resolveBatch!: (rows: Array<Record<string, unknown>>) => void
    const began = new Promise<void>((resolve) => { started = resolve })
    const pending = new Promise<Array<Record<string, unknown>>>((resolve) => { resolveBatch = resolve })
    const row = (field: string) => ({ entity_id: 'test:retired', tenant_id: 'retired-tenant', organization_id: null, fields_json: [{ field }] })
    const execute = jest.fn(async () => {
      if (execute.mock.calls.length === 1) { started(); return pending }
      return [row('current')]
    })
    const em = { execute }
    const service = new TenantDataEncryptionService(em as never, {
      kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
    })
    await runInOwnedRequestScope(async () => {
      const diagnostic = service.getEncryptedFieldNamesBatch(['test:retired'], 'retired-tenant', null)
      await began
      if (retire === 'forget') forgetEncryptionPolicyMemo(em as never)
      else await service.invalidateMap('test:retired', 'retired-tenant', null)
      resolveBatch([row('old')])
      await diagnostic
      expect(await service.getEncryptedFieldNames('test:retired', 'retired-tenant', null)).toEqual(['current'])
      expect(execute).toHaveBeenCalledTimes(2)
    })
  })

  it('retains declared system defaults and skips empty or disabled diagnostic batches', async () => {
    const previous = process.env.TENANT_DATA_ENCRYPTION
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const execute = jest.fn(async () => [])
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
      defaultEncryptionMaps: [{ entityId: 'test:system', keyScope: 'system', fields: [{ field: 'declared' }] }],
    })
    try {
      expect((await service.getEncryptedFieldNamesBatch(['test:system'], null, null, { ignoreRuntimeHealth: true })).get('test:system')).toEqual(['declared'])
      execute.mockClear()
      expect((await service.getEncryptedFieldNamesBatch([], null, null, { ignoreRuntimeHealth: true })).size).toBe(0)
      process.env.TENANT_DATA_ENCRYPTION = 'false'
      expect((await service.getEncryptedFieldNamesBatch(['test:system'], null, null, { ignoreRuntimeHealth: true })).size).toBe(0)
      expect(execute).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previous
    }
  })

  it('loads keyScope=system defaultEncryptionMaps from registered modules when opts.defaultEncryptionMaps is omitted (#11995)', async () => {
    const previous = process.env.TENANT_DATA_ENCRYPTION
    const previousModules = tryGetModules()
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    registerModules([
      {
        id: 'onboarding_test',
        defaultEncryptionMaps: [
          { entityId: 'onboarding:onboarding_request', keyScope: 'system', fields: [{ field: 'email' }, { field: 'first_name' }] },
        ],
      } as Module,
    ])
    try {
      const execute = jest.fn(async () => [])
      const service = new TenantDataEncryptionService({ execute } as never, {
        kms: { isHealthy: () => true, getTenantDek: jest.fn(), createTenantDek: jest.fn() },
      })
      const fields = await service.getEncryptedFieldNames('onboarding:onboarding_request', null, null, {
        ignoreRuntimeHealth: true,
      })
      expect(fields).toEqual(['email', 'first_name'])
    } finally {
      registerModules(previousModules ?? [])
      if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
      else process.env.TENANT_DATA_ENCRYPTION = previous
    }
  })
})

describe('TenantDataEncryptionService.getEncryptedFieldNames', () => {
  it('returns active encryption-map field names for query planning', async () => {
    const entityId = 'customers:customer_entity'
    const { em } = makePolicyEm(() => [{
      entity_id: entityId,
      tenant_id: 't1',
      organization_id: 'org1',
      fields_json: [
        { field: 'display_name' },
        { field: 'primary_email' },
        { field: '' },
        { field: null as unknown as string },
      ],
    }])
    const service = new TenantDataEncryptionService(em as never)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)

    await expect(
      service.getEncryptedFieldNames(entityId, 't1', 'org1'),
    ).resolves.toEqual(['display_name', 'primary_email'])
  })

  it('returns org-scoped field union for all-organization query planning in one statement', async () => {
    const entityId = 'test:all_org_customer_entity'
    const { em, execute } = makePolicyEm(() => [
      { entity_id: entityId, tenant_id: 'tenant-all', organization_id: 'org-a', fields_json: [{ field: 'display_name' }, { field: 'primary_email' }] },
      { entity_id: entityId, tenant_id: 'tenant-all', organization_id: 'org-b', fields_json: [{ field: 'display_name' }, { field: 'description' }, { field: '' }] },
      { entity_id: entityId, tenant_id: 'other-tenant', organization_id: 'org-c', fields_json: [{ field: 'foreign' }] },
    ])
    const service = new TenantDataEncryptionService(em as never)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)

    await expect(
      service.getEncryptedFieldNames(entityId, 'tenant-all', null),
    ).resolves.toEqual(['display_name', 'primary_email', 'description'])

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith(
      expect.stringContaining('tenant_id is null and organization_id is null'),
      [entityId, 'tenant-all'],
    )
  })

  it('resolves the exact, tenant-wide and global fallback chain with one statement', async () => {
    const entityId = 'test:fallback_chain'
    let table: PolicyRow[] = [
      { entity_id: entityId, tenant_id: null, organization_id: null, fields_json: [{ field: 'global' }] },
      { entity_id: entityId, tenant_id: 'tenant-1', organization_id: null, fields_json: [{ field: 'tenant_wide' }] },
      { entity_id: entityId, tenant_id: 'tenant-1', organization_id: 'org-1', fields_json: [{ field: 'exact' }] },
    ]
    const { em, execute } = makePolicyEm(() => table)
    const service = new TenantDataEncryptionService(em as never)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)

    await expect(service.getEncryptedFieldNames(entityId, 'tenant-1', 'org-1')).resolves.toEqual(['exact'])
    table = table.filter((row) => row.organization_id !== 'org-1')
    await expect(service.getEncryptedFieldNames(entityId, 'tenant-1', 'org-1')).resolves.toEqual(['tenant_wide'])
    table = table.filter((row) => row.tenant_id !== 'tenant-1')
    await expect(service.getEncryptedFieldNames(entityId, 'tenant-1', 'org-1')).resolves.toEqual(['global'])
    expect(execute).toHaveBeenCalledTimes(3)
    for (const [, params] of execute.mock.calls) expect(params).toEqual([entityId, 'tenant-1', 'org-1'])
  })

  it('fails closed when the EntityManager cannot execute SQL', async () => {
    const service = new TenantDataEncryptionService({} as never)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)

    await expect(service.getEncryptedFieldNames('test:no_executor', 'tenant-1', 'org-1'))
      .rejects.toThrow('[internal]')
  })
})

describe('TenantDataEncryptionService canonical map reads and invalidation', () => {
  it('re-reads exact and all-organizations policies without waiting for invalidation', async () => {
    const entityId = 'test:cache_invalidation_hit'
    const tenantId = 'tenant-cache-invalidation-hit'
    const organizationId = 'org-cache-invalidation-hit'
    let exactFields = [{ field: 'existing_exact' }]
    let aggregateFields = [{ field: 'existing_aggregate' }]
    const { em } = makePolicyEm(() => [
      { entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: exactFields },
      { entity_id: entityId, tenant_id: tenantId, organization_id: 'org-aggregate', fields_json: aggregateFields },
    ])
    const service = new TenantDataEncryptionService(em as never)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId))
      .resolves.toEqual(['existing_exact'])
    await expect(service.getEncryptedFieldNames(entityId, tenantId, null))
      .resolves.toEqual(['existing_exact', 'existing_aggregate'])

    exactFields = [{ field: 'existing_exact' }, { field: 'fresh_exact' }]
    aggregateFields = [{ field: 'existing_aggregate' }, { field: 'fresh_aggregate' }]

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId))
      .resolves.toEqual(['existing_exact', 'fresh_exact'])
    await expect(service.getEncryptedFieldNames(entityId, tenantId, null))
      .resolves.toEqual(['existing_exact', 'fresh_exact', 'existing_aggregate', 'fresh_aggregate'])

    await service.invalidateMap(entityId, tenantId, organizationId)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId))
      .resolves.toEqual(['existing_exact', 'fresh_exact'])
  })

  it('does not retain an exact miss after a map is committed', async () => {
    const entityId = 'test:cache_invalidation_miss'
    const tenantId = 'tenant-cache-invalidation-miss'
    const organizationId = 'org-cache-invalidation-miss'
    let table: PolicyRow[] = []
    const { em } = makePolicyEm(() => table)
    const service = new TenantDataEncryptionService(em as never)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId)).resolves.toEqual([])
    table = [{ entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: 'fresh_after_miss' }] }]
    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId))
      .resolves.toEqual(['fresh_after_miss'])
  })

  it('never reads, publishes or deletes shared-cache entries', async () => {
    const entityId = 'test:canonical_policy_over_shared_cache'
    const tenantId = 'tenant-canonical-policy'
    const organizationId = 'org-canonical-policy'
    const cache = {
      get: jest.fn(async () => ({ entityId, fields: [{ field: 'stale_shared_cache' }] })),
      set: jest.fn(async () => undefined),
      delete: jest.fn(async () => {
        throw new Error('sensitive backend endpoint')
      }),
    }
    const { em } = makePolicyEm(() => [
      { entity_id: entityId, tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: 'fresh_exact' }] },
    ])
    const service = new TenantDataEncryptionService(em as never, { cache: cache as never })
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId))
      .resolves.toEqual(['fresh_exact'])
    await expect(service.invalidateMap(entityId, tenantId, organizationId)).resolves.toBeUndefined()
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(cache.delete).not.toHaveBeenCalled()
  })
})

describe('TenantDataEncryptionService per-unit-of-work policy memo', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const tenantId = 'tenant-memo'
  const organizationId = 'org-memo'

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  function makeService(entityId: string, table: { rows: PolicyRow[] }) {
    const { execute } = makePolicyEm(() => table.rows)
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: {
        getTenantDek: jest.fn(async (keyId: string) => ({ tenantId: keyId, key: fixedKey, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
        isHealthy: () => true,
      },
    } as never)
    table.rows.push({ entity_id: entityId, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret' }] })
    return { service, execute }
  }

  function makeUnitOfWork(execute: jest.Mock) {
    return { execute } as never
  }

  it('reads policy once per distinct scope for N decrypts on the same EntityManager', async () => {
    const entityId = 'test:memo_same_em'
    const table = { rows: [] as PolicyRow[] }
    const { service, execute } = makeService(entityId, table)
    const em = makeUnitOfWork(execute)
    const ciphertext = encryptWithAesGcm('value', fixedKey).value as string

    const decrypted = await Promise.all(Array.from({ length: 25 }, () => (
      service.decryptEntityPayload(entityId, { secret: ciphertext }, tenantId, organizationId, { em })
    )))
    await service.decryptEntityPayload(entityId, { secret: ciphertext }, tenantId, null, { em })
    await service.encryptEntityPayload(entityId, { secret: 'value' }, tenantId, organizationId, { em })

    expect(decrypted.every((row) => row.secret === 'value')).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls.map(([, params]) => params)).toEqual([
      [entityId, tenantId, organizationId],
      [entityId, tenantId],
    ])
  })

  it('exposes only resolved policies in the public unit-of-work memo', async () => {
    const entityId = 'test:public_memo'
    const { service, execute } = makeService(entityId, { rows: [] })
    const em = makeUnitOfWork(execute)
    await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em })
    const policies = await Promise.all(getEncryptionPolicyMemo(em).values())
    expect(policies).toHaveLength(1)
    expect(policies[0].fields).toEqual([expect.objectContaining({ field: 'secret' })])
  })

  it.each(['clear', 'delete'] as const)('reloads policy after a caller uses %s on its unit-of-work memo', async (operation) => {
    const entityId = 'test:public_memo_mutation'
    const table = { rows: [] as PolicyRow[] }
    const { service, execute } = makeService(entityId, table)
    const em = makeUnitOfWork(execute)
    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em })).resolves.toEqual(['secret'])

    table.rows[0] = { ...table.rows[0], fields_json: [{ field: 'rotated' }] }
    const memo = getEncryptionPolicyMemo(em)
    if (operation === 'clear') memo.clear()
    else for (const key of memo.keys()) memo.delete(key)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em })).resolves.toEqual(['rotated'])
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('reads a previously unseen entity policy at first use on a long-lived EntityManager', async () => {
    const table = { rows: [] as PolicyRow[] }
    const { service, execute } = makeService('test:first', table)
    const em = makeUnitOfWork(execute)
    await service.getEncryptedFieldNames('test:first', tenantId, organizationId, { em })
    table.rows.push({ entity_id: 'test:second', tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret' }] })

    const payload = await service.encryptEntityPayload('test:second', { secret: 'value' }, tenantId, organizationId, { em })
    expect(decryptWithAesGcm(String(payload.secret), fixedKey, { aad: { tenantId, entityId: 'test:second', field: 'secret' } })).toBe('value')
  })

  it('keeps memos of different EntityManagers and transactions independent', async () => {
    const entityId = 'test:memo_independent_em'
    const table = { rows: [] as PolicyRow[] }
    const { service, execute } = makeService(entityId, table)
    const first = makeUnitOfWork(execute)
    const second = makeUnitOfWork(execute)
    const transaction = {}
    const transactional = { execute, getTransactionContext: () => transaction } as never

    await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: first })
    table.rows[0].fields_json = [{ field: 'secret' }, { field: 'rotated' }]
    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: first }))
      .resolves.toEqual(['secret'])
    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: second }))
      .resolves.toEqual(['secret', 'rotated'])
    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: transactional }))
      .resolves.toEqual(['secret', 'rotated'])
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('never memoizes lookups that fall back to the service EntityManager', async () => {
    const entityId = 'test:memo_fallback_em'
    const table = { rows: [] as PolicyRow[] }
    const { service, execute } = makeService(entityId, table)

    await service.getEncryptedFieldNames(entityId, tenantId, organizationId)
    await service.getEncryptedFieldNames(entityId, tenantId, organizationId)

    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('drops the memo when a map write goes through that EntityManager', async () => {
    const entityId = 'test:memo_write_forget'
    const table = { rows: [] as PolicyRow[] }
    const { service, execute } = makeService(entityId, table)
    const em = makeUnitOfWork(execute)

    await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em })
    table.rows[0].fields_json = [{ field: 'secret' }, { field: 'added' }]
    forgetEncryptionPolicyMemo(em)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em }))
      .resolves.toEqual(['secret', 'added'])
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('drops every memo of this process when a map is invalidated', async () => {
    const entityId = 'test:memo_invalidate'
    const table = { rows: [] as PolicyRow[] }
    const { service, execute } = makeService(entityId, table)
    const em = makeUnitOfWork(execute)

    await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em })
    table.rows[0].fields_json = [{ field: 'secret' }, { field: 'added' }]
    await service.invalidateMap(entityId, tenantId, null)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em }))
      .resolves.toEqual(['secret', 'added'])
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('does not memoize a failed read', async () => {
    const entityId = 'test:memo_failed_read'
    const table = { rows: [] as PolicyRow[] }
    const { service, execute } = makeService(entityId, table)
    execute.mockRejectedValueOnce(new Error('connection terminated'))
    const em = makeUnitOfWork(execute)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em }))
      .rejects.toThrow('connection terminated')
    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em }))
      .resolves.toEqual(['secret'])
  })
})

describe('TenantDataEncryptionService duplicate map fail-safe', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  it('deterministically unions active duplicate rows so no declared field is stored as plaintext', async () => {
    const entityId = 'test:duplicate_encryption_map'
    const tenantId = 'tenant-duplicate-map'
    const execute = jest.fn(async (sql: string) => {
      expect(sql).toContain('order by organization_id asc, created_at asc, id asc')
      return [
        {
          entity_id: entityId,
          tenant_id: tenantId,
          organization_id: 'org-1',
          fields_json: [
            { field: 'email' },
            { field: 'display_name', hashField: 'display_name_hash' },
          ],
        },
        {
          entity_id: entityId,
          tenant_id: tenantId,
          organization_id: 'org-1',
          fields_json: [
            { field: 'email', hashField: 'email_hash' },
            { field: 'phone' },
          ],
        },
      ]
    })
    const service = new TenantDataEncryptionService(
      { execute, getConnection: () => ({ execute }) } as never,
      {
        kms: {
          getTenantDek: jest.fn(async () => ({ tenantId, key: fixedKey, fetchedAt: new Date() })),
          createTenantDek: jest.fn(async () => null),
          isHealthy: () => true,
        },
      } as never,
    )

    const encrypted = await service.encryptEntityPayload(
      entityId,
      {
        email: 'person@example.com',
        email_hash: null,
        display_name: 'Person',
        display_name_hash: null,
        phone: '+48123456789',
      },
      tenantId,
      'org-1',
    )

    expect(decryptWithAesGcm(encrypted.email as string, fixedKey, { aad: { tenantId, entityId, field: 'email' } })).toBe('person@example.com')
    expect(encrypted.email_hash).toBe(hashForLookup('person@example.com'))
    expect(decryptWithAesGcm(encrypted.display_name as string, fixedKey, { aad: { tenantId, entityId, field: 'display_name' } })).toBe('Person')
    expect(encrypted.display_name_hash).toBe(hashForLookup('Person'))
    expect(decryptWithAesGcm(encrypted.phone as string, fixedKey, { aad: { tenantId, entityId, field: 'phone' } })).toBe('+48123456789')
  })
})

describe('TenantDataEncryptionService tenant-wide scope parity (issue #5949)', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const tenantId = 'tenant-5949'

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  // A base (organization-less) map declaring `display_name`, plus an organization-scoped map that
  // declares the extra `description` field. At organizationId = null the policy statement also
  // returns the organization-scoped rows (2-parameter form) for the all-organizations aggregate.
  function makeService(entityId: string) {
    const { execute } = makePolicyEm(() => [
      { entity_id: entityId, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'display_name' }] },
      {
        entity_id: entityId,
        tenant_id: tenantId,
        organization_id: 'org-with-description',
        fields_json: [{ field: 'description', hashField: 'description_hash' }],
      },
    ])
    const service = new TenantDataEncryptionService(
      { execute } as never,
      {
        kms: {
          getTenantDek: jest.fn(async (keyId: string) => (
            keyId === tenantId ? { tenantId: keyId, key: fixedKey, fetchedAt: new Date() } : null
          )),
          createTenantDek: jest.fn(async () => null),
          isHealthy: () => true,
        },
      } as never,
    )
    return { service, execute }
  }

  it('encrypts fields declared only on an organization-scoped map at the tenant-wide scope', async () => {
    const entityId = 'test:parity_encrypt_entity'
    const { service } = makeService(entityId)

    const encrypted = await service.encryptEntityPayload(
      entityId,
      { display_name: 'Acme Corp', description: 'confidential note' },
      tenantId,
      null,
    )

    expect(decryptWithAesGcm(encrypted.display_name as string, fixedKey, { aad: { tenantId, entityId, field: 'display_name' } })).toBe('Acme Corp')
    expect(encrypted.description).not.toBe('confidential note')
    expect(decryptWithAesGcm(encrypted.description as string, fixedKey, { aad: { tenantId, entityId, field: 'description' } })).toBe('confidential note')
    expect(encrypted.description_hash).toBe(hashForLookup('confidential note'))
  })

  it('decrypts fields declared only on an organization-scoped map at the tenant-wide scope', async () => {
    const entityId = 'test:parity_decrypt_entity'
    const { service } = makeService(entityId)

    const decrypted = await service.decryptEntityPayload(
      entityId,
      {
        display_name: encryptWithAesGcm('Acme Corp', fixedKey).value as string,
        description: encryptWithAesGcm('confidential note', fixedKey).value as string,
      },
      tenantId,
      null,
    )

    expect(decrypted.display_name).toBe('Acme Corp')
    expect(decrypted.description).toBe('confidential note')
  })

  it('reports exactly the fields the payload functions act on at the tenant-wide scope', async () => {
    const entityId = 'test:parity_reported_entity'
    const { service } = makeService(entityId)

    const reported = await service.getEncryptedFieldNames(entityId, tenantId, null)
    const encrypted = await service.encryptEntityPayload(
      entityId,
      { display_name: 'Acme Corp', description: 'confidential note' },
      tenantId,
      null,
    )

    expect(reported).toEqual(['display_name', 'description'])
    const actuallyEncrypted = reported.filter((field) => encrypted[field] !== undefined
      && decryptWithAesGcm(encrypted[field] as string, fixedKey, { aad: { tenantId, entityId, field } }) !== null)
    expect(actuallyEncrypted).toEqual(reported)
  })

  it('leaves an organization-scoped call on its own map without the all-organizations read', async () => {
    const entityId = 'test:parity_org_scoped_entity'
    const { service, execute } = makeService(entityId)

    const encrypted = await service.encryptEntityPayload(
      entityId,
      { display_name: 'Acme Corp', description: 'confidential note' },
      tenantId,
      'org-1',
    )

    expect(encrypted.description).toBe('confidential note')
    expect(execute).not.toHaveBeenCalledWith(expect.anything(), [entityId, tenantId])
  })

  it('re-reads the all-organizations aggregate across payload calls', async () => {
    const entityId = 'test:parity_canonical_entity'
    const { service, execute } = makeService(entityId)

    await service.encryptEntityPayload(entityId, { description: 'first' }, tenantId, null)
    await service.encryptEntityPayload(entityId, { description: 'second' }, tenantId, null)

    const aggregateReads = execute.mock.calls.filter(([sql, params]) => parseEncryptionMapRead(sql as string, params as unknown[]).allOrganizations)
    expect(aggregateReads).toHaveLength(2)
  })
})

describe('TenantDataEncryptionService map read failures (issue #6334)', () => {
  const tenantId = 'tenant-6334'
  const organizationId = 'org-6334'
  const mapRow = (entityId: string) => [{
    entity_id: entityId,
    tenant_id: tenantId,
    organization_id: organizationId,
    fields_json: [{ field: 'display_name' }],
  }]

  function makeService(execute: jest.Mock) {
    const service = new TenantDataEncryptionService({ execute, getConnection: () => ({ execute }) } as never)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)
    return service
  }

  it('retries the map read after a failed one instead of replaying the stored rejection', async () => {
    const entityId = 'test:inflight_rejection_entity'
    const execute = jest.fn()
      .mockRejectedValueOnce(new Error('connection terminated'))
      .mockImplementation(async () => mapRow(entityId))
    const service = makeService(execute)

    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId))
      .rejects.toThrow('connection terminated')
    await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId))
      .resolves.toEqual(['display_name'])
  })

  it('does not couple a concurrent reader to another failing read', async () => {
    const entityId = 'test:inflight_joined_rejection_entity'
    let rejectFirst: (error: Error) => void = () => {}
    const execute = jest.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject }))
      .mockImplementation(async () => mapRow(entityId))
    const service = makeService(execute)

    const owner = service.getEncryptedFieldNames(entityId, tenantId, organizationId)
    const joiner = service.getEncryptedFieldNames(entityId, tenantId, organizationId)
    await new Promise((resolve) => setImmediate(resolve))
    expect(execute).toHaveBeenCalledTimes(2)
    await expect(joiner).resolves.toEqual(['display_name'])
    rejectFirst(new Error('statement timeout'))

    await expect(owner).rejects.toThrow('statement timeout')
    expect(execute).toHaveBeenCalledTimes(2)
  })
})

describe('TenantDataEncryptionService transaction-aware map reads', () => {
  it('prefers the EntityManager executor over the bare connection', async () => {
    const entityId = 'test:transaction_aware_map_read'
    const execute = jest.fn(async () => [{
      entity_id: entityId,
      fields_json: [{ field: 'display_name' }],
    }])
    const bareExecute = jest.fn(async () => {
      throw new Error('bare connection must not be used')
    })
    const service = new TenantDataEncryptionService({
      execute,
      getConnection: () => ({ execute: bareExecute }),
    } as never)
    jest.spyOn(service, 'isEnabled').mockReturnValue(true)

    await expect(service.getEncryptedFieldNames(entityId, 'tenant-transaction', 'org-transaction'))
      .resolves.toEqual(['display_name'])
    expect(execute).toHaveBeenCalled()
    expect(bareExecute).not.toHaveBeenCalled()
  })
})

describe('TenantDataEncryptionService request-scoped policy memo (#8990)', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const originalMaxAge = process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
  const tenantId = 'tenant-request-memo'
  const organizationId = 'org-request-memo'

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    delete process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    if (originalMaxAge === undefined) delete process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
    else process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = originalMaxAge
  })

  function makeService(entityId: string) {
    const table = { rows: [{ entity_id: entityId, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret' }] }] as PolicyRow[] }
    const { execute } = makePolicyEm(() => table.rows)
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: {
        getTenantDek: jest.fn(async (keyId: string) => ({ tenantId: keyId, key: fixedKey, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
        isHealthy: () => true,
      },
    } as never)
    const newEntityManager = () => ({ execute }) as never
    return { service, execute, table, newEntityManager }
  }

  it('shares one read per scope across the EntityManagers and EntityManager-less calls of a request', async () => {
    const entityId = 'test:request_memo_shared'
    const { service, execute, newEntityManager } = makeService(entityId)

    await runInOwnedRequestScope(async () => {
      for (const em of [newEntityManager(), newEntityManager(), newEntityManager(), undefined]) {
        await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, em ? { em } : undefined))
          .resolves.toEqual(['secret'])
        await service.getEncryptedFieldNames(entityId, tenantId, null, em ? { em } : undefined)
      }
      const ciphertext = (await service.encryptEntityPayload(entityId, { secret: 'value' }, tenantId, organizationId, { em: newEntityManager() })).secret
      await expect(service.decryptEntityPayload(entityId, { secret: ciphertext }, tenantId, organizationId))
        .resolves.toEqual({ secret: 'value' })
    })

    expect(execute.mock.calls.map(([, params]) => params)).toEqual([
      [tenantId, organizationId],
      [tenantId],
    ])
    await service.getEncryptedFieldNames(entityId, tenantId, organizationId)
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('keeps transactional reads out of the request memo so uncommitted maps never leak', async () => {
    const entityId = 'test:request_memo_transaction'
    const { service, execute, table, newEntityManager } = makeService(entityId)
    const pendingRows: PolicyRow[] = [{ ...table.rows[0], fields_json: [{ field: 'secret' }, { field: 'pending' }] }]
    const transactionalExecute = jest.fn(async (_sql: string, params: readonly unknown[] = []) => selectPolicyRows(pendingRows, _sql, params))
    const transactionalEm = { execute: transactionalExecute, getTransactionContext: () => ({}) } as never

    await runInOwnedRequestScope(async () => {
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() })
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: transactionalEm }))
        .resolves.toEqual(['secret', 'pending'])
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() }))
        .resolves.toEqual(['secret'])
    })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(transactionalExecute).toHaveBeenCalledTimes(1)
  })

  it('uses the service EntityManager transaction when a call omits its EntityManager', async () => {
    const entityId = 'test:request_memo_service_transaction'
    const pendingRows: PolicyRow[] = [{ entity_id: entityId, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'pending' }] }]
    const transactionalExecute = jest.fn(async (_sql: string, params: readonly unknown[] = []) => selectPolicyRows(pendingRows, _sql, params))
    const transactionalEm = { execute: transactionalExecute, getTransactionContext: () => ({}) } as never
    const service = new TenantDataEncryptionService(transactionalEm, {
      kms: { getTenantDek: jest.fn(async () => null), createTenantDek: jest.fn(async () => null), isHealthy: () => true },
    })
    const { service: otherService, newEntityManager } = makeService(entityId)

    await runInOwnedRequestScope(async () => {
      await otherService.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() })
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId)).resolves.toEqual(['pending'])
    })

    expect(transactionalExecute).toHaveBeenCalledTimes(1)
  })

  it('applies each service instance system defaults after sharing the request policy read', async () => {
    const entityId = 'test:request_memo_service_defaults'
    const { execute, newEntityManager } = makeService(entityId)
    const createService = (field: string) => new TenantDataEncryptionService({ execute } as never, {
      kms: { getTenantDek: jest.fn(async () => null), createTenantDek: jest.fn(async () => null), isHealthy: () => true },
      defaultEncryptionMaps: [{ entityId, keyScope: 'system', fields: [{ field }] }],
    })
    const first = createService('first_default')
    const second = createService('second_default')

    await runInOwnedRequestScope(async () => {
      await expect(first.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() }))
        .resolves.toEqual(['first_default', 'secret'])
      await expect(second.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() }))
        .resolves.toEqual(['second_default', 'secret'])
    })

    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('preserves a system default without a lookup hash when the stored map declares one', async () => {
    const entityId = 'test:request_memo_default_hash'
    const { execute, table } = makeService(entityId)
    table.rows[0].fields_json = [{ field: 'secret', hashField: 'stored_hash' }]
    table.rows.push({
      ...table.rows[0],
      organization_id: organizationId,
      fields_json: [{ field: 'organization_secret', hashField: 'organization_hash' }],
    })
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: { getTenantDek: jest.fn(async () => null), createTenantDek: jest.fn(async () => null), isHealthy: () => true },
      defaultEncryptionMaps: [{ entityId, keyScope: 'system', fields: [{ field: 'secret' }] }],
    })

    await runInOwnedRequestScope(async () => {
      await expect(service.getLookupHashRules(entityId, tenantId, null))
        .resolves.toEqual([{ field: 'organization_secret', hashField: 'organization_hash' }])
      await expect(service.getLookupHashRules(entityId, tenantId, 'other-organization')).resolves.toEqual([])
    })
  })

  it('re-reads after a map write is forgotten or a map is invalidated within the request', async () => {
    const entityId = 'test:request_memo_invalidation'
    const { service, execute, table, newEntityManager } = makeService(entityId)

    await runInOwnedRequestScope(async () => {
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() })
      table.rows[0].fields_json = [{ field: 'secret' }, { field: 'added' }]
      forgetEncryptionPolicyMemo(newEntityManager())
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() }))
        .resolves.toEqual(['secret', 'added'])

      table.rows[0].fields_json = [{ field: 'secret' }, { field: 'added' }, { field: 'again' }]
      await service.invalidateMap(entityId, tenantId, null)
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId))
        .resolves.toEqual(['secret', 'added', 'again'])
    })

    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('re-reads an entry older than OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS', async () => {
    process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = '1000'
    const entityId = 'test:request_memo_max_age'
    const { service, execute, table, newEntityManager } = makeService(entityId)
    let now = 1_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)

    await runInOwnedRequestScope(async () => {
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() })
      now += 1000
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() })
      expect(execute).toHaveBeenCalledTimes(1)
      table.rows[0].fields_json = [{ field: 'secret' }, { field: 'rotated' }]
      now += 1
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() }))
        .resolves.toEqual(['secret', 'rotated'])
    })

    expect(execute).toHaveBeenCalledTimes(2)
  })

  it.each(['canonical', 'batch'] as const)('expires a late %s lookup with the original scope snapshot', async (lookup) => {
    process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = '1000'
    const entityId = 'test:late_entity'
    const { service, execute, table } = makeService(entityId)
    let now = 1_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)

    await runInOwnedRequestScope(async () => {
      await service.getEncryptedFieldNames('test:first_entity', tenantId, organizationId)
      now += 999
      const fields = lookup === 'canonical'
        ? await service.getEncryptedFieldNames(entityId, tenantId, organizationId)
        : (await service.getEncryptedFieldNamesBatch([entityId], tenantId, organizationId)).get(entityId)
      expect(fields).toEqual(['secret'])
      table.rows[0].fields_json = [{ field: 'rotated' }]
      now += 2
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId)).resolves.toEqual(['rotated'])
      expect(execute).toHaveBeenCalledTimes(2)
    })
  })

  it('keeps per-EntityManager behaviour when OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS=0', async () => {
    process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = '0'
    const entityId = 'test:request_memo_disabled'
    const { service, execute, newEntityManager } = makeService(entityId)

    await runInOwnedRequestScope(async () => {
      const em = newEntityManager()
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em })
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em })
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() })
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId)
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId)
    })

    expect(execute).toHaveBeenCalledTimes(4)
  })

  it('does not share entries between concurrent requests', async () => {
    const entityId = 'test:request_memo_concurrent'
    const { service, execute, newEntityManager } = makeService(entityId)

    await Promise.all([1, 2].map(() => runInOwnedRequestScope(async () => {
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() })
      await new Promise((resolve) => setImmediate(resolve))
      await service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() })
    })))

    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('does not memoize a failed read in the request memo', async () => {
    const entityId = 'test:request_memo_failed'
    const { service, execute, newEntityManager } = makeService(entityId)
    execute.mockRejectedValueOnce(new Error('connection terminated'))

    await runInOwnedRequestScope(async () => {
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() }))
        .rejects.toThrow('connection terminated')
      await expect(service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em: newEntityManager() }))
        .resolves.toEqual(['secret'])
    })

    expect(execute).toHaveBeenCalledTimes(2)
  })
})

describe('TenantDataEncryptionService reads each map scope once per request', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const tenantId = 'tenant-scope-rows'
  const organizationId = 'org-scope-rows'

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
  })

  function setup(rows: PolicyRow[]) {
    const table = { rows }
    const execute = jest.fn(createEncryptionMapsExecutor(() => table.rows))
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: {
        getTenantDek: jest.fn(async (keyId: string) => ({ tenantId: keyId, key: fixedKey, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
        isHealthy: () => true,
      },
    } as never)
    const em = { execute } as never
    const reads = () => execute.mock.calls.map(([sql, params]) => parseEncryptionMapRead(sql, params))
    return { table, execute, service, em, reads }
  }

  it('resolves every entity of a scope from one read, with the same decisions as per-entity reads', async () => {
    const rows: PolicyRow[] = [
      { entity_id: 'test:first', tenant_id: null, organization_id: null, fields_json: [{ field: 'global' }] },
      { entity_id: 'test:first', tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'tenant' }] },
      { entity_id: 'test:first', tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: 'org' }] },
      { entity_id: 'test:first', tenant_id: tenantId, organization_id: 'org-other', fields_json: [{ field: 'other_org' }] },
      { entity_id: 'test:second', tenant_id: null, organization_id: null, fields_json: [{ field: 'second_global' }] },
      { entity_id: 'test:third', tenant_id: 'foreign-tenant', organization_id: null, fields_json: [{ field: 'foreign' }] },
    ]
    const { service, em, reads } = setup(rows)
    const expected = new Map<string, string[]>()
    for (const entityId of ['test:first', 'test:second', 'test:third']) {
      for (const scope of [organizationId, null]) {
        const perEntity = setup(rows)
        expected.set(`${entityId}:${scope}`, await perEntity.service.getEncryptedFieldNames(entityId, tenantId, scope))
        expect(perEntity.reads().map((read) => read.kind)).toEqual(['entity'])
      }
    }

    await runInOwnedRequestScope(async () => {
      for (const entityId of ['test:first', 'test:second', 'test:third']) {
        for (const scope of [organizationId, null]) {
          await expect(service.getEncryptedFieldNames(entityId, tenantId, scope, { em }))
            .resolves.toEqual(expected.get(`${entityId}:${scope}`))
        }
      }
    })

    expect(expected.get(`test:first:${organizationId}`)).toEqual(['org'])
    expect(expected.get('test:first:null')).toEqual(['tenant', 'org', 'other_org'])
    expect(expected.get('test:third:null')).toEqual([])
    expect(reads().map((read) => [read.kind, read.organizationId])).toEqual([['scope', organizationId], ['scope', null]])
  })

  it('reads a scope again after a map write or invalidation drops it', async () => {
    const { table, service, em, reads } = setup([
      { entity_id: 'test:a', tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret' }] },
    ])
    await runInOwnedRequestScope(async () => {
      await service.getEncryptedFieldNames('test:a', tenantId, organizationId, { em })
      table.rows.push({ entity_id: 'test:b', tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'added' }] })
      await expect(service.getEncryptedFieldNames('test:b', tenantId, organizationId, { em })).resolves.toEqual([])
      forgetEncryptionPolicyMemo(em)
      await expect(service.getEncryptedFieldNames('test:b', tenantId, organizationId, { em })).resolves.toEqual(['added'])
      table.rows[0].fields_json = [{ field: 'secret' }, { field: 'rotated' }]
      await service.invalidateMap('test:a', tenantId, null)
      await expect(service.getEncryptedFieldNames('test:a', tenantId, organizationId, { em })).resolves.toEqual(['secret', 'rotated'])
    })
    expect(reads()).toHaveLength(3)
  })

  it('reads one entity at a time when the scope holds too many rows to read whole', async () => {
    const { service, em, reads } = setup([
      { entity_id: 'test:wanted', tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret' }] },
      ...Array.from({ length: SCOPE_ROWS_LIMIT + 1 }, (_, index) => ({
        entity_id: `test:filler_${index}`, tenant_id: tenantId, organization_id: `org-${index}`, fields_json: [{ field: 'filler' }],
      })),
    ])
    await runInOwnedRequestScope(async () => {
      await expect(service.getEncryptedFieldNames('test:wanted', tenantId, null, { em })).resolves.toEqual(['secret'])
    })
    expect(reads().map((read) => read.kind)).toEqual(['scope', 'entity'])
    expect(reads()[1].entityIds).toEqual(['test:wanted'])
  })

  it('keeps multi-org tenants above 1,000 active rows on a single scope read without falling back', async () => {
    const orgCount = 26
    const entitiesPerOrg = 85
    const multiOrgRows: PolicyRow[] = []
    for (let orgIndex = 0; orgIndex < orgCount; orgIndex += 1) {
      const orgId = `org-${orgIndex}`
      for (let entityIndex = 0; entityIndex < entitiesPerOrg; entityIndex += 1) {
        multiOrgRows.push({
          entity_id: `test:entity_${entityIndex}`,
          tenant_id: tenantId,
          organization_id: orgId,
          fields_json: [{ field: `field_${orgIndex}_${entityIndex}` }],
        })
      }
    }
    expect(multiOrgRows.length).toBeGreaterThan(2_200)
    expect(multiOrgRows.length).toBeLessThanOrEqual(SCOPE_ROWS_LIMIT)

    const { service, em, reads } = setup(multiOrgRows)
    await runInOwnedRequestScope(async () => {
      const fields = await service.getEncryptedFieldNames('test:entity_0', tenantId, null, { em })
      expect(fields).toHaveLength(orgCount)
      expect(fields).toContain('field_0_0')
      expect(fields).toContain(`field_${orgCount - 1}_0`)
      await expect(service.getEncryptedFieldNames('test:entity_1', tenantId, null, { em }))
        .resolves.toHaveLength(orgCount)
    })

    expect(reads().map((read) => read.kind)).toEqual(['scope'])
  })

  it('emits sargable scope predicates without is not distinct from across all scope combinations', async () => {
    const { service, em, execute } = setup([
      { entity_id: 'test:global', tenant_id: null, organization_id: null, fields_json: [{ field: 'global_secret' }] },
      { entity_id: 'test:scoped', tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'tenant_secret' }] },
      { entity_id: 'test:scoped', tenant_id: tenantId, organization_id: organizationId, fields_json: [{ field: 'org_secret' }] },
    ])

    await runInOwnedRequestScope(async () => {
      await expect(service.getEncryptedFieldNames('test:scoped', tenantId, null, { em }))
        .resolves.toEqual(['tenant_secret', 'org_secret'])
      await expect(service.getEncryptedFieldNames('test:scoped', tenantId, organizationId, { em }))
        .resolves.toEqual(['org_secret'])
      await expect(service.getEncryptedFieldNames('test:global', null, null, { em }))
        .resolves.toEqual(['global_secret'])
      await expect(service.getEncryptedFieldNames('test:global', null, organizationId, { em }))
        .resolves.toEqual(['global_secret'])
    })

    expect(execute).toHaveBeenCalledTimes(4)
    const calls = execute.mock.calls.map(([sql, params]) => ({
      sql: String(sql).replace(/\s+/g, ' ').trim(),
      params,
    }))
    for (const call of calls) {
      expect(call.sql.toLowerCase()).not.toContain('is not distinct from')
      expect(call.sql).toContain('where is_active = true and deleted_at is null')
      expect(call.sql).toContain(`limit ${SCOPE_ROWS_LIMIT + 1}`)
    }
    expect(calls[0].sql).toContain('(tenant_id = ? or (tenant_id is null and organization_id is null))')
    expect(calls[0].params).toEqual([tenantId])
    expect(calls[1].sql).toContain('((tenant_id = ? and (organization_id = ? or organization_id is null)) or (tenant_id is null and organization_id is null))')
    expect(calls[1].params).toEqual([tenantId, organizationId])
    expect(calls[2].sql).toContain('and tenant_id is null')
    expect(calls[2].params).toEqual([])
    expect(calls[3].sql).toContain('and (tenant_id is null and (organization_id = ? or organization_id is null))')
    expect(calls[3].params).toEqual([organizationId])
  })
})

describe('TenantEncryptionSubscriber flush hook keeps policies a flush cannot change', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const originalMemoAge = process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
  const tenantId = 'tenant-flush-hook'
  const organizationId = 'org-flush-hook'

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = '5000'
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    if (originalMemoAge === undefined) delete process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
    else process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = originalMemoAge
  })

  function setup(entityId: string) {
    const table = { rows: [{ entity_id: entityId, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret' }] }] as PolicyRow[] }
    const { execute } = makePolicyEm(() => table.rows)
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: {
        getTenantDek: jest.fn(async (keyId: string) => ({ tenantId: keyId, key: fixedKey, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
        isHealthy: () => true,
      },
    } as never)
    const subscriber = new TenantEncryptionSubscriber(service)
    const em = { execute } as never
    const flush = (changeSets?: Array<{ meta?: { tableName?: string } }>) =>
      subscriber.afterFlush({ em, uow: changeSets ? { getChangeSets: () => changeSets } : undefined } as never)
    const read = () => service.getEncryptedFieldNames(entityId, tenantId, organizationId, { em })
    return { table, execute, flush, read }
  }

  it('keeps the request memo across flushes that write other entities', async () => {
    const { execute, flush, read } = setup('test:flush_hook_other_tables')
    await runInOwnedRequestScope(async () => {
      await read()
      flush([{ meta: { tableName: 'customer_entities' } }, { meta: { tableName: 'action_logs' } }])
      flush([])
      await read()
    })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it.each(['outside a request', 'in a request with its memo disabled'] as const)(
    'refreshes per-EntityManager policy after an unrelated flush %s',
    async (context) => {
      const { table, execute, flush, read } = setup('test:flush_hook_em_memo')
      const verify = async () => {
        await expect(read()).resolves.toEqual(['secret'])
        table.rows[0] = { ...table.rows[0], fields_json: [{ field: 'secret' }, { field: 'added' }] }
        flush([{ meta: { tableName: 'search_tokens' } }])
        await expect(read()).resolves.toEqual(['secret', 'added'])
        expect(execute).toHaveBeenCalledTimes(2)
      }
      if (context === 'outside a request') await verify()
      else {
        process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = '0'
        await runInOwnedRequestScope(verify)
      }
    },
  )

  it.each([
    ['writes an encryption map', [{ meta: { tableName: 'customer_entities' } }, { meta: { tableName: 'encryption_maps' } }]],
    ['writes a schema-qualified encryption map', [{ meta: { tableName: 'public.encryption_maps' } }]],
    ['has a change set without table metadata', [{}]],
    ['cannot report its change sets', undefined],
  ])('re-reads the policy after a flush that %s', async (_label, changeSets) => {
    const { table, execute, flush, read } = setup('test:flush_hook_map_write')
    await runInOwnedRequestScope(async () => {
      await expect(read()).resolves.toEqual(['secret'])
      table.rows[0].fields_json = [{ field: 'secret' }, { field: 'added' }]
      flush(changeSets as Array<{ meta?: { tableName?: string } }> | undefined)
      await expect(read()).resolves.toEqual(['secret', 'added'])
    })
    expect(execute).toHaveBeenCalledTimes(2)
  })
})

describe('decrypt hot-path field lookup and request-scoped env reads (#11486)', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const originalDebug = process.env.TENANT_DATA_ENCRYPTION_DEBUG
  const originalMemoAge = process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    delete process.env.TENANT_DATA_ENCRYPTION_DEBUG
    delete process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
  })

  afterEach(() => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    if (originalDebug === undefined) delete process.env.TENANT_DATA_ENCRYPTION_DEBUG
    else process.env.TENANT_DATA_ENCRYPTION_DEBUG = originalDebug
    if (originalMemoAge === undefined) delete process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS
    else process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = originalMemoAge
  })

  it('resolves exact, snake_case, and camelCase field candidates consistently across repeated decrypts', async () => {
    const entityId = 'test:field_candidate_cache'
    const tenantId = 'tenant-candidates'
    const table: PolicyRow[] = [{
      entity_id: entityId,
      tenant_id: tenantId,
      organization_id: null,
      fields_json: [{ field: 'display_name' }, { field: 'primaryEmail' }, { field: 'title' }],
    }]
    const { execute } = makePolicyEm(() => table)
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: {
        isHealthy: () => true,
        getTenantDek: jest.fn(async (keyId: string) => ({ tenantId: keyId, key: fixedKey, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
      },
    })
    const cipherName = encryptWithAesGcm('Alice', fixedKey).value!
    const cipherEmail = encryptWithAesGcm('alice@example.com', fixedKey).value!
    const cipherTitle = encryptWithAesGcm('VP', fixedKey).value!

    const rows = [
      { display_name: cipherName, primary_email: cipherEmail, title: cipherTitle },
      { displayName: cipherName, primaryEmail: cipherEmail },
      { display_name: cipherName },
    ]
    const decrypted = await Promise.all(rows.map((row) => {
      const status: { readKeyAvailable?: boolean } = {}
      return service.decryptEntityPayload(entityId, row, tenantId, null, { status }).then((res) => ({ res, status }))
    }))

    expect(decrypted[0]).toEqual({
      res: { display_name: 'Alice', primary_email: 'alice@example.com', title: 'VP' },
      status: { readKeyAvailable: true },
    })
    expect(decrypted[1]).toEqual({
      res: { displayName: 'Alice', primaryEmail: 'alice@example.com' },
      status: { readKeyAvailable: true },
    })
    expect(decrypted[2]).toEqual({
      res: { display_name: 'Alice' },
      status: { readKeyAvailable: true },
    })
  })

  it('reads encryption env toggles and policy memo max age once per request across many decrypted rows', async () => {
    const entityId = 'test:env_read_once_per_request'
    const tenantId = 'tenant-env-reads'
    const table: PolicyRow[] = [{
      entity_id: entityId,
      tenant_id: tenantId,
      organization_id: null,
      fields_json: [{ field: 'display_name' }, { field: 'primary_email' }],
    }]
    const { execute } = makePolicyEm(() => table)
    const service = new TenantDataEncryptionService({ execute } as never, {
      kms: {
        isHealthy: () => true,
        getTenantDek: jest.fn(async (keyId: string) => ({ tenantId: keyId, key: fixedKey, fetchedAt: Date.now() })),
        createTenantDek: jest.fn(async () => null),
      },
    })
    const cipher = encryptWithAesGcm('Alice', fixedKey).value!

    const counts: Record<string, number> = {
      TENANT_DATA_ENCRYPTION: 0,
      TENANT_DATA_ENCRYPTION_DEBUG: 0,
      OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS: 0,
    }
    const realEnv = process.env
    const backing: Record<string, string | undefined> = { ...realEnv }
    process.env = new Proxy(backing, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(counts, prop)) {
          counts[prop] += 1
        }
        return Reflect.get(target, prop, receiver)
      },
    }) as NodeJS.ProcessEnv

    try {
      await runInOwnedRequestScope(async () => {
        for (let i = 0; i < 50; i += 1) {
          const out = await service.decryptEntityPayload(entityId, { id: String(i), display_name: cipher }, tenantId, null)
          expect(out.display_name).toBe('Alice')
        }
      })
    } finally {
      process.env = realEnv
    }

    expect(counts.TENANT_DATA_ENCRYPTION).toBe(1)
    expect(counts.TENANT_DATA_ENCRYPTION_DEBUG).toBe(1)
    expect(counts.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS).toBe(1)
  })

  it('picks up env changes immediately outside a request scope and on subsequent request scopes', async () => {
    process.env.TENANT_DATA_ENCRYPTION_DEBUG = 'false'
    expect(isEncryptionDebugEnabled()).toBe(false)
    process.env.TENANT_DATA_ENCRYPTION_DEBUG = 'true'
    expect(isEncryptionDebugEnabled()).toBe(true)

    process.env.TENANT_DATA_ENCRYPTION = 'false'
    expect(isTenantDataEncryptionEnabled()).toBe(false)
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    expect(isTenantDataEncryptionEnabled()).toBe(true)

    process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = '0'
    expect(resolveRequestPolicyMemoMaxAgeMs()).toBe(0)
    process.env.OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS = '2500'
    expect(resolveRequestPolicyMemoMaxAgeMs()).toBe(2500)

    process.env.TENANT_DATA_ENCRYPTION_DEBUG = 'false'
    expect(await runInOwnedRequestScope(() => isEncryptionDebugEnabled())).toBe(false)
    process.env.TENANT_DATA_ENCRYPTION_DEBUG = 'true'
    expect(await runInOwnedRequestScope(() => isEncryptionDebugEnabled())).toBe(true)
  })
})
