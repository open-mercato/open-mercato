import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'

/**
 * HashiCorp Vault KV v2 tenant-key client shared by the `open-mercato/vault` KMS driver and the
 * `HashicorpVaultKmsService` compatibility facade in `@open-mercato/shared/lib/encryption/kms`.
 *
 * This entry has no dependency on the Open Mercato host so the package builds and packs on its
 * own. It never reads the process environment: callers pass resolved settings.
 */

export const DEFAULT_VAULT_MOUNT_PATH = 'secret/data'
export const DEFAULT_VAULT_REQUEST_TIMEOUT_MS = 1_000
export const DEFAULT_VAULT_RECOVERY_COOLDOWN_MS = 30_000
export const DEFAULT_VAULT_DEK_TTL_MS = 15 * 60 * 1000

export const vaultDekCacheExpiresAt = Symbol.for('open-mercato.vault.dek-cache-expires-at')

export function parseVaultDekCacheTtlMs(raw: unknown): number | undefined | null {
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return undefined
  const ttl = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw
  if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1_000 || ttl > DEFAULT_VAULT_DEK_TTL_MS) {
    return null
  }
  return ttl
}

export type VaultTenantDek = {
  tenantId: string
  key: string
  fetchedAt: number
  [vaultDekCacheExpiresAt]?: number
}

export type VaultKmsLogger = {
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
}

export type VaultKmsClientOptions = {
  vaultAddr?: string
  vaultToken?: string
  vaultTokenFile?: string
  mountPath?: string
  ttlMs?: number
  dekCacheTtlMs?: number | string
  requestTimeoutMs?: number
  recoveryCooldownMs?: number
  redactSensitiveLogs?: boolean
  logger?: VaultKmsLogger
  debug?: boolean
  /**
   * Explicit-selection semantics: `getTenantDek` returns `null` only for a proven absent slot
   * (HTTP 404) and every transport, authorization or response failure throws a
   * {@link VaultKmsError}; `createTenantDek` either returns the durable winner or throws.
   * Off by default, which keeps the legacy null-on-failure contract.
   */
  strict?: boolean
}

export type VaultKmsErrorCode =
  | 'misconfigured'
  | 'unavailable'
  | 'denied'
  | 'invalid_response'
  | 'not_provisioned'
  | 'closed'
  | 'bad_route'
  | 'key_deleted'

/** Sanitized failure: the message never contains the Vault address, token, path or response body. */
export class VaultKmsError extends Error {
  readonly code: VaultKmsErrorCode

  constructor(code: VaultKmsErrorCode, message: string, cause?: unknown) {
    super(message)
    this.name = 'VaultKmsError'
    this.code = code
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: cause, enumerable: false, configurable: true })
    }
  }
}

/** Which `preflight()` step failed: reachability, seal state, token, or the tenant-key capabilities. */
export type VaultPreflightCheck = 'health' | 'sealed' | 'token' | 'capabilities'

export type VaultPreflightResult =
  | { ok: true }
  | { ok: false; code: VaultKmsErrorCode; check: VaultPreflightCheck; status?: number; missingCapabilities?: string[] }

const PREFLIGHT_PROBE_TENANT_ID = '00000000-0000-0000-0000-000000000000'
const PREFLIGHT_REQUIRED_CAPABILITIES = ['read', 'create'] as const
const PREFLIGHT_REQUEST_COUNT = 3

type VaultHealthBody = { initialized?: boolean; sealed?: boolean }

type VaultCapabilitiesBody = { capabilities?: unknown; data?: Record<string, unknown> } & Record<string, unknown>

function readCapabilityList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return value.filter((entry): entry is string => typeof entry === 'string')
}

type VaultReadResponse = {
  data?: { data?: { key?: string; version?: number }; metadata?: Record<string, unknown> }
}

type VaultReadOutcome =
  | { status: 'ok'; body: VaultReadResponse }
  | { status: 'not_found' }
  | { status: 'failed'; error: VaultKmsError }

type VaultWriteOutcome = 'ok' | 'conflict' | 'create_denied' | 'error'

type VaultNotFoundKind = 'absent' | 'bad_route' | 'soft_deleted' | 'destroyed'

const NO_HANDLER_FOR_ROUTE = 'no handler for route'
const KV_V2_INVALID_PATH_WARNING = 'Invalid path for a versioned K/V secrets engine'

function containsText(list: unknown, needle: string): boolean {
  return Array.isArray(list) && list.some((entry) => typeof entry === 'string' && entry.includes(needle))
}

/**
 * Vault KV v2 answers 404 for a missing secret, a missing route, a request outside the versioned
 * API and a deleted or destroyed latest version; only the body tells them apart.
 */
function classifyNotFoundBody(body: unknown): VaultNotFoundKind {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'bad_route'
  const record = body as { errors?: unknown; warnings?: unknown; data?: unknown }
  const data = record.data as { metadata?: unknown } | null | undefined
  const metadata = typeof data === 'object' && data !== null ? data.metadata : undefined
  if (typeof metadata === 'object' && metadata !== null) {
    return (metadata as { destroyed?: unknown }).destroyed === true ? 'destroyed' : 'soft_deleted'
  }
  if (containsText(record.errors, NO_HANDLER_FOR_ROUTE)) return 'bad_route'
  if (containsText(record.warnings, KV_V2_INVALID_PATH_WARNING)) return 'bad_route'
  return Array.isArray(record.errors) && record.errors.length === 0 ? 'absent' : 'bad_route'
}

async function readJsonBody(res: Response, signal: AbortSignal): Promise<unknown> {
  try {
    return await res.json()
  } catch (err) {
    if (signal.aborted) throw err
    return null
  }
}

/**
 * Settles with `work()` or rejects with the abort reason as soon as `signal` aborts, whichever
 * comes first, so a fetch implementation or body stream that ignores the signal cannot outlive it.
 */
function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work().then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function discardBody(res: Response): Promise<null> {
  await res.body?.cancel().catch(() => undefined)
  return null
}

const NOOP_LOGGER: VaultKmsLogger = { info: () => undefined, warn: () => undefined }

export function normalizeVaultSetting(value: string | undefined | null): string {
  if (!value) return ''
  let normalized = value.trim()
  if (normalized.startsWith('"') || normalized.startsWith("'")) normalized = normalized.slice(1)
  if (normalized.endsWith('"') || normalized.endsWith("'")) normalized = normalized.slice(0, -1)
  return normalized
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return end === value.length ? value : value.slice(0, end)
}

function trimLeadingSlashes(value: string): string {
  let start = 0
  while (start < value.length && value.charCodeAt(start) === 47) start += 1
  return start === 0 ? value : value.slice(start)
}

export function resolvePositiveMs(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value)
  return fallback
}

export function generateVaultDek(): string {
  return crypto.randomBytes(32).toString('base64')
}

class VaultRequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Vault request timed out after ${timeoutMs}ms`)
    this.name = 'FetchTimeoutError'
  }
}

async function withRequestDeadline<T>(
  timeoutMs: number,
  request: (requestSignal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new VaultRequestTimeoutError(timeoutMs)), timeoutMs)
  const onExternalAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer)
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted')
    }
    signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  try {
    return await request(controller.signal)
  } catch (err) {
    const reason = controller.signal.reason
    if ((err as { name?: string } | null)?.name === 'AbortError' && reason instanceof Error) throw reason
    throw err
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onExternalAbort)
  }
}

export class VaultKmsClient {
  private cache = new Map<string, VaultTenantDek>()
  private missing = new Map<string, { outcome: 'absent' | 'key_deleted'; until: number }>()
  private pendingReads = new Map<string, Promise<{ outcome: VaultReadOutcome; entry: VaultTenantDek | null }>>()
  private pendingProvisions = new Map<string, { count: number }>()
  private readonly vaultAddr: string
  private readonly vaultTokenFile: string
  private readonly vaultToken: string
  private readonly mountPath: string
  private readonly ttlMs: number
  private readonly dekCacheTtlMs?: number
  private readonly requestTimeoutMs: number
  private readonly recoveryCooldownMs: number
  private healthy = true
  private misconfigured = false
  private closed = false
  private lastTransientFailureAt: number | null = null
  private readonly debugEnabled: boolean
  private readonly redactSensitiveLogs: boolean
  private readonly strict: boolean
  protected readonly logger: VaultKmsLogger
  private static loggedInit = false

  constructor(opts: VaultKmsClientOptions = {}) {
    this.vaultAddr = trimTrailingSlashes(normalizeVaultSetting(opts.vaultAddr))
    this.vaultTokenFile = normalizeVaultSetting(opts.vaultTokenFile)
    this.vaultToken = normalizeVaultSetting(opts.vaultToken)
    this.mountPath = trimTrailingSlashes(opts.mountPath || DEFAULT_VAULT_MOUNT_PATH)
    this.ttlMs = opts.ttlMs ?? DEFAULT_VAULT_DEK_TTL_MS
    const dekCacheTtlMs = parseVaultDekCacheTtlMs(opts.dekCacheTtlMs)
    if (dekCacheTtlMs === null) {
      throw new RangeError('[internal] VAULT_DEK_CACHE_TTL_MS must be an integer from 1000 to 900000.')
    }
    this.dekCacheTtlMs = dekCacheTtlMs
    this.requestTimeoutMs = resolvePositiveMs(opts.requestTimeoutMs, DEFAULT_VAULT_REQUEST_TIMEOUT_MS)
    this.recoveryCooldownMs = resolvePositiveMs(opts.recoveryCooldownMs, DEFAULT_VAULT_RECOVERY_COOLDOWN_MS)
    this.logger = opts.logger ?? NOOP_LOGGER
    this.debugEnabled = opts.debug === true
    this.redactSensitiveLogs = opts.redactSensitiveLogs === true
    this.strict = opts.strict === true
    if (!this.isConfigured()) {
      this.healthy = false
      this.misconfigured = true
      if (this.debugEnabled) {
        this.logger.warn('Vault misconfigured (missing VAULT_ADDR or a Vault token source)')
      }
    }
    if (this.healthy && !VaultKmsClient.loggedInit && this.debugEnabled) {
      VaultKmsClient.loggedInit = true
      this.logger.info('Hashicorp Vault KMS enabled')
    }
  }

  /**
   * Synchronous health snapshot with a half-open circuit breaker: after a transient failure the
   * client reports healthy again once the recovery cooldown elapses so the next call re-probes.
   * A missing address or token is terminal.
   */
  isHealthy(): boolean {
    if (this.closed || this.misconfigured) return false
    if (this.healthy) return true
    if (this.lastTransientFailureAt === null) return false
    return this.now() - this.lastTransientFailureAt >= this.recoveryCooldownMs
  }

  private now(): number {
    return Date.now()
  }

  private markHealthy(): void {
    this.healthy = true
    this.lastTransientFailureAt = null
  }

  private markTransientFailure(): void {
    this.healthy = false
    this.lastTransientFailureAt = this.now()
  }

  private cacheHit(tenantId: string): VaultTenantDek | null {
    const entry = this.cache.get(tenantId)
    if (!entry) return null
    const now = this.now()
    if (now >= (entry[vaultDekCacheExpiresAt] ?? Infinity) || now - entry.fetchedAt > this.ttlMs) {
      this.cache.delete(tenantId)
      return null
    }
    return entry
  }

  getCachedTenantDek(tenantId: string): VaultTenantDek | null {
    return this.cacheHit(tenantId)
  }

  /**
   * The outcome Vault last gave for a tenant without a usable key (`absent`, or `key_deleted`, D73),
   * kept for one recovery cooldown so the repeated lookups of a request send no further reads (QA F8,
   * like D57). The breaker is not involved: these outcomes leave it closed. A create bypasses the
   * memory (D66) and a remembered key clears it.
   */
  private rememberedMissing(tenantId: string): 'absent' | 'key_deleted' | null {
    const entry = this.missing.get(tenantId)
    if (!entry) return null
    if (this.now() < entry.until) return entry.outcome
    this.missing.delete(tenantId)
    return null
  }

  private noteMissing(tenantId: string, outcome: VaultReadOutcome): void {
    if (this.closed || this.cacheHit(tenantId)) return
    const missing = outcome.status === 'not_found'
      ? 'absent'
      : outcome.status === 'failed' && outcome.error.code === 'key_deleted' ? 'key_deleted' : null
    if (missing) this.missing.set(tenantId, { outcome: missing, until: this.now() + this.recoveryCooldownMs })
  }

  /**
   * One Vault read of the tenant key, shared by every concurrent non-creating lookup of that tenant
   * on this client (#11821): `getTenantDek` and `resolveTenantWriteDek` without `createIfMissing`.
   * The read records the breaker transition and the missing-key memory once; each caller reads the
   * shared outcome under its own contract (lenient `null` or strict `VaultKmsError`). A creating
   * lookup never joins it and sends its own read (D66). The entry is dropped when the read settles,
   * on `invalidateDek` and on `close`, so a later lookup starts a new read.
   */
  private readTenantKeyOnce(tenantId: string): Promise<{ outcome: VaultReadOutcome; entry: VaultTenantDek | null }> {
    const pending = this.pendingReads.get(tenantId)
    if (pending) return pending
    const read = this.readVault(this.buildKeyPath(tenantId)).then((outcome) => {
      const key = this.storedKey(outcome)
      const entry = key ? this.newDek(tenantId, key) : null
      if (this.pendingReads.get(tenantId) === read) {
        if (entry) this.remember(entry)
        else this.noteMissing(tenantId, outcome)
      }
      return { outcome, entry }
    })
    this.pendingReads.set(tenantId, read)
    const settle = () => {
      if (this.pendingReads.get(tenantId) === read) this.pendingReads.delete(tenantId)
    }
    read.then(settle, settle)
    return read
  }

  private answersRememberedMissing(tenantId: string, strict: boolean): boolean {
    const remembered = this.rememberedMissing(tenantId)
    if (remembered === 'key_deleted' && strict) {
      throw new VaultKmsError('key_deleted', 'The tenant key is deleted or destroyed in Vault.')
    }
    return remembered !== null
  }

  private logContext(details: Record<string, unknown>, code: string): Record<string, unknown> {
    return this.redactSensitiveLogs ? { code } : details
  }

  private ensureUsable(): VaultKmsError | null {
    if (this.closed) return new VaultKmsError('closed', 'The Vault KMS client is closed.')
    if (!this.isConfigured()) {
      this.healthy = false
      this.misconfigured = true
      return new VaultKmsError('misconfigured', 'The Vault KMS client is missing its address or token.')
    }
    return null
  }

  private async resolveToken(signal: AbortSignal): Promise<string> {
    if (!this.vaultTokenFile) return this.vaultToken
    const token = await untilAborted(signal, () => readFile(this.vaultTokenFile, { encoding: 'utf8', signal }))
      .catch(() => { throw new VaultKmsError('unavailable', 'The Vault token file could not be read.') })
    const trimmed = token.trim()
    if (!/^[!-~]+$/.test(trimmed)) {
      throw new VaultKmsError('unavailable', 'The Vault token file is empty or invalid.')
    }
    return trimmed
  }

  private async readVault(path: string, signal?: AbortSignal): Promise<VaultReadOutcome> {
    const unusable = this.ensureUsable()
    if (unusable) return { status: 'failed', error: unusable }
    try {
      return await withRequestDeadline<VaultReadOutcome>(this.requestTimeoutMs, async (requestSignal) => {
        const res = await fetch(`${this.vaultAddr}/v1/${path}`, {
          method: 'GET',
          headers: { 'X-Vault-Token': await this.resolveToken(requestSignal) },
          signal: requestSignal,
        })
        if (!res.ok) {
          const body = res.status === 404 ? await readJsonBody(res, requestSignal) : await discardBody(res)
          return this.classifyFailedRead(path, res.status, body)
        }
        const body = await res.json() as VaultReadResponse
        this.markHealthy()
        if (this.debugEnabled) {
          this.logger.info('Vault read ok', this.logContext({ path }, 'VAULT_READ_SUCCEEDED'))
        }
        return { status: 'ok', body }
      }, signal)
    } catch (err) {
      this.markTransientFailure()
      this.logger.warn('Vault read error', this.logContext({ path, err, timeoutMs: this.requestTimeoutMs }, 'VAULT_REQUEST_ERROR'))
      return { status: 'failed', error: new VaultKmsError('unavailable', 'Vault could not be reached for the key read.', err) }
    }
  }

  private classifyFailedRead(path: string, status: number, body: unknown): VaultReadOutcome {
    if (status === 404) {
      const kind = classifyNotFoundBody(body)
      if (kind === 'absent') {
        this.markHealthy()
        return { status: 'not_found' }
      }
      if (kind === 'soft_deleted' || kind === 'destroyed') return this.keyDeleted(path, kind)
      this.markTransientFailure()
      this.logger.warn(
        'Vault has no KV v2 route for the tenant key path; check VAULT_KV_PATH and the secrets engine mount (no key is created)',
        this.logContext({ path, status }, 'VAULT_READ_BAD_ROUTE'),
      )
      return { status: 'failed', error: new VaultKmsError('bad_route', 'Vault has no KV v2 route for the tenant key path.') }
    }
    this.markTransientFailure()
    if (status === 401 || status === 403) {
      this.logger.warn(
        'Vault denied the tenant key read; check that VAULT_TOKEN is valid and its policy allows the tenant key path',
        this.logContext({ path, status }, 'VAULT_READ_DENIED'),
      )
      return { status: 'failed', error: new VaultKmsError('denied', `Vault rejected the key read (HTTP ${status}).`) }
    }
    const reason = status === 429 ? 'rate limited' : status >= 500 ? 'server error' : 'unexpected status'
    this.logger.warn(`Vault read failed (${reason})`, this.logContext({ path, status }, 'VAULT_REQUEST_FAILED'))
    return { status: 'failed', error: new VaultKmsError('unavailable', `Vault rejected the key read (HTTP ${status}).`) }
  }

  private keyDeleted(path: string, kind: 'soft_deleted' | 'destroyed'): VaultReadOutcome {
    this.markHealthy()
    if (kind === 'destroyed') {
      this.logger.warn(
        'The tenant key version was permanently destroyed in Vault; no new key is created. Data sealed with it is readable only with the original key restored from an approved backup, if one exists',
        this.logContext({ path, destroyed: true }, 'VAULT_KEY_DESTROYED'),
      )
    } else {
      this.logger.warn(
        'The tenant key version is deleted in Vault; no new key is created. Restore it with `vault kv undelete` to make data sealed with it readable again',
        this.logContext({ path, destroyed: false }, 'VAULT_KEY_DELETED'),
      )
    }
    return { status: 'failed', error: new VaultKmsError('key_deleted', 'The tenant key is deleted or destroyed in Vault.') }
  }

  private async writeVault(path: string, key: string, opts?: { cas?: number }): Promise<VaultWriteOutcome> {
    if (this.ensureUsable()) return 'error'
    const body: { data: { key: string }; options?: { cas: number } } = { data: { key } }
    if (typeof opts?.cas === 'number') body.options = { cas: opts.cas }
    try {
      const res = await withRequestDeadline(this.requestTimeoutMs, async (requestSignal) => fetch(`${this.vaultAddr}/v1/${path}`, {
        method: 'POST',
        headers: { 'X-Vault-Token': await this.resolveToken(requestSignal), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: requestSignal,
      }))
      if (res.ok) {
        this.markHealthy()
        return 'ok'
      }
      if (typeof opts?.cas === 'number' && res.status === 400) {
        this.markHealthy()
        this.logger.warn('Vault write CAS conflict (concurrent DEK create)', this.logContext({ path, status: res.status }, 'VAULT_REQUEST_FAILED'))
        return 'conflict'
      }
      if (opts?.cas === 0 && res.status === 403) return 'create_denied'
      this.markTransientFailure()
      this.logger.warn('Vault write failed', this.logContext({ path, status: res.status }, 'VAULT_REQUEST_FAILED'))
      return 'error'
    } catch (err) {
      this.markTransientFailure()
      this.logger.warn('Vault write error', this.logContext({ path, err, timeoutMs: this.requestTimeoutMs }, 'VAULT_REQUEST_ERROR'))
      return 'error'
    }
  }

  private buildKeyPath(tenantId: string): string {
    const suffix = `tenant_key_${tenantId}`
    const normalizedMount = trimLeadingSlashes(this.mountPath)
    return `${normalizedMount}/${suffix}`
  }

  private newDek(tenantId: string, key: string): VaultTenantDek {
    const fetchedAt = this.now()
    const dek: VaultTenantDek = { tenantId, key, fetchedAt }
    if (this.dekCacheTtlMs !== undefined) {
      dek[vaultDekCacheExpiresAt] = fetchedAt + this.dekCacheTtlMs
    }
    return dek
  }

  private remember(entry: VaultTenantDek): VaultTenantDek {
    if (this.closed) return entry
    this.missing.delete(entry.tenantId)
    this.cache.set(entry.tenantId, entry)
    return entry
  }

  private storedKey(outcome: VaultReadOutcome): string | null {
    if (outcome.status !== 'ok') return null
    const key = outcome.body?.data?.data?.key
    return typeof key === 'string' && key.length > 0 ? key : null
  }

  private strictKey(outcome: VaultReadOutcome): string | null {
    if (outcome.status === 'failed') throw outcome.error
    if (outcome.status === 'not_found') return null
    const key = this.storedKey(outcome)
    if (!key) throw new VaultKmsError('invalid_response', 'Vault returned a key slot without a key.')
    return key
  }

  private async readCreateWinner(path: string, write: VaultWriteOutcome): Promise<VaultReadOutcome> {
    const winner = await this.readVault(path)
    if (write !== 'create_denied') return winner

    const key = this.storedKey(winner)
    if (key && Buffer.from(key, 'base64').byteLength === 32) return winner

    this.markTransientFailure()
    this.logger.warn('Vault write failed', this.logContext({ path, status: 403 }, 'VAULT_REQUEST_FAILED'))
    if (winner.status !== 'ok') return winner
    return { status: 'failed', error: new VaultKmsError('invalid_response', 'Vault returned a key slot without a usable key.') }
  }

  /**
   * The tenant key: the cached key first, otherwise one read. A strict client sends no request while
   * its circuit breaker is open and throws `VaultKmsError('unavailable')`; once the cooldown elapses
   * one read probes Vault again. "No tenant DEK found" is logged only when Vault answered that the
   * key is absent; a failed read has already logged its own reason. An `absent` or `key_deleted`
   * answer is remembered for one cooldown and answered again without a request (QA F8). Concurrent
   * lookups of one tenant share one read.
   */
  async getTenantDek(tenantId: string): Promise<VaultTenantDek | null> {
    const cached = this.cacheHit(tenantId)
    if (cached) return cached
    if (this.strict && !this.ensureUsable() && !this.isHealthy()) {
      throw new VaultKmsError('unavailable', 'Vault is cooling down after a failure; no request is sent.')
    }
    if (this.answersRememberedMissing(tenantId, this.strict)) return null
    const { outcome, entry } = await this.readTenantKeyOnce(tenantId)
    if (this.strict) this.strictKey(outcome)
    if (!entry) {
      if (outcome.status !== 'failed') {
        this.logger.warn('No tenant DEK found in Vault', this.logContext({ tenantId, path: this.buildKeyPath(tenantId) }, 'VAULT_DEK_OPERATION'))
      }
      return null
    }
    return entry
  }

  private async withCurrentProvision<T>(
    tenantId: string,
    operation: (isCurrent: () => boolean) => Promise<T>,
  ): Promise<T> {
    const pending = this.pendingProvisions.get(tenantId) ?? { count: 0 }
    pending.count += 1
    this.pendingProvisions.set(tenantId, pending)
    const isCurrent = () => this.pendingProvisions.get(tenantId) === pending && !this.closed
    try {
      return await operation(isCurrent)
    } finally {
      pending.count -= 1
      if (pending.count === 0 && this.pendingProvisions.get(tenantId) === pending) this.pendingProvisions.delete(tenantId)
    }
  }

  async createTenantDek(tenantId: string): Promise<VaultTenantDek | null> {
    return this.withCurrentProvision(tenantId, async (isCurrent) => {
      const path = this.buildKeyPath(tenantId)
      const existing = await this.readVault(path)
      if (!isCurrent()) {
        if (this.strict) throw new VaultKmsError('unavailable', 'The Vault key lookup was invalidated.')
        return null
      }
      const existingKey = this.strict ? this.strictKey(existing) : this.storedKey(existing)
      if (existingKey) {
        return this.remember(this.newDek(tenantId, existingKey))
      }
      if (existing.status !== 'not_found') return null
      const key = generateVaultDek()
      const outcome = await this.writeVault(path, key, { cas: 0 })
      if (!isCurrent()) {
        if (this.strict) throw new VaultKmsError('unavailable', 'The Vault key lookup was invalidated.')
        return null
      }
      if (outcome === 'ok') {
        this.logger.info('Stored tenant DEK in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
        return this.remember(this.newDek(tenantId, key))
      }
      if (outcome === 'conflict' || outcome === 'create_denied' || this.strict) {
        const winner = await this.readCreateWinner(path, outcome)
        if (!isCurrent()) {
          if (this.strict) throw new VaultKmsError('unavailable', 'The Vault key lookup was invalidated.')
          return null
        }
        const winnerKey = this.storedKey(winner)
        if (winnerKey) {
          this.logger.info('Adopted concurrently-created tenant DEK', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
          return this.remember(this.newDek(tenantId, winnerKey))
        }
      }
      this.logger.warn('Failed to store tenant DEK in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
      if (this.strict) throw new VaultKmsError('not_provisioned', 'Vault did not confirm the tenant key.')
      return null
    })
  }

  /**
   * The one key a write for `tenantId` may use, with every failure classified, whatever this
   * instance's `strict` flag: the cached key first; while the circuit breaker is open no request and
   * `VaultKmsError('unavailable')`; otherwise one read, and with `createIfMissing` a create (CAS:0)
   * only after Vault answered that the key is absent. Returns `null` only for an absent key without
   * `createIfMissing`. A refused, misrouted, deleted or unreachable key throws `VaultKmsError`
   * (`denied`, `bad_route`, `key_deleted`, `unavailable`); a client without an address or token
   * throws `misconfigured`. A key it obtains is cached, so `getCachedTenantDek` sees it. Without
   * `createIfMissing` a remembered `absent` or `key_deleted` answer (one cooldown) is given again
   * without a request; `createIfMissing` always sends its own read (D66). Concurrent lookups of one
   * tenant without `createIfMissing` share one read.
   */
  async resolveTenantWriteDek(
    tenantId: string,
    options?: { createIfMissing?: boolean },
  ): Promise<VaultTenantDek | null> {
    const unusable = this.ensureUsable()
    if (unusable) throw unusable
    const cached = this.cacheHit(tenantId)
    if (cached) return cached
    if (!this.isHealthy()) {
      throw new VaultKmsError('unavailable', 'Vault is cooling down after a failure; no request is sent.')
    }
    if (options?.createIfMissing !== true) {
      if (this.answersRememberedMissing(tenantId, true)) return null
      const { outcome, entry } = await this.readTenantKeyOnce(tenantId)
      this.strictKey(outcome)
      return entry
    }
    return this.withCurrentProvision(tenantId, async (isCurrent) => {
      const path = this.buildKeyPath(tenantId)
      const read = await this.readVault(path)
      if (!isCurrent()) throw new VaultKmsError('unavailable', 'The Vault key lookup was invalidated.')
      this.noteMissing(tenantId, read)
      const existing = this.strictKey(read)
      if (existing) return this.remember(this.newDek(tenantId, existing))
      const key = generateVaultDek()
      const outcome = await this.writeVault(path, key, { cas: 0 })
      if (!isCurrent()) throw new VaultKmsError('unavailable', 'The Vault key lookup was invalidated.')
      if (outcome === 'ok') {
        this.logger.info('Stored tenant DEK in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
        return this.remember(this.newDek(tenantId, key))
      }
      if (outcome === 'conflict' || outcome === 'create_denied') {
        const winnerRead = await this.readCreateWinner(path, outcome)
        if (!isCurrent()) throw new VaultKmsError('unavailable', 'The Vault key lookup was invalidated.')
        const winner = this.strictKey(winnerRead)
        if (winner) {
          this.logger.info('Adopted concurrently-created tenant DEK', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
          return this.remember(this.newDek(tenantId, winner))
        }
      }
      this.logger.warn('Failed to store tenant DEK in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
      throw new VaultKmsError('not_provisioned', 'Vault did not confirm the tenant key.')
    })
  }

  invalidateDek(tenantId: string): void {
    this.cache.delete(tenantId)
    this.missing.delete(tenantId)
    this.pendingReads.delete(tenantId)
    this.pendingProvisions.delete(tenantId)
  }

  /**
   * Bounded readiness check that authenticates the configured token without reading or creating
   * any tenant key (`auth/token/lookup-self`, granted by Vault's default policy).
   */
  async probe(signal?: AbortSignal): Promise<void> {
    const unusable = this.ensureUsable()
    if (unusable) throw unusable
    let res: Response
    try {
      res = await withRequestDeadline(this.requestTimeoutMs, async (requestSignal) => {
        const response = await fetch(`${this.vaultAddr}/v1/auth/token/lookup-self`, {
          method: 'GET',
          headers: { 'X-Vault-Token': await this.resolveToken(requestSignal) },
          signal: requestSignal,
        })
        await discardBody(response)
        return response
      }, signal)
    } catch (err) {
      this.markTransientFailure()
      throw new VaultKmsError('unavailable', 'Vault could not be reached for the readiness check.', err)
    }
    if (res.ok) {
      this.markHealthy()
      return
    }
    if (res.status >= 500) this.markTransientFailure()
    throw new VaultKmsError(
      res.status === 401 || res.status === 403 ? 'denied' : 'unavailable',
      `Vault rejected the readiness check (HTTP ${res.status}).`,
    )
  }

  /** True when the Vault address and a token source are set and the client is not closed. */
  isConfigured(): boolean {
    return !this.closed && Boolean(this.vaultAddr) && Boolean(this.vaultTokenFile || this.vaultToken)
  }

  /**
   * Setup-time check for `mercato init`: Vault is reachable, initialised and unsealed
   * (`sys/health`, standby nodes count as up), the token is accepted (`auth/token/lookup-self`),
   * and the token may `read` and `create` the concrete tenant-key path
   * (`sys/capabilities-self`). Never reads or writes a key and changes no client state (circuit
   * breaker, health flag, key cache). Each response body is read inside its request deadline and
   * the whole check runs under one overall deadline of three request timeouts, so a Vault that
   * stalls cannot leave it pending. Unlike {@link probe}, which is the driver's readiness check,
   * this reports which check failed.
   */
  async preflight(signal?: AbortSignal): Promise<VaultPreflightResult> {
    const unusable = this.ensureUsable()
    if (unusable) return { ok: false, code: unusable.code, check: 'health' }
    const overallTimeoutMs = this.requestTimeoutMs * PREFLIGHT_REQUEST_COUNT
    return withRequestDeadline(overallTimeoutMs, (overallSignal) => this.runPreflight(overallSignal), signal)
      .catch((): VaultPreflightResult => ({ ok: false, code: 'unavailable', check: 'health' }))
  }

  private async runPreflight(signal: AbortSignal): Promise<VaultPreflightResult> {
    const health = await this.preflightRequest('sys/health?standbyok=true&perfstandbyok=true', { method: 'GET', authenticate: !this.vaultTokenFile }, 'json', signal)
    if (!health) return { ok: false, code: 'unavailable', check: 'health' }
    const healthBody = health.body as VaultHealthBody | null
    if (health.status === 503 || healthBody?.sealed === true) {
      return { ok: false, code: 'unavailable', check: 'sealed', status: health.status }
    }
    if (!health.ok) return { ok: false, code: 'unavailable', check: 'health', status: health.status }
    const token = await this.preflightRequest('auth/token/lookup-self', { method: 'GET' }, 'discard', signal)
    if (!token) return { ok: false, code: 'unavailable', check: 'token' }
    if (!token.ok) return this.preflightFailure('token', token.status)
    const path = this.buildKeyPath(PREFLIGHT_PROBE_TENANT_ID)
    const capabilities = await this.preflightRequest('sys/capabilities-self', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [path] }),
    }, 'json', signal)
    if (!capabilities) return { ok: false, code: 'unavailable', check: 'capabilities' }
    if (!capabilities.ok) return this.preflightFailure('capabilities', capabilities.status)
    const body = capabilities.body as VaultCapabilitiesBody | null
    const granted = readCapabilityList(body?.[path])
      ?? readCapabilityList(body?.data?.[path])
      ?? readCapabilityList(body?.capabilities)
      ?? []
    if (granted.includes('root')) return { ok: true }
    const missing = PREFLIGHT_REQUIRED_CAPABILITIES.filter((capability) => !granted.includes(capability))
    if (missing.length > 0) {
      return { ok: false, code: 'denied', check: 'capabilities', status: capabilities.status, missingCapabilities: [...missing] }
    }
    return { ok: true }
  }

  private preflightFailure(check: VaultPreflightCheck, status: number): VaultPreflightResult {
    const code: VaultKmsErrorCode = status === 401 || status === 403 ? 'denied' : 'unavailable'
    return { ok: false, code, check, status }
  }

  private async preflightRequest(
    path: string,
    init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; authenticate?: boolean },
    bodyMode: 'json' | 'discard',
    signal: AbortSignal,
  ): Promise<{ status: number; ok: boolean; body: unknown } | null> {
    try {
      return await withRequestDeadline(this.requestTimeoutMs, (requestSignal) => untilAborted(requestSignal, async () => {
        const response = await fetch(`${this.vaultAddr}/v1/${path}`, {
          method: init.method,
          headers: init.authenticate === false
            ? init.headers
            : { 'X-Vault-Token': await this.resolveToken(requestSignal), ...init.headers },
          body: init.body,
          signal: requestSignal,
        })
        const body = bodyMode === 'json' ? await readJsonBody(response, requestSignal) : await discardBody(response)
        return { status: response.status, ok: response.ok, body }
      }), signal)
    } catch (err) {
      this.logger.warn('Vault preflight request error', this.logContext({ path, err, timeoutMs: this.requestTimeoutMs }, 'VAULT_REQUEST_ERROR'))
      return null
    }
  }

  close(): void {
    this.closed = true
    this.cache.clear()
    this.pendingReads.clear()
    this.pendingProvisions.clear()
    this.missing.clear()
  }
}
