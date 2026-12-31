import type { CommandRecoveryPurposeKeys } from '../commands/safe-recovery-ledger'
import { assertEncryptionKeyPolicy } from './keyPolicy'
import crypto from 'node:crypto'
import { writeKmsWarning } from './kms-warning-presentation'
import { hashForLookup } from './aes'
import {
  isEncryptionDebugEnabled,
  isTenantDataEncryptionEnabled,
  resolveEncryptionUnavailablePolicy,
  type EncryptionUnavailablePolicy,
} from './toggles'
import { parseBooleanToken } from '../boolean'
import { readSecretEnv } from '../env/secretEnv'
import { createLogger } from '../logger'
import { createBoundedTtlMemo } from '../query/bounded-ttl-memo'
import { resolveTimeoutMs } from '../http/fetchWithTimeout'
import { VaultKmsClient, type VaultPreflightResult } from '@open-mercato/kms-driver-vault/client'
import { describeKmsDriverSelection, getSelectedKmsDriverService } from './kms-driver'
import { notifyDekInvalidated, registerDekInvalidationListener } from './dekInvalidation'
import { recordDekCacheMetric } from './metrics'
import { refuseNoopKmsInProduction } from './keyRequirement'

export { notifyDekInvalidated, registerDekInvalidationListener, type DekInvalidationListener } from './dekInvalidation'

const logger = createLogger('shared').child({ component: 'kms' })

const DEFAULT_VAULT_REQUEST_TIMEOUT_MS = 1_000
const DEFAULT_VAULT_RECOVERY_COOLDOWN_MS = 30_000

function resolveVaultRequestTimeoutMs(): number {
  const raw = process.env.VAULT_REQUEST_TIMEOUT_MS
  const parsed = raw ? Number.parseInt(raw, 10) : undefined
  return resolveTimeoutMs(parsed, DEFAULT_VAULT_REQUEST_TIMEOUT_MS)
}

export function resolveVaultRecoveryCooldownMs(): number {
  const raw = process.env.VAULT_RECOVERY_COOLDOWN_MS
  const parsed = raw ? Number.parseInt(raw, 10) : undefined
  return resolveTimeoutMs(parsed, DEFAULT_VAULT_RECOVERY_COOLDOWN_MS)
}

/**
 * Whether Vault is configured for the implicit KMS selection: a non-empty `VAULT_ADDR` (D64). A
 * missing both Vault credential sources does not make it "not configured"; it is a configuration error that fails
 * closed (no write key) instead of writing with the env fallback key.
 */
export function isVaultAddressConfigured(): boolean {
  return Boolean(normalizeEnv(process.env.VAULT_ADDR))
}

function hasVaultTokenSource(): boolean {
  return Boolean(normalizeEnv(process.env.VAULT_TOKEN_FILE) || normalizeEnv(process.env.VAULT_TOKEN))
}

function isVaultConfigured(): boolean {
  return isVaultAddressConfigured() && hasVaultTokenSource()
}

/**
 * `Retry-After` seconds for an `EncryptionUnavailableError`: the Vault recovery cooldown while a
 * remote key store (Vault with its address and token, or a selected KMS driver) is configured, so
 * clients retry after it may have recovered; `null` when no key store is configured or Vault lacks
 * its token, where retrying cannot help (D69).
 */
export function resolveEncryptionRetryAfterSeconds(): number | null {
  const remoteKeyStore = isVaultConfigured() || describeKmsDriverSelection().kind === 'driver'
  if (!remoteKeyStore) return null
  return Math.max(1, Math.ceil(resolveVaultRecoveryCooldownMs() / 1000))
}

export type TenantDek = {
  tenantId: string
  key: string // base64
  fetchedAt: number
}

export interface KmsService {
  readonly commandRecoveryPurposeKeys?: CommandRecoveryPurposeKeys

  /**
   * The legacy key lookup. Do not call directly: decrypt with {@link resolveReadDeks}, write with
   * {@link resolveWriteDek}, or use `TenantDataEncryptionService.getReadDeks()`/`getWriteDek()`.
   * Kept with today's results for out-of-tree callers until at least 0.14.0;
   * `encryption-key-getter-callers.test.ts` keeps in-repo code off it.
   */
  getTenantDek(tenantId: string): Promise<TenantDek | null>
  /**
   * The legacy key provisioning. Do not call directly: use {@link resolveWriteDek} with
   * `createIfMissing`. Kept with today's results for out-of-tree callers until at least 0.14.0.
   */
  createTenantDek(tenantId: string): Promise<TenantDek | null>
  /** First issuance for a scope the host has authoritatively classified as new. */
  provisionNewScopeDek?(keyId: string): Promise<TenantDek>
  /** Opaque configuration identity the host pins before issuing externally stored keys. */
  readonly scopeProvisioningIdentity?: string
  isHealthy(): boolean
  invalidateDek?(tenantId: string): void
  /**
   * A DEK this KMS already holds, without contacting the key store. Unlike `getTenantDek` it does
   * not depend on `isHealthy()`, so a key fetched before a transient outage stays usable while the
   * circuit breaker cools down.
   */
  getCachedTenantDek?(tenantId: string): TenantDek | null
  /**
   * Every key a decrypt may try for this tenant, current key first. With Vault and an env fallback
   * key both configured this adds the derived key, which seals values written during a Vault
   * outage. Optional: callers that get no list decrypt with `getTenantDek()` alone.
   */
  getTenantReadDeks?(tenantId: string): Promise<TenantDek[]>
  /**
   * Like {@link getTenantReadDeks}, except a primary key-store outage or failure throws instead of
   * silently degrading to a fallback-only list. A healthy primary that legitimately has no key for
   * `tenantId` (e.g. Vault 404 absent) still returns any configured fallback keys.
   *
   * Used by fail-closed search token reads so a Vault outage never causes silent 0-hit searches
   * against Vault-indexed rows while preserving non-search `getTenantReadDeks` behavior.
   */
  getStrictTenantReadDeks?(tenantId: string): Promise<TenantDek[]>
  /**
   * `true` when a `getTenantReadDeks` listing that returns is complete: the KMS throws on a
   * dependency failure instead of returning a degraded list, so the current key was among the keys
   * it listed. Set by the explicit-driver host; wrappers forward it. Optional: without it a caller
   * treats the current key as in hand only when `getCachedTenantDek` returns one.
   */
  readonly readKeyListingIsComplete?: boolean
  /**
   * The one key a write may use for this tenant, provisioning one when `createIfMissing` is set;
   * never the env-derived key while Vault is configured. Implemented by the Vault KMS (Vault-only
   * and Vault with an env fallback key). A KMS that has it makes `TenantDataEncryptionService` use
   * the strict write resolver; without it {@link resolveWriteDek} keeps the legacy selection.
   * Throws when the key store fails or refuses; `null` means no key exists (or Vault lacks its token).
   */
  resolveTenantWriteDek?(tenantId: string, options?: { createIfMissing?: boolean }): Promise<TenantDek | null>
  /**
   * Which key source this KMS uses, for the boot banner. Optional: {@link describeKmsMode} reports
   * `driver:<id>` for an explicitly selected driver and `custom` for a KMS without it.
   */
  describeMode?(): KmsMode
  /**
   * `false` when the KMS lacks configuration it needs to reach its key store (Vault without
   * `VAULT_TOKEN`). That is not an outage: `TenantDataEncryptionService` then remembers no `absent`
   * answer for the tenant (spec 3c.2). Optional: a KMS without it counts as configured.
   */
  isConfigured?(): boolean
}

/**
 * The key source of the process KMS. `none` means encryption is on and no key source is
 * configured; `disabled` means `TENANT_DATA_ENCRYPTION` is off.
 */
export type KmsMode =
  | 'disabled'
  | 'none'
  | 'env-key'
  | 'vault'
  | 'vault+env-fallback'
  | 'custom'
  | `driver:${string}`

function dedupeDeks(deks: ReadonlyArray<TenantDek | null | undefined>): TenantDek[] {
  const result: TenantDek[] = []
  for (const dek of deks) {
    if (!dek || result.some((existing) => existing.key === dek.key)) continue
    result.push(dek)
  }
  return result
}

/**
 * Every key a decrypt may try for `keyId`, the current key first. Uses
 * `KmsService.getTenantReadDeks` when the KMS has it, otherwise the single key from
 * `getTenantDek`. `null` entries are dropped; a throwing lookup propagates. Never provisions a key.
 *
 * When `options.strictPrimary` is true, primary key-store outages/failures throw instead of
 * degrading silently to fallback-only keys (`getStrictTenantReadDeks` / `resolveTenantWriteDek`).
 */
export async function resolveReadDeks(
  kms: KmsService,
  keyId: string | null | undefined,
  options?: { strictPrimary?: boolean },
): Promise<TenantDek[]> {
  if (!keyId) return []
  if (options?.strictPrimary === true) {
    if (typeof kms.getStrictTenantReadDeks === 'function') {
      return dedupeDeks(await kms.getStrictTenantReadDeks(keyId))
    }
    if (typeof kms.getTenantReadDeks === 'function') {
      if (typeof kms.resolveTenantWriteDek === 'function' && kms.describeMode?.() === 'vault+env-fallback') {
        const primary = await kms.resolveTenantWriteDek(keyId, { createIfMissing: false })
        const listed = await kms.getTenantReadDeks(keyId)
        return dedupeDeks([primary, ...listed])
      }
      return dedupeDeks(await kms.getTenantReadDeks(keyId))
    }
    if (typeof kms.resolveTenantWriteDek === 'function') {
      return dedupeDeks([await kms.resolveTenantWriteDek(keyId, { createIfMissing: false })])
    }
  }
  if (typeof kms.getTenantReadDeks === 'function') {
    return dedupeDeks(await kms.getTenantReadDeks(keyId))
  }
  return dedupeDeks([await kms.getTenantDek(keyId)])
}

/**
 * The one key a write for `keyId` may use. Uses `KmsService.resolveTenantWriteDek` when the KMS
 * has it; otherwise the legacy selection (`getTenantDek`, then `createTenantDek` when
 * `createIfMissing` is set). A throwing lookup propagates and provisions nothing.
 */
export async function resolveWriteDek(
  kms: KmsService,
  keyId: string | null | undefined,
  options?: { createIfMissing?: boolean },
): Promise<TenantDek | null> {
  if (!keyId) return null
  const createIfMissing = options?.createIfMissing === true
  if (typeof kms.resolveTenantWriteDek === 'function') {
    return (await kms.resolveTenantWriteDek(keyId, { createIfMissing })) ?? null
  }
  const existing = await kms.getTenantDek(keyId)
  if (existing || !createIfMissing) return existing ?? null
  return (await kms.createTenantDek(keyId)) ?? null
}

type VaultPrimaryKms = KmsService & { isConfigured?(): boolean }

const LEGACY_DERIVED_KEY_WARNING_KEY = Symbol.for('@open-mercato/shared/kms-legacy-derived-key-warning')

/**
 * Warns once per process that a legacy key getter (`getTenantDek`/`createTenantDek`, and
 * `TenantDataEncryptionService.getDek`/`createDek` through them) handed out the env-derived key
 * while Vault is configured: since the strict write resolver a value sealed with it is a value no
 * in-repo write would produce (D54).
 */
function warnLegacyDerivedKeyHandout(): void {
  const state = globalThis as typeof globalThis & { [LEGACY_DERIVED_KEY_WARNING_KEY]?: boolean }
  if (state[LEGACY_DERIVED_KEY_WARNING_KEY]) return
  state[LEGACY_DERIVED_KEY_WARNING_KEY] = true
  logger.warn('A deprecated tenant key getter returned the env fallback key while Vault is configured', {
    hint: 'getDek()/createDek() and KmsService.getTenantDek()/createTenantDek() keep the legacy key selection until their removal; write through requireWriteDek()/resolveWriteDek(), which never seal with the env fallback key while Vault is configured.',
  })
}

/** Test seam for the once-per-process legacy derived-key warning. */
export function resetLegacyDerivedKeyWarningForTests(): void {
  const state = globalThis as typeof globalThis & { [LEGACY_DERIVED_KEY_WARNING_KEY]?: boolean }
  delete state[LEGACY_DERIVED_KEY_WARNING_KEY]
}

class FallbackKmsService implements KmsService {
  private notified = false
  constructor(
    private readonly primary: VaultPrimaryKms,
    private readonly fallback: KmsService | null,
    private readonly onFallback?: () => void,
  ) {}

  isHealthy(): boolean {
    return this.primary.isHealthy() || Boolean(this.fallback?.isHealthy?.())
  }

  describeMode(): KmsMode {
    return this.fallback ? 'vault+env-fallback' : 'vault'
  }

  isConfigured(): boolean {
    return this.primary.isConfigured?.() !== false
  }

  private notifyFallback() {
    if (this.notified) return
    this.notified = true
    this.onFallback?.()
  }

  private async fromPrimary<T>(op: () => Promise<T | null>): Promise<T | null> {
    try {
      return await op()
    } catch (err) {
      logger.warn('Primary KMS failed, will try fallback', { err })
      return null
    }
  }

  getCachedTenantDek(tenantId: string): TenantDek | null {
    return this.primary.getCachedTenantDek?.(tenantId) ?? null
  }

  async getTenantDek(tenantId: string): Promise<TenantDek | null> {
    const cached = this.getCachedTenantDek(tenantId)
    if (cached) return cached
    if (this.primary.isHealthy()) {
      const dek = await this.fromPrimary(() => this.primary.getTenantDek(tenantId))
      if (dek) return dek
    }
    if (this.fallback?.isHealthy()) {
      this.notifyFallback()
      const derived = await this.fallback.getTenantDek(tenantId)
      if (derived) warnLegacyDerivedKeyHandout()
      return derived
    }
    return null
  }

  async createTenantDek(tenantId: string): Promise<TenantDek | null> {
    if (this.primary.isHealthy()) {
      const dek = await this.fromPrimary(() => this.primary.createTenantDek(tenantId))
      if (dek) return dek
    }
    if (this.fallback?.isHealthy()) {
      this.notifyFallback()
      const derived = await this.fallback.createTenantDek(tenantId)
      if (derived) warnLegacyDerivedKeyHandout()
      return derived
    }
    return null
  }

  /**
   * The strict write key: the Vault key only, never the env-derived key (D57, D72). Cached Vault key
   * first; the primary's `resolveTenantWriteDek` sends no request while its breaker is open and
   * throws for a refusal or failure. A primary without its token is a configuration error, not an
   * outage: `null`, without asking it (D64).
   */
  async resolveTenantWriteDek(tenantId: string, options?: { createIfMissing?: boolean }): Promise<TenantDek | null> {
    const cached = this.getCachedTenantDek(tenantId)
    if (cached) return cached
    if (this.primary.isConfigured?.() === false) return null
    if (typeof this.primary.resolveTenantWriteDek !== 'function') {
      throw new Error('[internal] The Vault KMS cannot resolve a strict write key')
    }
    return (await this.primary.resolveTenantWriteDek(tenantId, options)) ?? null
  }

  async getTenantReadDeks(tenantId: string): Promise<TenantDek[]> {
    const deks: TenantDek[] = []
    const primaryDek = this.getCachedTenantDek(tenantId)
      ?? (this.primary.isHealthy() ? await this.fromPrimary(() => this.primary.getTenantDek(tenantId)) : null)
    if (primaryDek) deks.push(primaryDek)
    const fallbackDek = this.fallback?.isHealthy() ? await this.fallback.getTenantDek(tenantId) : null
    if (fallbackDek && !deks.some((dek) => dek.key === fallbackDek.key)) deks.push(fallbackDek)
    return deks
  }

  async getStrictTenantReadDeks(tenantId: string): Promise<TenantDek[]> {
    const deks: TenantDek[] = []
    let primaryDek = this.getCachedTenantDek(tenantId)
    if (!primaryDek) {
      if (this.primary.isConfigured?.() === false) {
        throw new Error('[internal] Primary Vault KMS is not configured')
      }
      if (typeof this.primary.resolveTenantWriteDek === 'function') {
        primaryDek = (await this.primary.resolveTenantWriteDek(tenantId, { createIfMissing: false })) ?? null
      } else {
        if (!this.primary.isHealthy()) {
          throw new Error('[internal] Primary KMS is unhealthy')
        }
        primaryDek = await this.primary.getTenantDek(tenantId)
        if (!primaryDek && !this.primary.isHealthy()) {
          throw new Error('[internal] Primary KMS became unhealthy during read')
        }
      }
    }
    if (primaryDek) deks.push(primaryDek)
    const fallbackDek = this.fallback?.isHealthy() ? await this.fallback.getTenantDek(tenantId) : null
    if (fallbackDek && !deks.some((dek) => dek.key === fallbackDek.key)) deks.push(fallbackDek)
    return deks
  }

  invalidateDek(tenantId: string): void {
    this.primary.invalidateDek?.(tenantId)
    this.fallback?.invalidateDek?.(tenantId)
    notifyDekInvalidated(tenantId)
  }
}

type VaultClientOpts = {
  vaultAddr?: string
  vaultToken?: string
  vaultTokenFile?: string
  mountPath?: string
  ttlMs?: number
  requestTimeoutMs?: number
  recoveryCooldownMs?: number
  redactSensitiveLogs?: boolean
}

function normalizeEnv(value: string | undefined): string {
  if (!value) return ''
  return value.trim().replace(/(?:^['"]|['"]$)/g, '')
}

export type DerivedSecret = { secret: string; source: 'explicit' | 'dev-default'; envName: string }

export function resolveDerivedKeySecret(): DerivedSecret | null {
  const candidates: Array<{ value: string | null; envName: string }> = [
    { value: readSecretEnv('TENANT_DATA_ENCRYPTION_FALLBACK_KEY') ?? null, envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' },
    { value: readSecretEnv('TENANT_DATA_ENCRYPTION_KEY') ?? null, envName: 'TENANT_DATA_ENCRYPTION_KEY' },
  ]
  for (const raw of candidates) {
    const normalized = normalizeEnv(raw.value ?? undefined)
    if (normalized) return { secret: normalized, source: 'explicit', envName: raw.envName }
  }
  if (
    process.env.NODE_ENV !== 'production'
    && parseBooleanToken(process.env.ALLOW_DERIVED_KMS_FALLBACK) === true
  ) {
    return { secret: 'om-dev-tenant-encryption', source: 'dev-default', envName: 'DEV_DEFAULT' }
  }
  return null
}

export class NoopKmsService implements KmsService {
  isHealthy(): boolean { return !isTenantDataEncryptionEnabled() }
  describeMode(): KmsMode { return isTenantDataEncryptionEnabled() ? 'none' : 'disabled' }
  async getTenantDek(): Promise<TenantDek | null> { return null }
  async createTenantDek(): Promise<TenantDek | null> { return null }
}

const DERIVED_KEY_ITERATIONS = 310_000
const DERIVED_KEY_LENGTH = 32

const derivedTenantKeys = createBoundedTtlMemo<string>({
  ttlEnv: 'OM_KMS_DERIVED_KEY_CACHE_TTL_MS',
  maxEntriesEnv: 'OM_KMS_DERIVED_KEY_CACHE_MAX_ENTRIES',
  defaultTtlMs: 15 * 60 * 1000,
  defaultMaxEntries: 1_000,
})
const pendingTenantKeyDerivations = new Map<string, Promise<string>>()
const derivedRootFingerprintKey = crypto.randomBytes(32)

registerDekInvalidationListener(() => {
  derivedTenantKeys.clear()
  pendingTenantKeyDerivations.clear()
})

function fingerprintDerivedRoot(root: Buffer): string {
  return crypto.createHmac('sha256', derivedRootFingerprintKey).update(root).digest('hex')
}

function deriveTenantKey(root: Buffer, rootFingerprint: string, tenantId: string): Promise<string> {
  const memoKey = `${rootFingerprint}:${tenantId}`
  const derived = derivedTenantKeys.get(memoKey)
  if (derived !== undefined) {
    recordDekCacheMetric('derived', 'hit')
    return Promise.resolve(derived)
  }
  const pending = pendingTenantKeyDerivations.get(memoKey)
  if (pending) {
    recordDekCacheMetric('derived', 'coalesced')
    return pending
  }
  recordDekCacheMetric('derived', 'miss')
  const derivation = new Promise<string>((resolve, reject) => {
    crypto.pbkdf2(root, tenantId, DERIVED_KEY_ITERATIONS, DERIVED_KEY_LENGTH, 'sha512', (err, key) => {
      if (err) reject(err)
      else resolve(key.toString('base64'))
    })
  })
  pendingTenantKeyDerivations.set(memoKey, derivation)
  derivation.then(
    (key) => {
      if (pendingTenantKeyDerivations.get(memoKey) === derivation) derivedTenantKeys.set(memoKey, key)
    },
    () => undefined,
  ).finally(() => {
    if (pendingTenantKeyDerivations.get(memoKey) === derivation) pendingTenantKeyDerivations.delete(memoKey)
  })
  return derivation
}

/**
 * Derive a deterministic tenant/system DEK from an explicit secret (such as
 * `TENANT_DATA_ENCRYPTION_OLD_KEY` during rotation dual-read) using the shared
 * bounded TTL memo (`derivedTenantKeys`, async `crypto.pbkdf2`, 15 min TTL,
 * 1,000 cap) instead of constructing a per-call `DerivedKmsService` or unbounded map.
 */
export async function deriveTenantDekWithSecret(
  secret: string,
  keyId: string,
): Promise<TenantDek | null> {
  const normalized = normalizeEnv(secret)
  if (!normalized || !keyId) return null
  const root = crypto.createHash('sha256').update(normalized).digest()
  const rootFingerprint = fingerprintDerivedRoot(root)
  return {
    tenantId: keyId,
    key: await deriveTenantKey(root, rootFingerprint, keyId),
    fetchedAt: Date.now(),
  }
}

class DerivedKmsService implements KmsService {
  private root: Buffer
  private readonly rootFingerprint: string
  constructor(secret: string) {
    // Derive a stable root key from the provided secret so derived tenant keys are deterministic
    this.root = crypto.createHash('sha256').update(secret).digest()
    this.rootFingerprint = fingerprintDerivedRoot(this.root)
  }

  isHealthy(): boolean {
    return true
  }

  describeMode(): KmsMode {
    return 'env-key'
  }

  invalidateDek(tenantId: string): void {
    notifyDekInvalidated(tenantId)
  }

  async getTenantDek(tenantId: string): Promise<TenantDek | null> {
    if (!tenantId) return null
    return { tenantId, key: await deriveTenantKey(this.root, this.rootFingerprint, tenantId), fetchedAt: Date.now() }
  }

  async createTenantDek(tenantId: string): Promise<TenantDek | null> {
    return this.getTenantDek(tenantId)
  }
}

/**
 * Compatibility facade over the Vault KV v2 client extracted to `@open-mercato/kms-driver-vault`.
 * Keeps the published constructor, its `VAULT_*` environment defaults and the legacy
 * null-on-failure contract used by the implicit Vault selection. The registered
 * `open-mercato/vault` driver uses the same client in strict mode.
 */
export class HashicorpVaultKmsService extends VaultKmsClient implements KmsService {
  constructor(opts: VaultClientOpts = {}) {
    const vaultAddr = opts.vaultAddr || process.env.VAULT_ADDR || ''
    super({
      vaultAddr,
      dekCacheTtlMs: vaultAddr.trim() ? process.env.VAULT_DEK_CACHE_TTL_MS : undefined,
      vaultToken: opts.vaultToken || process.env.VAULT_TOKEN || '',
      vaultTokenFile: opts.vaultTokenFile ?? process.env.VAULT_TOKEN_FILE,
      mountPath: opts.mountPath || process.env.VAULT_KV_PATH || undefined,
      ttlMs: opts.ttlMs,
      requestTimeoutMs: resolveTimeoutMs(opts.requestTimeoutMs, resolveVaultRequestTimeoutMs()),
      recoveryCooldownMs: resolveTimeoutMs(opts.recoveryCooldownMs, resolveVaultRecoveryCooldownMs()),
      redactSensitiveLogs: opts.redactSensitiveLogs === true,
      logger,
      debug: isEncryptionDebugEnabled(),
    })
  }

  describeMode(): KmsMode {
    return 'vault'
  }

  override invalidateDek(tenantId: string): void {
    super.invalidateDek(tenantId)
    notifyDekInvalidated(tenantId)
  }
}

let loggedDerivedKeyFallbackBanner = false

export function buildDerivedKeyFallbackBannerLines(
  opts: DerivedSecret,
  mode: 'env-key' | 'vault+env-fallback' = 'env-key',
): string[] {
  const sourceLine =
    opts.source === 'explicit' ? `Source: ${opts.envName}` : 'Source: dev default secret (do NOT use in production)'
  if (mode === 'vault+env-fallback') {
    return [
      '🚨 Env fallback tenant encryption key in use for reading only (Vault unavailable or has no key for a tenant)',
      sourceLine,
      'Values sealed with it stay readable; new values are sealed with the Vault key only. Keep this secret until that data is re-sealed.',
    ]
  }
  return [
    '🚨 Using derived tenant encryption keys (Vault unavailable / no DEK)',
    sourceLine,
    'Persist this secret securely. Without it, encrypted tenant data cannot be recovered after restart.',
  ]
}

function logDerivedKeyFallbackBanner(opts: DerivedSecret, mode: 'env-key' | 'vault+env-fallback'): void {
  if (process.env.NODE_ENV === 'test' || loggedDerivedKeyFallbackBanner) return
  loggedDerivedKeyFallbackBanner = true
  writeKmsWarning(buildDerivedKeyFallbackBannerLines(opts, mode))
  logger.warn(
    mode === 'vault+env-fallback'
      ? 'Env fallback tenant encryption key in use for reading only (Vault unavailable or has no key for a tenant)'
      : 'Using derived tenant encryption keys (Vault unavailable / no DEK)',
    { fallbackSource: opts.envName },
  )
}

/**
 * What the runtime should do about tenant data encryption right now.
 *
 * `isHealthy()` alone cannot answer this: {@link NoopKmsService} reports healthy precisely when
 * encryption is switched OFF, so `enabled && healthy` collapses correctly but a bare
 * `if (!kms.isHealthy())` guard reads the two opposite situations as the same one. They call for
 * opposite handling, so name them:
 *
 * - `disabled`    — the operator set `TENANT_DATA_ENCRYPTION=no`. Plaintext is the intended
 *                   outcome; degrade to it rather than failing.
 * - `active`      — encryption is on and a DEK is reachable. Encrypt.
 * - `unavailable` — encryption is on but no DEK is reachable (Vault down, no fallback secret).
 *                   Data that is meant to be ciphertext MUST NOT be written as plaintext; callers
 *                   holding secrets fail closed here (spec 2026-05-29, security finding #7).
 */
export type TenantDataEncryptionMode = 'disabled' | 'active' | 'unavailable'

export function resolveEncryptionMode(kms: Pick<KmsService, 'isHealthy'>): TenantDataEncryptionMode {
  if (!isTenantDataEncryptionEnabled()) return 'disabled'
  return kms.isHealthy() ? 'active' : 'unavailable'
}

/**
 * The key source of `kms` for operators. A selected driver (`OM_KMS_DRIVER`) reports
 * `driver:<id>` whatever its handle implements.
 */
export function describeKmsMode(kms: KmsService): KmsMode {
  const selection = describeKmsDriverSelection()
  if (selection.kind === 'driver') return `driver:${selection.id}`
  if (typeof kms.describeMode === 'function') return kms.describeMode()
  return isTenantDataEncryptionEnabled() ? 'custom' : 'disabled'
}

function describePolicyOutcome(policy: EncryptionUnavailablePolicy): string {
  return policy === 'reject'
    ? 'When no tenant key is available, writes of encrypted data are refused (503); nothing is stored in plaintext.'
    : 'When no tenant key is available, encrypted fields are stored in plaintext (secrets are still refused).'
}

export function buildKmsBootBannerLines(mode: KmsMode, policy: EncryptionUnavailablePolicy): string[] {
  const header = `Tenant data encryption: KMS mode ${mode}`
  if (mode.startsWith('driver:')) {
    return [
      header,
      'A KMS driver outage answers 503; OM_ENCRYPTION_UNAVAILABLE_POLICY does not apply to a selected driver.',
    ]
  }
  const policyLine = `OM_ENCRYPTION_UNAVAILABLE_POLICY=${policy}. ${describePolicyOutcome(policy)}`
  if (isVaultAddressConfigured() && !hasVaultTokenSource() && (mode === 'none' || mode === 'vault+env-fallback')) {
    return [
      header,
      'Configuration error: VAULT_ADDR is set, VAULT_TOKEN is empty. No tenant key can be written until VAULT_TOKEN or VAULT_TOKEN_FILE is set, or VAULT_ADDR is unset, then restart.',
      mode === 'vault+env-fallback'
        ? 'The env fallback key stays read-only: values sealed with it remain readable.'
        : 'No key source can be used; this does not recover on its own.',
      policyLine,
    ]
  }
  if (mode === 'none') {
    return [
      header,
      'No key source is configured: set TENANT_DATA_ENCRYPTION_FALLBACK_KEY or configure VAULT_ADDR with VAULT_TOKEN or VAULT_TOKEN_FILE, then restart.',
      'Nothing is encrypted until a key source is configured; this does not recover on its own.',
      policyLine,
    ]
  }
  if (mode === 'vault+env-fallback') {
    const lines = [
      header,
      'Env fallback key: read-only. Values sealed with it stay readable; new values are sealed with the Vault key only.',
    ]
    if (policy === 'plaintext') {
      lines.push('While Vault is unavailable, encrypted fields are stored without encryption (secrets are still refused). Set OM_ENCRYPTION_UNAVAILABLE_POLICY=reject to refuse those writes instead.')
    }
    lines.push(policyLine)
    return lines
  }
  return [header, policyLine]
}

const KMS_BOOT_BANNER_KEY = Symbol.for('@open-mercato/shared/kms-boot-banner')

/**
 * Prints the KMS mode and the unavailable policy once per process, whichever bootstrap entry
 * point runs first. Silent while encryption is disabled and under `NODE_ENV=test`.
 */
export function writeKmsBootBanner(kms: KmsService): void {
  const state = globalThis as typeof globalThis & { [KMS_BOOT_BANNER_KEY]?: boolean }
  if (state[KMS_BOOT_BANNER_KEY] || process.env.NODE_ENV === 'test') return
  const mode = describeKmsMode(kms)
  if (mode === 'disabled') return
  state[KMS_BOOT_BANNER_KEY] = true
  const policy = resolveEncryptionUnavailablePolicy()
  writeKmsWarning(buildKmsBootBannerLines(mode, policy))
  const fields = mode.startsWith('driver:') ? { mode } : { mode, policy }
  if (mode === 'none') logger.warn('Tenant data encryption has no key source', fields)
  else logger.info('Tenant data encryption KMS mode', fields)
}

export function resetKmsBootBannerForTests(): void {
  const state = globalThis as typeof globalThis & { [KMS_BOOT_BANNER_KEY]?: boolean }
  delete state[KMS_BOOT_BANNER_KEY]
}

const VAULT_CAPABILITY_CHECK_KEY = Symbol.for('@open-mercato/shared/kms-vault-capability-check')

type VaultCapabilityCheckLogger = Pick<typeof logger, 'info' | 'warn'>

type VaultCapabilityCheckClient = {
  preflight(signal?: AbortSignal): Promise<VaultPreflightResult>
  close(): void
}

export type VaultCapabilityCheckOptions = {
  logger?: VaultCapabilityCheckLogger
  createClient?: () => VaultCapabilityCheckClient
  /**
   * Waits this long before the first Vault request. The web server passes a delay so the check
   * does not run while Next.js is still loading the server bundle: that work blocks the event loop
   * past `VAULT_REQUEST_TIMEOUT_MS`, and every request would then time out on a healthy Vault.
   */
  startDelayMs?: number
}

/** Delay the web server's `instrumentation.ts` passes to {@link startVaultCapabilityCheck}. */
export const VAULT_CAPABILITY_CHECK_START_DELAY_MS = 5_000

function waitBeforeCapabilityCheck(delayMs: number | undefined): Promise<void> {
  if (!delayMs || delayMs <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs)
    timer.unref?.()
  })
}

/**
 * Whether the D58 capability check applies to this process configuration: encryption on, no
 * selected KMS driver, Vault with its address and token, and an env fallback key (the
 * `vault+env-fallback` mode). Never under `NODE_ENV=test`.
 */
export function shouldRunVaultCapabilityCheck(): boolean {
  if (process.env.NODE_ENV === 'test') return false
  if (!isTenantDataEncryptionEnabled()) return false
  if (describeKmsDriverSelection().kind === 'driver') return false
  return isVaultConfigured() && resolveDerivedKeySecret() !== null
}

/**
 * Logs the result of the boot-time Vault capability check (`preflight()`). The line is a snapshot
 * taken at boot and names variables and Vault checks only, never the address, token, path or key.
 */
export function logVaultCapabilityCheckResult(
  result: VaultPreflightResult,
  log: VaultCapabilityCheckLogger = logger,
): void {
  const snapshot = 'boot-time snapshot; not re-checked while the process runs'
  if (result.ok) {
    log.info('Vault capability check passed: the token can read and create tenant keys under VAULT_KV_PATH', { snapshot })
    return
  }
  const fields = { snapshot, check: result.check, code: result.code, status: result.status }
  if (result.code === 'unavailable' || result.code === 'closed' || result.code === 'misconfigured') {
    log.warn('Vault capability check skipped: Vault unreachable. Run the manual token capability check from UPGRADE_NOTES.md (vault token capabilities).', fields)
    return
  }
  if (result.check === 'capabilities') {
    log.warn('Vault capability check failed: the token cannot read and create tenant keys under VAULT_KV_PATH. Encrypted writes for a tenant without a Vault key follow OM_ENCRYPTION_UNAVAILABLE_POLICY (503 under reject) until the token policy grants them.', {
      ...fields,
      missingCapabilities: result.missingCapabilities ?? [],
    })
    return
  }
  const source = normalizeEnv(process.env.VAULT_TOKEN_FILE) ? 'the token from VAULT_TOKEN_FILE' : 'VAULT_TOKEN'
  log.warn(`Vault capability check failed: Vault rejected ${source}. No tenant key can be read or created until the token is fixed.`, fields)
}

/**
 * Starts the log-only Vault capability check (D58, D68) once per process. Meant for the web
 * server's `instrumentation.ts` `register()`: it never awaits, never rejects and never touches the
 * process KMS; it runs `preflight()` on its own Vault client and closes it afterwards. Returns the
 * running check (for tests), or `null` when it does not apply or already started in this process.
 */
export function startVaultCapabilityCheck(options: VaultCapabilityCheckOptions = {}): Promise<void> | null {
  const state = globalThis as typeof globalThis & { [VAULT_CAPABILITY_CHECK_KEY]?: boolean }
  if (state[VAULT_CAPABILITY_CHECK_KEY]) return null
  if (!shouldRunVaultCapabilityCheck()) return null
  state[VAULT_CAPABILITY_CHECK_KEY] = true
  const log = options.logger ?? logger
  const run = async () => {
    await waitBeforeCapabilityCheck(options.startDelayMs)
    const client = options.createClient ? options.createClient() : new HashicorpVaultKmsService()
    try {
      logVaultCapabilityCheckResult(await client.preflight(), log)
    } finally {
      client.close()
    }
  }
  return run().catch((err: unknown) => {
    try {
      log.warn('Vault capability check could not run', { err })
    } catch {
      return
    }
  })
}

/** Test seam for the once-per-process Vault capability check. */
export function resetVaultCapabilityCheckForTests(): void {
  const state = globalThis as typeof globalThis & { [VAULT_CAPABILITY_CHECK_KEY]?: boolean }
  delete state[VAULT_CAPABILITY_CHECK_KEY]
}

/**
 * Read-only derived-key KMS reader backed by `DerivedKmsService`'s bounded TTL memo
 * (default 1,000 entries, 15 min TTL), avoiding `createDerivedKeyKmsService`'s 10,000-key
 * throw cap. Pass `{ alreadyNormalized: true }` when the caller obtained `secret` from
 * {@link resolveDerivedKeySecret} so inner quotes or whitespace are not stripped twice.
 */
export function createDerivedKeyReader(
  secret: string,
  options: { alreadyNormalized?: boolean } = {},
): KmsService {
  const effectiveSecret = options.alreadyNormalized ? secret : normalizeEnv(secret)
  if (!effectiveSecret) throw new Error('[internal] ROTATION_KEY_UNAVAILABLE')
  const provider = new DerivedKmsService(effectiveSecret)
  return {
    isHealthy: () => provider.isHealthy(),
    describeMode: () => provider.describeMode(),
    getTenantDek: (tenantId: string) => provider.getTenantDek(tenantId),
    createTenantDek: async () => null,
    invalidateDek: (tenantId: string) => provider.invalidateDek(tenantId),
  }
}

export function createDerivedKeyKmsService(secret: string): KmsService {
  const normalized = normalizeEnv(secret)
  if (!normalized) throw new Error('[internal] ROTATION_KEY_UNAVAILABLE')
  const provider = new DerivedKmsService(normalized)
  const keys = new Map<string, TenantDek>()
  const get = async (tenantId: string): Promise<TenantDek | null> => {
    if (keys.has(tenantId)) return { ...keys.get(tenantId)! }
    if (keys.size >= 10000) throw new Error('[internal] ROTATION_COVERAGE_UNSUPPORTED')
    const key = await provider.getTenantDek(tenantId)
    if (key) keys.set(tenantId, key)
    return key ? { ...key } : null
  }
  return { isHealthy: () => provider.isHealthy(), getTenantDek: get, createTenantDek: get, invalidateDek() {} }
}

const MISSING_VAULT_TOKEN_WARNING_KEY = Symbol.for('@open-mercato/shared/kms-missing-vault-token-warning')

function warnMissingVaultTokenOnce(message: string): void {
  const state = globalThis as typeof globalThis & { [MISSING_VAULT_TOKEN_WARNING_KEY]?: boolean }
  if (state[MISSING_VAULT_TOKEN_WARNING_KEY]) return
  state[MISSING_VAULT_TOKEN_WARNING_KEY] = true
  logger.warn(message)
}

/** @internal Lets tests observe the once-per-process missing-token warning again. */
export function resetMissingVaultTokenWarningForTests(): void {
  const state = globalThis as typeof globalThis & { [MISSING_VAULT_TOKEN_WARNING_KEY]?: boolean }
  delete state[MISSING_VAULT_TOKEN_WARNING_KEY]
}

const KMS_SERVICE_MEMO_KEY = Symbol.for('@open-mercato/shared/kms-service')

type KmsServiceMemo = {
  fingerprintKey: Buffer
  entry?: { fingerprint: string; service: KmsService; vault: HashicorpVaultKmsService | null }
}

type ImplicitKmsService = { service: KmsService; vault: HashicorpVaultKmsService | null }

function readKmsServiceMemo(): KmsServiceMemo {
  const state = globalThis as typeof globalThis & { [KMS_SERVICE_MEMO_KEY]?: KmsServiceMemo }
  state[KMS_SERVICE_MEMO_KEY] ??= { fingerprintKey: crypto.randomBytes(32) }
  return state[KMS_SERVICE_MEMO_KEY]
}

function fingerprintSecret(memo: KmsServiceMemo, value: string): string {
  if (!value) return ''
  return crypto.createHmac('sha256', memo.fingerprintKey).update(value).digest('hex')
}

/**
 * Every setting the implicit KMS selection reads when it is built. Secrets enter only as an HMAC
 * under a random per-process key, so the memo never holds a token or a hash that could be guessed
 * offline.
 */
function fingerprintImplicitKmsConfiguration(memo: KmsServiceMemo): string {
  if (!isTenantDataEncryptionEnabled()) return 'disabled'
  const derived = resolveDerivedKeySecret()
  return JSON.stringify([
    isEncryptionDebugEnabled(),
    process.env.VAULT_ADDR ?? '',
    fingerprintSecret(memo, process.env.VAULT_TOKEN ?? ''),
    fingerprintSecret(memo, process.env.VAULT_TOKEN_FILE ?? ''),
    process.env.VAULT_KV_PATH ?? '',
    resolveVaultRequestTimeoutMs(),
    resolveVaultRecoveryCooldownMs(),
    process.env.VAULT_DEK_CACHE_TTL_MS ?? '',
    derived ? [derived.source, derived.envName, fingerprintSecret(memo, derived.secret)] : null,
  ])
}

/**
 * The process KMS service. With `OM_KMS_DRIVER` set this is the initialized handle of the
 * explicitly selected npm driver (see `./kms-driver`). Otherwise it is the implicit Vault /
 * derived-key / disabled selection, built once per process for the current configuration (#11821):
 * every caller shares its Vault key cache and circuit breaker, so a breaker opened by one request
 * holds for the next. A configuration change already needs a restart; a call that sees other
 * settings than the memoized instance was built for gets a new instance, which replaces it, and so
 * does a call after a caller closed the shared Vault client. Tests that need a cold instance with
 * unchanged settings call {@link resetKmsServiceForTests}.
 */
export function createKmsService(): KmsService {
  const encryptionEnabled = isTenantDataEncryptionEnabled()
  if (encryptionEnabled) assertEncryptionKeyPolicy()
  const selected = getSelectedKmsDriverService()
  if (selected) return selected
  const memo = readKmsServiceMemo()
  const fingerprint = fingerprintImplicitKmsConfiguration(memo)
  const entry = memo.entry
  if (entry?.fingerprint === fingerprint && entry.vault?.isConfigured() !== false) {
    if (encryptionEnabled && entry.service instanceof NoopKmsService) refuseNoopKmsInProduction()
    return entry.service
  }
  const built = buildImplicitKmsService()
  memo.entry = { fingerprint, ...built }
  return built.service
}

/** Test seam: forgets the process KMS, so the next `createKmsService()` builds a cold instance. */
export function resetKmsServiceForTests(): void {
  const state = globalThis as typeof globalThis & { [KMS_SERVICE_MEMO_KEY]?: KmsServiceMemo }
  delete state[KMS_SERVICE_MEMO_KEY]
}

function buildImplicitKmsService(): ImplicitKmsService {
  if (!isTenantDataEncryptionEnabled()) return { service: new NoopKmsService(), vault: null }
  const primary = new HashicorpVaultKmsService()

  const derived = resolveDerivedKeySecret()
  const fallback = derived ? new DerivedKmsService(derived.secret) : null

  if (isVaultAddressConfigured()) {
    if (fallback && derived) {
      const vault = primary.isConfigured() ? primary : null
      if (!vault) {
        warnMissingVaultTokenOnce('VAULT_ADDR is set but VAULT_TOKEN is empty: no tenant key can be written; the env fallback key is read-only')
      }
      return {
        service: new FallbackKmsService(primary, fallback, () => logDerivedKeyFallbackBanner(derived, 'vault+env-fallback')),
        vault,
      }
    }
    if (primary.isConfigured()) return { service: primary, vault: primary }
    refuseNoopKmsInProduction()
    warnMissingVaultTokenOnce('VAULT_ADDR is set but VAULT_TOKEN is empty and no fallback secret is provided; falling back to noop KMS')
    return { service: new NoopKmsService(), vault: null }
  }

  if (fallback && derived) {
    logDerivedKeyFallbackBanner(derived, 'env-key')
    return { service: fallback, vault: null }
  }
  refuseNoopKmsInProduction()
  logger.warn('Vault not configured (missing VAULT_ADDR) and no fallback secret provided; falling back to noop KMS')
  return { service: new NoopKmsService(), vault: null }
}

export { hashForLookup }
