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
import { createLogger } from '../logger'
import { createBoundedTtlMemo } from '../query/bounded-ttl-memo'
import { resolveTimeoutMs } from '../http/fetchWithTimeout'
import { VaultKmsClient } from '@open-mercato/kms-driver-vault/client'
import { describeKmsDriverSelection, getSelectedKmsDriverService } from './kms-driver'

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
 * `Retry-After` seconds for an `EncryptionUnavailableError`: the Vault recovery cooldown while a
 * remote key store (Vault or a selected KMS driver) is configured, so clients retry after it may
 * have recovered; `null` when no key store is configured, where retrying cannot help.
 */
export function resolveEncryptionRetryAfterSeconds(): number | null {
  const remoteKeyStore = Boolean(process.env.VAULT_ADDR?.trim()) || describeKmsDriverSelection().kind === 'driver'
  if (!remoteKeyStore) return null
  return Math.max(1, Math.ceil(resolveVaultRecoveryCooldownMs() / 1000))
}

export type TenantDek = {
  tenantId: string
  key: string // base64
  fetchedAt: number
}

export interface KmsService {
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
   * `true` when a `getTenantReadDeks` listing that returns is complete: the KMS throws on a
   * dependency failure instead of returning a degraded list, so the current key was among the keys
   * it listed. Set by the explicit-driver host; wrappers forward it. Optional: without it a caller
   * treats the current key as in hand only when `getCachedTenantDek` returns one.
   */
  readonly readKeyListingIsComplete?: boolean
  /**
   * The one key a write may use for this tenant, provisioning one when `createIfMissing` is set.
   * Optional: without it {@link resolveWriteDek} keeps the legacy selection. Only `resolveWriteDek`
   * consults it today; `TenantDataEncryptionService.getWriteDek` starts using it with the strict
   * write resolver.
   */
  resolveTenantWriteDek?(tenantId: string, options?: { createIfMissing?: boolean }): Promise<TenantDek | null>
  /**
   * Which key source this KMS uses, for the boot banner. Optional: {@link describeKmsMode} reports
   * `driver:<id>` for an explicitly selected driver and `custom` for a KMS without it.
   */
  describeMode?(): KmsMode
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
 */
export async function resolveReadDeks(
  kms: KmsService,
  keyId: string | null | undefined,
): Promise<TenantDek[]> {
  if (!keyId) return []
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

class FallbackKmsService implements KmsService {
  private notified = false
  constructor(
    private readonly primary: KmsService,
    private readonly fallback: KmsService | null,
    private readonly onFallback?: () => void,
  ) {}

  isHealthy(): boolean {
    return this.primary.isHealthy() || Boolean(this.fallback?.isHealthy?.())
  }

  describeMode(): KmsMode {
    return this.fallback ? 'vault+env-fallback' : 'vault'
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
      return this.fallback.getTenantDek(tenantId)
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
      return this.fallback.createTenantDek(tenantId)
    }
    return null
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

  invalidateDek(tenantId: string): void {
    this.primary.invalidateDek?.(tenantId)
    this.fallback?.invalidateDek?.(tenantId)
  }
}

type VaultClientOpts = {
  vaultAddr?: string
  vaultToken?: string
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

type DerivedSecret = { secret: string; source: 'explicit' | 'dev-default'; envName: string }

function resolveDerivedKeySecret(): DerivedSecret | null {
  const candidates: Array<{ value: string | null; envName: string }> = [
    { value: process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY ?? null, envName: 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY' },
    { value: process.env.TENANT_DATA_ENCRYPTION_KEY ?? null, envName: 'TENANT_DATA_ENCRYPTION_KEY' },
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

function fingerprintDerivedRoot(root: Buffer): string {
  return crypto.createHmac('sha256', derivedRootFingerprintKey).update(root).digest('hex')
}

function deriveTenantKey(root: Buffer, rootFingerprint: string, tenantId: string): Promise<string> {
  const memoKey = `${rootFingerprint}:${tenantId}`
  const derived = derivedTenantKeys.get(memoKey)
  if (derived !== undefined) return Promise.resolve(derived)
  const pending = pendingTenantKeyDerivations.get(memoKey)
  if (pending) return pending
  const derivation = new Promise<string>((resolve, reject) => {
    crypto.pbkdf2(root, tenantId, DERIVED_KEY_ITERATIONS, DERIVED_KEY_LENGTH, 'sha512', (err, key) => {
      if (err) reject(err)
      else resolve(key.toString('base64'))
    })
  })
  pendingTenantKeyDerivations.set(memoKey, derivation)
  derivation.then(
    (key) => derivedTenantKeys.set(memoKey, key),
    () => undefined,
  ).finally(() => {
    if (pendingTenantKeyDerivations.get(memoKey) === derivation) pendingTenantKeyDerivations.delete(memoKey)
  })
  return derivation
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
    super({
      vaultAddr: opts.vaultAddr || process.env.VAULT_ADDR || '',
      vaultToken: opts.vaultToken || process.env.VAULT_TOKEN || '',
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
}

let loggedDerivedKeyFallbackBanner = false

export function buildDerivedKeyFallbackBannerLines(opts: DerivedSecret): string[] {
  const sourceLine =
    opts.source === 'explicit' ? `Source: ${opts.envName}` : 'Source: dev default secret (do NOT use in production)'
  return [
    '🚨 Using derived tenant encryption keys (Vault unavailable / no DEK)',
    sourceLine,
    'Persist this secret securely. Without it, encrypted tenant data cannot be recovered after restart.',
  ]
}

function logDerivedKeyFallbackBanner(opts: DerivedSecret): void {
  if (process.env.NODE_ENV === 'test' || loggedDerivedKeyFallbackBanner) return
  loggedDerivedKeyFallbackBanner = true
  writeKmsWarning(buildDerivedKeyFallbackBannerLines(opts))
  logger.warn('Using derived tenant encryption keys (Vault unavailable / no DEK)', {
    fallbackSource: opts.envName,
  })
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
  if (mode === 'none') {
    return [
      header,
      'No key source is configured: set TENANT_DATA_ENCRYPTION_FALLBACK_KEY or VAULT_ADDR/VAULT_TOKEN, then restart.',
      'Nothing is encrypted until a key source is configured; this does not recover on its own.',
      policyLine,
    ]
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

/**
 * The process KMS service. With `OM_KMS_DRIVER` set this is the initialized handle of the
 * explicitly selected npm driver (see `./kms-driver`); otherwise the legacy Vault / derived-key /
 * disabled selection below applies unchanged.
 */
export function createKmsService(): KmsService {
  const selected = getSelectedKmsDriverService()
  if (selected) return selected
  if (!isTenantDataEncryptionEnabled()) return new NoopKmsService()
  const primary = new HashicorpVaultKmsService()

  const derived = resolveDerivedKeySecret()
  const fallback = derived ? new DerivedKmsService(derived.secret) : null
  const notifyFallback = derived
    ? () => {
        logDerivedKeyFallbackBanner(derived)
      }
    : undefined

  if (!primary.isHealthy()) {
    if (fallback) {
      notifyFallback?.()
      return fallback
    }
    logger.warn('Vault not healthy or misconfigured (missing VAULT_ADDR/VAULT_TOKEN) and no fallback secret provided; falling back to noop KMS')
    return new NoopKmsService()
  }

  if (fallback) {
    return new FallbackKmsService(primary, fallback, notifyFallback)
  }

  return primary
}

export { hashForLookup }
