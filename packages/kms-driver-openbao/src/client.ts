import crypto from 'node:crypto'
import fs from 'node:fs'

export const OPENBAO_ENVELOPE_FORMAT = 'openbao-transit-v1' as const
export const DEFAULT_OPENBAO_TRANSIT_MOUNT = 'transit'
export const DEFAULT_OPENBAO_KV_MOUNT = 'secret'
export const DEFAULT_OPENBAO_KV_PREFIX = 'open-mercato/deks'
export const DEFAULT_OPENBAO_REQUEST_TIMEOUT_MS = 3_000
export const DEFAULT_OPENBAO_MAX_RETRIES = 2
export const DEFAULT_OPENBAO_DEK_TTL_MS = 15 * 60 * 1000
export const DEFAULT_OPENBAO_DEK_MAX_ENTRIES = 1_000
const DEK_BYTE_LENGTH = 32

export type OpenBaoKmsErrorCode =
  | 'invalid_config'
  | 'unauthorized'
  | 'forbidden'
  | 'slot_deleted'
  | 'slot_corrupted'
  | 'scope_mismatch'
  | 'cas_conflict'
  | 'timeout'
  | 'unavailable'
  | 'invalid_key'
  | 'scope_not_provisioned'
  | 'transit_error'
  | 'closed'

function isKvV2WriteResponse(json: unknown): boolean {
  if (!isRecord(json) || !isRecord(json.data)) return false
  const version = json.data.version
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 1
}

export class OpenBaoKmsError extends Error {
  readonly code: OpenBaoKmsErrorCode
  readonly status?: number

  constructor(code: OpenBaoKmsErrorCode, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message)
    this.name = 'OpenBaoKmsError'
    this.code = code
    this.status = options.status
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false, configurable: true })
    }
  }
}

export type OpenBaoKmsLogger = {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

export type OpenBaoTenantDek = {
  tenantId: string
  key: string // base64 32-byte key
  fetchedAt: number
}

export type OpenBaoKmsClientOptions = {
  openBaoAddr: string
  openBaoToken?: string
  openBaoTokenFile?: string
  openBaoNamespace?: string
  deploymentNamespace: string
  transitMount?: string
  transitKeyName: string
  kvMount?: string
  kvPrefix?: string
  requestTimeoutMs?: number
  maxRetries?: number
  ttlMs?: number
  maxCacheEntries?: number
  logger?: OpenBaoKmsLogger
  debug?: boolean
  fetchImpl?: typeof fetch
}

export type OpenBaoScopeContext = {
  canonical: string
  associatedDataBase64: string
  digestHex: string
}

export function normalizeOpenBaoSetting(value: string | undefined): string {
  if (!value) return ''
  return value.trim().replace(/(?:^['"]|['"]$)/g, '')
}

export function trimSlashes(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && value.charCodeAt(start) === 47) start += 1
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1
  return value.slice(start, end)
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return value.slice(0, end)
}

export function buildOpenBaoScopeContext(input: {
  deploymentNamespace: string
  transitMount: string
  transitKeyName: string
  logicalKeyId: string
}): OpenBaoScopeContext {
  const canonical = JSON.stringify({
    v: 1,
    ns: input.deploymentNamespace,
    tm: input.transitMount,
    tk: input.transitKeyName,
    scope: input.logicalKeyId,
  })
  const associatedDataBase64 = Buffer.from(canonical, 'utf8').toString('base64')
  const digestHex = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
  return { canonical, associatedDataBase64, digestHex }
}

function encodeScopeSegment(logicalKeyId: string): string {
  // Deterministic URL-safe encoding that preserves distinctness for tenant UUIDs and `system:<entityId>`
  return encodeURIComponent(logicalKeyId)
}

function isValidDekBase64(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  const decoded = Buffer.from(value, 'base64')
  return decoded.length === DEK_BYTE_LENGTH && decoded.toString('base64') === value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504
}

type StoredEnvelope = {
  format: string
  ciphertext: string
  deploymentNamespace: string
  transitMount: string
  transitKeyName: string
  logicalKeyId: string
  contextDigest: string
}

export class OpenBaoKmsClient {
  private readonly addr: string
  private readonly staticToken?: string
  private readonly tokenFile?: string
  private readonly openBaoNamespace?: string
  private readonly deploymentNamespace: string
  private readonly transitMount: string
  private readonly transitKeyName: string
  private readonly kvMount: string
  private readonly kvPrefix: string
  private readonly requestTimeoutMs: number
  private readonly maxRetries: number
  private readonly ttlMs: number
  private readonly maxCacheEntries: number
  private readonly logger?: OpenBaoKmsLogger
  private readonly fetchImpl: typeof fetch
  private readonly cache = new Map<string, OpenBaoTenantDek>()
  private readonly inflightReads = new Map<string, Promise<OpenBaoTenantDek | null>>()
  private closed = false

  constructor(options: OpenBaoKmsClientOptions) {
    this.addr = trimTrailingSlashes(options.openBaoAddr)
    this.staticToken = options.openBaoToken
    this.tokenFile = options.openBaoTokenFile
    this.openBaoNamespace = options.openBaoNamespace
    this.deploymentNamespace = options.deploymentNamespace
    this.transitMount = trimSlashes(options.transitMount || DEFAULT_OPENBAO_TRANSIT_MOUNT)
    this.transitKeyName = trimSlashes(options.transitKeyName)
    this.kvMount = trimSlashes(options.kvMount || DEFAULT_OPENBAO_KV_MOUNT)
    this.kvPrefix = trimSlashes(options.kvPrefix || DEFAULT_OPENBAO_KV_PREFIX)
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_OPENBAO_REQUEST_TIMEOUT_MS
    this.maxRetries = options.maxRetries ?? DEFAULT_OPENBAO_MAX_RETRIES
    this.ttlMs = options.ttlMs ?? DEFAULT_OPENBAO_DEK_TTL_MS
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_OPENBAO_DEK_MAX_ENTRIES
    this.logger = options.logger
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  isHealthy(): boolean {
    return !this.closed
  }

  close(): void {
    this.closed = true
    this.cache.clear()
    this.inflightReads.clear()
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new OpenBaoKmsError('closed', '[internal] OpenBao KMS client is closed.')
    }
  }

  private async resolveToken(): Promise<string> {
    if (this.tokenFile) {
      let token: string
      try {
        token = (await fs.promises.readFile(this.tokenFile, 'utf8')).trim()
      } catch (error) {
        throw new OpenBaoKmsError('unauthorized', '[internal] OpenBao token file could not be read.', { cause: error })
      }
      if (!token) {
        throw new OpenBaoKmsError('unauthorized', '[internal] OpenBao token file is empty.')
      }
      return token
    }
    if (!this.staticToken) {
      throw new OpenBaoKmsError('unauthorized', '[internal] OpenBao authentication token is not configured.')
    }
    return this.staticToken
  }

  private kvDataUrl(slotKey: string): string {
    const encodedNs = encodeURIComponent(this.deploymentNamespace)
    const encodedSlot = encodeScopeSegment(slotKey)
    const prefixPart = this.kvPrefix ? `${this.kvPrefix}/` : ''
    return `${this.addr}/v1/${this.kvMount}/data/${prefixPart}${encodedNs}/${encodedSlot}`
  }

  private transitUrl(action: 'encrypt' | 'decrypt'): string {
    return `${this.addr}/v1/${this.transitMount}/${action}/${encodeURIComponent(this.transitKeyName)}`
  }

  private async requestJson(
    url: string,
    init: { method: 'GET' | 'POST'; body?: Record<string, unknown>; signal?: AbortSignal; deadlineMs?: number; retryable?: boolean },
  ): Promise<{ status: number; json: unknown }> {
    this.ensureOpen()
    const timeoutMs = Math.max(1, init.deadlineMs ?? this.requestTimeoutMs)
    const maxAttempts = init.retryable === false ? 1 : this.maxRetries + 1
    let lastError: unknown

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (init.signal?.aborted) {
        throw new OpenBaoKmsError('timeout', '[internal] OpenBao request deadline was already exceeded.', { cause: lastError })
      }
      const token = await this.resolveToken()
      const headers: Record<string, string> = {
        'X-Vault-Token': token,
        Accept: 'application/json',
      }
      if (this.openBaoNamespace) headers['X-Vault-Namespace'] = this.openBaoNamespace
      if (init.body !== undefined) headers['Content-Type'] = 'application/json'

      const controller = new AbortController()
      const onParentAbort = () => controller.abort()
      init.signal?.addEventListener('abort', onParentAbort, { once: true })
      const timer = setTimeout(() => controller.abort(), timeoutMs)

      try {
        const response = await this.fetchImpl(url, {
          method: init.method,
          headers,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          signal: controller.signal,
          redirect: 'error',
        })
        let json: unknown = null
        try {
          json = await response.json()
        } catch {
          json = null
        }
        if (isTransientStatus(response.status) && attempt + 1 < maxAttempts && !init.signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(100 * (attempt + 1), 400)))
          continue
        }
        return { status: response.status, json }
      } catch (error) {
        lastError = error
        const aborted = controller.signal.aborted
        if (!aborted && attempt + 1 < maxAttempts && !init.signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(100 * (attempt + 1), 400)))
          continue
        }
        throw new OpenBaoKmsError(
          aborted ? 'timeout' : 'unavailable',
          aborted ? '[internal] OpenBao request timed out.' : '[internal] OpenBao request failed.',
          { cause: error },
        )
      } finally {
        clearTimeout(timer)
        init.signal?.removeEventListener('abort', onParentAbort)
      }
    }

    throw new OpenBaoKmsError('unavailable', '[internal] OpenBao request exhausted retry budget.', { cause: lastError })
  }

  private classifyHttpFailure(status: number, operation: string): OpenBaoKmsError {
    if (status === 401) {
      return new OpenBaoKmsError('unauthorized', `[internal] OpenBao rejected authentication during ${operation}.`, { status })
    }
    if (status === 403) {
      return new OpenBaoKmsError('forbidden', `[internal] OpenBao denied permission during ${operation}.`, { status })
    }
    return new OpenBaoKmsError('unavailable', `[internal] OpenBao returned HTTP ${status} during ${operation}.`, { status })
  }

  private putCache(logicalKeyId: string, dek: OpenBaoTenantDek): void {
    if (this.ttlMs <= 0) return
    if (this.cache.size >= this.maxCacheEntries && !this.cache.has(logicalKeyId)) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) this.cache.delete(oldestKey)
    }
    this.cache.set(logicalKeyId, dek)
  }

  getCachedTenantDek(logicalKeyId: string): OpenBaoTenantDek | null {
    if (this.closed || !logicalKeyId || this.ttlMs <= 0) return null
    const cached = this.cache.get(logicalKeyId)
    if (!cached) return null
    if (Date.now() - cached.fetchedAt > this.ttlMs) {
      this.cache.delete(logicalKeyId)
      return null
    }
    return cached
  }

  invalidateDek(logicalKeyId: string): void {
    this.cache.delete(logicalKeyId)
  }

  private async transitEncrypt(
    plaintextBase64: string,
    associatedDataBase64: string,
    options?: { signal?: AbortSignal; deadlineMs?: number },
  ): Promise<string> {
    const { status, json } = await this.requestJson(this.transitUrl('encrypt'), {
      method: 'POST',
      body: {
        plaintext: plaintextBase64,
        associated_data: associatedDataBase64,
      },
      signal: options?.signal,
      deadlineMs: options?.deadlineMs,
    })
    if (status !== 200) throw this.classifyHttpFailure(status, 'transit encrypt')
    const data = isRecord(json) && isRecord(json.data) ? json.data : null
    const ciphertext = typeof data?.ciphertext === 'string' ? data.ciphertext : ''
    if (!ciphertext.startsWith('vault:v')) {
      throw new OpenBaoKmsError('transit_error', '[internal] OpenBao Transit returned an invalid ciphertext envelope.')
    }
    return ciphertext
  }

  private async transitDecrypt(
    ciphertext: string,
    associatedDataBase64: string,
    options?: { signal?: AbortSignal; deadlineMs?: number },
  ): Promise<string> {
    const { status, json } = await this.requestJson(this.transitUrl('decrypt'), {
      method: 'POST',
      body: {
        ciphertext,
        associated_data: associatedDataBase64,
      },
      signal: options?.signal,
      deadlineMs: options?.deadlineMs,
    })
    if (status === 400) {
      throw new OpenBaoKmsError(
        'transit_error',
        '[internal] OpenBao Transit failed to authenticate or decrypt the stored DEK envelope.',
        { status },
      )
    }
    if (status !== 200) throw this.classifyHttpFailure(status, 'transit decrypt')
    const data = isRecord(json) && isRecord(json.data) ? json.data : null
    const plaintext = data?.plaintext
    if (!isValidDekBase64(plaintext)) {
      throw new OpenBaoKmsError('invalid_key', '[internal] OpenBao Transit decrypted an invalid DEK payload.')
    }
    return plaintext
  }

  private parseStoredEnvelope(json: unknown, logicalKeyId: string, expectedContext: OpenBaoScopeContext): StoredEnvelope | null {
    if (!isRecord(json) || !isRecord(json.data)) {
      throw new OpenBaoKmsError('slot_corrupted', '[internal] OpenBao KV v2 returned an unexpected response shape.')
    }
    const outer = json.data
    const metadata = isRecord(outer.metadata) ? outer.metadata : null
    if (!metadata || !Number.isSafeInteger(metadata.version) || Number(metadata.version) < 1) {
      throw new OpenBaoKmsError(
        'invalid_config',
        '[internal] OpenBao slot response carries no KV v2 version metadata; the configured KV mount must be KV version 2.',
      )
    }
    const deletionTime = typeof metadata?.deletion_time === 'string' ? metadata.deletion_time.trim() : ''
    const destroyed = metadata?.destroyed === true
    if (destroyed || deletionTime.length > 0) {
      throw new OpenBaoKmsError(
        'slot_deleted',
        '[internal] OpenBao KV v2 slot for this encryption scope was deleted or destroyed.',
      )
    }
    if (outer.data === null || outer.data === undefined) {
      throw new OpenBaoKmsError(
        'slot_deleted',
        '[internal] OpenBao KV v2 slot has no active version for this encryption scope.',
      )
    }
    if (!isRecord(outer.data)) {
      throw new OpenBaoKmsError('slot_corrupted', '[internal] OpenBao KV v2 slot payload is malformed.')
    }
    const payload = outer.data
    if (payload.format !== OPENBAO_ENVELOPE_FORMAT || typeof payload.ciphertext !== 'string' || !payload.ciphertext.startsWith('vault:v')) {
      throw new OpenBaoKmsError('slot_corrupted', '[internal] OpenBao KV v2 slot has an unsupported envelope format.')
    }
    if (
      payload.deploymentNamespace !== this.deploymentNamespace
      || payload.transitMount !== this.transitMount
      || payload.transitKeyName !== this.transitKeyName
      || payload.logicalKeyId !== logicalKeyId
      || payload.contextDigest !== expectedContext.digestHex
    ) {
      throw new OpenBaoKmsError(
        'scope_mismatch',
        '[internal] Stored OpenBao DEK envelope scope metadata does not match the requested scope.',
      )
    }
    return {
      format: payload.format,
      ciphertext: payload.ciphertext,
      deploymentNamespace: payload.deploymentNamespace,
      transitMount: payload.transitMount,
      transitKeyName: payload.transitKeyName,
      logicalKeyId: payload.logicalKeyId,
      contextDigest: payload.contextDigest,
    }
  }

  private async fetchSlotAndUnwrap(logicalKeyId: string): Promise<OpenBaoTenantDek | null> {
    const context = buildOpenBaoScopeContext({
      deploymentNamespace: this.deploymentNamespace,
      transitMount: this.transitMount,
      transitKeyName: this.transitKeyName,
      logicalKeyId,
    })
    const { status, json } = await this.requestJson(this.kvDataUrl(logicalKeyId), {
      method: 'GET',
    })
    if (status === 404) {
      // KV v2 returns 404 with metadata when a slot existed and was soft-deleted or destroyed
      if (isRecord(json) && isRecord(json.data) && isRecord(json.data.metadata)) {
        const meta = json.data.metadata
        const version = typeof meta.version === 'number' ? meta.version : 0
        const deletionTime = typeof meta.deletion_time === 'string' ? meta.deletion_time.trim() : ''
        if (meta.destroyed === true || deletionTime.length > 0 || version > 0) {
          throw new OpenBaoKmsError(
            'slot_deleted',
            '[internal] OpenBao KV v2 slot for this encryption scope was deleted or destroyed.',
            { status },
          )
        }
      }
      return null
    }
    if (status !== 200) throw this.classifyHttpFailure(status, 'kv read')
    const envelope = this.parseStoredEnvelope(json, logicalKeyId, context)
    if (!envelope) return null
    const plaintext = await this.transitDecrypt(envelope.ciphertext, context.associatedDataBase64)
    const dek: OpenBaoTenantDek = { tenantId: logicalKeyId, key: plaintext, fetchedAt: Date.now() }
    this.putCache(logicalKeyId, dek)
    return dek
  }

  async getTenantDek(logicalKeyId: string): Promise<OpenBaoTenantDek | null> {
    this.ensureOpen()
    if (!logicalKeyId || typeof logicalKeyId !== 'string') return null
    const cached = this.getCachedTenantDek(logicalKeyId)
    if (cached) return cached
    const inflight = this.inflightReads.get(logicalKeyId)
    if (inflight) return inflight
    const promise = this.fetchSlotAndUnwrap(logicalKeyId)
    this.inflightReads.set(logicalKeyId, promise)
    try {
      return await promise
    } finally {
      if (this.inflightReads.get(logicalKeyId) === promise) this.inflightReads.delete(logicalKeyId)
    }
  }

  async createTenantDek(logicalKeyId: string): Promise<OpenBaoTenantDek | null> {
    const existing = await this.getTenantDek(logicalKeyId)
    if (existing) return existing
    throw new OpenBaoKmsError(
      'scope_not_provisioned',
      '[internal] OpenBao DEK issuance requires an authoritative new-scope provisioning operation.',
    )
  }

  get scopeProvisioningIdentity(): string {
    const config = [
      this.addr,
      this.openBaoNamespace ?? null,
      this.deploymentNamespace,
      this.transitMount,
      this.transitKeyName,
      this.kvMount,
      this.kvPrefix,
    ]
    return `open-mercato/openbao:${crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex')}`
  }

  async provisionNewScopeDek(logicalKeyId: string): Promise<OpenBaoTenantDek> {
    this.ensureOpen()
    if (!logicalKeyId || typeof logicalKeyId !== 'string') {
      throw new OpenBaoKmsError('invalid_key', '[internal] A non-empty logical key id is required.')
    }
    const existing = await this.getTenantDek(logicalKeyId)
    if (existing) return existing

    const context = buildOpenBaoScopeContext({
      deploymentNamespace: this.deploymentNamespace,
      transitMount: this.transitMount,
      transitKeyName: this.transitKeyName,
      logicalKeyId,
    })
    const dekBase64 = crypto.randomBytes(DEK_BYTE_LENGTH).toString('base64')
    const ciphertext = await this.transitEncrypt(dekBase64, context.associatedDataBase64)

    let status: number
    let json: unknown
    try {
      const response = await this.requestJson(this.kvDataUrl(logicalKeyId), {
        method: 'POST',
        retryable: false,
        body: {
          options: { cas: 0 },
          data: {
            format: OPENBAO_ENVELOPE_FORMAT,
            ciphertext,
            deploymentNamespace: this.deploymentNamespace,
            transitMount: this.transitMount,
            transitKeyName: this.transitKeyName,
            logicalKeyId,
            contextDigest: context.digestHex,
            createdAt: new Date().toISOString(),
          },
        },
      })
      status = response.status
      json = response.json
    } catch (error) {
      // Uncertain write: reconcile by reading the exact same slot before failing
      this.invalidateDek(logicalKeyId)
      const reconciled = await this.fetchSlotAndUnwrap(logicalKeyId).catch(() => null)
      if (reconciled) return reconciled
      throw error
    }

    if (status === 204 || (status === 200 && !isKvV2WriteResponse(json))) {
      throw new OpenBaoKmsError(
        'invalid_config',
        '[internal] OpenBao slot write did not return KV v2 version metadata; the configured KV mount must be KV version 2 so check-and-set applies.',
      )
    }
    if (status === 200) {
      const dek: OpenBaoTenantDek = { tenantId: logicalKeyId, key: dekBase64, fetchedAt: Date.now() }
      this.putCache(logicalKeyId, dek)
      this.logger?.debug('OpenBao DEK provisioned', { logicalKeyId })
      return dek
    }

    if (status === 400 || status === 403) {
      // CAS race (400 when policy includes update, or 403 when least-privilege policy grants
      // only create+read and another process just created the slot) or soft-deleted slot:
      // read back the authoritative winner or fail closed.
      const errors = isRecord(json) && Array.isArray(json.errors) ? json.errors.map(String).join(' ') : ''
      this.invalidateDek(logicalKeyId)
      const winner = await this.fetchSlotAndUnwrap(logicalKeyId)
      if (winner) return winner
      if (status === 403) throw this.classifyHttpFailure(status, 'kv create')
      throw new OpenBaoKmsError(
        'cas_conflict',
        errors.includes('check-and-set')
          ? '[internal] OpenBao KV v2 compare-and-set failed and no active DEK winner was readable.'
          : '[internal] OpenBao KV v2 rejected DEK provisioning.',
        { status },
      )
    }

    if (status >= 500) {
      // Uncertain server failure after POST: reconcile by reading back the exact slot
      this.invalidateDek(logicalKeyId)
      const reconciled = await this.fetchSlotAndUnwrap(logicalKeyId).catch(() => null)
      if (reconciled) return reconciled
    }

    throw this.classifyHttpFailure(status, 'kv create')
  }

  /**
   * Non-allocating readiness probe: exercises Transit encrypt+decrypt with disposable bytes
   * and verifies read access to the configured KV v2 namespace path without creating any tenant slot.
   */
  async probe(options: { signal: AbortSignal; deadlineMs: number }): Promise<void> {
    this.ensureOpen()
    const probeBytes = crypto.randomBytes(DEK_BYTE_LENGTH)
    try {
      const probeBase64 = probeBytes.toString('base64')
      const probeAad = Buffer.from(
        JSON.stringify({ v: 1, probe: true, ns: this.deploymentNamespace, tk: this.transitKeyName }),
        'utf8',
      ).toString('base64')
      const wrongProbeAad = Buffer.from(
        JSON.stringify({ v: 1, probe: true, wrongContext: true, ns: this.deploymentNamespace, tk: this.transitKeyName }),
        'utf8',
      ).toString('base64')

      const ciphertext = await this.transitEncrypt(probeBase64, probeAad, {
        signal: options.signal,
        deadlineMs: options.deadlineMs,
      })
      const roundTripped = await this.transitDecrypt(ciphertext, probeAad, {
        signal: options.signal,
        deadlineMs: options.deadlineMs,
      })
      const roundTrippedBytes = Buffer.from(roundTripped, 'base64')
      try {
        if (roundTrippedBytes.length !== probeBytes.length || !crypto.timingSafeEqual(roundTrippedBytes, probeBytes)) {
          throw new OpenBaoKmsError('transit_error', '[internal] OpenBao Transit probe round-trip verification failed.')
        }
      } finally {
        roundTrippedBytes.fill(0)
      }

      // Verify Transit AEAD rejects decrypt under a mismatched associated_data context
      let wrongContextRejected = false
      try {
        await this.transitDecrypt(ciphertext, wrongProbeAad, {
          signal: options.signal,
          deadlineMs: options.deadlineMs,
        })
      } catch (error) {
        if (error instanceof OpenBaoKmsError && (error.code === 'transit_error' || error.code === 'scope_mismatch')) {
          wrongContextRejected = true
        } else {
          throw error
        }
      }
      if (!wrongContextRejected) {
        throw new OpenBaoKmsError(
          'transit_error',
          '[internal] OpenBao Transit probe expected wrong-context decryption to be rejected.',
        )
      }
    } finally {
      probeBytes.fill(0)
    }

    const { status } = await this.requestJson(this.kvDataUrl('__readiness_probe__'), {
      method: 'GET',
      signal: options.signal,
      deadlineMs: options.deadlineMs,
    })
    if (status !== 200 && status !== 404) {
      throw this.classifyHttpFailure(status, 'kv readiness probe')
    }
  }
}
