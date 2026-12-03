import crypto from 'node:crypto'
import { writeKmsWarning } from './kms-warning-presentation'
import { generateDek, hashForLookup } from './aes'
import { isEncryptionDebugEnabled, isTenantDataEncryptionEnabled } from './toggles'
import { parseBooleanToken } from '../boolean'
import { createLogger } from '../logger'
import { createBoundedTtlMemo } from '../query/bounded-ttl-memo'
import { fetchWithTimeout, resolveTimeoutMs } from '../http/fetchWithTimeout'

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
   * The one key a write may use for this tenant, provisioning one when `createIfMissing` is set.
   * Optional: without it {@link resolveWriteDek} keeps the legacy selection. Only `resolveWriteDek`
   * consults it today; `TenantDataEncryptionService.getWriteDek` starts using it with the strict
   * write resolver.
   */
  resolveTenantWriteDek?(tenantId: string, options?: { createIfMissing?: boolean }): Promise<TenantDek | null>
}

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

type VaultReadResponse = {
  data?: { data?: { key?: string; version?: number }; metadata?: Record<string, unknown> }
}

// 'conflict' = a check-and-set write lost to a concurrent writer (normal race
// outcome, Vault still healthy); 'error' = the write genuinely failed.
type VaultWriteOutcome = 'ok' | 'conflict' | 'error'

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

  async getTenantDek(tenantId: string): Promise<TenantDek | null> {
    if (!tenantId) return null
    return { tenantId, key: await deriveTenantKey(this.root, this.rootFingerprint, tenantId), fetchedAt: Date.now() }
  }

  async createTenantDek(tenantId: string): Promise<TenantDek | null> {
    return this.getTenantDek(tenantId)
  }
}

export class HashicorpVaultKmsService implements KmsService {
  private cache = new Map<string, TenantDek>()
  private readonly vaultAddr: string
  private readonly vaultToken: string
  private readonly mountPath: string
  private readonly ttlMs: number
  private readonly requestTimeoutMs: number
  private readonly recoveryCooldownMs: number
  private healthy = true
  // Sticky terminal failure (missing VAULT_ADDR/VAULT_TOKEN): no amount of
  // re-probing fixes a misconfiguration, so this never self-heals — only a
  // restart with corrected config does.
  private misconfigured = false
  // Timestamp of the last transient failure (timeout / network blip / 5xx).
  // Drives the half-open circuit breaker in isHealthy(): after the cooldown the
  // instance reports healthy again so the next call re-probes Vault.
  private lastTransientFailureAt: number | null = null
  private readonly debugEnabled: boolean
  private readonly redactSensitiveLogs: boolean
  private static loggedInit = false

  constructor(opts: VaultClientOpts = {}) {
    this.vaultAddr = normalizeEnv(opts.vaultAddr || process.env.VAULT_ADDR || '')
    this.vaultToken = normalizeEnv(opts.vaultToken || process.env.VAULT_TOKEN || '')
    this.mountPath = (opts.mountPath || process.env.VAULT_KV_PATH || 'secret/data').replace(/\/+$/, '')
    this.ttlMs = opts.ttlMs ?? 15 * 60 * 1000
    this.requestTimeoutMs = resolveTimeoutMs(opts.requestTimeoutMs, resolveVaultRequestTimeoutMs())
    this.recoveryCooldownMs = resolveTimeoutMs(opts.recoveryCooldownMs, resolveVaultRecoveryCooldownMs())
    this.debugEnabled = isEncryptionDebugEnabled()
    this.redactSensitiveLogs = opts.redactSensitiveLogs === true
    if (!this.vaultAddr || !this.vaultToken) {
      this.healthy = false
      this.misconfigured = true
      if (this.debugEnabled) {
        logger.warn('Vault misconfigured (missing VAULT_ADDR or VAULT_TOKEN)')
      }
    }
    if (this.healthy && !HashicorpVaultKmsService.loggedInit && this.debugEnabled) {
      HashicorpVaultKmsService.loggedInit = true
      if (this.debugEnabled) {
        logger.info('Hashicorp Vault KMS enabled')
      }
    }
  }

  isHealthy(): boolean {
    // A missing-config failure is terminal — never report healthy again.
    if (this.misconfigured) return false
    if (this.healthy) return true
    // Half-open circuit breaker: once the cooldown since the last transient
    // failure has elapsed, report healthy so the next read/write re-probes
    // Vault. A successful probe flips `healthy` back on; a failing one records a
    // fresh failure timestamp and re-opens the breaker for another cooldown.
    if (this.lastTransientFailureAt === null) return false
    return this.now() - this.lastTransientFailureAt >= this.recoveryCooldownMs
  }

  private now(): number {
    return Date.now()
  }

  // Vault responded successfully (or is provably reachable): close the breaker.
  private markHealthy(): void {
    this.healthy = true
    this.lastTransientFailureAt = null
  }

  // Transient infra failure (timeout / network blip / 5xx): open the breaker and
  // start the recovery cooldown so a later call can re-probe and self-heal.
  private markTransientFailure(): void {
    this.healthy = false
    this.lastTransientFailureAt = this.now()
  }

  private cacheHit(tenantId: string): TenantDek | null {
    const entry = this.cache.get(tenantId)
    if (!entry) return null
    if (this.now() - entry.fetchedAt > this.ttlMs) {
      this.cache.delete(tenantId)
      return null
    }
    return entry
  }

  getCachedTenantDek(tenantId: string): TenantDek | null {
    return this.cacheHit(tenantId)
  }

  private logContext(details: Record<string, unknown>, code: string): Record<string, unknown> {
    return this.redactSensitiveLogs ? { code } : details
  }

  private async readVault(path: string): Promise<VaultReadResponse | null> {
    if (!this.vaultAddr || !this.vaultToken) {
      this.healthy = false
      this.misconfigured = true
      return null
    }
    try {
      const res = await fetchWithTimeout(`${this.vaultAddr}/v1/${path}`, {
        method: 'GET',
        headers: { 'X-Vault-Token': this.vaultToken },
        timeoutMs: this.requestTimeoutMs,
      })
      if (!res.ok) {
        // 5xx = Vault down/erroring (transient). <500 (auth/not-found/etc.) means
        // Vault is reachable and answered, so keep it healthy — a 404 for a
        // not-yet-created tenant DEK is the normal read-before-write path.
        if (res.status >= 500) this.markTransientFailure()
        else this.markHealthy()
        logger.warn('Vault read failed', this.logContext({ path, status: res.status }, 'VAULT_REQUEST_FAILED'))
        return null
      }
      this.markHealthy()
      if (this.debugEnabled) {
        logger.info('Vault read ok', this.logContext({ path }, 'VAULT_READ_SUCCEEDED'))
      }
      return (await res.json()) as VaultReadResponse
    } catch (err) {
      this.markTransientFailure()
      logger.warn('Vault read error', this.logContext({ path, err, timeoutMs: this.requestTimeoutMs }, 'VAULT_REQUEST_ERROR'))
      return null
    }
  }

  private async writeVault(path: string, key: string, opts?: { cas?: number }): Promise<VaultWriteOutcome> {
    if (!this.vaultAddr || !this.vaultToken) {
      this.healthy = false
      this.misconfigured = true
      return 'error'
    }
    const body: { data: { key: string }; options?: { cas: number } } = { data: { key } }
    if (typeof opts?.cas === 'number') body.options = { cas: opts.cas }
    try {
      const res = await fetchWithTimeout(`${this.vaultAddr}/v1/${path}`, {
        method: 'POST',
        headers: {
          'X-Vault-Token': this.vaultToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        timeoutMs: this.requestTimeoutMs,
      })
      if (res.ok) {
        this.markHealthy()
        return 'ok'
      }
      // KV v2 returns 400 when a check-and-set write loses to a concurrent
      // writer (path already at a newer version). That is a normal race outcome,
      // not an unhealthy Vault — Vault is reachable, so close the breaker.
      if (typeof opts?.cas === 'number' && res.status === 400) {
        this.markHealthy()
        logger.warn('Vault write CAS conflict (concurrent DEK create)', this.logContext({ path, status: res.status }, 'VAULT_REQUEST_FAILED'))
        return 'conflict'
      }
      this.markTransientFailure()
      logger.warn('Vault write failed', this.logContext({ path, status: res.status }, 'VAULT_REQUEST_FAILED'))
      return 'error'
    } catch (err) {
      this.markTransientFailure()
      logger.warn('Vault write error', this.logContext({ path, err, timeoutMs: this.requestTimeoutMs }, 'VAULT_REQUEST_ERROR'))
      return 'error'
    }
  }

  private buildKeyPath(tenantId: string): string {
    const suffix = `tenant_key_${tenantId}`
    const normalizedMount = this.mountPath.replace(/^\/+/, '')
    return `${normalizedMount}/${suffix}`
  }

  private remember(entry: TenantDek): TenantDek {
    this.cache.set(entry.tenantId, entry)
    return entry
  }

  async getTenantDek(tenantId: string): Promise<TenantDek | null> {
    const cached = this.cacheHit(tenantId)
    if (cached) return cached
    const path = this.buildKeyPath(tenantId)
    const res = await this.readVault(path)
    const key = res?.data?.data?.key
    if (!key) {
      logger.warn('No tenant DEK found in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
      return null
    }
    const dek: TenantDek = { tenantId, key, fetchedAt: this.now() }
    return this.remember(dek)
  }

  async createTenantDek(tenantId: string): Promise<TenantDek | null> {
    const path = this.buildKeyPath(tenantId)
    // Read-before-write: if a DEK already exists for this tenant (another request
    // or process created it first), adopt it instead of overwriting the active
    // key — overwriting orphans every row already encrypted under it (#2746).
    const existing = await this.readVault(path)
    const existingKey = existing?.data?.data?.key
    if (existingKey) {
      return this.remember({ tenantId, key: existingKey, fetchedAt: this.now() })
    }
    // A read failure (timeout / 5xx) flips `healthy` off; don't blind-write a new
    // key over a possibly-existing one we just couldn't read — let the caller fall back.
    if (!this.healthy) return null
    const key = generateDek()
    const outcome = await this.writeVault(path, key, { cas: 0 })
    if (outcome === 'ok') {
      logger.info('Stored tenant DEK in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
      return this.remember({ tenantId, key, fetchedAt: this.now() })
    }
    if (outcome === 'conflict') {
      // A concurrent create won the CAS race — adopt the winner's key so both
      // callers encrypt under the same DEK.
      const winner = await this.readVault(path)
      const winnerKey = winner?.data?.data?.key
      if (winnerKey) {
        logger.info('Adopted concurrently-created tenant DEK', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
        return this.remember({ tenantId, key: winnerKey, fetchedAt: this.now() })
      }
    }
    logger.warn('Failed to store tenant DEK in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
    return null
  }

  invalidateDek(tenantId: string): void {
    this.cache.delete(tenantId)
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

export function createKmsService(): KmsService {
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
