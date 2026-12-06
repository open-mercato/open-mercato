import { encryptWithAesGcm, TenantDataEncryptionError, TenantDataEncryptionErrorCode } from '../aes'
import { decryptCustomFieldValue, decryptWithOtherReadKeys } from '../customFieldValues'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import { registerEntityIds } from '../entityIds'
import { findWithDecryption } from '../find'
import { decryptIndexDocCustomFields, decryptIndexDocForSearch } from '../indexDoc'
import { createKmsService, type KmsService, type TenantDek } from '../kms'
import { TenantDataEncryptionService, runWithSealedReadsKept } from '../tenantDataEncryptionService'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const originalEnv = { ...process.env }
const entityId = 'test:reads_cache_entity'
const tenantA = 'reads-cache-tenant-a'
const tenantB = 'reads-cache-tenant-b'
const keyA = Buffer.alloc(32, 81).toString('base64')
const keyB = Buffer.alloc(32, 82).toString('base64')
const overrideKey = Buffer.alloc(32, 83).toString('base64')

const meta = {
  className: 'ReadsCacheEntity',
  tableName: 'reads_cache_entities',
  properties: { secret: { name: 'secret', fieldName: 'secret' }, note: { name: 'note', fieldName: 'note' } },
}

type DuckResponse = { ok: boolean; status: number; json: () => Promise<unknown> }

function installVault(keys: Record<string, string>, isDown: () => boolean) {
  const fetchMock = jest.fn(async (input: unknown): Promise<DuckResponse> => {
    if (isDown()) return { ok: false, status: 503, json: async () => ({ errors: ['sealed'] }) }
    const url = String(input)
    const tenantId = url.slice(url.indexOf('tenant_key_') + 'tenant_key_'.length)
    const key = keys[tenantId]
    if (!key) return { ok: false, status: 404, json: async () => ({ errors: [] }) }
    return { ok: true, status: 200, json: async () => ({ data: { data: { key } } }) }
  })
  ;(globalThis as { fetch?: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function buildEm(records: Record<string, unknown>[] = []) {
  const mapRows = [tenantA, tenantB].map((tenantId) => ({
    entity_id: entityId,
    tenant_id: tenantId,
    organization_id: null,
    fields_json: [{ field: 'secret' }, { field: 'note' }],
  }))
  return {
    execute: jest.fn(async (_sql: string, params: readonly unknown[] = []) =>
      mapRows.filter((row) => row.entity_id === params[0] && row.tenant_id === params[1])),
    find: jest.fn(async () => records),
    getComparator: () => undefined,
    getMetadata: () => undefined,
  }
}

function configureVaultOnly() {
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  process.env.VAULT_ADDR = 'http://vault.test'
  process.env.VAULT_TOKEN = 'token'
  process.env.VAULT_REQUEST_TIMEOUT_MS = '10'
  process.env.VAULT_RECOVERY_COOLDOWN_MS = '600000'
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  delete process.env.OM_KMS_DRIVER
}

function seal(value: string, key: string): string {
  return encryptWithAesGcm(value, key).value
}

beforeAll(() => {
  registerEntityIds({ test: { reads_cache_entity: entityId } })
})

afterEach(() => {
  process.env = { ...originalEnv }
  jest.restoreAllMocks()
})

describe('reads follow the key cache during a Vault-only outage (Step 13)', () => {
  async function outage(records: Record<string, unknown>[] = []) {
    configureVaultOnly()
    let down = false
    const fetchMock = installVault({ [tenantA]: keyA, [tenantB]: keyB }, () => down)
    const em = buildEm(records)
    const service = new TenantDataEncryptionService(em as never, { kms: createKmsService(), isolatedKeyCache: true })
    expect((await service.getReadDeks(tenantA))[0]?.key).toBe(keyA)
    down = true
    expect(await service.getReadDeks(tenantB)).toEqual([])
    expect(service.isEnabled()).toBe(false)
    const requestsBefore = fetchMock.mock.calls.length
    return { service, em, fetchMock, requestsBefore }
  }

  it('decrypts every read path for the tenant with a cached key', async () => {
    const entity: Record<string, unknown> = { tenantId: tenantA, secret: seal('orm secret', keyA), note: null, __meta: meta }
    const { service, em } = await outage([entity])

    const payload = await service.decryptEntityPayload(entityId, { secret: seal('payload secret', keyA) }, tenantA)
    const customField = await decryptCustomFieldValue(seal('custom value', keyA), tenantA, service)
    const indexDoc = await decryptIndexDocForSearch(
      entityId,
      { secret: seal('doc secret', keyA), 'cf:extra': seal('doc custom', keyA) },
      { tenantId: tenantA },
      service,
    )
    const found = await findWithDecryption(em as never, 'ReadsCacheEntity', {}, undefined, {
      tenantId: tenantA,
      encryptionService: service,
    })

    expect(payload.secret).toBe('payload secret')
    expect(customField).toBe('custom value')
    expect(indexDoc).toMatchObject({ secret: 'doc secret', 'cf:extra': 'doc custom' })
    expect((found[0] as Record<string, unknown>).secret).toBe('orm secret')
    expect((await service.getCurrentReadDek(tenantA))?.key).toBe(keyA)
  })

  it('fails every read path for a cold tenant with EncryptionUnavailableError under reject and makes no KMS request', async () => {
    const storedOrm = seal('orm secret', keyB)
    const entity: Record<string, unknown> = { tenantId: tenantB, secret: storedOrm, note: null, __meta: meta }
    const { service, em, fetchMock, requestsBefore } = await outage([entity])
    const storedDoc = { secret: seal('doc secret', keyB), 'cf:extra': seal('doc custom', keyB) }

    await expect(service.decryptEntityPayload(entityId, { secret: seal('payload secret', keyB) }, tenantB))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(decryptCustomFieldValue(seal('custom value', keyB), tenantB, service))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(decryptIndexDocForSearch(entityId, storedDoc, { tenantId: tenantB }, service))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(findWithDecryption(em as never, 'ReadsCacheEntity', {}, undefined, {
      tenantId: tenantB,
      encryptionService: service,
    })).rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(fetchMock.mock.calls.length).toBe(requestsBefore)
  })

  it('keeps answering a plaintext field and an empty encrypted field for a cold tenant under reject', async () => {
    const { service } = await outage()

    await expect(service.decryptEntityPayload(entityId, { secret: null, note: 'plain note' }, tenantB))
      .resolves.toEqual({ secret: null, note: 'plain note' })
    await expect(decryptCustomFieldValue('typed text', tenantB, service)).resolves.toBe('typed text')
  })

  it('keeps the stored value for a cold tenant inside runWithSealedReadsKept', async () => {
    const storedOrm = seal('orm secret', keyB)
    const entity: Record<string, unknown> = { tenantId: tenantB, secret: storedOrm, note: null, __meta: meta }
    const { service, em, fetchMock, requestsBefore } = await outage([entity])
    const storedPayload = seal('payload secret', keyB)
    const storedCustom = seal('custom value', keyB)

    const [payload, customField, found] = await runWithSealedReadsKept(async () => [
      await service.decryptEntityPayload(entityId, { secret: storedPayload }, tenantB),
      await decryptCustomFieldValue(storedCustom, tenantB, service),
      await findWithDecryption(em as never, 'ReadsCacheEntity', {}, undefined, { tenantId: tenantB, encryptionService: service }),
    ] as const)

    expect(payload.secret).toBe(storedPayload)
    expect(customField).toBe(storedCustom)
    expect((found[0] as Record<string, unknown>).secret).toBe(storedOrm)
    expect(fetchMock.mock.calls.length).toBe(requestsBefore)
    await expect(service.decryptEntityPayload(entityId, { secret: storedPayload }, tenantB))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('fails a cold tenant read under the plaintext policy too and makes no KMS request', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { service, fetchMock, requestsBefore } = await outage()

    await expect(service.decryptEntityPayload(entityId, { secret: seal('payload secret', keyB) }, tenantB))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(decryptCustomFieldValue(seal('custom value', keyB), tenantB, service))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect(await decryptWithOtherReadKeys(seal('custom value', keyB), tenantB, service, keyB)).toBeNull()
    expect(await service.getCurrentReadDek(tenantB)).toBeNull()
    expect(fetchMock.mock.calls.length).toBe(requestsBefore)
  })
})

describe('reads under a KMS whose lookup throws (D32, D37)', () => {
  const driverError = new TenantDataEncryptionError(TenantDataEncryptionErrorCode.KMS_UNAVAILABLE, 'driver unreachable')

  function throwingService() {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => {
        throw driverError
      },
      createTenantDek: async () => null,
    }
    return new TenantDataEncryptionService(buildEm() as never, { kms, isolatedKeyCache: true })
  }

  it('answers 503 with the driver error as cause on the entity payload, custom field and index-doc reads', async () => {
    const service = throwingService()
    const sealed = seal('secret', keyA)

    const reads: Array<Promise<unknown>> = [
      service.decryptEntityPayload(entityId, { secret: sealed }, tenantA),
      decryptCustomFieldValue(sealed, tenantA, service),
      decryptIndexDocCustomFields({ 'cf:extra': sealed }, { tenantId: tenantA }, service),
      decryptIndexDocForSearch(entityId, { secret: sealed }, { tenantId: tenantA }, service),
    ]

    for (const read of reads) {
      await expect(read).rejects.toBeInstanceOf(EncryptionUnavailableError)
      await expect(read).rejects.toMatchObject({ status: 503, cause: driverError })
    }
  })

  it('answers 503 through findWithDecryption instead of returning ciphertext', async () => {
    const entity: Record<string, unknown> = { tenantId: tenantA, secret: seal('secret', keyA), note: null, __meta: meta }
    const service = throwingService()
    const em = buildEm([entity])

    await expect(
      findWithDecryption(em as never, 'ReadsCacheEntity', {}, undefined, { tenantId: tenantA, encryptionService: service }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('keeps the error of a rotation provider that the caller pinned (D41)', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => {
        throw driverError
      },
      createTenantDek: async () => null,
    }
    const service = new TenantDataEncryptionService(buildEm() as never, { kms, isolatedKeyCache: true, strictProvider: true })

    await expect(service.decryptEntityPayload(entityId, { secret: seal('secret', keyA) }, tenantA)).rejects.toBe(driverError)
  })
})

describe('a subclass that overrides getDek keeps its key on the read and write paths (D35)', () => {
  class OverrideService extends TenantDataEncryptionService {
    readonly lookups: Array<string | null | undefined> = []

    async getDek(tenantId: string | null | undefined): Promise<TenantDek | null> {
      this.lookups.push(tenantId)
      return tenantId ? { tenantId, key: overrideKey, fetchedAt: Date.now() } : null
    }
  }

  it('uses the override for the current read key and the write key, without a KMS request', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const kms: KmsService = {
      isHealthy: () => false,
      getTenantDek: jest.fn(async () => null),
      createTenantDek: jest.fn(async () => null),
    }
    const service = new OverrideService(buildEm() as never, { kms, isolatedKeyCache: true })

    expect((await service.getCurrentReadDek(tenantA))?.key).toBe(overrideKey)
    expect((await service.requireWriteDek(tenantA))?.key).toBe(overrideKey)
    expect(service.lookups).toEqual([tenantA, tenantA])
    expect(kms.getTenantDek).not.toHaveBeenCalled()
  })
})
