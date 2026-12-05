import crypto from 'node:crypto'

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

export type VaultTenantDek = {
  tenantId: string
  key: string
  fetchedAt: number
}

export type VaultKmsLogger = {
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
}

export type VaultKmsClientOptions = {
  vaultAddr?: string
  vaultToken?: string
  mountPath?: string
  ttlMs?: number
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

export type VaultKmsErrorCode = 'misconfigured' | 'unavailable' | 'denied' | 'invalid_response' | 'not_provisioned' | 'closed'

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

type VaultWriteOutcome = 'ok' | 'conflict' | 'error'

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
  private readonly vaultAddr: string
  private readonly vaultToken: string
  private readonly mountPath: string
  private readonly ttlMs: number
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
    this.vaultToken = normalizeVaultSetting(opts.vaultToken)
    this.mountPath = trimTrailingSlashes(opts.mountPath || DEFAULT_VAULT_MOUNT_PATH)
    this.ttlMs = opts.ttlMs ?? DEFAULT_VAULT_DEK_TTL_MS
    this.requestTimeoutMs = resolvePositiveMs(opts.requestTimeoutMs, DEFAULT_VAULT_REQUEST_TIMEOUT_MS)
    this.recoveryCooldownMs = resolvePositiveMs(opts.recoveryCooldownMs, DEFAULT_VAULT_RECOVERY_COOLDOWN_MS)
    this.logger = opts.logger ?? NOOP_LOGGER
    this.debugEnabled = opts.debug === true
    this.redactSensitiveLogs = opts.redactSensitiveLogs === true
    this.strict = opts.strict === true
    if (!this.vaultAddr || !this.vaultToken) {
      this.healthy = false
      this.misconfigured = true
      if (this.debugEnabled) {
        this.logger.warn('Vault misconfigured (missing VAULT_ADDR or VAULT_TOKEN)')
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
    if (this.now() - entry.fetchedAt > this.ttlMs) {
      this.cache.delete(tenantId)
      return null
    }
    return entry
  }

  getCachedTenantDek(tenantId: string): VaultTenantDek | null {
    return this.cacheHit(tenantId)
  }

  private logContext(details: Record<string, unknown>, code: string): Record<string, unknown> {
    return this.redactSensitiveLogs ? { code } : details
  }

  private ensureUsable(): VaultKmsError | null {
    if (this.closed) return new VaultKmsError('closed', 'The Vault KMS client is closed.')
    if (!this.vaultAddr || !this.vaultToken) {
      this.healthy = false
      this.misconfigured = true
      return new VaultKmsError('misconfigured', 'The Vault KMS client is missing its address or token.')
    }
    return null
  }

  private async readVault(path: string, signal?: AbortSignal): Promise<VaultReadOutcome> {
    const unusable = this.ensureUsable()
    if (unusable) return { status: 'failed', error: unusable }
    try {
      return await withRequestDeadline<VaultReadOutcome>(this.requestTimeoutMs, async (requestSignal) => {
        const res = await fetch(`${this.vaultAddr}/v1/${path}`, {
          method: 'GET',
          headers: { 'X-Vault-Token': this.vaultToken },
          signal: requestSignal,
        })
        if (!res.ok) {
          if (res.status >= 500) this.markTransientFailure()
          else this.markHealthy()
          this.logger.warn('Vault read failed', this.logContext({ path, status: res.status }, 'VAULT_REQUEST_FAILED'))
          if (res.status === 404) return { status: 'not_found' }
          const code: VaultKmsErrorCode = res.status === 401 || res.status === 403 ? 'denied' : 'unavailable'
          return { status: 'failed', error: new VaultKmsError(code, `Vault rejected the key read (HTTP ${res.status}).`) }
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

  private async writeVault(path: string, key: string, opts?: { cas?: number }): Promise<VaultWriteOutcome> {
    if (this.ensureUsable()) return 'error'
    const body: { data: { key: string }; options?: { cas: number } } = { data: { key } }
    if (typeof opts?.cas === 'number') body.options = { cas: opts.cas }
    try {
      const res = await withRequestDeadline(this.requestTimeoutMs, (signal) => fetch(`${this.vaultAddr}/v1/${path}`, {
        method: 'POST',
        headers: { 'X-Vault-Token': this.vaultToken, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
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

  private remember(entry: VaultTenantDek): VaultTenantDek {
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

  async getTenantDek(tenantId: string): Promise<VaultTenantDek | null> {
    const cached = this.cacheHit(tenantId)
    if (cached) return cached
    const path = this.buildKeyPath(tenantId)
    const outcome = await this.readVault(path)
    const key = this.strict ? this.strictKey(outcome) : this.storedKey(outcome)
    if (!key) {
      this.logger.warn('No tenant DEK found in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
      return null
    }
    return this.remember({ tenantId, key, fetchedAt: this.now() })
  }

  async createTenantDek(tenantId: string): Promise<VaultTenantDek | null> {
    const path = this.buildKeyPath(tenantId)
    const existing = await this.readVault(path)
    const existingKey = this.strict ? this.strictKey(existing) : this.storedKey(existing)
    if (existingKey) {
      return this.remember({ tenantId, key: existingKey, fetchedAt: this.now() })
    }
    if (!this.healthy) return null
    const key = generateVaultDek()
    const outcome = await this.writeVault(path, key, { cas: 0 })
    if (outcome === 'ok') {
      this.logger.info('Stored tenant DEK in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
      return this.remember({ tenantId, key, fetchedAt: this.now() })
    }
    if (outcome === 'conflict' || this.strict) {
      const winner = await this.readVault(path)
      const winnerKey = this.storedKey(winner)
      if (winnerKey) {
        this.logger.info('Adopted concurrently-created tenant DEK', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
        return this.remember({ tenantId, key: winnerKey, fetchedAt: this.now() })
      }
    }
    this.logger.warn('Failed to store tenant DEK in Vault', this.logContext({ tenantId, path }, 'VAULT_DEK_OPERATION'))
    if (this.strict) throw new VaultKmsError('not_provisioned', 'Vault did not confirm the tenant key.')
    return null
  }

  invalidateDek(tenantId: string): void {
    this.cache.delete(tenantId)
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
      res = await withRequestDeadline(this.requestTimeoutMs, (requestSignal) => fetch(`${this.vaultAddr}/v1/auth/token/lookup-self`, {
        method: 'GET',
        headers: { 'X-Vault-Token': this.vaultToken },
        signal: requestSignal,
      }), signal)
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

  /** True when both the Vault address and token are set and the client is not closed. */
  isConfigured(): boolean {
    return !this.closed && Boolean(this.vaultAddr) && Boolean(this.vaultToken)
  }

  /**
   * Setup-time check for `mercato init`: Vault is reachable, initialised and unsealed
   * (`sys/health`, standby nodes count as up), the token is accepted (`auth/token/lookup-self`),
   * and the token may `read` and `create` the concrete tenant-key path
   * (`sys/capabilities-self`). Never reads or writes a key and leaves the circuit breaker as is.
   * Unlike {@link probe}, which is the driver's readiness check, this reports which check failed.
   */
  async preflight(signal?: AbortSignal): Promise<VaultPreflightResult> {
    const unusable = this.ensureUsable()
    if (unusable) return { ok: false, code: unusable.code, check: 'health' }
    const health = await this.preflightRequest('sys/health?standbyok=true&perfstandbyok=true', { method: 'GET' }, signal)
    if (!health.response) return { ok: false, code: 'unavailable', check: 'health' }
    const healthBody = await health.response.json().catch(() => null) as VaultHealthBody | null
    if (health.response.status === 503 || healthBody?.sealed === true) {
      return { ok: false, code: 'unavailable', check: 'sealed', status: health.response.status }
    }
    if (!health.response.ok) return { ok: false, code: 'unavailable', check: 'health', status: health.response.status }
    const token = await this.preflightRequest('auth/token/lookup-self', { method: 'GET' }, signal)
    if (!token.response) return { ok: false, code: 'unavailable', check: 'token' }
    if (!token.response.ok) return this.preflightFailure('token', token.response.status)
    const path = this.buildKeyPath(PREFLIGHT_PROBE_TENANT_ID)
    const capabilities = await this.preflightRequest('sys/capabilities-self', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [path] }),
    }, signal)
    if (!capabilities.response) return { ok: false, code: 'unavailable', check: 'capabilities' }
    if (!capabilities.response.ok) return this.preflightFailure('capabilities', capabilities.response.status)
    const body = await capabilities.response.json().catch(() => null) as VaultCapabilitiesBody | null
    const granted = readCapabilityList(body?.[path])
      ?? readCapabilityList(body?.data?.[path])
      ?? readCapabilityList(body?.capabilities)
      ?? []
    if (granted.includes('root')) return { ok: true }
    const missing = PREFLIGHT_REQUIRED_CAPABILITIES.filter((capability) => !granted.includes(capability))
    if (missing.length > 0) {
      return { ok: false, code: 'denied', check: 'capabilities', status: capabilities.response.status, missingCapabilities: [...missing] }
    }
    return { ok: true }
  }

  private preflightFailure(check: VaultPreflightCheck, status: number): VaultPreflightResult {
    const code: VaultKmsErrorCode = status === 401 || status === 403 ? 'denied' : 'unavailable'
    return { ok: false, code, check, status }
  }

  private async preflightRequest(
    path: string,
    init: { method: 'GET' | 'POST'; headers?: Record<string, string>; body?: string },
    signal?: AbortSignal,
  ): Promise<{ response: Response | null }> {
    try {
      const response = await withRequestDeadline(this.requestTimeoutMs, (requestSignal) => fetch(`${this.vaultAddr}/v1/${path}`, {
        method: init.method,
        headers: { 'X-Vault-Token': this.vaultToken, ...init.headers },
        body: init.body,
        signal: requestSignal,
      }), signal)
      return { response }
    } catch (err) {
      this.logger.warn('Vault preflight request error', this.logContext({ path, err, timeoutMs: this.requestTimeoutMs }, 'VAULT_REQUEST_ERROR'))
      return { response: null }
    }
  }

  close(): void {
    this.closed = true
    this.cache.clear()
  }
}
