import { vault222Responses, type RecordedVaultResponse } from '../../../../../kms-driver-vault/src/__tests__/fixtures/vault-2.2.2-responses'
import { decryptWithAesGcm, encryptWithAesGcm } from '../aes'
import { isEncryptionUnavailableError } from '../encryptionUnavailableError'
import {
  buildKmsBootBannerLines,
  createDerivedKeyKmsService,
  createKmsService,
  describeKmsMode,
  resetKmsServiceForTests,
  resetLegacyDerivedKeyWarningForTests,
  resetMissingVaultTokenWarningForTests,
  type KmsService,
} from '../kms'
import { withHeldCurrentDek } from '../heldKeyKms'
import { resetPlaintextWriteWarningsForTests, TenantDataEncryptionService } from '../tenantDataEncryptionService'
import { createLogger } from '../../logger'

jest.mock('../../logger', () => {
  const logger: Record<string, unknown> = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  logger.child = () => logger
  return { createLogger: () => logger }
})

const savedEnv = { ...process.env }
const originalFetch = globalThis.fetch
const FALLBACK_SECRET = 'strict-write-resolver-secret'
const ENTITY_ID = 'test:strict_entity'
const COOLDOWN_MS = 60_000

type VaultMode = 'up' | 'down' | '403' | 'bad_route' | 'soft_deleted'

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function recorded(response: RecordedVaultResponse): Response {
  return json(response.status, response.body)
}

function installVault() {
  const keys = new Map<string, string>()
  const state = { mode: 'up' as VaultMode }
  const calls: Array<{ url: string; method: string }> = []
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({ url, method })
    if (state.mode === 'down') return json(503, { errors: ['Vault is sealed'] })
    if (state.mode === '403') return recorded(vault222Responses.permissionDenied)
    if (state.mode === 'bad_route') return recorded(vault222Responses.noHandlerForRoute)
    if (state.mode === 'soft_deleted') return recorded(vault222Responses.softDeleted)
    const marker = 'tenant_key_'
    const tenantId = decodeURIComponent(url.slice(url.indexOf(marker) + marker.length))
    if (method === 'GET') {
      const key = keys.get(tenantId)
      return key ? json(200, { data: { data: { key } } }) : recorded(vault222Responses.absent)
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { data?: { key?: string }; options?: { cas?: number } }
    if (body.options?.cas === 0 && keys.has(tenantId)) return recorded(vault222Responses.casConflict)
    keys.set(tenantId, String(body.data?.key))
    return json(200, { data: { version: 1 } })
  }) as typeof fetch
  return {
    keyFor: (tenantId: string) => keys.get(tenantId) ?? null,
    seed: (tenantId: string, key: string) => keys.set(tenantId, key),
    setMode: (mode: VaultMode) => { state.mode = mode },
    keyRequests: () => calls.filter((call) => call.url.includes('tenant_key_')).length,
    writes: () => calls.filter((call) => call.method !== 'GET').length,
  }
}

function configureVault(options: { fallback?: boolean } = {}) {
  process.env.TENANT_DATA_ENCRYPTION = 'yes'
  process.env.VAULT_ADDR = 'http://vault.test'
  process.env.VAULT_TOKEN = 'token'
  process.env.VAULT_REQUEST_TIMEOUT_MS = '50'
  process.env.VAULT_RECOVERY_COOLDOWN_MS = String(COOLDOWN_MS)
  if (options.fallback !== false) process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = FALLBACK_SECRET
  else delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
}

async function derivedKeyFor(tenantId: string): Promise<string> {
  const dek = await createDerivedKeyKmsService(FALLBACK_SECRET).getTenantDek(tenantId)
  if (!dek) throw new Error('[internal] derived key fixture missing')
  return dek.key
}

function policyEm() {
  return {
    execute: async () => [
      { entity_id: ENTITY_ID, tenant_id: null, organization_id: null, fields_json: [{ field: 'secret' }, { field: 'note' }] },
    ],
  }
}

/**
 * One simulated request with a cold `KmsService` (empty key cache, closed breaker), as the default
 * runtime built per request before the process-wide KMS (#11821), so these cases test the service's
 * own process-wide maps without help from the KMS cache or breaker (D55, R7).
 */
function requestService(options: { kms?: KmsService; isolatedKeyCache?: boolean } = {}) {
  if (!options.kms) resetKmsServiceForTests()
  return new TenantDataEncryptionService(policyEm() as never, {
    kms: options.kms ?? createKmsService(),
    isolatedKeyCache: options.isolatedKeyCache,
  })
}

const loggerMock = createLogger('shared') as unknown as { warn: jest.Mock }

beforeEach(() => {
  process.env = { ...savedEnv }
  delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  delete process.env.OM_KMS_DRIVER
  delete process.env.TENANT_DATA_ENCRYPTION_KEY
  TenantDataEncryptionService.resetProcessKeyCachesForTests()
  resetPlaintextWriteWarningsForTests()
  resetLegacyDerivedKeyWarningForTests()
  resetKmsServiceForTests()
  resetMissingVaultTokenWarningForTests()
  loggerMock.warn.mockClear()
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

afterAll(() => {
  process.env = savedEnv
})

describe('strict write resolver, Vault with the env fallback key', () => {
  it('answers 503 under reject and plaintext under plaintext during an outage, never the derived key (D63)', async () => {
    configureVault()
    const vault = installVault()
    vault.setMode('down')
    const rejected = await requestService().requireWriteDek('tenant-outage').catch((err: unknown) => err)
    expect(isEncryptionUnavailableError(rejected)).toBe(true)
    expect(rejected).toMatchObject({ status: 503 })

    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
    expect(await requestService().requireWriteDek('tenant-outage')).toBeNull()
    const stored = await requestService().encryptEntityPayload(ENTITY_ID, { secret: 'hello' }, 'tenant-outage')
    expect(stored.secret).toBe('hello')
    await expect(requestService().requireWriteDek('tenant-outage', { secret: true })).rejects.toMatchObject({ status: 503 })
  })

  it.each([
    ['403', '403' as const],
    ['bad_route', 'bad_route' as const],
    ['key_deleted', 'soft_deleted' as const],
  ])('treats %s as unavailable and creates no key', async (_label, mode) => {
    configureVault()
    const vault = installVault()
    vault.setMode(mode)
    await expect(requestService().requireWriteDek('tenant-refused')).rejects.toMatchObject({ status: 503 })
    expect(vault.writes()).toBe(0)
    expect(vault.keyFor('tenant-refused')).toBeNull()
  })

  it('costs one key read per write for a deleted key (lookup and provisioning folded)', async () => {
    configureVault()
    const vault = installVault()
    vault.setMode('soft_deleted')
    await expect(requestService().requireWriteDek('tenant-deleted')).rejects.toMatchObject({ status: 503 })
    expect(vault.keyRequests()).toBe(1)
  })

  it('creates the Vault key on the first encrypted write of a derived-only tenant and re-seals every encrypted column', async () => {
    configureVault()
    const vault = installVault()
    const tenantId = 'tenant-derived-only'
    const derived = await derivedKeyFor(tenantId)
    const row = {
      secret: encryptWithAesGcm('old secret', derived).value,
      note: encryptWithAesGcm('old note', derived).value,
    }

    const reader = requestService()
    expect(await reader.decryptEntityPayload(ENTITY_ID, row, tenantId)).toEqual({ secret: 'old secret', note: 'old note' })

    const plaintextOnly = await requestService().resolveWriteDecision(ENTITY_ID, { other: 'x' }, { tenantId })
    expect(plaintextOnly.writeDek).toBeNull()
    expect(vault.keyFor(tenantId)).toBeNull()

    const sealed = await requestService().encryptEntityPayload(ENTITY_ID, { ...row, secret: 'new secret' }, tenantId)
    const vaultKey = vault.keyFor(tenantId)
    expect(vaultKey).toEqual(expect.any(String))
    const secretAad = { tenantId, entityId: ENTITY_ID, field: 'secret' }
    const noteAad = { tenantId, entityId: ENTITY_ID, field: 'note' }
    expect(decryptWithAesGcm(String(sealed.secret), vaultKey!, { aad: secretAad })).toBe('new secret')
    expect(decryptWithAesGcm(String(sealed.note), vaultKey!, { aad: noteAad })).toBe('old note')
    expect(decryptWithAesGcm(String(sealed.note), derived, { aad: noteAad })).toBeNull()
    expect(await requestService().decryptEntityPayload(ENTITY_ID, row, tenantId)).toEqual({ secret: 'old secret', note: 'old note' })
  })

  it('sends at most one Vault request for 10 reads of a tenant without a Vault key, one KmsService per read (D57)', async () => {
    configureVault()
    const vault = installVault()
    const tenantId = 'tenant-no-vault-key-reads'
    const derived = await derivedKeyFor(tenantId)
    const row = { secret: encryptWithAesGcm('derived secret', derived).value }
    for (let read = 0; read < 10; read += 1) {
      expect((await requestService().decryptEntityPayload(ENTITY_ID, row, tenantId)).secret).toBe('derived secret')
    }
    expect(vault.keyRequests()).toBeLessThanOrEqual(1)
  })

  it('remembers absent for the cooldown, and a provisioning write bypasses and replaces it (D57, D66)', async () => {
    configureVault()
    const vault = installVault()
    const tenantId = 'tenant-absent-remembered'
    for (let call = 0; call < 5; call += 1) expect(await requestService().getWriteDek(tenantId)).toBeNull()
    expect(vault.keyRequests()).toBe(1)
    const created = await requestService().requireWriteDek(tenantId)
    expect(created?.key).toBe(vault.keyFor(tenantId))
    const requestsAfterCreate = vault.keyRequests()
    expect((await requestService().getWriteDek(tenantId))?.key).toBe(created?.key)
    expect(vault.keyRequests()).toBe(requestsAfterCreate)
  })

  it('keeps a key a concurrent create stored when a lookup that saw no key settles after it', async () => {
    configureVault()
    const vault = installVault()
    const tenantId = 'tenant-lookup-create-race'
    const vaultFetch = globalThis.fetch
    let releaseLookup: () => void = () => {}
    const lookupHeld = new Promise<void>((resolve) => { releaseLookup = resolve })
    let firstRead = true
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const response = await vaultFetch(input, init)
      if (firstRead && (init?.method ?? 'GET') === 'GET') {
        firstRead = false
        await lookupHeld
      }
      return response
    }) as typeof fetch

    const lookup = requestService().getWriteDek(tenantId)
    const created = await requestService().requireWriteDek(tenantId)
    releaseLookup()
    expect(await lookup).toEqual(created)
    expect(created?.key).toBe(vault.keyFor(tenantId))

    vault.setMode('down')
    expect((await requestService().getWriteDek(tenantId))?.key).toBe(created?.key)
  })

  it('writes during an outage when the Vault key is in the process-wide strict map, with a new KmsService per request (D55)', async () => {
    configureVault()
    const vault = installVault()
    const tenantId = 'tenant-key-in-hand'
    const key = (await requestService().requireWriteDek(tenantId))?.key
    expect(key).toBe(vault.keyFor(tenantId))
    vault.setMode('down')
    const requestsBefore = vault.keyRequests()
    expect((await requestService().requireWriteDek(tenantId, { secret: true }))?.key).toBe(key)
    expect(requestService().getHeldCurrentDek(tenantId)?.key).toBe(key)
    expect(requestService().isReadKeyUnavailable(tenantId)).toBe(false)
    expect(vault.keyRequests()).toBe(requestsBefore)
  })

  it('lets per-request readers count the held key: a Vault-sealed value opens during an outage (sibling note 3)', async () => {
    configureVault()
    const vault = installVault()
    const tenantId = 'tenant-held-read'
    const key = (await requestService().requireWriteDek(tenantId))!.key
    const sealed = encryptWithAesGcm('vault value', key).value
    vault.setMode('down')
    const source = requestService()
    const readKms = withHeldCurrentDek(createKmsService(), source)
    expect(readKms.getCachedTenantDek?.(tenantId)?.key).toBe(key)
    const readKeys = await readKms.getTenantReadDeks!(tenantId)
    expect(readKeys[0]?.key).toBe(key)
    expect(readKeys.map((dek) => decryptWithAesGcm(sealed, dek.key)).filter(Boolean)).toEqual(['vault value'])
  })

  it('withHeldCurrentDek forwards optional isConfigured and describeMode methods and omits them when absent', () => {
    const source = { getHeldCurrentDek: () => null }
    const baseWithOptionals = {
      configured: false,
      mode: 'vault+env-fallback' as const,
      isHealthy: () => false,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
      isConfigured() {
        return this.configured
      },
      describeMode() {
        return this.mode
      },
    }
    const wrappedWithOptionals = withHeldCurrentDek(baseWithOptionals, source)
    expect(wrappedWithOptionals.isConfigured?.()).toBe(false)
    expect(wrappedWithOptionals.describeMode?.()).toBe('vault+env-fallback')
    baseWithOptionals.configured = true
    expect(wrappedWithOptionals.isConfigured?.()).toBe(true)

    const baseWithoutOptionals = {
      isHealthy: () => true,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    const wrappedWithoutOptionals = withHeldCurrentDek(baseWithoutOptionals, source)
    expect(wrappedWithoutOptionals.isConfigured).toBeUndefined()
    expect(wrappedWithoutOptionals.describeMode).toBeUndefined()
  })

  it('reads a key another process created within one cooldown, and a cold process reads derived-only rows on a healthy Vault (D71)', async () => {
    configureVault()
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '40'
    const vault = installVault()
    const tenantId = 'tenant-cross-process'
    const derived = await derivedKeyFor(tenantId)
    const processB = requestService({ isolatedKeyCache: true })
    const legacyRow = { secret: encryptWithAesGcm('legacy', derived).value }
    expect((await processB.decryptEntityPayload(ENTITY_ID, legacyRow, tenantId)).secret).toBe('legacy')

    const processA = requestService({ isolatedKeyCache: true })
    const written = await processA.encryptEntityPayload(ENTITY_ID, { secret: 'from A' }, tenantId)
    expect(vault.keyFor(tenantId)).toEqual(expect.any(String))

    await new Promise((resolve) => setTimeout(resolve, 60))
    expect((await processB.decryptEntityPayload(ENTITY_ID, written, tenantId)).secret).toBe('from A')
  })

  it('writes with the Vault key after recovery although the legacy cache holds the derived key from the outage, without a restart (#11704)', async () => {
    configureVault()
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '30'
    const vault = installVault()
    const tenantId = 'tenant-recovery'
    vault.seed(tenantId, Buffer.alloc(32, 5).toString('base64'))
    vault.setMode('down')
    const kms = createKmsService()
    const service = requestService({ kms, isolatedKeyCache: true })
    expect((await service.getDek(tenantId))?.key).toBe(await derivedKeyFor(tenantId))
    await expect(service.requireWriteDek(tenantId)).rejects.toMatchObject({ status: 503 })
    vault.setMode('up')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await service.requireWriteDek(tenantId))?.key).toBe(vault.keyFor(tenantId))
  })

  it('applies the same rule to system: keys', async () => {
    configureVault()
    const vault = installVault()
    vault.setMode('down')
    await expect(requestService().requireWriteDek('system:test:onboarding')).rejects.toMatchObject({ status: 503 })
    vault.setMode('up')
    const key = await requestService().requireWriteDek('system:test:onboarding')
    expect(key?.key).toBe(vault.keyFor('system:test:onboarding'))
  })

  it('keeps legacy getDek()/getTenantDek() returning the derived key during an outage and warns once through the logger (D54)', async () => {
    configureVault()
    const vault = installVault()
    vault.setMode('down')
    const kms = createKmsService()
    const derived = await derivedKeyFor('tenant-legacy')
    expect((await kms.getTenantDek('tenant-legacy'))?.key).toBe(derived)
    expect((await requestService().getDek('tenant-legacy-2'))?.key).toBe(await derivedKeyFor('tenant-legacy-2'))
    const warnings = loggerMock.warn.mock.calls.filter(([message]) => String(message).includes('deprecated tenant key getter'))
    expect(warnings).toHaveLength(1)
  })

  it('makes no Vault request for a cold tenant while the breaker is open, on one KmsService instance', async () => {
    configureVault()
    const vault = installVault()
    vault.setMode('down')
    const kms = createKmsService()
    const service = requestService({ kms, isolatedKeyCache: true })
    await expect(service.requireWriteDek('tenant-trip')).rejects.toMatchObject({ status: 503 })
    const requestsAfterTrip = vault.keyRequests()
    await expect(service.requireWriteDek('tenant-cold')).rejects.toMatchObject({ status: 503 })
    expect(vault.keyRequests()).toBe(requestsAfterTrip)
  })
})

describe('strict write resolver, Vault only', () => {
  it('makes no Vault request for a cold tenant while the breaker is open, and creates the key when Vault answers absent', async () => {
    configureVault({ fallback: false })
    const vault = installVault()
    const kms = createKmsService()
    expect(describeKmsMode(kms)).toBe('vault')
    const service = requestService({ kms, isolatedKeyCache: true })
    expect((await service.requireWriteDek('tenant-vault-only'))?.key).toBe(vault.keyFor('tenant-vault-only'))
    vault.setMode('down')
    await expect(service.requireWriteDek('tenant-trip')).rejects.toMatchObject({ status: 503 })
    const requestsAfterTrip = vault.keyRequests()
    await expect(service.requireWriteDek('tenant-cold')).rejects.toMatchObject({ status: 503 })
    expect(vault.keyRequests()).toBe(requestsAfterTrip)
    expect((await service.requireWriteDek('tenant-vault-only'))?.key).toBe(vault.keyFor('tenant-vault-only'))
  })

  it.each(['down', '403', 'bad_route'] as const)(
    'answers 503 for every cold read while Vault is %s, one KmsService per request, never the stored ciphertext (D49, QA F1)',
    async (mode) => {
      configureVault({ fallback: false })
      const vault = installVault()
      const tenantId = `tenant-cold-read-${mode}`
      const key = Buffer.alloc(32, 7).toString('base64')
      vault.seed(tenantId, key)
      const row = { secret: encryptWithAesGcm('vault value', key).value }
      vault.setMode(mode)
      for (let read = 0; read < 3; read += 1) {
        const rejected = await requestService().decryptEntityPayload(ENTITY_ID, row, tenantId).catch((err: unknown) => err)
        expect(isEncryptionUnavailableError(rejected)).toBe(true)
      }
      expect(vault.keyRequests()).toBe(1)
      expect(vault.writes()).toBe(0)
    },
  )

  it('decides each tenant from its own lookup when one request reads two cold tenants on one KmsService (QA F1 review)', async () => {
    configureVault({ fallback: false })
    const refusedKey = Buffer.alloc(32, 11).toString('base64')
    const servedKey = Buffer.alloc(32, 12).toString('base64')
    globalThis.fetch = (async (input: string) => {
      const url = String(input)
      if (url.includes('tenant-refused-a')) return json(403, { errors: ['1 error occurred:\n\t* permission denied\n\n'] })
      await new Promise((resolve) => setTimeout(resolve, 5))
      return json(200, { data: { data: { key: servedKey } } })
    }) as typeof fetch
    const refusedRow = { secret: encryptWithAesGcm('refused', refusedKey).value }
    const servedRow = { secret: encryptWithAesGcm('served', servedKey).value }
    const kms = createKmsService()
    const [refused, served] = await Promise.all([
      requestService({ kms }).decryptEntityPayload(ENTITY_ID, refusedRow, 'tenant-refused-a').catch((err: unknown) => err),
      requestService({ kms }).decryptEntityPayload(ENTITY_ID, servedRow, 'tenant-served-b'),
    ])
    expect(isEncryptionUnavailableError(refused)).toBe(true)
    expect(served.secret).toBe('served')
    for (let read = 0; read < 2; read += 1) {
      const next = await requestService().decryptEntityPayload(ENTITY_ID, refusedRow, 'tenant-refused-a').catch((err: unknown) => err)
      expect(isEncryptionUnavailableError(next)).toBe(true)
      expect((await requestService().decryptEntityPayload(ENTITY_ID, servedRow, 'tenant-served-b')).secret).toBe('served')
    }
  })

  it('reads the key again once the cooldown after a failed cold read has passed', async () => {
    configureVault({ fallback: false })
    process.env.VAULT_RECOVERY_COOLDOWN_MS = '30'
    const vault = installVault()
    const tenantId = 'tenant-cold-read-recovery'
    const key = Buffer.alloc(32, 8).toString('base64')
    vault.seed(tenantId, key)
    const row = { secret: encryptWithAesGcm('vault value', key).value }
    vault.setMode('down')
    await expect(requestService().decryptEntityPayload(ENTITY_ID, row, tenantId)).rejects.toMatchObject({ status: 503 })
    vault.setMode('up')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await requestService().decryptEntityPayload(ENTITY_ID, row, tenantId)).secret).toBe('vault value')
  })

  it('fails closed for a sealed value of a tenant without a Vault key on a healthy Vault, with at most one request (D49, D57)', async () => {
    configureVault({ fallback: false })
    const vault = installVault()
    const tenantId = 'tenant-vault-only-no-key'
    const foreign = encryptWithAesGcm('foreign', Buffer.alloc(32, 9).toString('base64')).value
    for (let read = 0; read < 5; read += 1) {
      await expect(requestService().decryptEntityPayload(ENTITY_ID, { secret: foreign }, tenantId)).rejects.toMatchObject({ status: 503 })
    }
    expect(vault.keyRequests()).toBeLessThanOrEqual(1)
  })

  it('returns a plaintext value of a tenant without a Vault key on a healthy Vault (D49)', async () => {
    configureVault({ fallback: false })
    const vault = installVault()
    const tenantId = 'tenant-vault-only-no-key-plain'
    for (let read = 0; read < 3; read += 1) {
      expect((await requestService().decryptEntityPayload(ENTITY_ID, { secret: 'plain value' }, tenantId)).secret).toBe('plain value')
    }
    expect(vault.keyRequests()).toBeLessThanOrEqual(1)
  })
})

describe('a Vault key the process got through a read (QA F7, D55)', () => {
  it.each([true, false])(
    'reads and writes during an outage after one warming read, one KmsService per request (fallback key: %s)',
    async (fallback) => {
      configureVault({ fallback })
      process.env.VAULT_RECOVERY_COOLDOWN_MS = '30'
      const vault = installVault()
      const tenantId = `tenant-warmed-by-read-${fallback}`
      const key = Buffer.alloc(32, 21).toString('base64')
      vault.seed(tenantId, key)
      const row = { secret: encryptWithAesGcm('vault value', key).value }
      expect((await requestService().decryptEntityPayload(ENTITY_ID, row, tenantId)).secret).toBe('vault value')
      vault.setMode('down')
      for (let request = 0; request < 2; request += 1) {
        const service = requestService()
        const readKeys = await service.getReadDeks(tenantId)
        expect(readKeys.map((dek) => decryptWithAesGcm(row.secret, dek.key)).filter(Boolean)).toEqual(['vault value'])
        expect((await service.decryptEntityPayload(ENTITY_ID, row, tenantId)).secret).toBe('vault value')
        expect((await service.requireWriteDek(tenantId))?.key).toBe(key)
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
      expect(vault.writes()).toBe(0)
    },
  )

  it('never gives a derived-only tenant a write key, however it was read (D57, D63)', async () => {
    configureVault()
    const vault = installVault()
    const tenantId = 'tenant-derived-only-warmed'
    const derived = await derivedKeyFor(tenantId)
    const row = { secret: encryptWithAesGcm('derived value', derived).value }
    expect((await requestService().decryptEntityPayload(ENTITY_ID, row, tenantId)).secret).toBe('derived value')
    vault.setMode('down')
    const service = requestService()
    expect((await service.decryptEntityPayload(ENTITY_ID, row, tenantId)).secret).toBe('derived value')
    expect(service.getHeldCurrentDek(tenantId)).toBeNull()
    await expect(service.requireWriteDek(tenantId)).rejects.toMatchObject({ status: 503 })
    expect(vault.writes()).toBe(0)
  })
})

describe('VAULT_ADDR without VAULT_TOKEN (D64, D69)', () => {
  const addressSentinel = 'http://sentinel-vault-host.internal:8200'
  const tokenSentinel = 'sentinel-token-value'

  it('builds the Vault+fallback KMS with no write key: writes refused, derived-sealed rows readable', async () => {
    configureVault()
    process.env.VAULT_ADDR = addressSentinel
    delete process.env.VAULT_TOKEN
    const fetchSpy = jest.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    const kms = createKmsService()
    expect(describeKmsMode(kms)).toBe('vault+env-fallback')
    const service = requestService({ kms, isolatedKeyCache: true })
    const rejected = await service.requireWriteDek('tenant-no-token').catch((err: unknown) => err)
    expect(rejected).toMatchObject({ status: 503 })
    expect((rejected as { headers?: Record<string, string> }).headers).toBeUndefined()
    const derived = await derivedKeyFor('tenant-no-token')
    const row = { secret: encryptWithAesGcm('readable', derived).value }
    expect((await service.decryptEntityPayload(ENTITY_ID, row, 'tenant-no-token')).secret).toBe('readable')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('remembers no absent key for a tenant looked up while the token is missing (3c.2)', async () => {
    configureVault()
    delete process.env.VAULT_TOKEN
    const tenantId = 'tenant-no-token-no-negative-entry'
    const fetchSpy = jest.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    const unconfigured = createKmsService()
    expect(unconfigured.isConfigured?.()).toBe(false)
    expect(await requestService({ kms: unconfigured }).requireWriteDek(tenantId, { createIfMissing: false })).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()

    process.env.VAULT_TOKEN = 'token'
    const vault = installVault()
    const key = Buffer.alloc(32, 31).toString('base64')
    vault.seed(tenantId, key)
    const configured = createKmsService()
    expect(configured.isConfigured?.()).toBe(true)
    expect((await requestService({ kms: configured }).requireWriteDek(tenantId, { createIfMissing: false }))?.key).toBe(key)
    expect(vault.keyRequests()).toBe(1)
  })

  it('keeps NoopKmsService without a fallback key', () => {
    configureVault({ fallback: false })
    process.env.VAULT_ADDR = addressSentinel
    delete process.env.VAULT_TOKEN
    expect(describeKmsMode(createKmsService())).toBe('none')
  })

  it('warns once per process, not once per KMS, when VAULT_TOKEN is empty and there is no fallback key', () => {
    configureVault({ fallback: false })
    process.env.VAULT_ADDR = addressSentinel
    delete process.env.VAULT_TOKEN
    for (let request = 0; request < 3; request += 1) createKmsService()
    const warnings = loggerMock.warn.mock.calls.filter(([message]) => String(message).includes('VAULT_TOKEN is empty'))
    expect(warnings).toHaveLength(1)
    expect(String(warnings[0][0])).toContain('falling back to noop KMS')
    expect(JSON.stringify(loggerMock.warn.mock.calls)).not.toContain(addressSentinel)
  })

  it('names the missing token in the banner and never prints the address or the token value', () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.VAULT_ADDR = addressSentinel
    process.env.VAULT_TOKEN = ''
    for (const mode of ['vault+env-fallback', 'none'] as const) {
      const lines = buildKmsBootBannerLines(mode, 'reject').join('\n')
      expect(lines).toContain('VAULT_TOKEN is empty')
      expect(lines).not.toContain(addressSentinel)
      expect(lines).not.toContain('sentinel-vault-host')
      expect(lines).not.toContain(tokenSentinel)
    }
    process.env.VAULT_TOKEN = tokenSentinel
    expect(buildKmsBootBannerLines('vault+env-fallback', 'reject').join('\n')).not.toContain(tokenSentinel)
  })
})
