import crypto from 'node:crypto'
import { decryptWithAesGcm, encryptWithAesGcm, isEncryptedPayloadShape, TenantDataEncryptionErrorCode } from '../aes'
import { decryptCustomEntityDocument, encryptCustomEntityDocument, type CustomEntityDocumentField } from '../customEntityDoc'
import { decryptCustomFieldValue } from '../customFieldValues'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import { createLogger } from '../../logger'
import { registerTelemetryErrorReporter } from '../../telemetry/runtime'
import { registerEntityIds } from '../entityIds'
import { createDerivedKeyKmsService, createKmsService, resetKmsServiceForTests, type KmsService, type TenantDek } from '../kms'
import { TenantEncryptionSubscriber } from '../subscriber'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { createEncryptionMapsExecutor } from './fixtures/encryptionMapsTable'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const originalEnv = { ...process.env }
const fallbackSecret = 'fallback-read-keys-test-secret'
const vaultKey = Buffer.alloc(32, 61).toString('base64')
const unrelatedKey = Buffer.alloc(32, 62).toString('base64')
const entityId = 'test:fallback_read_entity'

beforeEach(() => {
  resetKmsServiceForTests()
})

type DuckResponse = { ok: boolean; status: number; json: () => Promise<unknown> }

function installVault(keys: Record<string, string>, options: { down?: () => boolean } = {}) {
  const fetchMock = jest.fn(async (input: unknown): Promise<DuckResponse> => {
    if (options.down?.()) return { ok: false, status: 503, json: async () => ({ errors: ['sealed'] }) }
    const url = String(input)
    const tenantId = url.slice(url.indexOf('tenant_key_') + 'tenant_key_'.length)
    const key = keys[tenantId]
    if (!key) return { ok: false, status: 404, json: async () => ({ errors: [] }) }
    return { ok: true, status: 200, json: async () => ({ data: { data: { key } } }) }
  })
  ;(globalThis as { fetch?: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function configureVaultWithFallback() {
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  process.env.VAULT_ADDR = 'http://vault.test'
  process.env.VAULT_TOKEN = 'token'
  process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = fallbackSecret
}

async function derivedKeyFor(tenantId: string): Promise<string> {
  const dek = await createDerivedKeyKmsService(fallbackSecret).getTenantDek(tenantId)
  if (!dek) throw new Error('[internal] derived key fixture missing')
  return dek.key
}

function makePolicyEm(tenantId: string) {
  const rows = [{ entity_id: entityId, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret' }, { field: 'note' }] }]
  const execute = jest.fn(createEncryptionMapsExecutor(() => rows))
  return { execute }
}

describe('reads of values sealed with the env fallback key while Vault is configured', () => {
  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it('lists the Vault key first and the derived key second, deriving it once per tenant without blocking', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-order'
    installVault({ [tenantId]: vaultKey })
    const kms = createKmsService()
    const asyncDerive = jest.spyOn(crypto, 'pbkdf2')
    const syncDerive = jest.spyOn(crypto, 'pbkdf2Sync')

    const first = await kms.getTenantReadDeks?.(tenantId)
    const second = await kms.getTenantReadDeks?.(tenantId)
    const derived = await derivedKeyFor(tenantId)

    expect(first?.map((dek) => dek.key)).toEqual([vaultKey, derived])
    expect(second?.map((dek) => dek.key)).toEqual([vaultKey, derived])
    expect(asyncDerive).toHaveBeenCalledTimes(1)
    expect(syncDerive).not.toHaveBeenCalled()
  })

  it('offers only the derived key while Vault is down', async () => {
    configureVaultWithFallback()
    process.env.VAULT_REQUEST_TIMEOUT_MS = '10'
    const tenantId = 'fallback-read-outage'
    let down = false
    installVault({ [tenantId]: vaultKey }, { down: () => down })
    const kms = createKmsService()
    down = true
    await kms.getTenantDek(tenantId)

    const deks = await kms.getTenantReadDeks?.(tenantId)

    expect(deks?.map((dek) => dek.key)).toEqual([await derivedKeyFor(tenantId)])
  })

  it('opens a field sealed with the derived key after Vault recovers and re-seals it under the Vault key', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-recovered'
    installVault({ [tenantId]: vaultKey })
    const derived = await derivedKeyFor(tenantId)
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const stored = {
      secret: encryptWithAesGcm('sealed during the outage', derived).value,
      note: encryptWithAesGcm('sealed by vault', vaultKey).value,
    }

    const decrypted = await service.decryptEntityPayload(entityId, stored, tenantId)
    expect(decrypted).toEqual({ secret: 'sealed during the outage', note: 'sealed by vault' })

    const resealed = await service.encryptEntityPayload(entityId, decrypted, tenantId)
    const secretAad = { tenantId, entityId, field: 'secret' }
    expect(decryptWithAesGcm(resealed.secret as string, vaultKey, { aad: secretAad })).toBe('sealed during the outage')
    expect(decryptWithAesGcm(resealed.secret as string, derived, { aad: secretAad })).toBeNull()
  })

  it('re-seals a raw derived-sealed row under the Vault key when it is encrypted without a prior decrypt', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-raw-reseal'
    installVault({ [tenantId]: vaultKey })
    const derived = await derivedKeyFor(tenantId)
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const vaultSealed = encryptWithAesGcm('sealed by vault', vaultKey).value
    const raw = { secret: encryptWithAesGcm('sealed during the outage', derived).value, note: vaultSealed }

    const encrypted = await service.encryptEntityPayload(entityId, raw, tenantId)
    const secretAad = { tenantId, entityId, field: 'secret' }

    expect(decryptWithAesGcm(encrypted.secret as string, vaultKey, { aad: secretAad })).toBe('sealed during the outage')
    expect(decryptWithAesGcm(encrypted.secret as string, derived, { aad: secretAad })).toBeNull()
    expect(encrypted.note).toBe(vaultSealed)
  })

  it('still refuses to encrypt a raw row holding a value that no read key opens', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-raw-foreign'
    installVault({ [tenantId]: vaultKey })
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const raw = { secret: encryptWithAesGcm('sealed with an unknown key', unrelatedKey).value }

    await expect(service.encryptEntityPayload(entityId, raw, tenantId))
      .rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })
  })

  it('decrypts a derived-sealed entity on load and writes it back under the Vault key on flush', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-subscriber'
    installVault({ [tenantId]: vaultKey })
    registerEntityIds({ test: { fallback_read_entity: entityId } })
    const derived = await derivedKeyFor(tenantId)
    const em = { ...makePolicyEm(tenantId), getComparator: () => undefined, getMetadata: () => undefined }
    const subscriber = new TenantEncryptionSubscriber(new TenantDataEncryptionService(em as never, { kms: createKmsService() }))
    const meta = {
      className: 'FallbackReadEntity',
      tableName: 'fallback_read_entities',
      properties: { secret: { name: 'secret', fieldName: 'secret' }, note: { name: 'note', fieldName: 'note' } },
    }
    const entity: Record<string, unknown> = { tenantId, secret: encryptWithAesGcm('sealed during the outage', derived).value, note: null }

    await subscriber.onLoad({ entity, meta, em } as never)
    expect(entity.secret).toBe('sealed during the outage')

    entity.note = 'edited after recovery'
    const changeSet: { payload: Record<string, unknown> } = { payload: { note: 'edited after recovery' } }
    await subscriber.beforeUpdate({ entity, meta, em, changeSet } as never)

    const secretAad = { tenantId, entityId, field: 'secret' }
    const noteAad = { tenantId, entityId, field: 'note' }
    expect(decryptWithAesGcm(changeSet.payload.secret as string, vaultKey, { aad: secretAad })).toBe('sealed during the outage')
    expect(decryptWithAesGcm(changeSet.payload.secret as string, derived, { aad: secretAad })).toBeNull()
    expect(decryptWithAesGcm(changeSet.payload.note as string, vaultKey, { aad: noteAad })).toBe('edited after recovery')
  })

  it('keeps a value that no read key opens as stored, and an empty derived-sealed value as empty', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-unknown'
    installVault({ [tenantId]: vaultKey })
    const derived = await derivedKeyFor(tenantId)
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms: createKmsService() })
    const foreign = encryptWithAesGcm('sealed with an unknown key', unrelatedKey).value
    const empty = encryptWithAesGcm('', derived).value

    const decrypted = await service.decryptEntityPayload(entityId, { secret: foreign, note: empty }, tenantId)

    expect(decrypted.secret).toBe(foreign)
    expect(decrypted.note).toBe('')
  })

  it('lists the read keys once for a cold tenant and not again once the current key is held (Phase 3, D57)', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-not-needed'
    installVault({ [tenantId]: vaultKey })
    const kms = createKmsService()
    const readDeks = jest.spyOn(kms as Required<KmsService>, 'getTenantReadDeks')
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms, isolatedKeyCache: true })
    const stored = { secret: encryptWithAesGcm('vault value', vaultKey).value, note: 'legacy plaintext' }

    expect(await service.decryptEntityPayload(entityId, stored, tenantId)).toEqual({ secret: 'vault value', note: 'legacy plaintext' })
    expect(await service.decryptEntityPayload(entityId, stored, tenantId)).toEqual({ secret: 'vault value', note: 'legacy plaintext' })
    expect(readDeks).toHaveBeenCalledTimes(1)
  })

  it('decrypts with the single key when the KMS offers no read keys', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const tenantId = 'fallback-read-single-key'
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (id) => ({ tenantId: id, key: vaultKey, fetchedAt: Date.now() }),
      createTenantDek: async () => null,
    }
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms })
    const foreign = encryptWithAesGcm('other key', unrelatedKey).value

    await expect(service.getReadDeks(tenantId)).resolves.toEqual([expect.objectContaining({ key: vaultKey })])
    expect((await service.decryptEntityPayload(entityId, { secret: foreign }, tenantId)).secret).toBe(foreign)
  })

  it('answers EncryptionUnavailableError, warning and reporting without key material, when listing the other read keys fails (D32)', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const tenantId = 'fallback-read-list-failure'
    const lookupError = new Error('vault unreachable')
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (id) => ({ tenantId: id, key: vaultKey, fetchedAt: Date.now() }),
      createTenantDek: async () => null,
      getTenantReadDeks: async () => { throw lookupError },
    }
    const warn = createLogger('shared').warn as jest.Mock
    warn.mockClear()
    const reportError = jest.fn()
    const unregister = registerTelemetryErrorReporter(reportError)
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms, isolatedKeyCache: true })
    const foreign = encryptWithAesGcm('other key', unrelatedKey).value

    try {
      await expect(service.decryptEntityPayload(entityId, { secret: foreign }, tenantId))
        .rejects.toMatchObject({ status: 503, body: { code: 'ENCRYPTION_UNAVAILABLE' }, cause: lookupError })
    } finally {
      unregister()
    }
    expect(warn).toHaveBeenCalledWith(expect.any(String), { tenantId, message: 'vault unreachable' })
    expect(reportError).toHaveBeenCalledWith(lookupError, {
      module: 'encryption',
      code: 'encryption.read_keys_lookup_failed',
      attributes: { tenantId },
    })
    expect(JSON.stringify([warn.mock.calls, reportError.mock.calls[0][1]])).not.toContain(vaultKey)
  })

  it('opens a derived-sealed custom field value', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-custom-field'
    installVault({ [tenantId]: vaultKey })
    const derived = await derivedKeyFor(tenantId)
    const service = new TenantDataEncryptionService({} as never, { kms: createKmsService() })

    await expect(decryptCustomFieldValue(encryptWithAesGcm('42', derived).value, tenantId, service, undefined, { kind: 'text' })).resolves.toBe('42')
    await expect(decryptCustomFieldValue(encryptWithAesGcm('[1,2]', derived).value, tenantId, service)).resolves.toEqual([1, 2])
  })

  it('re-seals an untouched derived-sealed custom entity field instead of refusing the update', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-custom-entity'
    installVault({ [tenantId]: vaultKey })
    const derived = await derivedKeyFor(tenantId)
    const service = new TenantDataEncryptionService({} as never, { kms: createKmsService() })
    const fields: CustomEntityDocumentField[] = [
      { key: 'code', kind: 'text', encrypted: true },
      { key: 'label', kind: 'text', encrypted: true },
    ]
    const stored = { code: encryptWithAesGcm('outage value', derived).value, label: 'edited now' }

    const encrypted = await encryptCustomEntityDocument(stored, fields, tenantId, service)

    expect(isEncryptedPayloadShape(encrypted.code)).toBe(true)
    expect(decryptWithAesGcm(encrypted.code as string, vaultKey)).toBe('outage value')
    expect(decryptWithAesGcm(encrypted.label as string, vaultKey)).toBe('edited now')
    expect(await decryptCustomEntityDocument(encrypted, fields, tenantId, service)).toEqual({ code: 'outage value', label: 'edited now' })
  })

  it('still refuses a custom entity field that no read key opens', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-custom-entity-foreign'
    installVault({ [tenantId]: vaultKey })
    const service = new TenantDataEncryptionService({} as never, { kms: createKmsService() })
    const fields: CustomEntityDocumentField[] = [{ key: 'code', kind: 'text', encrypted: true }]

    await expect(encryptCustomEntityDocument({ code: encryptWithAesGcm('foreign', unrelatedKey).value }, fields, tenantId, service))
      .rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })
  })
})

function installHangingVault(keys: Record<string, string>, isPaused: () => boolean) {
  const answer = installVault(keys)
  const fetchMock = jest.fn((input: unknown, init?: { signal?: AbortSignal }) => {
    if (!isPaused()) return answer(input)
    return new Promise<DuckResponse>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    })
  })
  ;(globalThis as { fetch?: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

describe('read keys while Vault hangs, across services that each build their own KMS client', () => {
  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it('asks Vault for the read keys once per tenant, not once per service or per value', async () => {
    configureVaultWithFallback()
    process.env.VAULT_REQUEST_TIMEOUT_MS = '20'
    const tenantId = 'fallback-read-hanging-vault'
    const fetchMock = installHangingVault({ [tenantId]: vaultKey }, () => true)
    const vaultSealed = encryptWithAesGcm('sealed by vault before the outage', vaultKey).value
    const derived = await derivedKeyFor(tenantId)
    const outageSealed = encryptWithAesGcm('sealed during the outage', derived).value

    const first = new TenantDataEncryptionService(makePolicyEm(tenantId) as never)
    expect((await first.getDek(tenantId))?.key).toBe(derived)
    const probesAfterKeyLookup = fetchMock.mock.calls.length

    for (let request = 0; request < 3; request += 1) {
      const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never)
      const values = await Promise.allSettled(
        Array.from({ length: 5 }, () => decryptCustomFieldValue(vaultSealed, tenantId, service, undefined, { kind: 'text' })),
      )
      expect(values.every((value) => value.status === 'rejected' && value.reason instanceof EncryptionUnavailableError)).toBe(true)
      await expect(service.decryptEntityPayload(entityId, { secret: vaultSealed, note: outageSealed }, tenantId))
        .rejects.toBeInstanceOf(EncryptionUnavailableError)
      const entity = await service.decryptEntityPayload(entityId, { note: outageSealed }, tenantId)
      expect(entity).toEqual({ note: 'sealed during the outage' })
    }

    expect(fetchMock.mock.calls.length - probesAfterKeyLookup).toBeLessThanOrEqual(1)
  })

  it('lists the read keys again once the current key is invalidated after Vault recovers', async () => {
    configureVaultWithFallback()
    process.env.VAULT_REQUEST_TIMEOUT_MS = '20'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '20'
    const tenantId = 'fallback-read-hanging-vault-recovery'
    let paused = true
    installHangingVault({ [tenantId]: vaultKey }, () => paused)
    const derived = await derivedKeyFor(tenantId)
    const vaultSealed = encryptWithAesGcm('sealed by vault', vaultKey).value
    const outageSealed = encryptWithAesGcm('sealed during the outage', derived).value

    const duringOutage = new TenantDataEncryptionService(makePolicyEm(tenantId) as never)
    await expect(duringOutage.decryptEntityPayload(entityId, { secret: vaultSealed }, tenantId))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)

    paused = false
    await new Promise((resolve) => setTimeout(resolve, 50))
    duringOutage.invalidateDek(tenantId)
    const afterRecovery = new TenantDataEncryptionService(makePolicyEm(tenantId) as never)

    expect(await afterRecovery.decryptEntityPayload(entityId, { secret: vaultSealed, note: outageSealed }, tenantId))
      .toEqual({ secret: 'sealed by vault', note: 'sealed during the outage' })
  })

  it('reads Vault-sealed values again once the Vault recovery cooldown passes, without invalidating the key', async () => {
    configureVaultWithFallback()
    process.env.VAULT_REQUEST_TIMEOUT_MS = '20'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '50'
    const tenantId = 'fallback-read-hanging-vault-recovery-no-invalidate'
    let paused = true
    installHangingVault({ [tenantId]: vaultKey }, () => paused)
    const derived = await derivedKeyFor(tenantId)
    const vaultSealed = encryptWithAesGcm('sealed by vault', vaultKey).value
    const outageSealed = encryptWithAesGcm('sealed during the outage', derived).value

    const duringOutage = new TenantDataEncryptionService(makePolicyEm(tenantId) as never)
    await expect(duringOutage.decryptEntityPayload(entityId, { secret: vaultSealed }, tenantId))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect((await duringOutage.getDek(tenantId))?.key).toBe(derived)

    paused = false
    await new Promise((resolve) => setTimeout(resolve, 80))
    const afterRecovery = new TenantDataEncryptionService(makePolicyEm(tenantId) as never)

    expect(await afterRecovery.decryptEntityPayload(entityId, { secret: vaultSealed, note: outageSealed }, tenantId))
      .toEqual({ secret: 'sealed by vault', note: 'sealed during the outage' })
  })

  it('does not cache a read-key list whose lookup was still pending when the tenant key was invalidated', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const tenantId = 'fallback-read-invalidated-mid-lookup'
    const staleKey = { tenantId, key: unrelatedKey, fetchedAt: Date.now() }
    const releases: Array<(deks: TenantDek[]) => void> = []
    const getTenantReadDeks = jest.fn(() => new Promise<TenantDek[]>((resolve) => { releases.push(resolve) }))
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (id) => ({ tenantId: id, key: vaultKey, fetchedAt: Date.now() }),
      createTenantDek: async () => null,
      getTenantReadDeks,
    }
    const service = new TenantDataEncryptionService(makePolicyEm(tenantId) as never, { kms, isolatedKeyCache: true })

    const beforeInvalidation = service.getReadDeks(tenantId)
    await waitFor(() => releases.length === 1)
    service.invalidateDek(tenantId)
    releases[0]([staleKey])
    await expect(beforeInvalidation).resolves.toEqual([expect.objectContaining({ key: vaultKey }), staleKey])

    const afterInvalidation = service.getReadDeks(tenantId)
    await waitFor(() => releases.length === 2)
    releases[1]([])
    await expect(afterInvalidation).resolves.toEqual([expect.objectContaining({ key: vaultKey })])
    expect(getTenantReadDeks).toHaveBeenCalledTimes(2)
  })
})

async function waitFor(condition: () => boolean): Promise<void> {
  for (let tick = 0; tick < 50 && !condition(); tick += 1) await new Promise((resolve) => setImmediate(resolve))
  if (!condition()) throw new Error('[internal] condition not reached')
}

describe('custom field decrypt with an explicitly pinned key', () => {
  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it('does not fall back to the current key when the caller pinned another key', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-pinned-key'
    installVault({ [tenantId]: vaultKey })
    const service = new TenantDataEncryptionService({} as never, { kms: createKmsService() })
    const vaultSealed = encryptWithAesGcm('current value', vaultKey).value

    await expect(decryptCustomFieldValue(vaultSealed, tenantId, service, new Map([[tenantId, unrelatedKey]]), { kind: 'text' }))
      .resolves.toBe(vaultSealed)
  })
})

describe('read keys of pinned providers and reads during a Vault-only outage (Phase 1)', () => {
  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it('gives a rotation run with pinned providers only its own key, never the derived key listed for the app', async () => {
    configureVaultWithFallback()
    const tenantId = 'fallback-read-pinned-rotation'
    installVault({ [tenantId]: vaultKey })
    const app = new TenantDataEncryptionService({} as never, { kms: createKmsService() })
    const derived = await derivedKeyFor(tenantId)
    expect((await app.getReadDeks(tenantId)).map((dek) => dek.key)).toEqual([vaultKey, derived])

    const pinnedKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async (id: string): Promise<TenantDek> => ({ tenantId: id, key: unrelatedKey, fetchedAt: Date.now() }),
      createTenantDek: async () => null,
    }
    const rotation = new TenantDataEncryptionService({} as never, { kms: pinnedKms, isolatedKeyCache: true })

    expect((await rotation.getReadDeks(tenantId)).map((dek) => dek.key)).toEqual([unrelatedKey])
  })

  it('decrypts an ORM load for a tenant with a cached key on an unhealthy Vault-only instance (Step 13)', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'token'
    process.env.VAULT_REQUEST_TIMEOUT_MS = '10'
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    const tenantId = 'vault-only-cached-tenant'
    let down = false
    installVault({ [tenantId]: vaultKey }, { down: () => down })
    registerEntityIds({ test: { fallback_read_entity: entityId } })
    const em = { ...makePolicyEm(tenantId), getComparator: () => undefined, getMetadata: () => undefined }
    const service = new TenantDataEncryptionService(em as never, { kms: createKmsService(), isolatedKeyCache: true })
    expect((await service.getReadDeks(tenantId))[0]?.key).toBe(vaultKey)

    down = true
    await service.getReadDeks('vault-only-cold-tenant')
    expect(service.isEnabled()).toBe(false)

    const subscriber = new TenantEncryptionSubscriber(service)
    const meta = {
      className: 'FallbackReadEntity',
      tableName: 'fallback_read_entities',
      properties: { secret: { name: 'secret', fieldName: 'secret' }, note: { name: 'note', fieldName: 'note' } },
    }
    const sealed = encryptWithAesGcm('stored while healthy', vaultKey).value
    const entity: Record<string, unknown> = { tenantId, secret: sealed, note: null }

    await subscriber.onLoad({ entity, meta, em } as never)

    expect(entity.secret).toBe('stored while healthy')
  })
})
