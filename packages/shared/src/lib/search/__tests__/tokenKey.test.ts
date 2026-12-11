import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerTelemetryRuntime, type TelemetryRuntime } from '../../telemetry/runtime'
import { TenantDataEncryptionService } from '../../encryption/tenantDataEncryptionService'
import {
  assertSearchTokenKeyConfigured,
  clearSearchTokenKeyCache,
  deriveSearchTokenKey,
  deriveSearchTokenKeySet,
  deriveSearchTokenKeyVersion,
  hashSearchToken,
  hashSearchTokenCandidates,
  resolveSearchTokenReadKeys,
  resolveSearchTokenReadKeySets,
  resolveSearchTokenWriteKey,
  resolveSearchTokenWriteKeySet,
  SEARCH_TOKEN_ENCRYPTED_HKDF_INFO,
  SEARCH_TOKEN_HKDF_INFO,
  SEARCH_TOKEN_KEY_CACHE_TTL_MS,
  SEARCH_TOKEN_SYSTEM_KEY_ID,
  SearchTokenKeyConfigurationError,
} from '../tokenKey'
import {
  createDerivedKeyKmsService,
  createKmsService,
  deriveTenantDekWithSecret,
  NoopKmsService,
  notifyDekInvalidated,
  resetKmsServiceForTests,
  type KmsService,
  type TenantDek,
} from '../../encryption/kms'
import { EncryptionUnavailableError } from '../../encryption/encryptionUnavailableError'
import { hashToken } from '../tokenize'
import { resolveSearchConfig } from '../config'

const INT64_MIN = -(1n << 63n)
const INT64_MAX = (1n << 63n) - 1n

const ENV_KEYS = [
  'TENANT_DATA_ENCRYPTION',
  'TENANT_DATA_ENCRYPTION_KEY',
  'TENANT_DATA_ENCRYPTION_FALLBACK_KEY',
  'TENANT_DATA_ENCRYPTION_OLD_KEY',
  'OM_ENCRYPTION_UNAVAILABLE_POLICY',
  'OM_SEARCH_TOKEN_INSTANCE_KEY',
  'OM_SEARCH_TOKEN_OLD_INSTANCE_KEY',
  'LOOKUP_HASH_PEPPER',
  'LOOKUP_HASH_OLD_PEPPER',
  'ALLOW_DERIVED_KMS_FALLBACK',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'OM_KMS_DRIVER',
] as const

const savedEnv: Record<string, string | undefined> = {}

function makeDek(tenantId: string, byteFill: number): TenantDek {
  return {
    tenantId,
    key: Buffer.alloc(32, byteFill).toString('base64'),
    fetchedAt: Date.now(),
  }
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  clearSearchTokenKeyCache()
  resetKmsServiceForTests()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  clearSearchTokenKeyCache()
  resetKmsServiceForTests()
})

describe('search tokenKey cryptographic primitives', () => {
  it('derives dedicated HKDF keys distinct from raw DEK and isolates tenants and global scope', () => {
    const dek = Buffer.alloc(32, 0x42)
    const tenantA = deriveSearchTokenKey(dek, { tenantId: '11111111-1111-4111-8111-111111111111' })
    const tenantB = deriveSearchTokenKey(dek, { tenantId: '22222222-2222-4222-8222-222222222222' })
    const globalScope = deriveSearchTokenKey(dek, { tenantId: null })

    expect(tenantA.key.length).toBe(32)
    expect(tenantA.key.equals(dek)).toBe(false)
    expect(tenantA.key.equals(tenantB.key)).toBe(false)
    expect(tenantA.key.equals(globalScope.key)).toBe(false)
    expect(tenantA.scope).toBe('tenant')
    expect(globalScope.scope).toBe('instance')

    const hashA1 = hashSearchToken('alice', tenantA)
    const hashA2 = hashSearchToken('alice', tenantA)
    const hashB = hashSearchToken('alice', tenantB)
    const hashGlobal = hashSearchToken('alice', globalScope)

    expect(hashA1).toEqual(hashA2)
    expect(hashA1.hash).not.toBe(hashB.hash)
    expect(hashA1.hash).not.toBe(hashGlobal.hash)
    expect(hashB.hash).not.toBe(hashGlobal.hash)

    // Different installation keys with same tenant produce different hashes
    const otherInstall = deriveSearchTokenKey(Buffer.alloc(32, 0x99), {
      tenantId: '11111111-1111-4111-8111-111111111111',
    })
    expect(hashSearchToken('alice', otherInstall).hash).not.toBe(hashA1.hash)
  })

  it('produces valid positive int2 key_version in 1..32767 and lossless signed int8 decimal strings', () => {
    for (let index = 1; index <= 64; index += 1) {
      const derived = deriveSearchTokenKey(crypto.createHash('sha256').update(`seed-${index}`).digest(), {
        tenantId: `tenant-${index}`,
      })
      expect(Number.isInteger(derived.keyVersion)).toBe(true)
      expect(derived.keyVersion).toBeGreaterThanOrEqual(1)
      expect(derived.keyVersion).toBeLessThanOrEqual(32767)
      expect(deriveSearchTokenKeyVersion(derived.key)).toBe(derived.keyVersion)

      const hashed = hashSearchToken(`token-${index}`, derived)
      expect(hashed.hash).toMatch(/^-?\d+$/)
      const parsed = BigInt(hashed.hash)
      expect(parsed).toBeGreaterThanOrEqual(INT64_MIN)
      expect(parsed).toBeLessThanOrEqual(INT64_MAX)
      expect(parsed.toString()).toBe(hashed.hash)
    }
    expect(SEARCH_TOKEN_KEY_CACHE_TTL_MS).toBe(15 * 60 * 1000)
  })

  it('has 0 collisions across 250,000 distinct tokens under HMAC-SHA256 -> int8', () => {
    const material = deriveSearchTokenKey(Buffer.alloc(32, 0x7a), { tenantId: 'bench-tenant' })
    const seen = new Set<string>()
    let sawNegative = false
    let sawBeyondSafeJsInt = false

    for (let index = 0; index < 250_000; index += 1) {
      const { hash } = hashSearchToken(`vocab_${index}`, material)
      seen.add(hash)
      if (hash.startsWith('-')) sawNegative = true
      const numeric = BigInt(hash)
      if (numeric > BigInt(Number.MAX_SAFE_INTEGER) || numeric < BigInt(Number.MIN_SAFE_INTEGER)) {
        sawBeyondSafeJsInt = true
      }
    }

    expect(seen.size).toBe(250_000)
    expect(sawNegative).toBe(true)
    expect(sawBeyondSafeJsInt).toBe(true)
  })

  it('reduces offline dictionary reversal without tenant key from 100% (legacy) to 0%', () => {
    const victimKey = deriveSearchTokenKey(crypto.randomBytes(32), { tenantId: 'victim-tenant' })
    const attackerKey = deriveSearchTokenKey(crypto.randomBytes(32), { tenantId: 'victim-tenant' })
    const legacyConfig = resolveSearchConfig()

    const dictionary: string[] = []
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
    for (let index = 0; index < 1_000; index += 1) {
      const a = alphabet[index % alphabet.length]
      const b = alphabet[Math.floor(index / alphabet.length) % alphabet.length]
      const c = alphabet[Math.floor(index / (alphabet.length * alphabet.length)) % alphabet.length]
      dictionary.push(`${a}${b}${c}`)
    }
    const piiWords = ['alice', 'smith', 'invoice', 'secret', 'billing', 'berlin', 'warsaw', 'london']
    const corpus = [...dictionary, ...piiWords]

    const victimKeyedHashes = new Set(corpus.map((word) => hashSearchToken(word, victimKey).hash))
    const victimLegacyHashes = new Set(corpus.map((word) => hashToken(word, legacyConfig)))

    let decodedKeyed = 0
    let decodedLegacy = 0
    for (const candidate of corpus) {
      if (victimKeyedHashes.has(hashSearchToken(candidate, attackerKey).hash)) decodedKeyed += 1
      if (victimLegacyHashes.has(hashToken(candidate, legacyConfig))) decodedLegacy += 1
    }

    expect(decodedLegacy).toBe(corpus.length)
    expect(decodedKeyed).toBe(0)
  })
})

describe('search tokenKey dual-read rotation and word-slot matching', () => {
  it('computes per-word candidate hashes and prevents mixed-key partial-word false positives', () => {
    const oldKey = deriveSearchTokenKey(Buffer.alloc(32, 0x11), { tenantId: 't1' })
    const newKey = deriveSearchTokenKey(Buffer.alloc(32, 0x22), { tenantId: 't1' })
    const { allHashes, hashesByWord } = hashSearchTokenCandidates(['discuss', 'pricing'], [newKey, oldKey])

    expect(hashesByWord).toHaveLength(2)
    expect(hashesByWord[0]).toHaveLength(2)
    expect(hashesByWord[1]).toHaveLength(2)
    expect(allHashes).toHaveLength(4)

    const countMatchedWordSlots = (entityHashes: Set<string>): number =>
      hashesByWord.filter((wordHashes) => wordHashes.some((hash) => entityHashes.has(hash))).length

    // Entity indexed entirely under old key -> matches
    const oldEntity = new Set([hashSearchToken('discuss', oldKey).hash, hashSearchToken('pricing', oldKey).hash])
    expect(countMatchedWordSlots(oldEntity)).toBe(2)

    // Entity indexed entirely under new key -> matches
    const newEntity = new Set([hashSearchToken('discuss', newKey).hash, hashSearchToken('pricing', newKey).hash])
    expect(countMatchedWordSlots(newEntity)).toBe(2)

    // Entity with mixed keys across the two words -> matches
    const mixedEntity = new Set([hashSearchToken('discuss', oldKey).hash, hashSearchToken('pricing', newKey).hash])
    expect(countMatchedWordSlots(mixedEntity)).toBe(2)

    // Anti-false-positive: entity holding BOTH old and new hashes of word 0, missing word 1
    // Naive count(distinct token_hash) >= 2 would falsely match; word-slot check yields 1 < 2!
    const falsePositiveCandidate = new Set([
      hashSearchToken('discuss', oldKey).hash,
      hashSearchToken('discuss', newKey).hash,
    ])
    expect(countMatchedWordSlots(falsePositiveCandidate)).toBe(1)

    // After retiring old key, only new-key rows match
    const retired = hashSearchTokenCandidates(['discuss', 'pricing'], [newKey])
    const countRetiredSlots = (entityHashes: Set<string>): number =>
      retired.hashesByWord.filter((wordHashes) => wordHashes.some((hash) => entityHashes.has(hash))).length
    expect(countRetiredSlots(oldEntity)).toBe(0)
    expect(countRetiredSlots(newEntity)).toBe(2)
  })
})

describe('search tokenKey resolution, fail-closed KMS & invalidation', () => {
  it('keeps cached keys intact when callers zeroize returned buffers', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'test-instance-key'
    const scope = { tenantId: 'tenant-mutable' }
    const original = await resolveSearchTokenWriteKey(scope)
    const expectedHash = hashSearchToken('alpha', original)

    original.key.fill(0)
    const [readKey] = await resolveSearchTokenReadKeys(scope)
    expect(hashSearchToken('alpha', readKey)).toEqual(expectedHash)

    readKey.key.fill(0)
    const nextWrite = await resolveSearchTokenWriteKey(scope)
    expect(hashSearchToken('alpha', nextWrite)).toEqual(expectedHash)
  })

  it('enforces fail-closed startup check across KMS modes (never trusting NoopKmsService.isHealthy)', () => {
    // Encryption disabled + no env key -> must fail fast even though NoopKmsService.isHealthy() === true
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const noop = new NoopKmsService()
    expect(noop.isHealthy()).toBe(true)
    expect(() => assertSearchTokenKeyConfigured(noop)).toThrow(SearchTokenKeyConfigurationError)

    // Setting OM_SEARCH_TOKEN_INSTANCE_KEY satisfies disabled mode
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'instance-secret-1'
    expect(() => assertSearchTokenKeyConfigured(noop)).not.toThrow()
    delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY

    // LOOKUP_HASH_PEPPER also satisfies disabled mode
    process.env.LOOKUP_HASH_PEPPER = 'pepper-secret-1'
    expect(() => assertSearchTokenKeyConfigured(noop)).not.toThrow()
    delete process.env.LOOKUP_HASH_PEPPER

    // Encryption enabled + mode 'none' -> fails fast
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    expect(() => assertSearchTokenKeyConfigured(new NoopKmsService())).toThrow(SearchTokenKeyConfigurationError)

    // Misconfigured Vault (VAULT_ADDR set, VAULT_TOKEN empty) -> fails fast EVEN with env fallback key
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'fallback-secret'
    process.env.LOOKUP_HASH_PEPPER = 'pepper-secret'
    const misconfiguredVault: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault+env-fallback',
      isConfigured: () => false,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    expect(() => assertSearchTokenKeyConfigured(misconfiguredVault)).toThrow(SearchTokenKeyConfigurationError)

    // Custom KMS without describeMode -> accepted as 'custom' when configured
    const customKms: KmsService = {
      isHealthy: () => true,
      getTenantDek: async () => makeDek('t1', 0x33),
      createTenantDek: async () => makeDek('t1', 0x33),
    }
    expect(() => assertSearchTokenKeyConfigured(customKms)).not.toThrow()
  })

  it('refuses to disable keyed hashing under OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'

    const failingKms: KmsService = {
      isHealthy: () => false,
      describeMode: () => 'vault',
      resolveTenantWriteDek: async () => {
        throw new Error('vault unreachable')
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    await expect(
      resolveSearchTokenWriteKey({ tenantId: 'tenant-1' }, { kmsService: failingKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // Even if a custom encryptionService returns null on requireWriteDek, write key must still fail closed
    await expect(
      resolveSearchTokenWriteKey(
        { tenantId: 'tenant-1' },
        { encryptionService: { requireWriteDek: async () => null } },
      ),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('survives a transient KMS blip from warm cache, evicts through the encryption service, and fails closed when cold', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    let fail = false
    let currentDek = makeDek('tenant-warm', 0x55)

    const kms: KmsService = {
      isHealthy: () => !fail,
      describeMode: () => 'vault',
      resolveTenantWriteDek: async () => {
        if (fail) throw new Error('transient vault timeout')
        return currentDek
      },
      getTenantReadDeks: async () => {
        if (fail) throw new Error('transient vault timeout')
        return [currentDek]
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    // Warm the cache
    const first = await resolveSearchTokenWriteKey({ tenantId: 'tenant-warm' }, { kmsService: kms })
    expect(first.scope).toBe('tenant')

    // Transient KMS outage -> warm cache serves reads & writes
    fail = true
    const duringOutageWrite = await resolveSearchTokenWriteKey({ tenantId: 'tenant-warm' }, { kmsService: kms })
    const duringOutageRead = await resolveSearchTokenReadKeys({ tenantId: 'tenant-warm' }, { kmsService: kms })
    expect(duringOutageWrite.key.equals(first.key)).toBe(true)
    expect(duringOutageRead[0].key.equals(first.key)).toBe(true)
    duringOutageWrite.key.fill(0)
    duringOutageRead[0].key.fill(0)
    const nextWarmWrite = await resolveSearchTokenWriteKey({ tenantId: 'tenant-warm' }, { kmsService: kms })
    expect(nextWarmWrite.key.equals(first.key)).toBe(true)

    // Cold tenant during outage -> fails closed with 503 EncryptionUnavailableError
    await expect(
      resolveSearchTokenReadKeys({ tenantId: 'tenant-cold' }, { kmsService: kms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    const service = new TenantDataEncryptionService({} as EntityManager, { kms })
    service.invalidateDek('tenant-warm')
    await expect(
      resolveSearchTokenReadKeys({ tenantId: 'tenant-warm' }, { kmsService: kms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // Recovery with rotated DEK derives a new key immediately
    fail = false
    currentDek = makeDek('tenant-warm', 0x77)
    const rotated = await resolveSearchTokenWriteKey({ tenantId: 'tenant-warm' }, { kmsService: kms })
    expect(rotated.key.equals(first.key)).toBe(false)
  })

  it('resolves null-tenant keys mode-aware: fails closed on Vault without env fallthrough and honors LOOKUP_HASH_PEPPER before env fallback', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.LOOKUP_HASH_PEPPER = 'pepper-primary'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = 'fallback-secondary'

    // In env-key mode, LOOKUP_HASH_PEPPER takes precedence over TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    const envKms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'env-key',
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    const pepperKey = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: envKms })
    const expectedPepper = deriveSearchTokenKey(
      crypto.createHash('sha256').update('pepper-primary').digest(),
      { tenantId: null },
    )
    expect(pepperKey.key.equals(expectedPepper.key)).toBe(true)

    // In Vault mode returning null (e.g. VAULT_ADDR set without VAULT_TOKEN), MUST fail closed without falling through to env keys
    const vaultReturningNull: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault+env-fallback',
      isConfigured: () => false,
      resolveTenantWriteDek: async () => null,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    await expect(
      resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: vaultReturningNull }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // In Vault mode with configured system key, resolves SEARCH_TOKEN_SYSTEM_KEY_ID
    const requestedIds: string[] = []
    const vaultConfigured: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault',
      isConfigured: () => true,
      resolveTenantWriteDek: async (keyId) => {
        requestedIds.push(keyId)
        return makeDek(keyId, 0xaa)
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    const systemKey = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: vaultConfigured })
    expect(requestedIds).toEqual([SEARCH_TOKEN_SYSTEM_KEY_ID])
    expect(systemKey.scope).toBe('instance')

    // Explicit OM_SEARCH_TOKEN_INSTANCE_KEY takes precedence even on Vault mode
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'explicit-instance-override'
    const explicitKey = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: vaultReturningNull })
    expect(explicitKey.scope).toBe('instance')
    expect(explicitKey.key.equals(systemKey.key)).toBe(false)
  })

  it('supports dual-read rotation via TENANT_DATA_ENCRYPTION_OLD_KEY using bounded deriveTenantDekWithSecret and fails closed on cold outage', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = 'old-rotation-secret'
    const tenantId = 'tenant-rotate-1'
    const currentDek = makeDek(tenantId, 0x33)

    const kms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault',
      getTenantReadDeks: async () => [currentDek],
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    const readKeys = await resolveSearchTokenReadKeys({ tenantId }, { kmsService: kms })
    expect(readKeys).toHaveLength(4)

    const expectedCurrentSet = deriveSearchTokenKeySet(Buffer.from(currentDek.key, 'base64'), { tenantId })
    const expectedOldDek = await deriveTenantDekWithSecret('old-rotation-secret', tenantId)
    expect(expectedOldDek).not.toBeNull()
    const expectedOldSet = deriveSearchTokenKeySet(Buffer.from(expectedOldDek!.key, 'base64'), { tenantId })
    expect(readKeys[0].key.equals(expectedCurrentSet.plaintext.key)).toBe(true)
    expect(readKeys[1].key.equals(expectedCurrentSet.encrypted.key)).toBe(true)
    expect(readKeys[2].key.equals(expectedOldSet.plaintext.key)).toBe(true)
    expect(readKeys[3].key.equals(expectedOldSet.encrypted.key)).toBe(true)

    // Cold outage MUST fail closed even if TENANT_DATA_ENCRYPTION_OLD_KEY is configured
    clearSearchTokenKeyCache()
    const downKms: KmsService = {
      isHealthy: () => false,
      describeMode: () => 'vault',
      getTenantReadDeks: async () => {
        throw new Error('vault down')
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    await expect(
      resolveSearchTokenReadKeys({ tenantId }, { kmsService: downKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('shares globalThis key cache and DEK invalidation hook across isolated module instances', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const dek = makeDek('tenant-iso', 0x61)
    let fail = false
    const kms: KmsService = {
      isHealthy: () => !fail,
      describeMode: () => 'vault',
      resolveTenantWriteDek: async () => {
        if (fail) throw new Error('down')
        return dek
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    await resolveSearchTokenWriteKey({ tenantId: 'tenant-iso' }, { kmsService: kms })
    fail = true

    let secondModuleRead: typeof resolveSearchTokenWriteKey | undefined
    let secondNotify: typeof notifyDekInvalidated | undefined
    jest.isolateModules(() => {
      secondModuleRead = (require('../tokenKey') as typeof import('../tokenKey')).resolveSearchTokenWriteKey
      secondNotify = (require('../../encryption/kms') as typeof import('../../encryption/kms')).notifyDekInvalidated
    })

    // Second isolated module instance sees the cached key written by the first instance
    const fromSecond = await secondModuleRead!({ tenantId: 'tenant-iso' }, { kmsService: kms })
    expect(fromSecond.scope).toBe('tenant')

    // Invalidation triggered from the second module clears the shared cache
    secondNotify!('tenant-iso')
    await expect(
      resolveSearchTokenWriteKey({ tenantId: 'tenant-iso' }, { kmsService: kms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('evicts warm null-tenant (__instance__) cache when SEARCH_TOKEN_SYSTEM_KEY_ID is invalidated', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    let systemFail = false
    const systemDek = makeDek(SEARCH_TOKEN_SYSTEM_KEY_ID, 0x77)
    const systemKms: KmsService = {
      isHealthy: () => !systemFail,
      describeMode: () => 'vault',
      isConfigured: () => true,
      resolveTenantWriteDek: async () => {
        if (systemFail) throw new Error('vault system key down')
        return systemDek
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    const warmSystemKey = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: systemKms })
    systemFail = true

    const cachedSystemKey = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: systemKms })
    expect(cachedSystemKey.key.equals(warmSystemKey.key)).toBe(true)

    notifyDekInvalidated(SEARCH_TOKEN_SYSTEM_KEY_ID)
    await expect(
      resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: systemKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('rejects quoted whitespace-only env keys in normalizeEnv', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const noop = new NoopKmsService()

    for (const raw of ['"   "', "'   '", ' "  " ', " '\t ' "]) {
      process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = raw
      clearSearchTokenKeyCache()
      expect(() => assertSearchTokenKeyConfigured(noop)).toThrow(SearchTokenKeyConfigurationError)
      await expect(resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: noop })).rejects.toBeInstanceOf(
        EncryptionUnavailableError,
      )
    }

    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '"  valid-quoted-secret  "'
    clearSearchTokenKeyCache()
    expect(() => assertSearchTokenKeyConfigured(noop)).not.toThrow()
    const key = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: noop })
    const expected = deriveSearchTokenKey(
      crypto.createHash('sha256').update('valid-quoted-secret').digest(),
      { tenantId: null },
    )
    expect(key.key.equals(expected.key)).toBe(true)
  })

  it('normalizes empty and whitespace-only tenantId consistently to null across HKDF, key resolution, and cache eviction', async () => {
    const dek = Buffer.alloc(32, 0x42)
    const nullDerived = deriveSearchTokenKey(dek, { tenantId: null })
    const emptyDerived = deriveSearchTokenKey(dek, { tenantId: '' })
    const blankDerived = deriveSearchTokenKey(dek, { tenantId: '   ' })

    expect(emptyDerived.scope).toBe('instance')
    expect(blankDerived.scope).toBe('instance')
    expect(emptyDerived.key.equals(nullDerived.key)).toBe(true)
    expect(blankDerived.key.equals(nullDerived.key)).toBe(true)
    expect(emptyDerived.keyVersion).toBe(nullDerived.keyVersion)
    expect(blankDerived.keyVersion).toBe(nullDerived.keyVersion)

    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const requestedIds: string[] = []
    let failKms = false
    const systemDek = makeDek(SEARCH_TOKEN_SYSTEM_KEY_ID, 0x88)
    const vaultKms: KmsService = {
      isHealthy: () => !failKms,
      describeMode: () => 'vault',
      isConfigured: () => true,
      resolveTenantWriteDek: async (keyId) => {
        requestedIds.push(keyId)
        if (failKms) throw new Error('vault down')
        return systemDek
      },
      getTenantReadDeks: async (keyId) => {
        requestedIds.push(keyId)
        if (failKms) throw new Error('vault down')
        return [systemDek]
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    // Resolving with '' or '   ' routes to null-tenant system scope, never KMS('') or KMS('   ')
    const writeFromEmpty = await resolveSearchTokenWriteKey({ tenantId: '' }, { kmsService: vaultKms })
    const readFromBlank = await resolveSearchTokenReadKeys({ tenantId: '   ' }, { kmsService: vaultKms })
    const writeFromNull = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: vaultKms })

    expect(requestedIds).toEqual([
      SEARCH_TOKEN_SYSTEM_KEY_ID,
      SEARCH_TOKEN_SYSTEM_KEY_ID,
      SEARCH_TOKEN_SYSTEM_KEY_ID,
    ])
    expect(writeFromEmpty.scope).toBe('instance')
    expect(readFromBlank[0].scope).toBe('instance')
    expect(writeFromEmpty.key.equals(writeFromNull.key)).toBe(true)
    expect(readFromBlank[0].key.equals(writeFromNull.key)).toBe(true)

    // Warm cache and eviction share the exact same __instance__ key for '', '   ', and null
    failKms = true
    const cachedBlank = await resolveSearchTokenWriteKey({ tenantId: '   ' }, { kmsService: vaultKms })
    expect(cachedBlank.key.equals(writeFromNull.key)).toBe(true)

    clearSearchTokenKeyCache('')
    await expect(resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: vaultKms })).rejects.toBeInstanceOf(
      EncryptionUnavailableError,
    )
  })

  it('refuses warm-cache fallback when encryptionService reports KMS unconfigured or NoopKmsService mode is none', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const tenantId = 'tenant-unconfigured-kms'
    const dek = makeDek(tenantId, 0x99)
    let configured = true
    let fail = false

    const service = {
      isKmsConfigured: () => configured,
      requireWriteDek: async () => {
        if (fail) throw new EncryptionUnavailableError({ retryAfterSeconds: 30 })
        return dek
      },
      getReadDeks: async () => {
        if (fail) throw new EncryptionUnavailableError({ retryAfterSeconds: 30 })
        return [dek]
      },
    }

    // Warm the scope cache while configured
    const warm = await resolveSearchTokenWriteKey({ tenantId }, { encryptionService: service })
    expect(warm.key.length).toBe(32)

    // When KMS becomes unconfigured, warm cache must NOT be served
    configured = false
    fail = true
    await expect(resolveSearchTokenWriteKey({ tenantId }, { encryptionService: service })).rejects.toBeInstanceOf(
      EncryptionUnavailableError,
    )
    await expect(resolveSearchTokenReadKeys({ tenantId }, { encryptionService: service })).rejects.toBeInstanceOf(
      EncryptionUnavailableError,
    )

    // NoopKmsService (describeMode() === 'none') also must NOT serve warm cache
    const noop = new NoopKmsService()
    await expect(resolveSearchTokenReadKeys({ tenantId }, { kmsService: noop })).rejects.toBeInstanceOf(
      EncryptionUnavailableError,
    )
  })

  it('domain-separates deriveSearchTokenKeyVersion via HKDF from raw HMAC-SHA256 token hashing', () => {
    const dek = Buffer.alloc(32, 0x42)
    const derived = deriveSearchTokenKey(dek, { tenantId: 'tenant-domain-sep' })
    const rawHmacDigest = crypto
      .createHmac('sha256', derived.key)
      .update('om-search-token-key-version-v1', 'utf8')
      .digest()
    const rawHmacVersion = (rawHmacDigest.readUInt16BE(0) % 32767) + 1
    expect(deriveSearchTokenKeyVersion(derived.key)).toBe(derived.keyVersion)
    expect(derived.keyVersion).not.toBe(rawHmacVersion)
    expect(derived.keyVersion).toBeGreaterThanOrEqual(1)
    expect(derived.keyVersion).toBeLessThanOrEqual(32767)
  })

  it('H1a: never poisons write warm cache from resolveSearchTokenReadKeys and clears both caches on invalidation', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const tenantId = 'tenant-h1a-isolation'
    const fallbackDek = makeDek(tenantId, 0x21)
    const vaultDek = makeDek(tenantId, 0x42)
    let vaultDown = false

    // Simulate a read returning a fallback DEK at index 0 while writes must never use it.
    const kms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault+env-fallback',
      isConfigured: () => true,
      getTenantReadDeks: async () => [fallbackDek],
      resolveTenantWriteDek: async () => {
        if (vaultDown) throw new Error('vault outage')
        return vaultDek
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    // Read populates readByScope (never writeByScope).
    const readKeys = await resolveSearchTokenReadKeys({ tenantId }, { kmsService: kms })
    expect(readKeys).toHaveLength(4) // primary vaultDek + fallbackDek (2 domains each) merged in strictPrimary path

    // Now simulate a read where healthy Vault legitimately has no key (returns null) -> only fallbackDek in readByScope.
    clearSearchTokenKeyCache()
    const noVaultKeyTenant = 'tenant-h1a-no-vault-key'
    const noVaultFallbackDek = makeDek(noVaultKeyTenant, 0x31)
    const noVaultKms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault+env-fallback',
      isConfigured: () => true,
      getTenantReadDeks: async () => [noVaultFallbackDek],
      resolveTenantWriteDek: async () => {
        if (vaultDown) throw new Error('vault outage')
        return null
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    const fallbackOnlyRead = await resolveSearchTokenReadKeys({ tenantId: noVaultKeyTenant }, { kmsService: noVaultKms })
    expect(fallbackOnlyRead).toHaveLength(2)

    // Subsequent Vault outage on write MUST fail closed (503) — never serve the fallback key cached by the read!
    vaultDown = true
    await expect(
      resolveSearchTokenWriteKey({ tenantId: noVaultKeyTenant }, { kmsService: noVaultKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // Warm read cache STILL serves reads during transient outage until invalidated.
    const readDuringOutage = await resolveSearchTokenReadKeys({ tenantId: noVaultKeyTenant }, { kmsService: noVaultKms })
    expect(readDuringOutage[0].key.equals(fallbackOnlyRead[0].key)).toBe(true)

    // Invalidation clears BOTH writeByScope and readByScope.
    notifyDekInvalidated(noVaultKeyTenant)
    await expect(
      resolveSearchTokenReadKeys({ tenantId: noVaultKeyTenant }, { kmsService: noVaultKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('H1b: vault+env-fallback fails closed (503) on Vault outage for cold tenants while preserving healthy-Vault fallback reads and non-search getTenantReadDeks', async () => {
    const savedFetch = globalThis.fetch
    const fallbackSecret = 'h1b-fallback-secret'
    const vaultKey = Buffer.alloc(32, 0x51).toString('base64')
    const coldTenant = 'tenant-h1b-cold'
    const noVaultTenant = 'tenant-h1b-no-vault'
    let vaultDown = true

    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.VAULT_ADDR = 'http://vault.h1b.test'
    process.env.VAULT_TOKEN = 'h1b-test-token'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = fallbackSecret

    const vaultKeys: Record<string, string> = {
      [coldTenant]: vaultKey,
    }
    ;(globalThis as { fetch?: typeof fetch }).fetch = jest.fn(async (input: unknown) => {
      if (vaultDown) {
        return { ok: false, status: 503, json: async () => ({ errors: ['sealed'] }) }
      }
      const url = String(input)
      const id = url.slice(url.indexOf('tenant_key_') + 'tenant_key_'.length)
      const key = vaultKeys[id]
      if (!key) return { ok: false, status: 404, json: async () => ({ errors: [] }) }
      return { ok: true, status: 200, json: async () => ({ data: { data: { key } } }) }
    }) as unknown as typeof fetch

    try {
      TenantDataEncryptionService.resetProcessKeyCachesForTests()
      const kms = createKmsService()
      const service = new TenantDataEncryptionService({} as EntityManager, { kms, isolatedKeyCache: true })
      const derivedCold = await createDerivedKeyKmsService(fallbackSecret).getTenantDek(coldTenant)
      const derivedNoVault = await createDerivedKeyKmsService(fallbackSecret).getTenantDek(noVaultTenant)
      expect(derivedCold?.key).toBeTruthy()
      expect(derivedNoVault?.key).toBeTruthy()

      // 1. Vault outage for cold tenant: search token reads MUST fail closed (503) via both kmsService and encryptionService.
      await expect(
        resolveSearchTokenReadKeys({ tenantId: coldTenant }, { kmsService: kms }),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)
      await expect(
        resolveSearchTokenReadKeys({ tenantId: coldTenant }, { encryptionService: service }),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)
      // Null-tenant cold scope also fails closed on Vault outage.
      await expect(
        resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: kms }),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)

      // 2. Existing non-search FallbackKmsService.getTenantReadDeks behavior is preserved (returns [fallbackDek]).
      const nonSearchDeks = await kms.getTenantReadDeks?.(coldTenant)
      expect(nonSearchDeks?.map((dek) => dek.key)).toEqual([derivedCold!.key])

      // 3. Even after non-search decrypt populated FallbackKmsService / breaker open, search reads & writes STILL fail closed!
      await expect(
        resolveSearchTokenReadKeys({ tenantId: coldTenant }, { kmsService: kms }),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)
      await expect(
        resolveSearchTokenWriteKey({ tenantId: coldTenant }, { kmsService: kms }),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)

      // 4. Healthy Vault returning 404 absent (tenant has no Vault key yet) -> fallback read succeeds!
      vaultDown = false
      resetKmsServiceForTests()
      TenantDataEncryptionService.resetProcessKeyCachesForTests()
      clearSearchTokenKeyCache()
      const healthyKms = createKmsService()
      const healthyService = new TenantDataEncryptionService({} as EntityManager, {
        kms: healthyKms,
        isolatedKeyCache: true,
      })
      const expectedNoVaultFallback = deriveSearchTokenKey(Buffer.from(derivedNoVault!.key, 'base64'), {
        tenantId: noVaultTenant,
      })

      const healthyNoVaultFromKms = await resolveSearchTokenReadKeys(
        { tenantId: noVaultTenant },
        { kmsService: healthyKms },
      )
      expect(healthyNoVaultFromKms).toHaveLength(2)
      expect(healthyNoVaultFromKms[0].key.equals(expectedNoVaultFallback.key)).toBe(true)

      const healthyNoVaultFromService = await resolveSearchTokenReadKeys(
        { tenantId: noVaultTenant },
        { encryptionService: healthyService },
      )
      expect(healthyNoVaultFromService).toHaveLength(2)
      expect(healthyNoVaultFromService[0].key.equals(expectedNoVaultFallback.key)).toBe(true)

      // 5. Healthy Vault + fallback read for noVaultTenant did NOT poison writeByScope when Vault later goes down.
      vaultDown = true
      await expect(
        resolveSearchTokenWriteKey({ tenantId: noVaultTenant }, { kmsService: healthyKms }),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)
      await expect(
        resolveSearchTokenWriteKey({ tenantId: noVaultTenant }, { encryptionService: healthyService }),
      ).rejects.toBeInstanceOf(EncryptionUnavailableError)

      // 6. Healthy Vault with a tenant Vault key returns [vaultKey, fallbackKey] in order.
      vaultDown = false
      resetKmsServiceForTests()
      TenantDataEncryptionService.resetProcessKeyCachesForTests()
      clearSearchTokenKeyCache()
      const recoveredKms = createKmsService()
      const recoveredKeys = await resolveSearchTokenReadKeys({ tenantId: coldTenant }, { kmsService: recoveredKms })
      const expectedVaultKeySet = deriveSearchTokenKeySet(Buffer.from(vaultKey, 'base64'), { tenantId: coldTenant })
      const expectedColdFallbackSet = deriveSearchTokenKeySet(Buffer.from(derivedCold!.key, 'base64'), { tenantId: coldTenant })
      expect(recoveredKeys).toHaveLength(4)
      expect(recoveredKeys[0].key.equals(expectedVaultKeySet.plaintext.key)).toBe(true)
      expect(recoveredKeys[1].key.equals(expectedVaultKeySet.encrypted.key)).toBe(true)
      expect(recoveredKeys[2].key.equals(expectedColdFallbackSet.plaintext.key)).toBe(true)
      expect(recoveredKeys[3].key.equals(expectedColdFallbackSet.encrypted.key)).toBe(true)
    } finally {
      ;(globalThis as { fetch?: typeof fetch }).fetch = savedFetch
      TenantDataEncryptionService.resetProcessKeyCachesForTests()
    }
  })

  it('M7a: guards unconfigured custom KMS in null-tenant scope, honors updateScopeWarmCache: false, and checks encryptionService before kmsService', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'

    // 1. Null-tenant custom KMS with isConfigured() === false MUST fail closed (never consult KMS or warm cache).
    let customConfigured = true
    let customFail = false
    const customSystemDek = makeDek(SEARCH_TOKEN_SYSTEM_KEY_ID, 0x66)
    const customKms: KmsService = {
      isHealthy: () => !customFail,
      isConfigured: () => customConfigured,
      getTenantDek: async () => {
        if (customFail) throw new Error('custom kms down')
        return customSystemDek
      },
      createTenantDek: async () => {
        if (customFail) throw new Error('custom kms down')
        return customSystemDek
      },
    }

    const warmCustom = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: customKms })
    expect(warmCustom.scope).toBe('instance')

    customConfigured = false
    customFail = true
    await expect(
      resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: customKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(
      resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: customKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // 2. Null-tenant updateScopeWarmCache: false MUST NOT populate warm cache across all 4 derivation sites.
    // Site A: explicitInstanceKey
    clearSearchTokenKeyCache()
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'explicit-no-warm'
    const explicitKeys = await resolveSearchTokenReadKeys(
      { tenantId: null },
      { kmsService: customKms },
      { updateScopeWarmCache: false },
    )
    expect(explicitKeys).toHaveLength(2)
    delete process.env.OM_SEARCH_TOKEN_INSTANCE_KEY
    customConfigured = true
    customFail = true
    await expect(
      resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: customKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // Site B: vaultOrDriver
    clearSearchTokenKeyCache()
    let vaultFail = false
    const vaultSystemDek = makeDek(SEARCH_TOKEN_SYSTEM_KEY_ID, 0x71)
    const vaultKms: KmsService = {
      isHealthy: () => !vaultFail,
      describeMode: () => 'vault',
      isConfigured: () => true,
      getTenantReadDeks: async () => {
        if (vaultFail) throw new Error('vault down')
        return [vaultSystemDek]
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    const vaultRead = await resolveSearchTokenReadKeys(
      { tenantId: null },
      { kmsService: vaultKms },
      { updateScopeWarmCache: false },
    )
    expect(vaultRead).toHaveLength(2)
    vaultFail = true
    await expect(
      resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: vaultKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // Site C: envSecret (non-vault mode)
    clearSearchTokenKeyCache()
    process.env.LOOKUP_HASH_PEPPER = 'pepper-no-warm'
    const envKms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'env-key',
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    const envRead = await resolveSearchTokenReadKeys(
      { tenantId: null },
      { kmsService: envKms },
      { updateScopeWarmCache: false },
    )
    expect(envRead).toHaveLength(2)
    delete process.env.LOOKUP_HASH_PEPPER
    await expect(
      resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: customKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // Site D: custom mode
    clearSearchTokenKeyCache()
    customConfigured = true
    customFail = false
    const customRead = await resolveSearchTokenReadKeys(
      { tenantId: null },
      { kmsService: customKms },
      { updateScopeWarmCache: false },
    )
    expect(customRead).toHaveLength(2)
    customFail = true
    await expect(
      resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: customKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // 3. resolveTenantKmsConfigured precedence: deps.encryptionService takes precedence over deps.kmsService.
    clearSearchTokenKeyCache()
    const tenantId = 'tenant-m7a-precedence'
    const tenantDek = makeDek(tenantId, 0x82)
    let serviceConfigured = true
    let serviceFail = false
    const encService = {
      isKmsConfigured: () => serviceConfigured,
      requireWriteDek: async () => {
        if (serviceFail) throw new EncryptionUnavailableError({ retryAfterSeconds: 30 })
        return tenantDek
      },
      getReadDeks: async () => {
        if (serviceFail) throw new EncryptionUnavailableError({ retryAfterSeconds: 30 })
        return [tenantDek]
      },
    }
    const configuredKms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault',
      isConfigured: () => true,
      getTenantDek: async () => tenantDek,
      createTenantDek: async () => tenantDek,
    }
    const unconfiguredKms: KmsService = {
      isHealthy: () => false,
      describeMode: () => 'vault',
      isConfigured: () => false,
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    // Warm via encryptionService while configured
    const warmed = await resolveSearchTokenWriteKey(
      { tenantId },
      { encryptionService: encService, kmsService: configuredKms },
    )
    expect(warmed.key.length).toBe(32)

    // encryptionService says unconfigured while kmsService says configured -> MUST fail closed (encryptionService wins).
    serviceConfigured = false
    serviceFail = true
    await expect(
      resolveSearchTokenWriteKey({ tenantId }, { encryptionService: encService, kmsService: configuredKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(
      resolveSearchTokenReadKeys({ tenantId }, { encryptionService: encService, kmsService: configuredKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // encryptionService says configured while kmsService says unconfigured -> MUST serve warm cache (encryptionService wins).
    serviceConfigured = true
    const servedWrite = await resolveSearchTokenWriteKey(
      { tenantId },
      { encryptionService: encService, kmsService: unconfiguredKms },
    )
    expect(servedWrite.key.equals(warmed.key)).toBe(true)
    const servedRead = await resolveSearchTokenReadKeys(
      { tenantId },
      { encryptionService: encService, kmsService: unconfiguredKms },
    )
    expect(servedRead[0].key.equals(warmed.key)).toBe(true)
  })

  it('#11995: derives independent plaintext and encrypted HKDF keys sharing one keyVersion for tenant and null-tenant scopes', async () => {
    expect(SEARCH_TOKEN_HKDF_INFO).toBe('om-search-token-v1')
    expect(SEARCH_TOKEN_ENCRYPTED_HKDF_INFO).toBe('om-search-token-encrypted-v1')

    const dek = Buffer.alloc(32, 0x5a)
    for (const scope of [{ tenantId: 'tenant-2domain' }, { tenantId: null }]) {
      const keySet = deriveSearchTokenKeySet(dek, scope)
      const plain = deriveSearchTokenKey(dek, scope, 'plaintext')
      const enc = deriveSearchTokenKey(dek, scope, 'encrypted')
      const defaultDomain = deriveSearchTokenKey(dek, scope)

      expect(plain.key.equals(keySet.plaintext.key)).toBe(true)
      expect(defaultDomain.key.equals(keySet.plaintext.key)).toBe(true)
      expect(enc.key.equals(keySet.encrypted.key)).toBe(true)
      expect(plain.key.equals(enc.key)).toBe(false)
      expect(plain.domain).toBe('plaintext')
      expect(enc.domain).toBe('encrypted')

      // Shared 15-bit keyVersion derived from plaintextKey
      const expectedVersion = deriveSearchTokenKeyVersion(keySet.plaintext.key)
      expect(keySet.keyVersion).toBe(expectedVersion)
      expect(keySet.plaintext.keyVersion).toBe(expectedVersion)
      expect(keySet.encrypted.keyVersion).toBe(expectedVersion)
      expect(enc.keyVersion).toBe(expectedVersion)

      // Same word hashes to completely distinct int8 values across domains
      const plainHash = hashSearchToken('confidential', keySet.plaintext)
      const encHash = hashSearchToken('confidential', keySet.encrypted)
      expect(plainHash.hash).not.toBe(encHash.hash)
      expect(plainHash.keyVersion).toBe(encHash.keyVersion)
    }

    // Write/read key set resolvers + domains filter + paired LRU cache capacity
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.OM_KMS_DERIVED_KEY_CACHE_MAX_ENTRIES = '2'
    const dekA = makeDek('tenant-a', 0x11)
    const dekB = makeDek('tenant-b', 0x22)
    const kms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault',
      isConfigured: () => true,
      resolveTenantWriteDek: async (id) => (id === 'tenant-a' ? dekA : dekB),
      getTenantReadDeks: async (id) => [id === 'tenant-a' ? dekA : dekB],
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    const writeSetA = await resolveSearchTokenWriteKeySet({ tenantId: 'tenant-a' }, { kmsService: kms })
    const writeEncA = await resolveSearchTokenWriteKey({ tenantId: 'tenant-a' }, { kmsService: kms }, { domain: 'encrypted' })
    expect(writeEncA.key.equals(writeSetA.encrypted.key)).toBe(true)
    expect(writeEncA.keyVersion).toBe(writeSetA.keyVersion)

    const readSetsA = await resolveSearchTokenReadKeySets({ tenantId: 'tenant-a' }, { kmsService: kms })
    expect(readSetsA).toHaveLength(1)
    expect(readSetsA[0].plaintext.key.equals(writeSetA.plaintext.key)).toBe(true)
    expect(readSetsA[0].encrypted.key.equals(writeSetA.encrypted.key)).toBe(true)

    const plainOnlyA = await resolveSearchTokenReadKeys(
      { tenantId: 'tenant-a' },
      { kmsService: kms },
      { domains: ['plaintext'] },
    )
    expect(plainOnlyA).toHaveLength(1)
    expect(plainOnlyA[0].domain).toBe('plaintext')
    expect(plainOnlyA[0].key.equals(writeSetA.plaintext.key)).toBe(true)

    const encOnlyA = await resolveSearchTokenReadKeys(
      { tenantId: 'tenant-a' },
      { kmsService: kms },
      { domains: ['encrypted'] },
    )
    expect(encOnlyA).toHaveLength(1)
    expect(encOnlyA[0].domain).toBe('encrypted')
    expect(encOnlyA[0].key.equals(writeSetA.encrypted.key)).toBe(true)

    // Both tenant-a and tenant-b fit simultaneously inside maxEntries = 2 (paired cache entry, not halved!)
    await resolveSearchTokenWriteKeySet({ tenantId: 'tenant-b' }, { kmsService: kms })
    const downKms: KmsService = {
      isHealthy: () => false,
      describeMode: () => 'vault',
      isConfigured: () => true,
      resolveTenantWriteDek: async () => { throw new Error('down') },
      getTenantReadDeks: async () => { throw new Error('down') },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    const cachedA = await resolveSearchTokenWriteKeySet({ tenantId: 'tenant-a' }, { kmsService: downKms })
    const cachedB = await resolveSearchTokenWriteKeySet({ tenantId: 'tenant-b' }, { kmsService: downKms })
    expect(cachedA.encrypted.key.equals(writeSetA.encrypted.key)).toBe(true)
    expect(cachedB.plaintext.key.length).toBe(32)
    delete process.env.OM_KMS_DERIVED_KEY_CACHE_MAX_ENTRIES
  })

  it('M1: works for tenantId: null when TENANT_DATA_ENCRYPTION=false with leftover VAULT_ADDR and LOOKUP_HASH_PEPPER, while still failing closed in mode=none', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    process.env.VAULT_ADDR = 'https://leftover-vault.example.internal'
    process.env.LOOKUP_HASH_PEPPER = 'pepper-disabled-mode-secret'

    const writeKey = await resolveSearchTokenWriteKey({ tenantId: null })
    const readKeys = await resolveSearchTokenReadKeys({ tenantId: null })
    const expectedSet = deriveSearchTokenKeySet(
      crypto.createHash('sha256').update('pepper-disabled-mode-secret', 'utf8').digest(),
      { tenantId: null },
    )
    expect(writeKey.scope).toBe('instance')
    expect(writeKey.key.equals(expectedSet.plaintext.key)).toBe(true)
    expect(readKeys).toHaveLength(2)
    expect(readKeys[0].key.equals(expectedSet.plaintext.key)).toBe(true)
    expect(readKeys[1].key.equals(expectedSet.encrypted.key)).toBe(true)

    // With encryption enabled and VAULT_ADDR set without VAULT_TOKEN (mode='none'), null-tenant MUST still fail closed.
    clearSearchTokenKeyCache()
    resetKmsServiceForTests()
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    await expect(resolveSearchTokenWriteKey({ tenantId: null })).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(resolveSearchTokenReadKeys({ tenantId: null })).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('M2: dual-reads pre-Vault null-tenant rows in vault+env-fallback and includes raw oldEncryptionKey in Vault modes without weakening cold Vault 503', async () => {
    const preVaultSecret = 'pre-vault-env-fallback-secret'
    const oldEnvSecret = 'rotated-old-encryption-secret'
    const vaultSystemDek = makeDek(SEARCH_TOKEN_SYSTEM_KEY_ID, 0x91)

    // 1. Write null-tenant token under env-key mode (before Vault migration)
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = preVaultSecret
    const envWriteKeySet = await resolveSearchTokenWriteKeySet({ tenantId: null })
    const preVaultHash = hashSearchToken('catalogue', envWriteKeySet.plaintext)
    const preVaultEncryptedHash = hashSearchToken('catalogue', envWriteKeySet.encrypted)

    // 2. Migrate to vault+env-fallback: healthy Vault primary + derived fallback + raw envSecret appended
    clearSearchTokenKeyCache()
    resetKmsServiceForTests()
    let vaultDown = false
    const vaultFallbackKms: KmsService = {
      isHealthy: () => !vaultDown,
      describeMode: () => 'vault+env-fallback',
      isConfigured: () => true,
      getStrictTenantReadDeks: async (keyId) => {
        if (vaultDown) throw new Error('vault outage')
        const derived = await deriveTenantDekWithSecret(preVaultSecret, keyId)
        return derived ? [vaultSystemDek, derived] : [vaultSystemDek]
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    const dualReadKeys = await resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: vaultFallbackKms })
    const expectedVaultKeySet = deriveSearchTokenKeySet(Buffer.from(vaultSystemDek.key, 'base64'), { tenantId: null })
    expect(dualReadKeys[0].key.equals(expectedVaultKeySet.plaintext.key)).toBe(true)
    expect(dualReadKeys[1].key.equals(expectedVaultKeySet.encrypted.key)).toBe(true)
    expect(dualReadKeys.some((material) => material.key.equals(envWriteKeySet.plaintext.key))).toBe(true)
    expect(dualReadKeys.some((material) => material.key.equals(envWriteKeySet.encrypted.key))).toBe(true)
    expect(dualReadKeys.some((material) => hashSearchToken('catalogue', material).hash === preVaultHash.hash)).toBe(true)
    expect(
      dualReadKeys.some((material) => hashSearchToken('catalogue', material).hash === preVaultEncryptedHash.hash),
    ).toBe(true)

    // Warm cache kept the primary Vault key, NOT overwritten by envSecret (updateScopeWarmCache: false)
    vaultDown = true
    const warmOutageRead = await resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: vaultFallbackKms })
    expect(warmOutageRead[0].key.equals(expectedVaultKeySet.plaintext.key)).toBe(true)

    // 3. Cold Vault outage in vault+env-fallback MUST still fail closed (503) — never return envSecret alone
    clearSearchTokenKeyCache()
    await expect(
      resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: vaultFallbackKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)

    // 4. Vault mode with TENANT_DATA_ENCRYPTION_OLD_KEY includes BOTH raw SHA-256 IKM and PBKDF2-derived system DEK (both domains)
    vaultDown = false
    clearSearchTokenKeyCache()
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    process.env.TENANT_DATA_ENCRYPTION_OLD_KEY = oldEnvSecret
    const pureVaultKms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault',
      isConfigured: () => true,
      getStrictTenantReadDeks: async () => [vaultSystemDek],
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }
    const vaultOldReadKeys = await resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: pureVaultKms })
    const expectedOldRawKeySet = deriveSearchTokenKeySet(
      crypto.createHash('sha256').update(oldEnvSecret, 'utf8').digest(),
      { tenantId: null },
    )
    const oldDerivedSystemDek = await deriveTenantDekWithSecret(oldEnvSecret, SEARCH_TOKEN_SYSTEM_KEY_ID)
    const expectedOldDerivedKeySet = deriveSearchTokenKeySet(Buffer.from(oldDerivedSystemDek!.key, 'base64'), {
      tenantId: null,
    })
    expect(vaultOldReadKeys.some((material) => material.key.equals(expectedOldRawKeySet.plaintext.key))).toBe(true)
    expect(vaultOldReadKeys.some((material) => material.key.equals(expectedOldRawKeySet.encrypted.key))).toBe(true)
    expect(vaultOldReadKeys.some((material) => material.key.equals(expectedOldDerivedKeySet.plaintext.key))).toBe(true)
    expect(vaultOldReadKeys.some((material) => material.key.equals(expectedOldDerivedKeySet.encrypted.key))).toBe(true)
  })

  it('Low-2: rejects malformed non-32-byte DEKs in write and read key resolution', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    const shortDek: TenantDek = {
      tenantId: 'tenant-short-dek',
      key: Buffer.alloc(16, 0xaa).toString('base64'),
      fetchedAt: Date.now(),
    }
    const longDek: TenantDek = {
      tenantId: 'tenant-long-dek',
      key: Buffer.alloc(48, 0xbb).toString('base64'),
      fetchedAt: Date.now(),
    }
    const shortKms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault',
      isConfigured: () => true,
      resolveTenantWriteDek: async () => shortDek,
      getStrictTenantReadDeks: async () => [shortDek],
      getTenantDek: async () => shortDek,
      createTenantDek: async () => shortDek,
    }
    const longKms: KmsService = {
      isHealthy: () => true,
      describeMode: () => 'vault',
      isConfigured: () => true,
      resolveTenantWriteDek: async () => longDek,
      getStrictTenantReadDeks: async () => [longDek],
      getTenantDek: async () => longDek,
      createTenantDek: async () => longDek,
    }

    await expect(
      resolveSearchTokenWriteKey({ tenantId: 'tenant-short-dek' }, { kmsService: shortKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(
      resolveSearchTokenReadKeys({ tenantId: 'tenant-short-dek' }, { kmsService: shortKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(
      resolveSearchTokenWriteKey({ tenantId: 'tenant-long-dek' }, { kmsService: longKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
    await expect(
      resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: shortKms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
  })

  it('Low-3: isolates literal tenantId "__instance__" from null scope in warm cache and invalidation', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    let fail = false
    const instanceDek = makeDek(SEARCH_TOKEN_SYSTEM_KEY_ID, 0x1a)
    const literalTenantDek = makeDek('__instance__', 0x2b)
    const kms: KmsService = {
      isHealthy: () => !fail,
      describeMode: () => 'vault',
      isConfigured: () => true,
      resolveTenantWriteDek: async (keyId) => {
        if (fail) throw new Error('vault outage')
        return keyId === SEARCH_TOKEN_SYSTEM_KEY_ID ? instanceDek : literalTenantDek
      },
      getStrictTenantReadDeks: async (keyId) => {
        if (fail) throw new Error('vault outage')
        return [keyId === SEARCH_TOKEN_SYSTEM_KEY_ID ? instanceDek : literalTenantDek]
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    const nullKey = await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: kms })
    const literalKey = await resolveSearchTokenWriteKey({ tenantId: '__instance__' }, { kmsService: kms })
    expect(nullKey.scope).toBe('instance')
    expect(literalKey.scope).toBe('tenant')
    expect(nullKey.key.equals(literalKey.key)).toBe(false)

    // During transient outage, each scope gets its own cached key
    fail = true
    expect((await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: kms })).key.equals(nullKey.key)).toBe(true)
    expect(
      (await resolveSearchTokenWriteKey({ tenantId: '__instance__' }, { kmsService: kms })).key.equals(literalKey.key),
    ).toBe(true)

    // Invalidating literal "__instance__" tenant MUST NOT evict null-tenant warm cache
    clearSearchTokenKeyCache('__instance__')
    await expect(
      resolveSearchTokenWriteKey({ tenantId: '__instance__' }, { kmsService: kms }),
    ).rejects.toBeInstanceOf(EncryptionUnavailableError)
    expect((await resolveSearchTokenWriteKey({ tenantId: null }, { kmsService: kms })).key.equals(nullKey.key)).toBe(true)
  })

  it('Minor-2: reports KMS lookup failure and includes warm-cached null-tenant system key even when OM_SEARCH_TOKEN_INSTANCE_KEY is set', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    let fail = false
    const instanceDek = makeDek(SEARCH_TOKEN_SYSTEM_KEY_ID, 0x4c)
    const kms: KmsService = {
      isHealthy: () => !fail,
      describeMode: () => 'vault',
      isConfigured: () => true,
      getStrictTenantReadDeks: async () => {
        if (fail) throw new Error('vault outage')
        return [instanceDek]
      },
      getTenantDek: async () => null,
      createTenantDek: async () => null,
    }

    // Warm null-tenant read cache first before explicit instance key is set
    const warmed = await resolveSearchTokenReadKeys({ tenantId: null }, { kmsService: kms })
    expect(warmed).toHaveLength(2)

    const reportError = jest.fn()
    const unregister = registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    try {
      fail = true
      process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'explicit-instance-secret'
      const readSets = await resolveSearchTokenReadKeySets({ tenantId: null }, { kmsService: kms })
      expect(readSets.length).toBeGreaterThanOrEqual(2)
      expect(reportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          module: 'encryption',
          code: 'encryption.search_token_key_kms_fallback',
          attributes: { isNullTenant: true },
        }),
      )
    } finally {
      unregister()
    }
  })
})
