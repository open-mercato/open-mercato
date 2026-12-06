import { encryptWithAesGcm, TenantDataEncryptionError, TenantDataEncryptionErrorCode } from '../aes'
import { decryptCustomFieldValue } from '../customFieldValues'
import { EncryptionUnavailableError } from '../encryptionUnavailableError'
import type { KmsService, TenantDek } from '../kms'
import { TenantDataEncryptionService, runWithSealedReadsKept } from '../tenantDataEncryptionService'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const originalEnv = { ...process.env }
const entityId = 'test:sealed_read_entity'
const tenantId = 'sealed-read-tenant'
const vaultKey = Buffer.alloc(32, 91).toString('base64')
const derivedKey = Buffer.alloc(32, 92).toString('base64')
const foreignKey = Buffer.alloc(32, 93).toString('base64')

function dek(key: string): TenantDek {
  return { tenantId, key, fetchedAt: Date.now() }
}

function seal(value: string, key: string): string {
  return encryptWithAesGcm(value, key).value as string
}

function buildEm() {
  const mapRows = [{ entity_id: entityId, tenant_id: tenantId, organization_id: null, fields_json: [{ field: 'secret' }] }]
  return {
    execute: jest.fn(async (_sql: string, params: readonly unknown[] = []) =>
      mapRows.filter((row) => row.entity_id === params[0] && row.tenant_id === params[1])),
  }
}

function serviceWith(kms: KmsService, opts?: { strictProvider?: boolean }) {
  return new TenantDataEncryptionService(buildEm() as never, { kms, isolatedKeyCache: true, ...opts })
}

function vaultWithFallbackDuringOutage(): KmsService {
  return {
    isHealthy: () => true,
    getTenantDek: async () => dek(derivedKey),
    createTenantDek: async () => null,
    getCachedTenantDek: () => null,
    getTenantReadDeks: async () => [dek(derivedKey)],
  }
}

beforeEach(() => {
  process.env = { ...originalEnv, TENANT_DATA_ENCRYPTION: 'yes' }
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
})

afterEach(() => {
  process.env = { ...originalEnv }
})

describe('a read that finds a value still sealed because its key is unavailable (F1)', () => {
  it('rejects a Vault-sealed value when only the env fallback key is in hand during a Vault outage', async () => {
    const service = serviceWith(vaultWithFallbackDuringOutage())

    expect(service.isReadKeyUnavailable(tenantId)).toBe(true)
    await expect(service.decryptEntityPayload(entityId, { secret: seal('vault value', vaultKey) }, tenantId))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(decryptCustomFieldValue(seal('vault value', vaultKey), tenantId, service))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('still opens a value sealed with the env fallback key during that outage', async () => {
    const service = serviceWith(vaultWithFallbackDuringOutage())

    await expect(service.decryptEntityPayload(entityId, { secret: seal('outage value', derivedKey) }, tenantId))
      .resolves.toEqual({ secret: 'outage value' })
  })

  it('returns a value no key opens as stored once the current key is in hand (D32)', async () => {
    const kms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => dek(vaultKey),
      createTenantDek: async () => null,
      getCachedTenantDek: () => dek(vaultKey),
      getTenantReadDeks: async () => [dek(vaultKey), dek(derivedKey)],
    }
    const service = serviceWith(kms)
    const foreign = seal('foreign value', foreignKey)

    expect(service.isReadKeyUnavailable(tenantId)).toBe(false)
    await expect(service.decryptEntityPayload(entityId, { secret: foreign }, tenantId)).resolves.toEqual({ secret: foreign })
  })

  it('rejects a sealed value when Vault alone is healthy but holds no key for the tenant (deleted or destroyed key, D73)', async () => {
    const vaultOnlyKeyDeleted: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
      getCachedTenantDek: () => null,
    }
    const service = serviceWith(vaultOnlyKeyDeleted)
    const sealed = seal('vault value', vaultKey)

    expect(service.isReadKeyUnavailable(tenantId)).toBe(true)
    await expect(service.decryptEntityPayload(entityId, { secret: sealed }, tenantId))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(decryptCustomFieldValue(sealed, tenantId, service))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('returns a value no key opens as stored for Vault alone once the service resolved the current key, even when the per-request KMS cache is empty (D32)', async () => {
    const vaultOnly: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => dek(vaultKey),
      createTenantDek: async () => null,
      getCachedTenantDek: () => null,
    }
    const service = serviceWith(vaultOnly)
    const foreign = seal('foreign value', foreignKey)

    expect(service.isReadKeyUnavailable(tenantId)).toBe(true)
    await expect(service.decryptEntityPayload(entityId, { secret: foreign }, tenantId)).resolves.toEqual({ secret: foreign })
    expect(service.isReadKeyUnavailable(tenantId)).toBe(false)
    await expect(serviceWith({ ...vaultOnly, getCachedTenantDek: () => dek(vaultKey) })
      .decryptEntityPayload(entityId, { secret: foreign }, tenantId)).resolves.toEqual({ secret: foreign })
    await expect(service.decryptEntityPayload(entityId, { secret: seal('vault value', vaultKey) }, tenantId))
      .resolves.toEqual({ secret: 'vault value' })
  })

  it('returns a value no key opens as stored for the env key alone and for a complete driver listing', async () => {
    const envKey: KmsService = { isHealthy: () => true, getTenantDek: async () => dek(derivedKey), createTenantDek: async () => null }
    const driver: KmsService = {
      ...vaultWithFallbackDuringOutage(),
      readKeyListingIsComplete: true,
      getTenantDek: async () => dek(vaultKey),
      getTenantReadDeks: async () => [dek(vaultKey)],
    }
    const foreign = seal('foreign value', foreignKey)

    await expect(serviceWith(envKey).decryptEntityPayload(entityId, { secret: foreign }, tenantId)).resolves.toEqual({ secret: foreign })
    await expect(serviceWith(driver).decryptEntityPayload(entityId, { secret: foreign }, tenantId)).resolves.toEqual({ secret: foreign })
  })

  it('never fails a read closed for a strictProvider service', async () => {
    const unhealthy: KmsService = { isHealthy: () => false, getTenantDek: async () => null, createTenantDek: async () => null }
    const sealed = seal('rotation value', vaultKey)

    await expect(serviceWith(unhealthy, { strictProvider: true }).decryptEntityPayload(entityId, { secret: sealed }, tenantId))
      .resolves.toEqual({ secret: sealed })
  })

  it('rejects under the plaintext policy too, which covers writes only', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const sealed = seal('vault value', vaultKey)

    await expect(serviceWith(vaultWithFallbackDuringOutage()).decryptEntityPayload(entityId, { secret: sealed }, tenantId))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
  })
})

describe('runWithSealedReadsKept', () => {
  const driverDown: KmsService = {
    isHealthy: () => true,
    readKeyListingIsComplete: true,
    getTenantDek: async () => {
      throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.KMS_UNAVAILABLE, '[internal] driver down')
    },
    createTenantDek: async () => null,
    getTenantReadDeks: async () => {
      throw new TenantDataEncryptionError(TenantDataEncryptionErrorCode.KMS_UNAVAILABLE, '[internal] driver down')
    },
  }

  it('keeps a value sealed by an unavailable key but lets a selected-driver failure through by default', async () => {
    const sealed = seal('vault value', vaultKey)

    await expect(runWithSealedReadsKept(() => serviceWith(vaultWithFallbackDuringOutage())
      .decryptEntityPayload(entityId, { secret: sealed }, tenantId))).resolves.toEqual({ secret: sealed })
    await expect(runWithSealedReadsKept(() => serviceWith(driverDown).decryptEntityPayload(entityId, { secret: sealed }, tenantId)))
      .rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('keeps the stored value on a selected-driver failure with driverOutage, for entity fields and custom fields', async () => {
    const sealed = seal('vault value', vaultKey)
    const service = serviceWith(driverDown)
    const status: { readKeyAvailable?: boolean } = {}

    const [entity, customField] = await runWithSealedReadsKept(async () => [
      await service.decryptEntityPayload(entityId, { secret: sealed }, tenantId, null, { status }),
      await decryptCustomFieldValue(sealed, tenantId, service),
    ] as const, { driverOutage: true })

    expect(entity).toEqual({ secret: sealed })
    expect(customField).toBe(sealed)
    expect(status.readKeyAvailable).toBe(false)
    await expect(service.decryptEntityPayload(entityId, { secret: sealed }, tenantId)).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('keeps driverOutage for a nested scope opened without it', async () => {
    const sealed = seal('vault value', vaultKey)
    const service = serviceWith(driverDown)

    await expect(runWithSealedReadsKept(
      () => runWithSealedReadsKept(() => service.decryptEntityPayload(entityId, { secret: sealed }, tenantId)),
      { driverOutage: true },
    )).resolves.toEqual({ secret: sealed })
  })
})
