import { decryptWithAesGcm } from '../aes'
import { createKmsService, type KmsService, type TenantDek } from '../kms'
import {
  TenantDataEncryptionService,
  resetPlaintextWriteWarningsForTests,
} from '../tenantDataEncryptionService'
import { isEncryptionUnavailableError } from '../encryptionUnavailableError'

const warn = jest.fn()

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: jest.fn(),
  }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const ENTITY_ID = 'test:thing'
const keyA = Buffer.alloc(32, 21).toString('base64')
const keyB = Buffer.alloc(32, 22).toString('base64')
const originalEnv = { ...process.env }
const originalFetch = globalThis.fetch

function dek(tenantId: string, key: string): TenantDek {
  return { tenantId, key, fetchedAt: Date.now() }
}

type StubKms = KmsService & { healthy: boolean; getTenantDek: jest.Mock; createTenantDek: jest.Mock }

function stubKms(keys: Record<string, string>, overrides: Partial<KmsService> = {}): StubKms {
  const kms = {
    healthy: true,
    isHealthy: () => kms.healthy,
    getTenantDek: jest.fn(async (tenantId: string) => {
      const key = keys[tenantId]
      if (!key) {
        kms.healthy = false
        return null
      }
      return dek(tenantId, key)
    }),
    createTenantDek: jest.fn(async () => null),
    ...overrides,
  } as StubKms
  return kms
}

function mapEm() {
  const execute = jest.fn(async () => [
    { entity_id: ENTITY_ID, tenant_id: null, organization_id: null, fields_json: [{ field: 'secret' }] },
  ])
  return { execute }
}

function buildService(kms: KmsService, options: { strictProvider?: boolean } = {}) {
  const em = mapEm()
  return { em, service: new TenantDataEncryptionService(em as never, { kms, isolatedKeyCache: true, ...options }) }
}

const plaintextWarnings = () =>
  warn.mock.calls.filter(([message]) => message === 'Tenant data is written as plaintext because no encryption key is available')

beforeEach(() => {
  process.env = { ...originalEnv }
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
  warn.mockClear()
  resetPlaintextWriteWarningsForTests()
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

afterAll(() => {
  process.env = { ...originalEnv }
})

describe('requireWriteDek', () => {
  it('returns the tenant key when one is available', async () => {
    const { service } = buildService(stubKms({ 'tenant-a': keyA }))
    expect((await service.requireWriteDek('tenant-a'))?.key).toBe(keyA)
  })

  it('rejects with a 503 and no Retry-After when no remote key store is configured', async () => {
    delete process.env.VAULT_ADDR
    const { service } = buildService(stubKms({}))
    const error = await service.requireWriteDek('tenant-x').catch((err: unknown) => err)
    expect(isEncryptionUnavailableError(error)).toBe(true)
    expect(error).toMatchObject({
      status: 503,
      body: { error: 'api.errors.serviceUnavailable', code: 'ENCRYPTION_UNAVAILABLE' },
    })
    expect((error as { headers?: Record<string, string> }).headers).toBeUndefined()
  })

  it('adds Retry-After to the 503 while Vault is configured', async () => {
    process.env.VAULT_ADDR = 'http://127.0.0.1:8200'
    process.env.VAULT_TOKEN = 'test-token'
    try {
      const { service } = buildService(stubKms({}))
      const error = await service.requireWriteDek('tenant-x').catch((err: unknown) => err)
      expect(isEncryptionUnavailableError(error)).toBe(true)
      expect((error as { headers?: Record<string, string> }).headers?.['Retry-After']).toMatch(/^\d+$/)
    } finally {
      delete process.env.VAULT_ADDR
      delete process.env.VAULT_TOKEN
    }
  })

  it('returns null and warns once per key under the plaintext policy', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { service } = buildService(stubKms({}))
    expect(await service.requireWriteDek('tenant-x')).toBeNull()
    expect(await service.requireWriteDek('tenant-x')).toBeNull()
    expect(plaintextWarnings()).toHaveLength(1)
  })

  it('always rejects a secret, also under the plaintext policy', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    const { service } = buildService(stubKms({}))
    await expect(service.requireWriteDek('tenant-x', { secret: true })).rejects.toMatchObject({ status: 503 })
  })

  it('previews with an existing usable key without provisioning', async () => {
    const kms = stubKms({ 'tenant-a': keyA })
    const { service } = buildService(kms)
    expect((await service.requireWriteDek('tenant-a', { createIfMissing: false }))?.key).toBe(keyA)
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('previews without a key: no throw, no provisioning, under both policies', async () => {
    for (const policy of ['reject', 'plaintext']) {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = policy
      const kms = stubKms({})
      const { service } = buildService(kms)
      expect(await service.requireWriteDek('tenant-x', { createIfMissing: false })).toBeNull()
      expect(kms.createTenantDek).not.toHaveBeenCalled()
    }
  })

  it('provisions a key for a tenant without one while the KMS is healthy', async () => {
    const kms = stubKms({}, { createTenantDek: jest.fn(async (tenantId: string) => dek(tenantId, keyB)) })
    kms.getTenantDek.mockResolvedValue(null)
    const { service } = buildService(kms)
    expect((await service.requireWriteDek('tenant-new'))?.key).toBe(keyB)
    expect(kms.createTenantDek).toHaveBeenCalledTimes(1)
  })

  it('returns null for a null key id under either policy', async () => {
    for (const policy of ['reject', 'plaintext']) {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = policy
      const { service } = buildService(stubKms({}))
      expect(await service.requireWriteDek(null)).toBeNull()
    }
  })

  it('returns null without refusing when encryption is off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const kms = stubKms({})
    const { service } = buildService(kms)
    expect(await service.requireWriteDek('tenant-x')).toBeNull()
    expect(kms.getTenantDek).not.toHaveBeenCalled()
  })

  it('counts a key that is not 32 bytes as no key', async () => {
    const { service } = buildService(stubKms({ 'tenant-a': Buffer.alloc(16, 1).toString('base64') }))
    await expect(service.requireWriteDek('tenant-a')).rejects.toMatchObject({ status: 503 })
  })

  it('counts a throwing lookup as no key available and never provisions', async () => {
    const failure = new Error('[internal] driver unavailable')
    const kms = stubKms({}, { getTenantDek: jest.fn(async () => { throw failure }) })
    const { service } = buildService(kms)
    const error = await service.requireWriteDek('tenant-a').catch((err: unknown) => err)
    expect(isEncryptionUnavailableError(error)).toBe(true)
    expect((error as Error).cause).toBe(failure)
    expect(kms.createTenantDek).not.toHaveBeenCalled()
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    expect(await service.requireWriteDek('tenant-a')).toBeNull()
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('rejects under a selected KMS driver whatever the policy', async () => {
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    process.env.OM_KMS_DRIVER = 'open-mercato/vault'
    const { service } = buildService(stubKms({}))
    await expect(service.requireWriteDek('tenant-x')).rejects.toMatchObject({ status: 503 })
  })

  it('keeps encrypting for a tenant whose key is cached after another tenant marked the instance unhealthy', async () => {
    const kms = stubKms({ 'tenant-a': keyA })
    const { service } = buildService(kms)
    const first = await service.encryptEntityPayload(ENTITY_ID, { secret: 'one' }, 'tenant-a')
    const aadA = { tenantId: 'tenant-a', entityId: ENTITY_ID, field: 'secret' }
    expect(decryptWithAesGcm(String(first.secret), keyA, { aad: aadA })).toBe('one')
    await expect(service.encryptEntityPayload(ENTITY_ID, { secret: 'b' }, 'tenant-b')).rejects.toMatchObject({ status: 503 })
    expect(kms.isHealthy()).toBe(false)
    const lookupsBefore = kms.getTenantDek.mock.calls.length
    const second = await service.encryptEntityPayload(ENTITY_ID, { secret: 'two' }, 'tenant-a')
    expect(decryptWithAesGcm(String(second.secret), keyA, { aad: aadA })).toBe('two')
    expect(kms.getTenantDek.mock.calls.length).toBe(lookupsBefore)
  })

  it('makes no KMS call for a cold tenant while the instance is unhealthy', async () => {
    const kms = stubKms({})
    kms.healthy = false
    const { service } = buildService(kms)
    await expect(service.requireWriteDek('tenant-cold')).rejects.toMatchObject({ status: 503 })
    await expect(service.requireWriteDek('tenant-cold', { createIfMissing: false })).resolves.toBeNull()
    expect(kms.getTenantDek).not.toHaveBeenCalled()
    expect(kms.createTenantDek).not.toHaveBeenCalled()
  })

  it('answers a cold tenant from the cache while Vault hangs, with no Vault request and no database statement', async () => {
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'token'
    process.env.VAULT_REQUEST_TIMEOUT_MS = '20'
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    const fetchSpy = jest.fn((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    const kms = createKmsService()
    const { em, service } = buildService(kms)
    await expect(service.requireWriteDek('tenant-warmup')).rejects.toMatchObject({ status: 503 })
    expect(kms.isHealthy()).toBe(false)
    const requestsBefore = fetchSpy.mock.calls.length
    const statementsBefore = em.execute.mock.calls.length
    const started = Date.now()
    await expect(service.requireWriteDek('tenant-cold')).rejects.toMatchObject({ status: 503 })
    expect(Date.now() - started).toBeLessThan(20)
    expect(fetchSpy.mock.calls.length).toBe(requestsBefore)
    expect(em.execute.mock.calls.length).toBe(statementsBefore)
  })

  describe('a service built with strictProvider (key rotation, D41)', () => {
    it('propagates the provider error unchanged under either policy', async () => {
      for (const policy of ['reject', 'plaintext']) {
        process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = policy
        const failure = new Error('[internal] ROTATION_COVERAGE_UNSUPPORTED')
        const kms = stubKms({}, { getTenantDek: jest.fn(async () => { throw failure }) })
        const { service } = buildService(kms, { strictProvider: true })
        await expect(service.requireWriteDek('tenant-a')).rejects.toBe(failure)
        await expect(service.encryptEntityPayload(ENTITY_ID, { secret: 'v' }, 'tenant-a')).rejects.toBe(failure)
      }
    })

    it('answers from its own provider, not from another command pin for the same tenant', async () => {
      const { service: commandService } = buildService(stubKms({ 'tenant-a': keyA }))
      const { service: rotationService } = buildService(stubKms({ 'tenant-a': keyB }), { strictProvider: true })
      const sealedUnder = await commandService.runWithPinnedWriteDek('tenant-a', async () => ({
        command: (await commandService.requireWriteDek('tenant-a'))?.key,
        rotation: (await rotationService.requireWriteDek('tenant-a'))?.key,
      }))
      expect(sealedUnder).toEqual({ command: keyA, rotation: keyB })
    })

    it('never writes plaintext without a key, also under the plaintext policy', async () => {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
      const { service } = buildService(stubKms({}), { strictProvider: true })
      await expect(service.encryptEntityPayload(ENTITY_ID, { secret: 'v' }, 'tenant-a')).rejects.toMatchObject({ status: 503 })
    })

    it('rejects when the key is lost mid-run under the plaintext policy instead of writing plaintext', async () => {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
      const kms = stubKms({ 'tenant-a': keyA })
      const { service } = buildService(kms, { strictProvider: true })
      const sealed = await service.encryptEntityPayload(ENTITY_ID, { secret: 'v' }, 'tenant-a')
      expect(decryptWithAesGcm(String(sealed.secret), keyA, { aad: { tenantId: 'tenant-a', entityId: ENTITY_ID, field: 'secret' } })).toBe('v')
      service.invalidateDek('tenant-a')
      kms.getTenantDek.mockResolvedValue(null)
      kms.healthy = false
      await expect(service.encryptEntityPayload(ENTITY_ID, { secret: 'w' }, 'tenant-a')).rejects.toMatchObject({ status: 503 })
    })
  })

  describe('a service built with opts.kms and no strictProvider (as the DI registration builds it)', () => {
    it('wraps a provider throw as EncryptionUnavailableError under reject', async () => {
      const failure = new Error('[internal] ROTATION_COVERAGE_UNSUPPORTED')
      const kms = stubKms({}, { getTenantDek: jest.fn(async () => { throw failure }) })
      const { service } = buildService(kms)
      const error = await service.requireWriteDek('tenant-a').catch((err: unknown) => err)
      expect(isEncryptionUnavailableError(error)).toBe(true)
      expect((error as { cause?: unknown }).cause).toBe(failure)
    })

    it('honours the plaintext policy when the provider throws', async () => {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
      const kms = stubKms({}, { getTenantDek: jest.fn(async () => { throw new Error('[internal] provider down') }) })
      const { service } = buildService(kms)
      await expect(service.requireWriteDek('tenant-a')).resolves.toBeNull()
      expect((await service.encryptEntityPayload(ENTITY_ID, { secret: 'v' }, 'tenant-a')).secret).toBe('v')
      expect(plaintextWarnings()).toHaveLength(1)
    })
  })

  describe('a subclass that overrides getDek', () => {
    const overrideKey = Buffer.alloc(32, 23).toString('base64')
    class OverrideService extends TenantDataEncryptionService {
      readonly lookups: Array<string | null | undefined> = []
      async getDek(tenantId: string | null | undefined): Promise<TenantDek | null> {
        this.lookups.push(tenantId)
        return tenantId ? dek(tenantId, overrideKey) : null
      }
    }

    it('uses the override in requireWriteDek, getWriteDek and on the encrypt path', async () => {
      const kms = stubKms({ 'tenant-a': keyA })
      const service = new OverrideService(mapEm() as never, { kms, isolatedKeyCache: true })
      expect((await service.requireWriteDek('tenant-a'))?.key).toBe(overrideKey)
      expect((await service.getWriteDek('tenant-a'))?.key).toBe(overrideKey)
      const sealed = await service.encryptEntityPayload(ENTITY_ID, { secret: 'hello' }, 'tenant-a')
      expect(decryptWithAesGcm(String(sealed.secret), overrideKey, { aad: { tenantId: 'tenant-a', entityId: ENTITY_ID, field: 'secret' } })).toBe('hello')
      expect(kms.getTenantDek).not.toHaveBeenCalled()
    })
  })
})

describe('encryptEntityPayload under the unavailable policy', () => {
  it('rejects without a key under reject, and stores plaintext under plaintext', async () => {
    const kms = stubKms({})
    kms.healthy = false
    const { service } = buildService(kms)
    await expect(service.encryptEntityPayload(ENTITY_ID, { secret: 'v' }, 'tenant-a')).rejects.toMatchObject({ status: 503 })
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    expect((await service.encryptEntityPayload(ENTITY_ID, { secret: 'v' }, 'tenant-a')).secret).toBe('v')
  })

  it('a preview without a key returns the payload unchanged and does not throw', async () => {
    const kms = stubKms({})
    kms.healthy = false
    const { service } = buildService(kms)
    const payload = { secret: 'v' }
    expect(await service.encryptEntityPayload(ENTITY_ID, payload, 'tenant-a', null, { createMissingDek: false })).toBe(payload)
  })
})
