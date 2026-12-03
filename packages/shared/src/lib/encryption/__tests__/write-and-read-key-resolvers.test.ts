import { decryptWithAesGcm, encryptWithAesGcm } from '../aes'
import {
  createDerivedKeyKmsService,
  createKmsService,
  resolveReadDeks,
  resolveWriteDek,
  type KmsService,
  type TenantDek,
} from '../kms'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const originalEnv = { ...process.env }
const fallbackSecret = 'write-and-read-key-resolvers-secret'
const vaultKey = Buffer.alloc(32, 71).toString('base64')
const otherKey = Buffer.alloc(32, 72).toString('base64')

type DuckResponse = { ok: boolean; status: number; json: () => Promise<unknown> }

function dek(tenantId: string, key: string): TenantDek {
  return { tenantId, key, fetchedAt: Date.now() }
}

function singleKeyKms(overrides: Partial<KmsService> = {}): KmsService & { getTenantDek: jest.Mock; createTenantDek: jest.Mock } {
  return {
    isHealthy: () => true,
    getTenantDek: jest.fn(async (tenantId: string) => dek(tenantId, vaultKey)),
    createTenantDek: jest.fn(async (tenantId: string) => dek(tenantId, otherKey)),
    ...overrides,
  } as KmsService & { getTenantDek: jest.Mock; createTenantDek: jest.Mock }
}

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
  process.env.VAULT_REQUEST_TIMEOUT_MS = '10'
  process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = fallbackSecret
}

async function derivedKeyFor(tenantId: string): Promise<string> {
  const derived = await createDerivedKeyKmsService(fallbackSecret).getTenantDek(tenantId)
  if (!derived) throw new Error('[internal] derived key fixture missing')
  return derived.key
}

afterEach(() => {
  process.env = { ...originalEnv }
  jest.restoreAllMocks()
})

describe('resolveReadDeks', () => {
  it('uses getTenantReadDeks when the KMS has it, dropping nulls and duplicates', async () => {
    const kms = singleKeyKms({
      getTenantReadDeks: jest.fn(async (tenantId: string) =>
        [dek(tenantId, vaultKey), null, dek(tenantId, vaultKey), dek(tenantId, otherKey)] as unknown as TenantDek[]),
    })
    const deks = await resolveReadDeks(kms, 'tenant-a')
    expect(deks.map((entry) => entry.key)).toEqual([vaultKey, otherKey])
    expect(kms.getTenantDek).not.toHaveBeenCalled()
  })

  it('falls back to the single getTenantDek key when the KMS has no read-key list', async () => {
    const kms = singleKeyKms()
    expect((await resolveReadDeks(kms, 'tenant-a')).map((entry) => entry.key)).toEqual([vaultKey])
  })

  it('returns an empty list when the single key lookup finds nothing, and never provisions', async () => {
    const kms = singleKeyKms({ getTenantDek: jest.fn(async () => null) })
    expect(await resolveReadDeks(kms, 'tenant-a')).toEqual([])
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('returns an empty list without a key id', async () => {
    const kms = singleKeyKms()
    expect(await resolveReadDeks(kms, null)).toEqual([])
    expect(kms.getTenantDek).not.toHaveBeenCalled()
  })

  it('propagates a throwing lookup', async () => {
    const failure = new Error('[internal] lookup failed')
    await expect(resolveReadDeks(singleKeyKms({ getTenantDek: jest.fn(async () => { throw failure }) }), 'tenant-a')).rejects.toBe(failure)
    await expect(resolveReadDeks(singleKeyKms({ getTenantReadDeks: jest.fn(async () => { throw failure }) }), 'tenant-a')).rejects.toBe(failure)
  })
})

describe('resolveWriteDek', () => {
  it('uses resolveTenantWriteDek when the KMS has it', async () => {
    const resolveTenantWriteDek = jest.fn(async (tenantId: string) => dek(tenantId, otherKey))
    const kms = singleKeyKms({ resolveTenantWriteDek })
    expect((await resolveWriteDek(kms, 'tenant-a', { createIfMissing: true }))?.key).toBe(otherKey)
    expect(resolveTenantWriteDek).toHaveBeenCalledWith('tenant-a', { createIfMissing: true })
    expect(kms.getTenantDek).not.toHaveBeenCalled()
  })

  it('keeps the legacy selection without resolveTenantWriteDek', async () => {
    const kms = singleKeyKms()
    expect((await resolveWriteDek(kms, 'tenant-a'))?.key).toBe(vaultKey)
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('provisions only with createIfMissing', async () => {
    const kms = singleKeyKms({ getTenantDek: jest.fn(async () => null) })
    expect(await resolveWriteDek(kms, 'tenant-a')).toBeNull()
    expect(kms.createTenantDek).not.toHaveBeenCalled()
    expect((await resolveWriteDek(kms, 'tenant-a', { createIfMissing: true }))?.key).toBe(otherKey)
    expect(kms.createTenantDek).toHaveBeenCalledTimes(1)
  })

  it('propagates a throwing lookup and provisions nothing', async () => {
    const failure = new Error('[internal] lookup failed')
    const kms = singleKeyKms({ getTenantDek: jest.fn(async () => { throw failure }) })
    await expect(resolveWriteDek(kms, 'tenant-a', { createIfMissing: true })).rejects.toBe(failure)
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })
})

describe('TenantDataEncryptionService.getWriteDek', () => {
  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
  })

  it('returns the same key as the deprecated getDek and shares its cache', async () => {
    const kms = singleKeyKms()
    const service = new TenantDataEncryptionService({} as never, { kms, isolatedKeyCache: true })
    const viaWrite = await service.getWriteDek('tenant-pin')
    const viaLegacy = await service.getDek('tenant-pin')
    expect(viaWrite?.key).toBe(vaultKey)
    expect(viaLegacy).toBe(viaWrite)
    expect(kms.getTenantDek).toHaveBeenCalledTimes(1)
  })

  it('never provisions a key', async () => {
    const kms = singleKeyKms({ getTenantDek: jest.fn(async () => null) })
    const service = new TenantDataEncryptionService({} as never, { kms, isolatedKeyCache: true })
    expect(await service.getWriteDek('tenant-none')).toBeNull()
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('propagates a throwing lookup without provisioning', async () => {
    const failure = new Error('[internal] lookup failed')
    const kms = singleKeyKms({ getTenantDek: jest.fn(async () => { throw failure }) })
    const service = new TenantDataEncryptionService({} as never, { kms, isolatedKeyCache: true })
    await expect(service.getWriteDek('tenant-throw')).rejects.toBe(failure)
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('returns the current read key without listing the other read keys', async () => {
    const getTenantReadDeks = jest.fn(async (tenantId: string) => [dek(tenantId, vaultKey), dek(tenantId, otherKey)])
    const kms = singleKeyKms({ getTenantReadDeks })
    const service = new TenantDataEncryptionService({} as never, { kms, isolatedKeyCache: true })
    expect((await service.getCurrentReadDek('tenant-current'))?.key).toBe(vaultKey)
    expect(getTenantReadDeks).not.toHaveBeenCalled()
    expect((await service.getReadDeks('tenant-current'))[0]?.key).toBe(vaultKey)
  })

  it('keeps the legacy getDek and getTenantDek results with Vault and an env fallback key', async () => {
    configureVaultWithFallback()
    const tenantId = 'legacy-pin-healthy'
    installVault({ [tenantId]: vaultKey })
    const kms = createKmsService()
    const service = new TenantDataEncryptionService({} as never, { kms, isolatedKeyCache: true })
    expect((await kms.getTenantDek(tenantId))?.key).toBe(vaultKey)
    expect((await service.getDek(tenantId))?.key).toBe(vaultKey)
    expect((await service.getWriteDek(tenantId))?.key).toBe(vaultKey)
  })
})

describe('write key during a Vault outage with an env fallback key (Phases 1 and 2)', () => {
  it('still returns the derived key, and reads open what it sealed after Vault recovers', async () => {
    configureVaultWithFallback()
    const tenantId = 'phase-boundary-outage'
    let down = true
    installVault({ [tenantId]: vaultKey }, { down: () => down })
    const outageService = new TenantDataEncryptionService({} as never, { kms: createKmsService(), isolatedKeyCache: true })

    const writeKey = await outageService.getWriteDek(tenantId)
    const derived = await derivedKeyFor(tenantId)
    expect(writeKey?.key).toBe(derived)
    expect((await outageService.getDek(tenantId))?.key).toBe(derived)

    const sealed = encryptWithAesGcm('written during the outage', writeKey!.key).value
    down = false
    const recoveredService = new TenantDataEncryptionService({} as never, { kms: createKmsService(), isolatedKeyCache: true })
    const readKeys = await recoveredService.getReadDeks(tenantId)
    expect(readKeys.map((entry) => entry.key)).toEqual([vaultKey, derived])
    expect(readKeys.map((entry) => decryptWithAesGcm(sealed, entry.key)).filter((value) => value !== null)).toEqual(['written during the outage'])
  })
})
