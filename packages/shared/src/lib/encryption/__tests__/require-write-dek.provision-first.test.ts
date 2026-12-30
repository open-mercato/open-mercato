import { decryptWithAesGcm } from '../aes'
import { createDerivedKeyKmsService, createKmsService, resetKmsServiceForTests, type KmsService, type TenantDek } from '../kms'
import { requireServiceWriteDek } from '../serviceKeys'
import {
  TenantDataEncryptionService,
  resetPlaintextWriteWarningsForTests,
} from '../tenantDataEncryptionService'
import { isEncryptionUnavailableError } from '../encryptionUnavailableError'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const ENTITY_ID = 'test:thing'
const fallbackSecret = 'provision-first-test-secret'
const originalEnv = { ...process.env }
const originalFetch = globalThis.fetch

type DuckResponse = { ok: boolean; status: number; json: () => Promise<unknown>; text: () => Promise<string> }
type VaultMode = 'up' | '5xx'

function response(status: number, body: unknown): DuckResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) }
}

function installFakeVault() {
  const keys = new Map<string, string>()
  const state = { mode: 'up' as VaultMode }
  const fetchMock = jest.fn(async (input: unknown, init?: RequestInit): Promise<DuckResponse> => {
    if (state.mode === '5xx') return response(500, { errors: ['internal error'] })
    const url = String(input)
    const marker = 'tenant_key_'
    if (!url.includes(marker)) return response(200, {})
    const tenantId = decodeURIComponent(url.slice(url.indexOf(marker) + marker.length))
    if ((init?.method ?? 'GET') === 'GET') {
      const key = keys.get(tenantId)
      return key ? response(200, { data: { data: { key } } }) : response(404, { errors: [] })
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { data?: { key?: string }; options?: { cas?: number } }
    if (body.options?.cas === 0 && keys.has(tenantId)) return response(400, { errors: ['check-and-set parameter did not match'] })
    if (!body.data?.key) return response(400, { errors: ['missing key'] })
    keys.set(tenantId, body.data.key)
    return response(200, { data: { version: 1 } })
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return {
    fetchMock,
    keyFor: (tenantId: string) => keys.get(tenantId) ?? null,
    seed: (tenantId: string, key: string) => keys.set(tenantId, key),
    setMode: (mode: VaultMode) => { state.mode = mode },
    keyRequests: () => fetchMock.mock.calls.filter(([input]) => String(input).includes('tenant_key_')).length,
  }
}

function configureVault(options: { fallback: boolean }) {
  process.env.VAULT_ADDR = 'http://vault.test'
  process.env.VAULT_TOKEN = 'token'
  process.env.VAULT_REQUEST_TIMEOUT_MS = '50'
  if (options.fallback) process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = fallbackSecret
}

async function derivedKeyFor(secret: string, tenantId: string): Promise<string> {
  const dek = await createDerivedKeyKmsService(secret).getTenantDek(tenantId)
  if (!dek) throw new Error('[internal] derived key fixture missing')
  return dek.key
}

function mapEm() {
  const execute = jest.fn(async () => [
    { entity_id: ENTITY_ID, tenant_id: null, organization_id: null, fields_json: [{ field: 'secret' }] },
  ])
  return { execute }
}

function buildService(kms: KmsService) {
  return new TenantDataEncryptionService(mapEm() as never, { kms, isolatedKeyCache: true })
}

beforeEach(() => {
  resetKmsServiceForTests()
  process.env = { ...originalEnv }
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
  delete process.env.VAULT_ADDR
  delete process.env.VAULT_TOKEN
  delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  resetPlaintextWriteWarningsForTests()
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

afterAll(() => {
  process.env = originalEnv
})

describe('requireWriteDek with provisionFirst (a brand-new tenant)', () => {
  describe('Vault with the env fallback key, Vault healthy', () => {
    it('stores the tenant key in Vault and returns it, not the derived key', async () => {
      configureVault({ fallback: true })
      const vault = installFakeVault()
      const tenantId = 'tenant-new-vault'
      const service = buildService(createKmsService())

      const dek = await service.requireWriteDek(tenantId, { provisionFirst: true })

      const stored = vault.keyFor(tenantId)
      expect(stored).toEqual(expect.any(String))
      expect(dek?.key).toBe(stored)
      expect(dek?.key).not.toBe(await derivedKeyFor(fallbackSecret, tenantId))
    })

    it('seals the first encrypted write with the Vault key, with no further Vault request', async () => {
      configureVault({ fallback: true })
      const vault = installFakeVault()
      const tenantId = 'tenant-new-first-write'
      const service = buildService(createKmsService())
      await service.requireWriteDek(tenantId, { provisionFirst: true })
      const requestsAfterProvisioning = vault.keyRequests()

      const sealed = await service.encryptEntityPayload(ENTITY_ID, { secret: 'hello' }, tenantId)

      expect(decryptWithAesGcm(String(sealed.secret), vault.keyFor(tenantId)!, {
        aad: { tenantId, entityId: ENTITY_ID, field: 'secret' },
      })).toBe('hello')
      expect(vault.keyRequests()).toBe(requestsAfterProvisioning)
    })

    it('goes through the replacement-service bridge unchanged for the built-in service', async () => {
      configureVault({ fallback: true })
      const vault = installFakeVault()
      const tenantId = 'tenant-new-bridge'
      const dek = await requireServiceWriteDek(buildService(createKmsService()), tenantId, { provisionFirst: true })
      expect(dek?.key).toBe(vault.keyFor(tenantId))
    })

    it('adopts a key Vault already holds instead of overwriting it', async () => {
      configureVault({ fallback: true })
      const vault = installFakeVault()
      const tenantId = 'tenant-existing'
      const existing = Buffer.alloc(32, 77).toString('base64')
      vault.seed(tenantId, existing)
      const dek = await buildService(createKmsService()).requireWriteDek(tenantId, { provisionFirst: true })
      expect(dek?.key).toBe(existing)
      expect(vault.keyFor(tenantId)).toBe(existing)
    })

    it('without the option also stores a Vault key for a tenant Vault has none for, never the derived key (Phase 3)', async () => {
      configureVault({ fallback: true })
      const vault = installFakeVault()
      const tenantId = 'tenant-ordinary'
      const dek = await buildService(createKmsService()).requireWriteDek(tenantId)
      expect(vault.keyFor(tenantId)).toEqual(expect.any(String))
      expect(dek?.key).toBe(vault.keyFor(tenantId))
      expect(dek?.key).not.toBe(await derivedKeyFor(fallbackSecret, tenantId))
    })
  })

  describe('Vault with the env fallback key, Vault down', () => {
    it('rejects under reject with or without the option and never caches the derived key (D65)', async () => {
      configureVault({ fallback: true })
      process.env.VAULT_RECOVERY_COOLDOWN_MS = '20'
      const vault = installFakeVault()
      vault.setMode('5xx')
      const tenantId = 'tenant-new-outage'
      const service = buildService(createKmsService())
      await expect(service.requireWriteDek(tenantId, { provisionFirst: true })).rejects.toMatchObject({ status: 503 })
      await expect(buildService(createKmsService()).requireWriteDek(tenantId)).rejects.toMatchObject({ status: 503 })
      expect(vault.keyFor(tenantId)).toBeNull()
      vault.setMode('up')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect((await buildService(createKmsService()).requireWriteDek(tenantId))?.key).toBe(vault.keyFor(tenantId))
    })
  })

  describe('Vault only, Vault down', () => {
    it('rejects under reject before anything is stored', async () => {
      configureVault({ fallback: false })
      const vault = installFakeVault()
      vault.setMode('5xx')
      const error = await buildService(createKmsService())
        .requireWriteDek('tenant-new-vault-only', { provisionFirst: true })
        .catch((err: unknown) => err)
      expect(isEncryptionUnavailableError(error)).toBe(true)
      expect(vault.keyFor('tenant-new-vault-only')).toBeNull()
    })

    it('returns null with the plaintext warning under plaintext', async () => {
      process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
      configureVault({ fallback: false })
      installFakeVault().setMode('5xx')
      const dek = await buildService(createKmsService()).requireWriteDek('tenant-new-plain', { provisionFirst: true })
      expect(dek).toBeNull()
    })
  })

  describe('installs without Vault', () => {
    it('env key only: the same derived key as without the option', async () => {
      process.env.TENANT_DATA_ENCRYPTION_KEY = 'env-only-secret'
      const tenantId = 'tenant-env-only'
      const withOption = await buildService(createKmsService()).requireWriteDek(tenantId, { provisionFirst: true })
      const without = await buildService(createKmsService()).requireWriteDek(tenantId)
      expect(withOption?.key).toBe(await derivedKeyFor('env-only-secret', tenantId))
      expect(without?.key).toBe(withOption?.key)
    })

    it('keyless: the same answer as without the option under either policy', async () => {
      for (const policy of ['reject', 'plaintext']) {
        process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = policy
        const withOption = await buildService(createKmsService())
          .requireWriteDek('tenant-keyless', { provisionFirst: true })
          .then((dek) => ({ dek }), (err: unknown) => ({ err }))
        const without = await buildService(createKmsService())
          .requireWriteDek('tenant-keyless')
          .then((dek) => ({ dek }), (err: unknown) => ({ err }))
        expect('err' in withOption).toBe('err' in without)
        if ('dek' in withOption && 'dek' in without) expect(withOption.dek).toBe(without.dek)
      }
    })
  })

  describe('a stub KMS', () => {
    const keyA = Buffer.alloc(32, 31).toString('base64')
    const dek = (tenantId: string, key: string): TenantDek => ({ tenantId, key, fetchedAt: Date.now() })

    function stub(overrides: Partial<KmsService> = {}) {
      return {
        isHealthy: () => true,
        getTenantDek: jest.fn(async () => null as TenantDek | null),
        createTenantDek: jest.fn(async (tenantId: string) => dek(tenantId, keyA)),
        ...overrides,
      }
    }

    it('provisions once, never a second time after the lookup', async () => {
      const kms = stub({ createTenantDek: jest.fn(async () => null) })
      await expect(buildService(kms).requireWriteDek('tenant-x', { provisionFirst: true })).rejects.toMatchObject({ status: 503 })
      expect(kms.createTenantDek).toHaveBeenCalledTimes(1)
    })

    it('keeps the provisioning error as the cause when nothing else answers', async () => {
      const failure = new Error('[internal] create failed')
      const kms = stub({ createTenantDek: jest.fn(async () => { throw failure }) })
      const error = await buildService(kms).requireWriteDek('tenant-x', { provisionFirst: true }).catch((err: unknown) => err)
      expect(isEncryptionUnavailableError(error)).toBe(true)
      expect((error as Error).cause).toBe(failure)
    })

    it('propagates a provisioning error unchanged for a strictProvider service', async () => {
      const failure = new Error('[internal] create failed')
      const kms = stub({ createTenantDek: jest.fn(async () => { throw failure }) })
      const service = new TenantDataEncryptionService(mapEm() as never, { kms, isolatedKeyCache: true, strictProvider: true })
      await expect(service.requireWriteDek('tenant-x', { provisionFirst: true })).rejects.toBe(failure)
    })

    it('never provisions for a preview', async () => {
      const kms = stub()
      expect(await buildService(kms).requireWriteDek('tenant-x', { provisionFirst: true, createIfMissing: false })).toBeNull()
      expect(kms.createTenantDek).not.toHaveBeenCalled()
    })

    it('rejects under a selected KMS driver as before when the driver has no key', async () => {
      process.env.OM_KMS_DRIVER = 'open-mercato/vault'
      const kms = stub({ createTenantDek: jest.fn(async () => null) })
      await expect(buildService(kms).requireWriteDek('tenant-x', { provisionFirst: true })).rejects.toMatchObject({ status: 503 })
    })

    it('makes no KMS call while unhealthy', async () => {
      const kms = stub({ isHealthy: () => false })
      await expect(buildService(kms).requireWriteDek('tenant-x', { provisionFirst: true })).rejects.toMatchObject({ status: 503 })
      expect(kms.createTenantDek).not.toHaveBeenCalled()
      expect(kms.getTenantDek).not.toHaveBeenCalled()
    })
  })
})
