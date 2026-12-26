/**
 * MCP and the AI chat authenticate by session token, and that only works if the ephemeral key's
 * secret can be handed back later — `session_secret_encrypted` exists for no other reason.
 *
 * It used to be written only when a DEK was reachable, which is never true under
 * `TENANT_DATA_ENCRYPTION=no`. The column stayed null, `findSessionApiKeyWithSecret` returned null,
 * and the only trace was a debug-level log: MCP session auth was simply off for anyone who had
 * disabled encryption, with nothing to point at.
 */

const mockCreateKmsService = jest.fn()

// `resolveEncryptionMode` stays real — it is the disabled/unavailable split under test.
jest.mock('@open-mercato/shared/lib/encryption/kms', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/kms'),
  createKmsService: (...args: unknown[]) => mockCreateKmsService(...args),
}))

import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { ApiKey } from '../data/entities'
import * as aes from '@open-mercato/shared/lib/encryption/aes'
import { generateDek, looksLikeEncryptedPayload } from '@open-mercato/shared/lib/encryption/aes'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import * as telemetryRuntime from '@open-mercato/shared/lib/telemetry/runtime'
import {
  createApiKey,
  createSessionApiKey,
  findSessionApiKeyWithSecret,
  lookupSessionApiKeyWithSecret,
} from '../services/apiKeyService'

const mockDecryptWithAesGcm = jest.spyOn(aes, 'decryptWithAesGcm')
const TENANT = 'tenant-1'
const previousToggle = process.env.TENANT_DATA_ENCRYPTION

function mockKms(dek: string | null) {
  mockCreateKmsService.mockReturnValue({
    isHealthy: () => Boolean(dek),
    getTenantDek: jest.fn(async (tenantId: string) => (dek ? { tenantId, key: dek, fetchedAt: Date.now() } : null)),
    createTenantDek: jest.fn(async (tenantId: string) => (dek ? { tenantId, key: dek, fetchedAt: Date.now() } : null)),
  })
}

function buildEm() {
  const created: Array<Record<string, unknown>> = []
  const owner = { id: 'user-alice', tenantId: TENANT, organizationId: 'org-1', isConfirmed: true, deletedAt: null }
  const tenant = { id: TENANT, isActive: true, deletedAt: null }
  const flush = jest.fn().mockResolvedValue(undefined)
  let inTransaction = false
  const em = {
    create: jest.fn((_Entity: unknown, data: Record<string, unknown>) => {
      const row = { id: `key-${created.length + 1}`, deletedAt: null, ...data }
      created.push(row)
      return row
    }),
    persist: jest.fn(() => ({ flush })),
    flush,
    find: jest.fn(async () => []),
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      const record: Record<string, unknown> | null = entity === User ? owner : entity === Tenant ? tenant : entity === ApiKey ? created[0] ?? null : null
      if (!record) return null
      return Object.entries(where).every(([field, value]) => record[field] === value) ? record : null
    }),
    isInTransaction: () => inTransaction,
    begin: jest.fn(async () => { inTransaction = true }),
    commit: jest.fn(async () => { inTransaction = false }),
    rollback: jest.fn(async () => { inTransaction = false }),
  }
  return { em, created, owner, tenant }
}

/** Round-trip a freshly minted session key through storage and back out again. */
async function roundTrip(): Promise<{ stored: unknown; recovered: string | null }> {
  const { em, created } = buildEm()
  await createSessionApiKey(em as never, {
    sessionToken: 'sess_alice',
    userId: 'user-alice',
    userRoles: ['admin'],
    tenantId: TENANT,
    organizationId: 'org-1',
  })
  const row = created[0]
  const result = await findSessionApiKeyWithSecret(em as never, 'sess_alice')
  return { stored: row.sessionSecretEncrypted, recovered: result?.secret ?? null }
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(jest.requireActual('@open-mercato/shared/lib/encryption/kms') as typeof import('@open-mercato/shared/lib/encryption/kms'))
    .resetKmsServiceForTests()
})

afterEach(() => {
  if (previousToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
  else process.env.TENANT_DATA_ENCRYPTION = previousToggle
})

describe('session secret storage', () => {
  it.each(['user-alice', null])('persists an explicit delegated owner without binding ordinary machine keys (%s)', async (ownerId) => {
    const { em, created } = buildEm()
    await createApiKey(em as never, {
      name: 'MCP key', tenantId: TENANT, roles: ['role-a'],
      createdBy: 'user-alice', ...(ownerId ? { sessionUserId: ownerId } : {}),
    })
    expect(created[0].sessionUserId).toBe(ownerId)
  })

  it('seals the secret when encryption is active', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    mockKms(generateDek())

    const { stored, recovered } = await roundTrip()

    expect(looksLikeEncryptedPayload(stored)).toBe(true)
    expect(recovered).toEqual(expect.any(String))
    expect(recovered).not.toEqual(stored)
  })

  it('round-trips the secret in the clear when the operator disabled encryption', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    mockKms(null)

    const { stored, recovered } = await roundTrip()

    expect(stored).toEqual(expect.any(String))
    expect(looksLikeEncryptedPayload(stored)).toBe(false)
    expect(recovered).toBe(stored)
  })

  it('still refuses to store a secret in the clear when the KMS is merely unreachable', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    mockKms(null)

    const { stored, recovered } = await roundTrip()

    // A Vault outage must not silently downgrade a secret nobody asked to store in plaintext.
    expect(stored).toBeNull()
    expect(recovered).toBeNull()
  })

  it('gives up honestly on a secret sealed before the toggle was flipped off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    mockKms(generateDek())
    const { em, created } = buildEm()
    await createSessionApiKey(em as never, {
      sessionToken: 'sess_alice',
      userId: 'user-alice',
      userRoles: ['admin'],
      tenantId: TENANT,
      organizationId: 'org-1',
    })
    const sealed = created[0]

    process.env.TENANT_DATA_ENCRYPTION = 'no'
    mockKms(null)
    expect(sealed.sessionSecretEncrypted).toEqual(expect.any(String))

    // Handing the envelope back as if it were the secret would authenticate nothing and look like
    // a wrong password; null at least routes the caller to re-issue the session key.
    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice')).resolves.toBeNull()
  })

  it('recovers a secret written in the clear after encryption is switched back on', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    mockKms(null)
    const { em, created } = buildEm()
    await createSessionApiKey(em as never, {
      sessionToken: 'sess_alice',
      userId: 'user-alice',
      userRoles: ['admin'],
      tenantId: TENANT,
      organizationId: 'org-1',
    })
    const plaintext = created[0].sessionSecretEncrypted

    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    mockKms(generateDek())

    // The mirror of the case above. `decryptWithAesGcm` reads plaintext as a malformed envelope and
    // returns null, so without a shape check the flip would break every live session rather than
    // only the ones sealed under the old setting.
    const result = await findSessionApiKeyWithSecret(em as never, 'sess_alice')
    expect(result?.secret).toBe(plaintext)
  })
})

describe('session secret with the process KMS', () => {
  it('seals and recovers through the KMS it is handed, without building one per call', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const dek = generateDek()
    const getTenantDek = jest.fn(async (tenantId: string) => ({ tenantId, key: dek, fetchedAt: Date.now() }))
    const kms = { isHealthy: () => true, getTenantDek, createTenantDek: getTenantDek }
    const { em, created } = buildEm()

    await createSessionApiKey(em as never, {
      sessionToken: 'sess_alice',
      userId: 'user-alice',
      userRoles: ['admin'],
      tenantId: TENANT,
      organizationId: 'org-1',
    }, { kms })
    const result = await findSessionApiKeyWithSecret(em as never, 'sess_alice', { kms })

    expect(getTenantDek).toHaveBeenCalledTimes(2)
    expect(looksLikeEncryptedPayload(created[0].sessionSecretEncrypted)).toBe(true)
    expect(result?.secret).toEqual(expect.any(String))
    expect(result?.secret).not.toEqual(created[0].sessionSecretEncrypted)
  })
})

describe('session secret through a Vault outage on the process KMS', () => {
  const actualKms = jest.requireActual('@open-mercato/shared/lib/encryption/kms') as typeof import('@open-mercato/shared/lib/encryption/kms')
  const originalFetch = globalThis.fetch
  const envKeys = ['VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_RECOVERY_COOLDOWN_MS', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY'] as const
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))

  afterEach(() => {
    ;(globalThis as { fetch?: typeof fetch }).fetch = originalFetch
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key]
      else process.env[key] = previousEnv[key]
    }
  })

  function stubVault(tenantKey: string) {
    const fetchMock = jest.fn(async (url: string) => {
      if (url.endsWith(`tenant_key_${TENANT}`)) {
        return { ok: true, status: 200, json: async () => ({ data: { data: { key: tenantKey } } }) }
      }
      return { ok: false, status: 503, json: async () => ({}) }
    })
    ;(globalThis as { fetch?: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
    return fetchMock
  }

  it.each([
    ['with a derived-key fallback', 'fallback-secret-for-outage-test'],
    ['with Vault only', null],
  ])('recovers a Vault-sealed secret after a transient Vault failure opens the breaker (%s)', async (_label, fallbackSecret) => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'token'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = String(60 * 60 * 1000)
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    if (fallbackSecret) process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = fallbackSecret
    else delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    const fetchMock = stubVault(generateDek())
    const kms = actualKms.createKmsService()
    const { em } = buildEm()

    const { secret } = await createSessionApiKey(em as never, {
      sessionToken: 'sess_alice',
      userId: 'user-alice',
      userRoles: ['admin'],
      tenantId: TENANT,
      organizationId: 'org-1',
    }, { kms })
    await kms.getTenantDek('tenant-whose-read-fails')
    const vaultReadsBeforeLookup = fetchMock.mock.calls.length

    const result = await findSessionApiKeyWithSecret(em as never, 'sess_alice', { kms })

    expect(result?.secret).toBe(secret)
    expect(fetchMock.mock.calls.length).toBe(vaultReadsBeforeLookup)
  })

  it.each([
    ['with a derived-key fallback', 'fallback-secret-for-cold-cache-test'],
    ['with Vault only', undefined],
  ])('sends no Vault read for a session from another process while the process KMS cools down (%s)', async (_label, fallbackSecret) => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'token'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = String(60 * 60 * 1000)
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    if (fallbackSecret) process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = fallbackSecret
    else delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    const fetchMock = stubVault(generateDek())
    mockCreateKmsService.mockImplementation(actualKms.createKmsService)
    const { em } = buildEm()
    await createSessionApiKey(em as never, {
      sessionToken: 'sess_alice',
      userId: 'user-alice',
      userRoles: ['admin'],
      tenantId: TENANT,
      organizationId: 'org-1',
    })
    actualKms.resetKmsServiceForTests()
    ;(jest.requireActual('@open-mercato/shared/lib/encryption/tenantDataEncryptionService') as typeof import('@open-mercato/shared/lib/encryption/tenantDataEncryptionService'))
      .TenantDataEncryptionService.resetProcessKeyCachesForTests()
    const kms = actualKms.createKmsService()
    await kms.getTenantDek('tenant-whose-read-fails')
    const vaultReadsBeforeLookup = fetchMock.mock.calls.length

    const duringCooldown = await lookupSessionApiKeyWithSecret(em as never, 'sess_alice', { kms, retryWithFreshKms: true })

    expect(duringCooldown).toEqual({ status: 'unavailable', reason: 'key-unavailable' })
    expect(fetchMock.mock.calls.length).toBe(vaultReadsBeforeLookup)
  })
})

describe('session secret through the encryption service (D55)', () => {
  const actualKms = jest.requireActual('@open-mercato/shared/lib/encryption/kms') as typeof import('@open-mercato/shared/lib/encryption/kms')
  const { TenantDataEncryptionService } = jest.requireActual(
    '@open-mercato/shared/lib/encryption/tenantDataEncryptionService',
  ) as typeof import('@open-mercato/shared/lib/encryption/tenantDataEncryptionService')
  const originalFetch = globalThis.fetch
  const envKeys = ['VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_RECOVERY_COOLDOWN_MS', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY'] as const
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  const sessionInput = {
    sessionToken: 'sess_alice',
    userId: 'user-alice',
    userRoles: ['admin'],
    tenantId: TENANT,
    organizationId: 'org-1',
  }

  function forgetProcessWideKey(): void {
    new TenantDataEncryptionService({} as never, {
      kms: { isHealthy: () => false, getTenantDek: async () => null, createTenantDek: async () => null },
      defaultEncryptionMaps: [],
    }).invalidateDek(TENANT)
  }

  beforeEach(() => {
    forgetProcessWideKey()
  })

  afterEach(() => {
    ;(globalThis as { fetch?: typeof fetch }).fetch = originalFetch
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key]
      else process.env[key] = previousEnv[key]
    }
    forgetProcessWideKey()
  })

  it('seals with the service write key for a secret and builds no KMS for the write', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const dek = generateDek()
    const requireWriteDek = jest.fn(async (tenantId: string | null | undefined) =>
      tenantId ? { tenantId, key: dek, fetchedAt: Date.now() } : null)
    const { em, created } = buildEm()

    const { secret } = await createSessionApiKey(em as never, sessionInput, { encryptionService: { requireWriteDek } })

    expect(requireWriteDek).toHaveBeenCalledWith(TENANT, { secret: true })
    expect(mockCreateKmsService).not.toHaveBeenCalled()
    expect(aes.decryptWithAesGcm(String(created[0].sessionSecretEncrypted), dek)).toBe(secret)
  })

  it('seals through the D42 bridge for a getDek/createDek-only replacement service', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const dek = generateDek()
    const getDek = jest.fn(async () => null)
    const createDek = jest.fn(async (tenantId: string) => ({ tenantId, key: dek, fetchedAt: Date.now() }))
    const { em, created } = buildEm()

    const { secret } = await createSessionApiKey(em as never, sessionInput, { encryptionService: { getDek, createDek } })

    expect(getDek).toHaveBeenCalledWith(TENANT)
    expect(createDek).toHaveBeenCalledWith(TENANT)
    expect(mockCreateKmsService).not.toHaveBeenCalled()
    expect(created[0].sessionSecretEncrypted).not.toBeNull()
    expect(aes.decryptWithAesGcm(String(created[0].sessionSecretEncrypted), dek)).toBe(secret)
  })

  it('stores no secret instead of failing the create when the service has no key', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const requireWriteDek = jest.fn(async () => {
      throw new EncryptionUnavailableError({ retryAfterSeconds: 30 })
    })
    const { em, created } = buildEm()
    const reported = jest.spyOn(telemetryRuntime, 'reportTelemetryError')

    try {
      await createSessionApiKey(em as never, sessionInput, { encryptionService: { requireWriteDek } })

      expect(created[0].sessionSecretEncrypted).toBeNull()
      expect(reported).toHaveBeenCalledWith(
        expect.any(EncryptionUnavailableError),
        expect.objectContaining({ module: 'api_keys', code: 'api_keys.session_secret_key_unavailable' }),
      )
    } finally {
      reported.mockRestore()
    }
  })

  it('stores the secret as is without asking the service while encryption is off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const requireWriteDek = jest.fn(async () => null)
    const { em, created } = buildEm()

    const { secret } = await createSessionApiKey(em as never, sessionInput, { encryptionService: { requireWriteDek } })

    expect(requireWriteDek).not.toHaveBeenCalled()
    expect(created[0].sessionSecretEncrypted).toBe(secret)
  })

  it('seals a session during a Vault outage with the key the process holds, with a new KmsService per request', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'token'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = String(60 * 60 * 1000)
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    const vaultKey = generateDek()
    const requestService = () => {
      actualKms.resetKmsServiceForTests()
      return new TenantDataEncryptionService({} as never, {
        kms: actualKms.createKmsService(),
        defaultEncryptionMaps: [],
      })
    }
    ;(globalThis as { fetch?: typeof fetch }).fetch = jest.fn(async (url: string) => (url.endsWith(`tenant_key_${TENANT}`)
      ? { ok: true, status: 200, json: async () => ({ data: { data: { key: vaultKey } } }) }
      : { ok: false, status: 404, json: async () => ({}) })) as unknown as typeof fetch
    await createSessionApiKey(buildEm().em as never, sessionInput, { encryptionService: requestService() })

    const outageFetch = jest.fn(async () => {
      throw new Error('[internal] vault unreachable')
    })
    ;(globalThis as { fetch?: typeof fetch }).fetch = outageFetch as unknown as typeof fetch
    const { em, created } = buildEm()
    const { secret } = await createSessionApiKey(em as never, sessionInput, { encryptionService: requestService() })

    expect(aes.decryptWithAesGcm(String(created[0].sessionSecretEncrypted), vaultKey)).toBe(secret)
    expect(outageFetch).not.toHaveBeenCalled()
  })
})

describe('session secret read keys', () => {
  const actualKms = jest.requireActual('@open-mercato/shared/lib/encryption/kms') as typeof import('@open-mercato/shared/lib/encryption/kms')
  const originalFetch = globalThis.fetch
  const envKeys = ['VAULT_ADDR', 'VAULT_TOKEN', 'VAULT_RECOVERY_COOLDOWN_MS', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY', 'TENANT_DATA_ENCRYPTION_KEY'] as const
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))

  afterEach(() => {
    ;(globalThis as { fetch?: typeof fetch }).fetch = originalFetch
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key]
      else process.env[key] = previousEnv[key]
    }
  })

  function configureVaultWithFallback() {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.VAULT_ADDR = 'http://vault.test'
    process.env.VAULT_TOKEN = 'token'
    process.env.VAULT_RECOVERY_COOLDOWN_MS = String(60 * 60 * 1000)
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'fallback-secret-for-read-keys-test'
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
  }

  function setVault(tenantKey: string | null) {
    ;(globalThis as { fetch?: typeof fetch }).fetch = jest.fn(async (url: string) => {
      if (tenantKey && url.endsWith(`tenant_key_${TENANT}`)) {
        return { ok: true, status: 200, json: async () => ({ data: { data: { key: tenantKey } } }) }
      }
      return { ok: false, status: 503, json: async () => ({}) }
    }) as unknown as typeof fetch
  }

  async function mintSessionKey(kms: KmsService) {
    const fixture = buildEm()
    const { secret } = await createSessionApiKey(fixture.em as never, {
      sessionToken: 'sess_alice',
      userId: 'user-alice',
      userRoles: ['admin'],
      tenantId: TENANT,
      organizationId: 'org-1',
    }, { kms })
    return { ...fixture, secret }
  }

  it.each([
    ['sealed with the Vault key', true],
    ['sealed with the derived key before Phase 3', false],
  ])('reads back a secret %s once Vault is up, without rewriting it', async (_label, vaultUpAtWrite) => {
    configureVaultWithFallback()
    const vaultKey = generateDek()
    setVault(vaultUpAtWrite ? vaultKey : null)
    const writeKms = vaultUpAtWrite
      ? actualKms.createKmsService()
      : actualKms.createDerivedKeyKmsService(String(process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY))
    const { em, created, secret } = await mintSessionKey(writeKms)
    const stored = created[0].sessionSecretEncrypted
    expect(looksLikeEncryptedPayload(stored)).toBe(true)
    expect(aes.decryptWithAesGcm(stored as string, vaultKey)).toBe(vaultUpAtWrite ? secret : null)

    setVault(vaultKey)
    em.persist.mockClear()
    em.flush.mockClear()
    const result = await findSessionApiKeyWithSecret(em as never, 'sess_alice', { kms: actualKms.createKmsService() })

    expect(result?.secret).toBe(secret)
    expect(created[0].sessionSecretEncrypted).toBe(stored)
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('stores no session secret when it is opened during a Vault+fallback outage, and the session answers unavailable (D59)', async () => {
    configureVaultWithFallback()
    setVault(null)
    const { em, created } = await mintSessionKey(actualKms.createKmsService())
    expect(created[0].sessionSecretEncrypted ?? null).toBeNull()
    await expect(lookupSessionApiKeyWithSecret(em as never, 'sess_alice', { kms: actualKms.createKmsService() }))
      .resolves.toEqual({ status: 'unavailable', reason: 'secret-missing' })
  })

  it.each([
    ['getTenantReadDeks', { getTenantReadDeks: async () => { throw new Error('[internal] vault exploded') } }],
    ['getTenantDek', {}],
  ])('answers null when the key lookup (%s) throws', async (_label, members) => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const dek = generateDek()
    const { em } = await mintSessionKey({
      isHealthy: () => true,
      getTenantDek: async (tenantId: string) => ({ tenantId, key: dek, fetchedAt: Date.now() }),
      createTenantDek: async () => null,
    })
    const throwingKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => { throw new Error('[internal] vault exploded') },
      createTenantDek: async () => { throw new Error('[internal] vault exploded') },
      ...members,
    }

    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice', { kms: throwingKms })).resolves.toBeNull()
    await expect(lookupSessionApiKeyWithSecret(em as never, 'sess_alice', { kms: throwingKms }))
      .resolves.toEqual({ status: 'unavailable', reason: 'key-unavailable' })
  })
})

describe('session key lookup reasons', () => {
  const unavailable = { status: 'unavailable', reason: 'key-unavailable' }

  function kmsWith(key: string | null, members: Partial<KmsService> = {}): KmsService {
    const dek = async (tenantId: string) => (key ? { tenantId, key, fetchedAt: Date.now() } : null)
    return { isHealthy: () => Boolean(key), getTenantDek: dek, createTenantDek: dek, ...members }
  }

  async function mint(kms: KmsService) {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const fixture = buildEm()
    await createSessionApiKey(fixture.em as never, {
      sessionToken: 'sess_alice', userId: 'user-alice', userRoles: ['admin'],
      tenantId: TENANT, organizationId: 'org-1',
    }, { kms })
    return fixture
  }

  const lookup = (em: unknown, kms: KmsService) =>
    lookupSessionApiKeyWithSecret(em as never, 'sess_alice', { kms })

  it('is unavailable for a cold cache with an unreachable KMS', async () => {
    const { em } = await mint(kmsWith(generateDek()))

    await expect(lookup(em, kmsWith(null))).resolves.toEqual(unavailable)
  })

  it('is unavailable when only a fallback key is readable and it does not open the secret', async () => {
    const { em } = await mint(kmsWith(generateDek()))
    const fallbackOnly = kmsWith(generateDek(), { getCachedTenantDek: () => null })
    fallbackOnly.getTenantReadDeks = async (tenantId) => [(await fallbackOnly.getTenantDek(tenantId))!]

    await expect(lookup(em, fallbackOnly)).resolves.toEqual(unavailable)
  })

  it.each([
    ['the KMS has a single key', {}],
    ['the read-key listing is complete', { readKeyListingIsComplete: true, getTenantReadDeks: async () => [{ tenantId: TENANT, key: generateDek(), fetchedAt: 0 }] }],
  ])('is rejected when the current key is in hand and does not open the secret (%s)', async (_label, members) => {
    const { em } = await mint(kmsWith(generateDek()))

    await expect(lookup(em, kmsWith(generateDek(), members))).resolves.toEqual({ status: 'rejected' })
  })

  it('says the secret is missing while the key that should have sealed it is still unreachable', async () => {
    const { em, created } = await mint(kmsWith(null))
    expect(created[0].sessionSecretEncrypted).toBeNull()

    await expect(lookup(em, kmsWith(null))).resolves.toEqual({ status: 'unavailable', reason: 'secret-missing' })
    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice', { kms: kmsWith(null) })).resolves.toBeNull()
    await expect(lookup(em, kmsWith(generateDek()))).resolves.toEqual({ status: 'rejected' })
  })

  it('returns null from the legacy lookup without probing KMS when the stored secret is missing', async () => {
    const { em } = await mint(kmsWith(null))
    const isHealthy = jest.fn(() => {
      throw new EncryptionUnavailableError()
    })

    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice', {
      kms: kmsWith(null, { isHealthy }),
    })).resolves.toBeNull()
    expect(isHealthy).not.toHaveBeenCalled()
  })

  it('rejects a missing secret whose owner is gone even while the key is unreachable', async () => {
    const { em, owner } = await mint(kmsWith(null))
    owner.isConfirmed = false

    await expect(lookup(em, kmsWith(null))).resolves.toEqual({ status: 'rejected' })
  })

  it.each([
    ['an encryption outage', new EncryptionUnavailableError(), { status: 'unavailable', reason: 'secret-missing' }],
    ['any other error', new Error('[internal] database unavailable'), { status: 'rejected' }],
  ])('handles an owner check that fails with %s on a key without a secret', async (_label, error, expected) => {
    const { em } = await mint(kmsWith(null))
    em.findOne.mockImplementation(async (entity: unknown) => {
      if (entity === User) throw error
      return entity === ApiKey ? { id: 'key-1', tenantId: TENANT, organizationId: 'org-1', sessionUserId: 'user-alice' } : null
    })

    await expect(lookup(em, kmsWith(null))).resolves.toEqual(expected)
  })

  it('rejects unknown, expired and ownerless keys while the KMS is unreachable', async () => {
    const dek = generateDek()
    const unknown = buildEm()
    await expect(lookup(unknown.em, kmsWith(null))).resolves.toEqual({ status: 'rejected' })

    const expired = await mint(kmsWith(dek))
    expired.created[0].expiresAt = new Date(Date.now() - 1000)
    await expect(lookup(expired.em, kmsWith(null))).resolves.toEqual({ status: 'rejected' })

    const ownerGone = await mint(kmsWith(dek))
    ownerGone.owner.isConfirmed = false
    await expect(lookup(ownerGone.em, kmsWith(null))).resolves.toEqual({ status: 'rejected' })
  })
})

describe('session secret owner eligibility', () => {
  async function fixture() {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    mockKms(generateDek())
    const fixture = buildEm()
    await createSessionApiKey(fixture.em as never, {
      sessionToken: 'sess_alice', userId: 'user-alice', userRoles: ['admin'],
      tenantId: TENANT, organizationId: 'org-1',
    })
    mockDecryptWithAesGcm.mockClear()
    return fixture
  }

  it.each([
    ['deactivated', { isConfirmed: false }],
    ['deleted', { deletedAt: new Date() }],
    ['another tenant', { tenantId: 'tenant-2' }],
    ['another organization', { organizationId: 'org-2' }],
  ])('denies an owner who is %s before touching the secret', async (_label, changes) => {
    const { em, owner } = await fixture()
    Object.assign(owner, changes)
    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice')).resolves.toBeNull()
    expect(mockDecryptWithAesGcm).not.toHaveBeenCalled()
  })

  it.each([null, '', '  ', 'missing-owner'])('denies a missing owner (%s) without creator fallback', async (ownerId) => {
    const { em, created } = await fixture()
    created[0].sessionUserId = ownerId
    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice')).resolves.toBeNull()
    expect(mockDecryptWithAesGcm).not.toHaveBeenCalled()
  })

  it.each([
    ['inactive', { isActive: false }],
    ['deleted', { deletedAt: new Date() }],
    ['missing', { id: 'tenant-2' }],
  ])('denies an %s tenant before decrypting', async (_label, changes) => {
    const { em, tenant } = await fixture()
    Object.assign(tenant, changes)
    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice')).resolves.toBeNull()
    expect(mockDecryptWithAesGcm).not.toHaveBeenCalled()
  })

  it('rechecks live owner and tenant state after a successful recovery on the same EM', async () => {
    const { em, owner } = await fixture()
    expect(await findSessionApiKeyWithSecret(em as never, 'sess_alice')).not.toBeNull()
    expect(em.findOne).toHaveBeenCalledWith(User, {
      id: owner.id, tenantId: TENANT, organizationId: 'org-1', isConfirmed: true, deletedAt: null,
    }, { refresh: true })
    expect(em.findOne).toHaveBeenCalledWith(Tenant, {
      id: TENANT, isActive: true, deletedAt: null,
    }, { refresh: true })
    owner.isConfirmed = false
    mockDecryptWithAesGcm.mockClear()
    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice')).resolves.toBeNull()
    expect(mockDecryptWithAesGcm).not.toHaveBeenCalled()
  })

  it('propagates an unavailable owner lookup without decrypting', async () => {
    const { em, created } = await fixture()
    em.findOne.mockImplementation(async (entity) => {
      if (entity === ApiKey) return created[0]
      throw new Error('[internal] database unavailable')
    })
    await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice')).rejects.toThrow('database unavailable')
    expect(mockDecryptWithAesGcm).not.toHaveBeenCalled()
  })

  it('denies recovery before decrypting when a registered session-owner eligibility checker rejects (e.g. SSO deactivation)', async () => {
    const {
      registerSessionOwnerEligibilityChecker,
      resetSessionOwnerEligibilityCheckersForTests,
    } = await import('@open-mercato/shared/lib/auth/sessionOwnerEligibility')
    try {
      const { em, owner } = await fixture()
      const checker = jest.fn(async () => false)
      registerSessionOwnerEligibilityChecker('sso', checker)

      await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice')).resolves.toBeNull()
      await expect(lookupSessionApiKeyWithSecret(em as never, 'sess_alice')).resolves.toEqual({ status: 'rejected' })
      expect(checker).toHaveBeenCalledWith(em, {
        userId: owner.id,
        tenantId: TENANT,
        organizationId: 'org-1',
      })
      expect(mockDecryptWithAesGcm).not.toHaveBeenCalled()
    } finally {
      resetSessionOwnerEligibilityCheckersForTests()
    }
  })

  it('propagates an eligibility checker error without decrypting', async () => {
    const {
      registerSessionOwnerEligibilityChecker,
      resetSessionOwnerEligibilityCheckersForTests,
    } = await import('@open-mercato/shared/lib/auth/sessionOwnerEligibility')
    try {
      const { em } = await fixture()
      registerSessionOwnerEligibilityChecker('sso', async () => {
        throw new Error('[internal] sso lookup unavailable')
      })

      await expect(findSessionApiKeyWithSecret(em as never, 'sess_alice')).rejects.toThrow('sso lookup unavailable')
      expect(mockDecryptWithAesGcm).not.toHaveBeenCalled()
    } finally {
      resetSessionOwnerEligibilityCheckersForTests()
    }
  })
})
