import crypto from 'node:crypto'
import { parseBooleanToken } from '../boolean'
import { parseNumberWithDefault } from '../number'
import {
  createKmsService,
  deriveTenantDekWithSecret,
  describeKmsMode,
  isVaultAddressConfigured,
  registerDekInvalidationListener,
  resolveEncryptionRetryAfterSeconds,
  resolveReadDeks,
  resolveWriteDek,
  type KmsService,
  type TenantDek,
} from '../encryption/kms'
import {
  EncryptionUnavailableError,
  isEncryptionUnavailableError,
} from '../encryption/encryptionUnavailableError'
import {
  requireServiceWriteDek,
  resolveServiceReadDeks,
  type WriteKeyService,
} from '../encryption/serviceKeys'
import { isTenantDataEncryptionEnabled } from '../encryption/toggles'
import { getTelemetryRuntime } from '../telemetry/runtime'

export const SEARCH_TOKEN_KEY_CACHE_TTL_MS = 15 * 60 * 1000
export const SEARCH_TOKEN_HKDF_INFO = 'om-search-token-v1'
export const SEARCH_TOKEN_ENCRYPTED_HKDF_INFO = 'om-search-token-encrypted-v1'
export const SEARCH_TOKEN_SYSTEM_KEY_ID = 'system:query_index:search_token'

const SEARCH_TOKEN_KEY_VERSION_LABEL = 'om-search-token-key-version-v1'
const SEARCH_TOKEN_KEY_VERSION_MODULUS = 32767
const SEARCH_TOKEN_INSTANCE_SCOPE_KEY = 'instance:global'
const DEK_BYTE_LENGTH = 32
const DEV_DEFAULT_DERIVED_SECRET = 'om-dev-tenant-encryption'
const DEFAULT_KEY_CACHE_MAX_ENTRIES = 1_000

const SEARCH_TOKEN_KEY_CACHE_KEY = Symbol.for('@open-mercato/shared/search-token-key-cache')
const SEARCH_TOKEN_KEY_ASSERT_MEMO_KEY = Symbol.for('@open-mercato/shared/search-token-key-assert-memo')
const SEARCH_TOKEN_KEY_INVALIDATION_REGISTERED_KEY = Symbol.for(
  '@open-mercato/shared/search-token-key-invalidation-registered',
)

export type SearchTokenKeyDomain = 'plaintext' | 'encrypted'

export type SearchTokenKeyMaterial = {
  key: Buffer
  keyVersion: number
  scope: 'tenant' | 'instance'
  domain?: SearchTokenKeyDomain
}

export type SearchTokenKeySet = {
  plaintext: SearchTokenKeyMaterial
  encrypted: SearchTokenKeyMaterial
  keyVersion: number
  scope: 'tenant' | 'instance'
}

export type KeyedSearchTokenHash = {
  hash: string
  keyVersion: number
}

export type SearchTokenKeyDeps = {
  encryptionService?: WriteKeyService | null
  kmsService?: KmsService | null
}

export class SearchTokenKeyConfigurationError extends Error {
  readonly code = 'SEARCH_TOKEN_KEY_MISSING'

  constructor(
    message = '[internal] Search token hashing requires a configured encryption or search-token key source',
  ) {
    super(message)
    this.name = 'SearchTokenKeyConfigurationError'
  }
}

type CacheEntry = {
  keySet: SearchTokenKeySet
  expiresAt: number
}

type GlobalSearchTokenKeyCacheState = {
  byDekFingerprint: Map<string, CacheEntry>
  writeByScope: Map<string, CacheEntry>
  readByScope: Map<string, CacheEntry>
  fingerprintKey: Buffer
}

type GlobalAssertMemoState = {
  fingerprintKey: Buffer
  lastOkFingerprint: string | null
}

function normalizeEnv(value: string | undefined): string {
  if (!value) return ''
  return value.trim().replace(/(?:^['"]|['"]$)/g, '').trim()
}

function resolveKeyCacheMaxEntries(): number {
  return parseNumberWithDefault(
    process.env.OM_KMS_DERIVED_KEY_CACHE_MAX_ENTRIES,
    DEFAULT_KEY_CACHE_MAX_ENTRIES,
    { integer: true, min: 1 },
  )
}

function getKeyCacheState(): GlobalSearchTokenKeyCacheState {
  const g = globalThis as Record<symbol, unknown>
  let state = g[SEARCH_TOKEN_KEY_CACHE_KEY] as Partial<GlobalSearchTokenKeyCacheState> | undefined
  if (!state) {
    state = {
      byDekFingerprint: new Map<string, CacheEntry>(),
      writeByScope: new Map<string, CacheEntry>(),
      readByScope: new Map<string, CacheEntry>(),
      fingerprintKey: crypto.randomBytes(32),
    }
    g[SEARCH_TOKEN_KEY_CACHE_KEY] = state
  } else {
    state.byDekFingerprint ??= new Map<string, CacheEntry>()
    state.writeByScope ??= new Map<string, CacheEntry>()
    state.readByScope ??= new Map<string, CacheEntry>()
    state.fingerprintKey ??= crypto.randomBytes(32)
  }
  return state as GlobalSearchTokenKeyCacheState
}

function getAssertMemoState(): GlobalAssertMemoState {
  const g = globalThis as Record<symbol, unknown>
  let state = g[SEARCH_TOKEN_KEY_ASSERT_MEMO_KEY] as GlobalAssertMemoState | undefined
  if (!state) {
    state = {
      fingerprintKey: crypto.randomBytes(32),
      lastOkFingerprint: null,
    }
    g[SEARCH_TOKEN_KEY_ASSERT_MEMO_KEY] = state
  }
  return state
}

function normalizeScopeTenantId(tenantId: string | null): string | null {
  if (typeof tenantId !== 'string') return null
  const trimmed = tenantId.trim()
  return trimmed.length > 0 ? trimmed : null
}

function scopeCacheKey(tenantId: string | null): string {
  const normalized = normalizeScopeTenantId(tenantId)
  return normalized ? `tenant:${normalized}` : SEARCH_TOKEN_INSTANCE_SCOPE_KEY
}

function fingerprintBuffer(key: Buffer, value: Buffer): string {
  return crypto.createHmac('sha256', key).update(value).digest('hex')
}

function evictExpiredAndCap(map: Map<string, CacheEntry>, maxEntries: number, now: number): void {
  if (map.size < maxEntries) return
  for (const [entryKey, entry] of map) {
    if (entry.expiresAt <= now) map.delete(entryKey)
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function copyKeyMaterial(material: SearchTokenKeyMaterial): SearchTokenKeyMaterial {
  return { ...material, key: Buffer.from(material.key) }
}

function copyKeySet(keySet: SearchTokenKeySet): SearchTokenKeySet {
  return {
    plaintext: copyKeyMaterial(keySet.plaintext),
    encrypted: copyKeyMaterial(keySet.encrypted),
    keyVersion: keySet.keyVersion,
    scope: keySet.scope,
  }
}

function readScopeEntry(map: Map<string, CacheEntry>, key: string, now: number): CacheEntry | null {
  const entry = map.get(key)
  if (!entry) return null
  if (entry.expiresAt <= now) {
    map.delete(key)
    return null
  }
  return entry
}

function readWarmWriteScopeKeySet(tenantId: string | null): SearchTokenKeySet | null {
  const state = getKeyCacheState()
  const entry = readScopeEntry(state.writeByScope, scopeCacheKey(tenantId), Date.now())
  return entry ? copyKeySet(entry.keySet) : null
}

function readWarmReadScopeKeySet(tenantId: string | null): SearchTokenKeySet | null {
  const state = getKeyCacheState()
  const key = scopeCacheKey(tenantId)
  const now = Date.now()
  const writeEntry = readScopeEntry(state.writeByScope, key, now)
  const readEntry = readScopeEntry(state.readByScope, key, now)
  if (writeEntry && readEntry) {
    return copyKeySet(
      writeEntry.expiresAt >= readEntry.expiresAt ? writeEntry.keySet : readEntry.keySet,
    )
  }
  const entry = writeEntry ?? readEntry
  return entry ? copyKeySet(entry.keySet) : null
}

function writeScopeCacheEntry(
  map: Map<string, CacheEntry>,
  scopeKey: string,
  entry: CacheEntry,
  maxEntries: number,
  now: number,
): void {
  if (map.has(scopeKey)) {
    map.delete(scopeKey)
  } else {
    evictExpiredAndCap(map, maxEntries, now)
  }
  map.set(scopeKey, entry)
}

function deriveAndCacheSearchTokenKeySet(
  dekBytes: Buffer,
  scope: { tenantId: string | null },
  options?: { updateScopeWarmCache?: boolean; warmCacheBucket?: 'write' | 'read' },
): SearchTokenKeySet {
  const state = getKeyCacheState()
  const now = Date.now()
  const normalizedTenantId = normalizeScopeTenantId(scope.tenantId)
  const normalizedScope = { tenantId: normalizedTenantId }
  const sKey = scopeCacheKey(normalizedTenantId)
  const dekFp = fingerprintBuffer(state.fingerprintKey, dekBytes)
  const cacheKey = `${sKey}:${dekFp}`
  const targetScopeMap = options?.warmCacheBucket === 'write' ? state.writeByScope : state.readByScope
  const hit = state.byDekFingerprint.get(cacheKey)
  if (hit && hit.expiresAt > now) {
    state.byDekFingerprint.delete(cacheKey)
    state.byDekFingerprint.set(cacheKey, hit)
    if (options?.updateScopeWarmCache !== false) {
      writeScopeCacheEntry(
        targetScopeMap,
        sKey,
        { keySet: hit.keySet, expiresAt: hit.expiresAt },
        resolveKeyCacheMaxEntries(),
        now,
      )
    }
    return copyKeySet(hit.keySet)
  }

  const keySet = deriveSearchTokenKeySet(dekBytes, normalizedScope)
  const expiresAt = now + SEARCH_TOKEN_KEY_CACHE_TTL_MS
  const maxEntries = resolveKeyCacheMaxEntries()
  if (state.byDekFingerprint.has(cacheKey)) {
    state.byDekFingerprint.delete(cacheKey)
  } else {
    evictExpiredAndCap(state.byDekFingerprint, maxEntries, now)
  }
  state.byDekFingerprint.set(cacheKey, { keySet, expiresAt })
  if (options?.updateScopeWarmCache !== false) {
    writeScopeCacheEntry(targetScopeMap, sKey, { keySet, expiresAt }, maxEntries, now)
  }
  return copyKeySet(keySet)
}

function decodeDekBytes(dek: TenantDek): Buffer {
  const raw = typeof dek.key === 'string' ? dek.key.trim() : ''
  if (!raw) {
    throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
  }
  const bytes = Buffer.from(raw, 'base64')
  if (bytes.byteLength !== DEK_BYTE_LENGTH) {
    throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
  }
  return bytes
}

function normalizeSecretToIkm(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret, 'utf8').digest()
}

function resolveEnvInstanceSecret(options?: { includeExplicitInstanceKey?: boolean }): string | null {
  const candidates = [
    ...(options?.includeExplicitInstanceKey ? [process.env.OM_SEARCH_TOKEN_INSTANCE_KEY] : []),
    process.env.LOOKUP_HASH_PEPPER,
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY,
    process.env.TENANT_DATA_ENCRYPTION_KEY,
  ]
  for (const raw of candidates) {
    const normalized = normalizeEnv(raw)
    if (normalized) return normalized
  }
  if (
    process.env.NODE_ENV !== 'production'
    && parseBooleanToken(process.env.ALLOW_DERIVED_KMS_FALLBACK) === true
  ) {
    return DEV_DEFAULT_DERIVED_SECRET
  }
  return null
}

function normalizeUnavailableError(err: unknown): EncryptionUnavailableError {
  if (isEncryptionUnavailableError(err)) return err
  return new EncryptionUnavailableError({
    cause: err,
    retryAfterSeconds: resolveEncryptionRetryAfterSeconds(),
  })
}

function reportKmsWarmCacheFallback(err: unknown, isNullTenant: boolean): void {
  try {
    getTelemetryRuntime()?.reportError(err, {
      module: 'encryption',
      code: 'encryption.search_token_key_kms_fallback',
      attributes: { isNullTenant },
    })
  } catch {
    // Telemetry reporting must never interfere with warm-cache fallback.
  }
}

function dedupeKeyMaterials(materials: readonly SearchTokenKeyMaterial[]): SearchTokenKeyMaterial[] {
  const result: SearchTokenKeyMaterial[] = []
  for (const candidate of materials) {
    if (result.some((existing) => existing.key.equals(candidate.key))) continue
    result.push(candidate)
  }
  return result
}

function dedupeKeySets(keySets: readonly SearchTokenKeySet[]): SearchTokenKeySet[] {
  const result: SearchTokenKeySet[] = []
  for (const candidate of keySets) {
    if (result.some((existing) => existing.plaintext.key.equals(candidate.plaintext.key))) continue
    result.push(candidate)
  }
  return result
}

function isVaultOrExplicitDriverMode(mode: string): boolean {
  if (mode === 'disabled') return false
  return (
    mode === 'vault'
    || mode === 'vault+env-fallback'
    || mode.startsWith('driver:')
    || (mode === 'none' && isVaultAddressConfigured())
  )
}

/**
 * Deterministic positive 15-bit key version (`1..32767`; `0` is reserved as an
 * unversioned sentinel). Uses HKDF-SHA256 with a dedicated domain salt/info so
 * `key_version` derivation is cryptographically domain-separated from raw
 * `HMAC-SHA256(derivedKey, normalizedToken)` token hashing.
 */
export function deriveSearchTokenKeyVersion(derivedKey: Buffer): number {
  if (!derivedKey.length) {
    throw new Error('[internal] Cannot derive search token key version from an empty key')
  }
  const domain = Buffer.from(SEARCH_TOKEN_KEY_VERSION_LABEL, 'utf8')
  const digest = Buffer.from(crypto.hkdfSync('sha256', derivedKey, domain, domain, 2))
  return (digest.readUInt16BE(0) % SEARCH_TOKEN_KEY_VERSION_MODULUS) + 1
}

/**
 * Derive paired 32-byte HMAC keys via HKDF-SHA256 for plaintext (`info = 'om-search-token-v1'`)
 * and encrypted PII (`info = 'om-search-token-encrypted-v1'`) columns under explicit tenant/instance
 * salt separation (`salt = 'tenant:<id>'` or `'instance:global'`). Both domains share one identical
 * 15-bit `keyVersion` derived from the plaintext key so rotation and rekey status track one DEK
 * version per tenant without cross-domain oracle leakage.
 */
export function deriveSearchTokenKeySet(
  dek: Buffer,
  scope: { tenantId: string | null },
): SearchTokenKeySet {
  if (!dek.length) {
    throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
  }
  const tenantId = normalizeScopeTenantId(scope.tenantId)
  const salt = tenantId
    ? Buffer.from(`tenant:${tenantId}`, 'utf8')
    : Buffer.from('instance:global', 'utf8')
  const resolvedScope: 'tenant' | 'instance' = tenantId ? 'tenant' : 'instance'
  const plaintextKey = Buffer.from(
    crypto.hkdfSync('sha256', dek, salt, Buffer.from(SEARCH_TOKEN_HKDF_INFO, 'utf8'), 32),
  )
  const encryptedKey = Buffer.from(
    crypto.hkdfSync('sha256', dek, salt, Buffer.from(SEARCH_TOKEN_ENCRYPTED_HKDF_INFO, 'utf8'), 32),
  )
  const keyVersion = deriveSearchTokenKeyVersion(plaintextKey)
  return {
    plaintext: {
      key: plaintextKey,
      keyVersion,
      scope: resolvedScope,
      domain: 'plaintext',
    },
    encrypted: {
      key: encryptedKey,
      keyVersion,
      scope: resolvedScope,
      domain: 'encrypted',
    },
    keyVersion,
    scope: resolvedScope,
  }
}

/**
 * Derive a dedicated 32-byte HMAC key via HKDF-SHA256 with explicit domain and
 * tenant separation (`info = 'om-search-token-v1'` for `'plaintext'` or
 * `'om-search-token-encrypted-v1'` for `'encrypted'`, `salt = 'tenant:<id>'` or
 * `'instance:global'`). Never reuses the raw AES-GCM DEK directly as the HMAC key.
 * Both domains share the same 15-bit `keyVersion` via `deriveSearchTokenKeySet`.
 */
export function deriveSearchTokenKey(
  dek: Buffer,
  scope: { tenantId: string | null },
  domain: SearchTokenKeyDomain = 'plaintext',
): SearchTokenKeyMaterial {
  const keySet = deriveSearchTokenKeySet(dek, scope)
  return domain === 'encrypted' ? keySet.encrypted : keySet.plaintext
}

/**
 * Compute the keyed 64-bit signed integer (`int8`) token hash as a canonical
 * decimal string (never JS `number`, which truncates past 2^53).
 */
export function hashSearchToken(
  normalizedToken: string,
  keyMaterial: SearchTokenKeyMaterial,
): KeyedSearchTokenHash {
  const digest = crypto
    .createHmac('sha256', keyMaterial.key)
    .update(normalizedToken, 'utf8')
    .digest()
  return {
    hash: digest.readBigInt64BE(0).toString(),
    keyVersion: keyMaterial.keyVersion,
  }
}

/**
 * Hash a sequence of normalized query words under one or more candidate read keys
 * (current key + rotation keys), returning deduplicated per-word hash sets and the
 * flattened union for `ANY($hashes::bigint[])` lookups.
 */
export function hashSearchTokenCandidates(
  normalizedTokens: readonly string[],
  readKeys: readonly SearchTokenKeyMaterial[],
): { allHashes: string[]; hashesByWord: string[][] } {
  const allSeen = new Set<string>()
  const allHashes: string[] = []
  const hashesByWord: string[][] = []

  for (const token of normalizedTokens) {
    const wordSeen = new Set<string>()
    const wordHashes: string[] = []
    for (const keyMaterial of readKeys) {
      const { hash } = hashSearchToken(token, keyMaterial)
      if (!wordSeen.has(hash)) {
        wordSeen.add(hash)
        wordHashes.push(hash)
      }
      if (!allSeen.has(hash)) {
        allSeen.add(hash)
        allHashes.push(hash)
      }
    }
    hashesByWord.push(wordHashes)
  }

  return { allHashes, hashesByWord }
}

/**
 * Resolve the authoritative current HMAC write key for a tenant (`tenantId !== null`)
 * or global (`tenantId === null`) scope. Fails closed with `EncryptionUnavailableError`
 * whenever key material is missing or unavailable — `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext`
 * can never disable keyed hashing.
 */
function isKmsServiceConfigured(kms: KmsService | null | undefined): boolean {
  if (!kms) return false
  if (kms.isConfigured?.() === false) return false
  if (safeDescribeKmsMode(kms) === 'none') return false
  return true
}

function resolveTenantKmsConfigured(
  deps: SearchTokenKeyDeps | undefined,
  fallbackKms: KmsService | null,
): boolean {
  if (deps?.encryptionService) {
    if (typeof deps.encryptionService.isKmsConfigured === 'function') {
      return deps.encryptionService.isKmsConfigured()
    }
    return true
  }
  if (deps?.kmsService) return isKmsServiceConfigured(deps.kmsService)
  return isKmsServiceConfigured(fallbackKms)
}

export async function resolveSearchTokenWriteKeySet(
  scope: { tenantId: string | null },
  deps?: SearchTokenKeyDeps,
): Promise<SearchTokenKeySet> {
  const tenantId = normalizeScopeTenantId(scope.tenantId)
  const normalizedScope = { tenantId }
  if (tenantId !== null) {
    if (isTenantDataEncryptionEnabled()) {
      const kms = deps?.kmsService ?? (!deps?.encryptionService ? createKmsService() : null)
      const kmsConfigured = resolveTenantKmsConfigured(deps, kms)
      if (!kmsConfigured) {
        throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
      }
      let dek: TenantDek | null = null
      try {
        dek = deps?.encryptionService
          ? await requireServiceWriteDek(deps.encryptionService, tenantId, { secret: true })
          : await resolveWriteDek(kms!, tenantId, { createIfMissing: true })
      } catch (err) {
        const cached = readWarmWriteScopeKeySet(tenantId)
        if (cached) {
          reportKmsWarmCacheFallback(err, false)
          return cached
        }
        throw normalizeUnavailableError(err)
      }
      if (!dek?.key) {
        throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
      }
      return deriveAndCacheSearchTokenKeySet(decodeDekBytes(dek), normalizedScope, { warmCacheBucket: 'write' })
    }

    const secret = resolveEnvInstanceSecret({ includeExplicitInstanceKey: true })
    if (!secret) {
      throw new EncryptionUnavailableError({ retryAfterSeconds: null })
    }
    return deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(secret), normalizedScope, { warmCacheBucket: 'write' })
  }

  // Null-tenant scope (`tenantId === null`, e.g. tenant-global catalogues)
  const explicitInstanceKey = normalizeEnv(process.env.OM_SEARCH_TOKEN_INSTANCE_KEY)
  if (explicitInstanceKey) {
    return deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(explicitInstanceKey), normalizedScope, {
      warmCacheBucket: 'write',
    })
  }

  const kms = deps?.kmsService ?? createKmsService()
  const mode = safeDescribeKmsMode(kms)

  if (isVaultOrExplicitDriverMode(mode)) {
    if (kms.isConfigured?.() === false) {
      throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
    }
    let dek: TenantDek | null = null
    try {
      dek = await resolveWriteDek(kms, SEARCH_TOKEN_SYSTEM_KEY_ID, { createIfMissing: true })
    } catch (err) {
      const cached = readWarmWriteScopeKeySet(null)
      if (cached) {
        reportKmsWarmCacheFallback(err, true)
        return cached
      }
      throw normalizeUnavailableError(err)
    }
    if (!dek?.key) {
      throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
    }
    return deriveAndCacheSearchTokenKeySet(decodeDekBytes(dek), normalizedScope, { warmCacheBucket: 'write' })
  }

  const envSecret = resolveEnvInstanceSecret({ includeExplicitInstanceKey: false })
  if (envSecret) {
    return deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(envSecret), normalizedScope, {
      warmCacheBucket: 'write',
    })
  }

  if (mode === 'custom') {
    if (kms.isConfigured?.() === false) {
      throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
    }
    try {
      const dek = await resolveWriteDek(kms, SEARCH_TOKEN_SYSTEM_KEY_ID, { createIfMissing: true })
      if (dek?.key) {
        return deriveAndCacheSearchTokenKeySet(decodeDekBytes(dek), normalizedScope, { warmCacheBucket: 'write' })
      }
    } catch (err) {
      const cached = readWarmWriteScopeKeySet(null)
      if (cached) {
        reportKmsWarmCacheFallback(err, true)
        return cached
      }
      throw normalizeUnavailableError(err)
    }
  }

  throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
}

export async function resolveSearchTokenWriteKey(
  scope: { tenantId: string | null },
  deps?: SearchTokenKeyDeps,
  options?: { domain?: SearchTokenKeyDomain },
): Promise<SearchTokenKeyMaterial> {
  const keySet = await resolveSearchTokenWriteKeySet(scope, deps)
  return options?.domain === 'encrypted' ? keySet.encrypted : keySet.plaintext
}

/**
 * Resolve all valid read key sets (current DEK first, followed by any configured rotation
 * fallback / old DEKs), each containing paired plaintext and encrypted domain keys.
 */
export async function resolveSearchTokenReadKeySets(
  scope: { tenantId: string | null },
  deps?: SearchTokenKeyDeps,
  options?: { updateScopeWarmCache?: boolean },
): Promise<SearchTokenKeySet[]> {
  const updateWarmCache = options?.updateScopeWarmCache !== false
  const tenantId = normalizeScopeTenantId(scope.tenantId)
  const normalizedScope = { tenantId }
  if (tenantId !== null) {
    if (isTenantDataEncryptionEnabled()) {
      const kms = deps?.kmsService ?? (!deps?.encryptionService ? createKmsService() : null)
      const kmsConfigured = resolveTenantKmsConfigured(deps, kms)
      if (!kmsConfigured) {
        throw new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
      }
      const keySets: SearchTokenKeySet[] = []
      let lookupError: unknown

      try {
        const deks = deps?.encryptionService
          ? await resolveServiceReadDeks(deps.encryptionService, tenantId, { strictPrimary: true })
          : await resolveReadDeks(kms!, tenantId, { strictPrimary: true })
        for (let index = 0; index < deks.length; index += 1) {
          const dek = deks[index]
          if (!dek?.key) continue
          keySets.push(
            deriveAndCacheSearchTokenKeySet(decodeDekBytes(dek), normalizedScope, {
              updateScopeWarmCache: updateWarmCache && index === 0,
              warmCacheBucket: 'read',
            }),
          )
        }
      } catch (err) {
        lookupError = err
      }

      if (!keySets.length) {
        const cached = readWarmReadScopeKeySet(tenantId)
        if (cached) {
          if (lookupError !== undefined) reportKmsWarmCacheFallback(lookupError, false)
          keySets.push(cached)
        }
      }

      if (!keySets.length) {
        throw lookupError !== undefined
          ? normalizeUnavailableError(lookupError)
          : new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
      }

      const oldKeySecret = normalizeEnv(process.env.TENANT_DATA_ENCRYPTION_OLD_KEY)
      if (oldKeySecret) {
        const oldDek = await deriveTenantDekWithSecret(oldKeySecret, tenantId)
        if (oldDek?.key) {
          keySets.push(
            deriveAndCacheSearchTokenKeySet(decodeDekBytes(oldDek), normalizedScope, {
              updateScopeWarmCache: false,
            }),
          )
        }
      }

      return dedupeKeySets(keySets)
    }

    const keySets: SearchTokenKeySet[] = []
    const currentSecret = resolveEnvInstanceSecret({ includeExplicitInstanceKey: true })
    if (!currentSecret) {
      throw new EncryptionUnavailableError({ retryAfterSeconds: null })
    }
    keySets.push(deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(currentSecret), normalizedScope, {
      updateScopeWarmCache: updateWarmCache,
      warmCacheBucket: 'read',
    }))
    const oldSecrets = [
      normalizeEnv(process.env.OM_SEARCH_TOKEN_OLD_INSTANCE_KEY),
      normalizeEnv(process.env.LOOKUP_HASH_OLD_PEPPER),
      normalizeEnv(process.env.TENANT_DATA_ENCRYPTION_OLD_KEY),
    ].filter((value) => value.length > 0)
    for (const oldSecret of oldSecrets) {
      keySets.push(
        deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(oldSecret), normalizedScope, {
          updateScopeWarmCache: false,
        }),
      )
    }

    return dedupeKeySets(keySets)
  }

  // Null-tenant scope (`tenantId === null`)
  const keySets: SearchTokenKeySet[] = []
  let lookupError: unknown
  const explicitInstanceKey = normalizeEnv(process.env.OM_SEARCH_TOKEN_INSTANCE_KEY)
  const kms = deps?.kmsService ?? createKmsService()
  const mode = safeDescribeKmsMode(kms)
  const vaultOrDriver = isVaultOrExplicitDriverMode(mode)

  if (explicitInstanceKey) {
    keySets.push(
      deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(explicitInstanceKey), normalizedScope, {
        updateScopeWarmCache: updateWarmCache && !vaultOrDriver && mode !== 'custom',
        warmCacheBucket: 'read',
      }),
    )
  }

  if (vaultOrDriver) {
    let kmsKeyAdded = false
    if (kms.isConfigured?.() !== false) {
      try {
        const systemDeks = await resolveReadDeks(kms, SEARCH_TOKEN_SYSTEM_KEY_ID, { strictPrimary: true })
        for (let index = 0; index < systemDeks.length; index += 1) {
          const dek = systemDeks[index]
          if (!dek?.key) continue
          keySets.push(
            deriveAndCacheSearchTokenKeySet(decodeDekBytes(dek), normalizedScope, {
              updateScopeWarmCache: updateWarmCache && index === 0,
              warmCacheBucket: 'read',
            }),
          )
          kmsKeyAdded = true
        }
      } catch (err) {
        lookupError = err
      }
    }
    if (!kmsKeyAdded && kms.isConfigured?.() !== false) {
      const cached = readWarmReadScopeKeySet(null)
      if (cached) {
        keySets.push(cached)
      }
      if (lookupError !== undefined && (cached || keySets.length > 0)) {
        reportKmsWarmCacheFallback(lookupError, true)
      }
    }
  } else {
    const envSecret = resolveEnvInstanceSecret({ includeExplicitInstanceKey: false })
    if (envSecret) {
      keySets.push(
        deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(envSecret), normalizedScope, {
          updateScopeWarmCache: updateWarmCache && !explicitInstanceKey && mode !== 'custom',
          warmCacheBucket: 'read',
        }),
      )
    }
    if (mode === 'custom') {
      let kmsKeyAdded = false
      if (kms.isConfigured?.() !== false) {
        try {
          const systemDeks = await resolveReadDeks(kms, SEARCH_TOKEN_SYSTEM_KEY_ID, { strictPrimary: true })
          for (let index = 0; index < systemDeks.length; index += 1) {
            const dek = systemDeks[index]
            if (!dek?.key) continue
            keySets.push(
              deriveAndCacheSearchTokenKeySet(decodeDekBytes(dek), normalizedScope, {
                updateScopeWarmCache: updateWarmCache && index === 0,
                warmCacheBucket: 'read',
              }),
            )
            kmsKeyAdded = true
          }
        } catch (err) {
          lookupError = err
        }
      }
      if (!kmsKeyAdded && kms.isConfigured?.() !== false) {
        const cached = readWarmReadScopeKeySet(null)
        if (cached) {
          keySets.push(cached)
        }
        if (lookupError !== undefined && (cached || keySets.length > 0)) {
          reportKmsWarmCacheFallback(lookupError, true)
        }
      }
    }
  }

  if (!keySets.length) {
    throw lookupError !== undefined
      ? normalizeUnavailableError(lookupError)
      : new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
  }

  if (mode === 'vault+env-fallback') {
    const envSecret = resolveEnvInstanceSecret({ includeExplicitInstanceKey: false })
    if (envSecret) {
      keySets.push(
        deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(envSecret), normalizedScope, {
          updateScopeWarmCache: false,
        }),
      )
    }
  }

  const oldInstanceSecrets = [
    normalizeEnv(process.env.OM_SEARCH_TOKEN_OLD_INSTANCE_KEY),
    normalizeEnv(process.env.LOOKUP_HASH_OLD_PEPPER),
  ].filter((value) => value.length > 0)
  for (const oldSecret of oldInstanceSecrets) {
    keySets.push(
      deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(oldSecret), normalizedScope, {
        updateScopeWarmCache: false,
      }),
    )
  }

  const oldEncryptionKey = normalizeEnv(process.env.TENANT_DATA_ENCRYPTION_OLD_KEY)
  if (oldEncryptionKey) {
    keySets.push(
      deriveAndCacheSearchTokenKeySet(normalizeSecretToIkm(oldEncryptionKey), normalizedScope, {
        updateScopeWarmCache: false,
      }),
    )
    const derivedOldSystemDek = await deriveTenantDekWithSecret(oldEncryptionKey, SEARCH_TOKEN_SYSTEM_KEY_ID)
    if (derivedOldSystemDek?.key) {
      keySets.push(
        deriveAndCacheSearchTokenKeySet(decodeDekBytes(derivedOldSystemDek), normalizedScope, {
          updateScopeWarmCache: false,
        }),
      )
    }
  }

  const deduped = dedupeKeySets(keySets)
  if (!deduped.length) {
    throw lookupError !== undefined
      ? normalizeUnavailableError(lookupError)
      : new EncryptionUnavailableError({ retryAfterSeconds: resolveEncryptionRetryAfterSeconds() })
  }
  return deduped
}

const DEFAULT_READ_KEY_DOMAINS: readonly SearchTokenKeyDomain[] = ['plaintext', 'encrypted']

/**
 * Resolve all valid read keys (current DEK first, followed by any configured rotation
 * fallback / old DEKs) for dual-read search across plaintext and encrypted domains.
 * Returns both `'plaintext'` and `'encrypted'` keys per DEK by default; pass
 * `options.domains` to narrow to a specific domain (e.g. operational collision checks).
 */
export async function resolveSearchTokenReadKeys(
  scope: { tenantId: string | null },
  deps?: SearchTokenKeyDeps,
  options?: { updateScopeWarmCache?: boolean; domains?: readonly SearchTokenKeyDomain[] },
): Promise<SearchTokenKeyMaterial[]> {
  const keySets = await resolveSearchTokenReadKeySets(scope, deps, {
    updateScopeWarmCache: options?.updateScopeWarmCache,
  })
  const domains = options?.domains ?? DEFAULT_READ_KEY_DOMAINS
  const materials: SearchTokenKeyMaterial[] = []
  for (const keySet of keySets) {
    for (const domain of domains) {
      materials.push(domain === 'encrypted' ? keySet.encrypted : keySet.plaintext)
    }
  }
  return dedupeKeyMaterials(materials)
}

function fingerprintSearchTokenKeyConfig(mode: string, configured: boolean): string {
  const memo = getAssertMemoState()
  const hashSecret = (raw: string | undefined): string => {
    const normalized = normalizeEnv(raw)
    if (!normalized) return ''
    return crypto.createHmac('sha256', memo.fingerprintKey).update(normalized).digest('hex')
  }
  return JSON.stringify([
    mode,
    configured,
    process.env.NODE_ENV ?? '',
    process.env.ALLOW_DERIVED_KMS_FALLBACK ?? '',
    hashSecret(process.env.OM_SEARCH_TOKEN_INSTANCE_KEY),
    hashSecret(process.env.LOOKUP_HASH_PEPPER),
    hashSecret(process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY),
    hashSecret(process.env.TENANT_DATA_ENCRYPTION_KEY),
  ])
}

/**
 * Fail-fast startup assertion verifying that a valid search-token key source is
 * configured. Branches explicitly on `describeKmsMode(kms)` (never `kms.isHealthy()`,
 * because `NoopKmsService.isHealthy()` returns `true` when encryption is disabled).
 */
function safeDescribeKmsMode(kms: KmsService | null | undefined) {
  if (typeof describeKmsMode === 'function' && kms) {
    return describeKmsMode(kms)
  }
  return kms && kms.isConfigured?.() !== false ? ('env-key' as const) : ('none' as const)
}

export function assertSearchTokenKeyConfigured(kms?: KmsService | null): void {
  const resolvedKms = kms ?? createKmsService()
  const mode = safeDescribeKmsMode(resolvedKms)
  const configured = resolvedKms.isConfigured?.() !== false
  const fingerprint = fingerprintSearchTokenKeyConfig(mode, configured)
  const memo = getAssertMemoState()
  if (memo.lastOkFingerprint === fingerprint) return

  if (mode === 'disabled') {
    const secret = resolveEnvInstanceSecret({ includeExplicitInstanceKey: true })
    if (!secret) {
      throw new SearchTokenKeyConfigurationError(
        '[internal] Search token hashing requires OM_SEARCH_TOKEN_INSTANCE_KEY, LOOKUP_HASH_PEPPER, TENANT_DATA_ENCRYPTION_FALLBACK_KEY, or TENANT_DATA_ENCRYPTION_KEY when TENANT_DATA_ENCRYPTION is disabled',
      )
    }
    memo.lastOkFingerprint = fingerprint
    return
  }

  if (mode === 'none' || !configured) {
    throw new SearchTokenKeyConfigurationError(
      '[internal] Search token hashing requires a configured KMS key source (VAULT_ADDR/VAULT_TOKEN, OM_KMS_DRIVER, TENANT_DATA_ENCRYPTION_FALLBACK_KEY, or TENANT_DATA_ENCRYPTION_KEY)',
    )
  }

  memo.lastOkFingerprint = fingerprint
}

/**
 * Resolve optional search-token key dependencies (`tenantEncryptionService` and
 * `kmsService`) from an existing DI container without creating a new container.
 */
export function resolveSearchTokenKeyDepsFromContainer(
  container: { resolve?: <T = unknown>(name: string) => T } | null | undefined,
): SearchTokenKeyDeps {
  if (!container || typeof container.resolve !== 'function') return {}
  let encryptionService: WriteKeyService | null = null
  try {
    encryptionService = container.resolve<WriteKeyService>('tenantEncryptionService') ?? null
  } catch {
    encryptionService = null
  }
  let kmsService: KmsService | null = null
  try {
    kmsService = container.resolve<KmsService>('kmsService') ?? null
  } catch {
    kmsService = null
  }
  return { encryptionService, kmsService }
}

/**
 * Evict cached derived HMAC keys (for a single tenant, the global instance scope,
 * or all entries when `tenantId` is omitted).
 */
export function clearSearchTokenKeyCache(tenantId?: string | null): void {
  const state = getKeyCacheState()
  if (tenantId === undefined) {
    state.byDekFingerprint.clear()
    state.writeByScope.clear()
    state.readByScope.clear()
    const memo = getAssertMemoState()
    memo.lastOkFingerprint = null
    return
  }
  const normalizedScope = tenantId === SEARCH_TOKEN_SYSTEM_KEY_ID ? null : normalizeScopeTenantId(tenantId)
  const scopeKey = scopeCacheKey(normalizedScope)
  const prefix = `${scopeKey}:`
  for (const key of Array.from(state.byDekFingerprint.keys())) {
    if (key.startsWith(prefix)) state.byDekFingerprint.delete(key)
  }
  state.writeByScope.delete(scopeKey)
  state.readByScope.delete(scopeKey)
}

function ensureDekInvalidationHookRegistered(): void {
  const g = globalThis as Record<symbol, unknown>
  if (g[SEARCH_TOKEN_KEY_INVALIDATION_REGISTERED_KEY]) return
  if (typeof registerDekInvalidationListener !== 'function') return
  g[SEARCH_TOKEN_KEY_INVALIDATION_REGISTERED_KEY] = true
  registerDekInvalidationListener((tenantId) => {
    clearSearchTokenKeyCache(tenantId === SEARCH_TOKEN_SYSTEM_KEY_ID ? null : tenantId)
  })
}

ensureDekInvalidationHookRegistered()
