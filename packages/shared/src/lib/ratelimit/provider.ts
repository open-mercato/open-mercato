import { createHash, createHmac } from 'node:crypto'
import { reportTelemetryError } from '../telemetry/runtime'
import { createLogger } from '../logger'
import { readRateLimitEnabled } from './config'
import type { RateLimitConfig } from './types'

export const RATE_LIMIT_PROVIDER_API_VERSION = 1

export const RATE_LIMIT_PROVIDER_ENV = 'OM_RATE_LIMIT_PROVIDER'
export const RATE_LIMIT_NAMESPACE_ENV = 'OM_RATE_LIMIT_NAMESPACE'
export const RATE_LIMIT_DIGEST_KEY_ENV = 'OM_RATE_LIMIT_DIGEST_KEY'

export const RESERVED_RATE_LIMIT_PROVIDER_IDS: ReadonlyArray<string> = ['memory', 'redis']

export type RateLimitProviderPlacement = 'local' | 'shared'

export type NormalizedRateLimit = {
  /** Maximum points allowed in the current window. */
  points: number
  /** Window duration in seconds (0 = indefinite until explicitly deleted). */
  durationSec: number
  /** Block duration in seconds applied on the crossing call (0 = no auto-block). */
  blockDurationSec: number
}

export type RateLimitStoreDecision = {
  allowed: boolean
  consumedPoints: number
  remainingPoints: number
  /** Milliseconds until the current window or block expires, or `-1` when indefinite. */
  msBeforeNext: number
}

export type RateLimitStoreHealthcheckResult = {
  ok: boolean
  latencyMs?: number
  detail?: string
}

/**
 * Shared counter-store contract (v1) implemented by opt-in rate-limit provider packages.
 *
 * Host policy (client IP extraction, compound keys, keyed digest derivation,
 * HTTP 429/503 responses, and local insurance eligibility) stays in `RateLimiterService`.
 * Stores receive opaque deployment-scoped bucket keys and normalized limits only.
 */
export interface RateLimitStore {
  consume(bucketKey: string, limit: NormalizedRateLimit, weight?: number): Promise<RateLimitStoreDecision>
  get(bucketKey: string, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision | null>
  delete(bucketKey: string): Promise<void>
  penalty(bucketKey: string, points: number, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision>
  reward(bucketKey: string, points: number, limit: NormalizedRateLimit): Promise<RateLimitStoreDecision>
  block(bucketKey: string, durationSec: number, limit: NormalizedRateLimit): Promise<void>
  healthcheck(): Promise<RateLimitStoreHealthcheckResult>
  close(): Promise<void>
}

export type RateLimitProviderSettingsIssue = {
  path: ReadonlyArray<PropertyKey>
  message: string
  code?: string
}

export type RateLimitProviderSettingsParseResult<TConfig> =
  | { success: true; data: TConfig }
  | { success: false; error: { issues: ReadonlyArray<RateLimitProviderSettingsIssue> } }

export type RateLimitProviderSettingsSchema<TConfig> = {
  safeParse(input: unknown): RateLimitProviderSettingsParseResult<TConfig>
}

export type RateLimitProviderLogMeta = Record<string, unknown>

export type RateLimitProviderLogger = {
  warn(message: string, meta?: RateLimitProviderLogMeta): void
  error(message: string, meta?: RateLimitProviderLogMeta): void
}

export type RateLimitProviderHostContext = {
  namespace: string
  logger: RateLimitProviderLogger
}

export type RateLimitProviderCapability = {
  placement: RateLimitProviderPlacement
}

export type RateLimitProviderDefinition<TConfig> = {
  apiVersion: typeof RATE_LIMIT_PROVIDER_API_VERSION
  id: string
  settings: RateLimitProviderSettingsSchema<TConfig>
  capability(config: TConfig): RateLimitProviderCapability
  create(config: TConfig, context: RateLimitProviderHostContext): RateLimitStore | Promise<RateLimitStore>
  redact?(config: TConfig): Record<string, unknown>
}

export type RateLimitProviderRegistration = {
  id: string
  load: () => Promise<RateLimitProviderDefinition<unknown>>
  settings: () => unknown
}

export type RateLimitProviderManifest = {
  rateLimitProviders?: unknown
}

export type RateLimitProviderManifestLoader = () => Promise<RateLimitProviderManifest>

export type RateLimitProviderEnv = Record<string, string | undefined>

export type ResolveRateLimitProviderOptions = {
  env?: RateLimitProviderEnv
  selectedId?: string | null
  namespace?: string | null
}

export type ResolvedRateLimitProvider<TConfig = unknown> = {
  id: string
  definition: RateLimitProviderDefinition<TConfig>
  config: TConfig
  placement: RateLimitProviderPlacement
  namespace: string
}

export type PreparedRateLimitProvider = {
  id: string
  namespace: string
  placement: RateLimitProviderPlacement
  digestKey: string
  store: RateLimitStore
  redactedSettings: Record<string, unknown>
}

export type RateLimitProviderErrorCode =
  | 'invalid_registration'
  | 'duplicate_id'
  | 'reserved_id'
  | 'not_registered'
  | 'load_failed'
  | 'id_mismatch'
  | 'unsupported_api_version'
  | 'invalid_settings'
  | 'missing_namespace'
  | 'invalid_namespace'
  | 'enterprise_required'
  | 'unavailable'
  | 'timeout'
  | 'not_resolved'

export type RateLimitProviderErrorOptions = {
  providerId?: string
  fieldPaths?: string[]
  cause?: unknown
}

const RATE_LIMIT_PROVIDER_ERROR_CODES: ReadonlySet<string> = new Set<RateLimitProviderErrorCode>([
  'invalid_registration',
  'duplicate_id',
  'reserved_id',
  'not_registered',
  'load_failed',
  'id_mismatch',
  'unsupported_api_version',
  'invalid_settings',
  'missing_namespace',
  'invalid_namespace',
  'enterprise_required',
  'unavailable',
  'timeout',
  'not_resolved',
])

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$/
const NAMESPACE_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const URL_USER_INFO_PATTERN = /((?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi
const SECRET_PAIR_PATTERN = /\b([a-z0-9_.-]*(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|auth|signature|credential)s?[a-z0-9_.-]*)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s;,&]+)/gi

export function scrubRateLimitSecrets(input: string): string {
  return input
    .replace(URL_USER_INFO_PATTERN, '$1[redacted]@')
    .replace(BEARER_PATTERN, '$1[redacted]')
    .replace(SECRET_PAIR_PATTERN, '$1$2[redacted]')
}

export class RateLimitProviderError extends Error {
  public readonly code: RateLimitProviderErrorCode
  public readonly providerId?: string
  public readonly fieldPaths?: string[]
  declare public readonly originalError?: unknown

  constructor(code: RateLimitProviderErrorCode, message: string, options: RateLimitProviderErrorOptions = {}) {
    super(scrubRateLimitSecrets(message))
    this.name = 'RateLimitProviderError'
    this.code = code
    if (options.providerId !== undefined) this.providerId = options.providerId
    if (options.fieldPaths !== undefined) this.fieldPaths = [...options.fieldPaths]
    Object.defineProperty(this, 'originalError', {
      value: options.cause,
      enumerable: false,
      writable: false,
      configurable: false,
    })
  }

  toJSON(): {
    name: string
    code: RateLimitProviderErrorCode
    message: string
    providerId?: string
    fieldPaths?: string[]
  } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      ...(this.providerId !== undefined ? { providerId: this.providerId } : {}),
      ...(this.fieldPaths !== undefined ? { fieldPaths: [...this.fieldPaths] } : {}),
    }
  }
}

export function isRateLimitProviderError(error: unknown): error is RateLimitProviderError {
  return error instanceof RateLimitProviderError
    || (
      error instanceof Error
      && error.name === 'RateLimitProviderError'
      && typeof (error as { code?: unknown }).code === 'string'
    )
}

export function toSanitizedRateLimitProviderError(
  error: unknown,
  fallback: { message: string; providerId?: string; code?: RateLimitProviderErrorCode },
): RateLimitProviderError {
  if (error instanceof RateLimitProviderError) return error
  const lookalikeCode = isRateLimitProviderError(error) ? (error as { code: string }).code : null
  const code: RateLimitProviderErrorCode = lookalikeCode !== null && RATE_LIMIT_PROVIDER_ERROR_CODES.has(lookalikeCode)
    ? lookalikeCode as RateLimitProviderErrorCode
    : (fallback.code ?? 'unavailable')
  return new RateLimitProviderError(code, fallback.message, {
    ...(fallback.providerId !== undefined ? { providerId: fallback.providerId } : {}),
    cause: error,
  })
}

export function defineRateLimitProvider<TConfig>(
  definition: Omit<RateLimitProviderDefinition<TConfig>, 'apiVersion'>,
): RateLimitProviderDefinition<TConfig> {
  return { ...definition, apiVersion: RATE_LIMIT_PROVIDER_API_VERSION }
}

export function defineRateLimitProviderRegistration<TConfig>(registration: {
  id: string
  load: () => Promise<RateLimitProviderDefinition<TConfig>>
  settings: () => unknown
}): RateLimitProviderRegistration {
  return {
    id: registration.id,
    load: registration.load as () => Promise<RateLimitProviderDefinition<unknown>>,
    settings: registration.settings,
  }
}

export function normalizeRateLimitConfig(config: RateLimitConfig): NormalizedRateLimit {
  const points = Number.isFinite(config.points) && config.points >= 0 ? Math.floor(config.points) : 0
  const durationSec = Number.isFinite(config.duration) && config.duration >= 0 ? Math.floor(config.duration) : 0
  const rawBlock = config.blockDuration ?? 0
  const blockDurationSec = Number.isFinite(rawBlock) && rawBlock >= 0 ? Math.floor(rawBlock) : 0
  return { points, durationSec, blockDurationSec }
}

export function readSelectedRateLimitProviderId(env: RateLimitProviderEnv = process.env): string | null {
  const raw = env[RATE_LIMIT_PROVIDER_ENV]
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return value.length > 0 ? value : null
}

export function isValidRateLimitProviderId(id: unknown): id is string {
  return typeof id === 'string' && PROVIDER_ID_PATTERN.test(id)
}

export function formatRateLimitProviderStrategyLabel(id: unknown): string {
  return isValidRateLimitProviderId(id) ? `provider:${id}` : 'provider:invalid'
}

export function readRateLimitNamespace(env: RateLimitProviderEnv = process.env): string {
  const raw = env[RATE_LIMIT_NAMESPACE_ENV]
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new RateLimitProviderError(
      'missing_namespace',
      `Set ${RATE_LIMIT_NAMESPACE_ENV} (1–64 chars: letters, digits, ".", "_", "-") when ${RATE_LIMIT_PROVIDER_ENV} is selected.`,
    )
  }
  const value = raw.trim()
  if (!NAMESPACE_PATTERN.test(value)) {
    throw new RateLimitProviderError(
      'invalid_namespace',
      `${RATE_LIMIT_NAMESPACE_ENV} must match ${NAMESPACE_PATTERN.source} (1–64 chars: letters, digits, ".", "_", "-").`,
    )
  }
  return value
}

export function resolveRateLimitDigestKey(namespace: string, env: RateLimitProviderEnv = process.env): { key: string; explicit: boolean } {
  const raw = env[RATE_LIMIT_DIGEST_KEY_ENV]
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return { key: raw.trim(), explicit: true }
  }
  const derived = createHash('sha256').update(`open-mercato:ratelimit:v1:${namespace}`).digest('hex')
  return { key: derived, explicit: false }
}

/**
 * Derive a fixed-length, opaque bucket identifier using a deployment-scoped HMAC-SHA256.
 * Raw IPs, email addresses, API key prefixes, and tenant IDs never leave the host.
 */
export function deriveOpaqueRateLimitBucketKey(input: {
  namespace: string
  digestKey: string
  keyPrefix: string
  key: string
}): string {
  return createHmac('sha256', input.digestKey)
    .update(`${input.namespace}\0${input.keyPrefix}\0${input.key}`)
    .digest('hex')
}

function isReservedProviderId(id: string): boolean {
  return RESERVED_RATE_LIMIT_PROVIDER_IDS.includes(id) || !id.includes('/')
}

function assertProviderIdSyntax(id: unknown, subject: string): asserts id is string {
  if (typeof id !== 'string' || id.length === 0) {
    throw new RateLimitProviderError('invalid_registration', `${subject} must declare a non-empty provider id`)
  }
  if (isReservedProviderId(id)) {
    throw new RateLimitProviderError(
      'reserved_id',
      `${subject} uses a reserved rate-limit provider id; provider ids must be namespaced as "<scope>/<name>" and must not be a built-in strategy name`,
    )
  }
  if (!PROVIDER_ID_PATTERN.test(id)) {
    throw new RateLimitProviderError(
      'invalid_registration',
      `${subject} uses an invalid rate-limit provider id; expected "<scope>/<name>" with lowercase letters, digits, ".", "_" or "-"`,
    )
  }
}

export function validateRateLimitProviderRegistrations(
  registrations: ReadonlyArray<RateLimitProviderRegistration>,
): void {
  if (!Array.isArray(registrations)) {
    throw new RateLimitProviderError('invalid_registration', 'Rate-limit provider registrations must be an array')
  }
  const seen = new Set<string>()
  registrations.forEach((registration, index) => {
    const label = `Rate-limit provider registration[${index}]`
    if (!registration || typeof registration !== 'object') {
      throw new RateLimitProviderError('invalid_registration', `${label} must be an object`)
    }
    assertProviderIdSyntax(registration.id, label)
    if (seen.has(registration.id)) {
      throw new RateLimitProviderError('duplicate_id', `Duplicate rate-limit provider registration for "${registration.id}"`, {
        providerId: registration.id,
      })
    }
    if (typeof registration.load !== 'function') {
      throw new RateLimitProviderError('invalid_registration', `${label} ("${registration.id}") must provide a load() function`, {
        providerId: registration.id,
      })
    }
    if (typeof registration.settings !== 'function') {
      throw new RateLimitProviderError('invalid_registration', `${label} ("${registration.id}") must provide a settings() function`, {
        providerId: registration.id,
      })
    }
    seen.add(registration.id)
  })
}

export function readRateLimitProviderManifest(manifest: RateLimitProviderManifest | null | undefined): RateLimitProviderRegistration[] {
  if (!manifest || !Array.isArray(manifest.rateLimitProviders)) {
    throw new RateLimitProviderError(
      'invalid_registration',
      'The rate-limit provider manifest must export a rateLimitProviders array. Run yarn generate and check src/providers/rate-limit.ts.',
    )
  }
  return manifest.rateLimitProviders as RateLimitProviderRegistration[]
}

function formatIssuePath(path: ReadonlyArray<PropertyKey>): string {
  return path.length > 0 ? path.map((segment) => String(segment)).join('.') : '(root)'
}

export async function resolveRateLimitProvider(
  registrations: ReadonlyArray<RateLimitProviderRegistration>,
  options: ResolveRateLimitProviderOptions = {},
): Promise<ResolvedRateLimitProvider | null> {
  const env = options.env ?? process.env
  const selectedId = options.selectedId !== undefined ? options.selectedId : readSelectedRateLimitProviderId(env)
  if (!selectedId) return null

  assertProviderIdSyntax(selectedId, `${RATE_LIMIT_PROVIDER_ENV}`)
  validateRateLimitProviderRegistrations(registrations)

  const registration = registrations.find((entry) => entry.id === selectedId)
  if (!registration) {
    throw new RateLimitProviderError(
      'not_registered',
      `Rate-limit provider "${selectedId}" is not registered in src/providers/rate-limit.ts`,
      { providerId: selectedId },
    )
  }

  const namespace = options.namespace !== undefined && options.namespace !== null
    ? (() => {
      const trimmed = options.namespace.trim()
      if (!trimmed) {
        throw new RateLimitProviderError('missing_namespace', `Set ${RATE_LIMIT_NAMESPACE_ENV} when ${RATE_LIMIT_PROVIDER_ENV} is selected.`, {
          providerId: selectedId,
        })
      }
      if (!NAMESPACE_PATTERN.test(trimmed)) {
        throw new RateLimitProviderError('invalid_namespace', `${RATE_LIMIT_NAMESPACE_ENV} must match ${NAMESPACE_PATTERN.source}.`, {
          providerId: selectedId,
        })
      }
      return trimmed
    })()
    : readRateLimitNamespace(env)

  let definition: RateLimitProviderDefinition<unknown>
  try {
    definition = await registration.load()
  } catch (error) {
    throw toSanitizedRateLimitProviderError(error, {
      code: 'load_failed',
      providerId: selectedId,
      message: `Failed to load rate-limit provider "${selectedId}"`,
    })
  }

  if (!definition || typeof definition !== 'object') {
    throw new RateLimitProviderError('load_failed', `Rate-limit provider "${selectedId}" did not return a valid definition`, {
      providerId: selectedId,
    })
  }
  if (definition.apiVersion !== RATE_LIMIT_PROVIDER_API_VERSION) {
    throw new RateLimitProviderError(
      'unsupported_api_version',
      `Rate-limit provider "${selectedId}" declares apiVersion ${String(definition.apiVersion)}; expected ${RATE_LIMIT_PROVIDER_API_VERSION}`,
      { providerId: selectedId },
    )
  }
  if (definition.id !== selectedId) {
    throw new RateLimitProviderError(
      'id_mismatch',
      `Rate-limit provider registration "${selectedId}" loaded a definition with mismatched id "${String(definition.id)}"`,
      { providerId: selectedId },
    )
  }
  if (!definition.settings || typeof definition.settings.safeParse !== 'function' || typeof definition.create !== 'function') {
    throw new RateLimitProviderError('load_failed', `Rate-limit provider "${selectedId}" is missing required definition methods`, {
      providerId: selectedId,
    })
  }

  let rawSettings: unknown
  try {
    rawSettings = registration.settings()
  } catch (error) {
    throw toSanitizedRateLimitProviderError(error, {
      code: 'invalid_settings',
      providerId: selectedId,
      message: `Failed to evaluate settings for rate-limit provider "${selectedId}"`,
    })
  }

  const parsed = definition.settings.safeParse(rawSettings)
  if (!parsed.success) {
    const fieldPaths = parsed.error.issues.map((issue) => formatIssuePath(issue.path))
    throw new RateLimitProviderError(
      'invalid_settings',
      `Invalid settings for rate-limit provider "${selectedId}" (${fieldPaths.join(', ')})`,
      { providerId: selectedId, fieldPaths },
    )
  }

  const capability = typeof definition.capability === 'function'
    ? definition.capability(parsed.data)
    : { placement: 'shared' as const }

  return {
    id: selectedId,
    definition,
    config: parsed.data,
    placement: capability.placement === 'local' ? 'local' : 'shared',
    namespace,
  }
}

type RateLimitProviderRuntimeState = {
  manifestLoader: RateLimitProviderManifestLoader | null
  registrations: ReadonlyArray<RateLimitProviderRegistration> | null
  prepared: PreparedRateLimitProvider | null
  preparedKey: string | null
  pending: Promise<PreparedRateLimitProvider | null> | null
  pendingKey: string | null
}

const RUNTIME_STATE_KEY = Symbol.for('@open-mercato/shared.rateLimitProviderRuntime')
const runtimeLogger = createLogger('ratelimit').child({ component: 'provider' })

function getRuntimeState(): RateLimitProviderRuntimeState {
  const globalStore = globalThis as unknown as Record<symbol, RateLimitProviderRuntimeState | undefined>
  let state = globalStore[RUNTIME_STATE_KEY]
  if (!state) {
    state = {
      manifestLoader: null,
      registrations: null,
      prepared: null,
      preparedKey: null,
      pending: null,
      pendingKey: null,
    }
    globalStore[RUNTIME_STATE_KEY] = state
  }
  return state
}

function buildSelectionKey(id: string, namespace: string, digestKey: string): string {
  return `${id}\0${namespace}\0${digestKey}`
}

export function setRateLimitProviderManifestLoader(loader: RateLimitProviderManifestLoader | null): void {
  const state = getRuntimeState()
  state.manifestLoader = loader
}

export function setRateLimitProviderRegistrations(registrations: ReadonlyArray<RateLimitProviderRegistration> | null): void {
  const state = getRuntimeState()
  state.registrations = registrations
  state.prepared = null
  state.preparedKey = null
  state.pending = null
  state.pendingKey = null
}

async function loadRegistrations(state: RateLimitProviderRuntimeState): Promise<ReadonlyArray<RateLimitProviderRegistration>> {
  if (state.registrations !== null) return state.registrations
  if (!state.manifestLoader) return []
  try {
    const manifest = await state.manifestLoader()
    const loaded = readRateLimitProviderManifest(manifest)
    state.registrations = loaded
    return loaded
  } catch (error) {
    throw toSanitizedRateLimitProviderError(error, {
      code: 'load_failed',
      message: 'Failed to load rate-limit provider manifest from src/providers/rate-limit.ts',
    })
  }
}

const DEFAULT_STARTUP_HEALTHCHECK_TIMEOUT_MS = 5_000
const RATE_LIMIT_STORE_METHODS = [
  'consume',
  'get',
  'delete',
  'penalty',
  'reward',
  'block',
  'healthcheck',
  'close',
] as const
const STARTUP_HEALTHCHECK_TIMEOUT = Symbol('rate-limit-startup-healthcheck-timeout')

export function assertRateLimitStoreContract(
  store: unknown,
  providerId: string,
): asserts store is RateLimitStore {
  if (!store || typeof store !== 'object') {
    throw new RateLimitProviderError(
      'invalid_registration',
      `Rate-limit provider "${providerId}" create() must return a RateLimitStore object`,
      { providerId },
    )
  }
  const candidate = store as Record<string, unknown>
  const missing = RATE_LIMIT_STORE_METHODS.filter((method) => typeof candidate[method] !== 'function')
  if (missing.length > 0) {
    throw new RateLimitProviderError(
      'invalid_registration',
      `Rate-limit provider "${providerId}" store is missing required RateLimitStore method(s): ${missing.join(', ')}`,
      { providerId },
    )
  }
}

async function closeFailedStartupStore(store: RateLimitStore): Promise<void> {
  try {
    await store.close()
  } catch {
    reportTelemetryError(new Error('[internal] Rate-limit startup cleanup failed'), {
      module: 'ratelimit',
      code: 'ratelimit.startup_cleanup_failed',
    })
  }
}

async function verifyRateLimitStoreStartupHealth(
  store: RateLimitStore,
  providerId: string,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const healthPromise = Promise.resolve().then(() => store.healthcheck())
  let outcome: RateLimitStoreHealthcheckResult | typeof STARTUP_HEALTHCHECK_TIMEOUT
  try {
    outcome = await Promise.race([
      healthPromise,
      new Promise<typeof STARTUP_HEALTHCHECK_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(STARTUP_HEALTHCHECK_TIMEOUT), timeoutMs)
        timer.unref?.()
      }),
    ])
  } catch (error) {
    void closeFailedStartupStore(store)
    const code: RateLimitProviderErrorCode =
      isRateLimitProviderError(error) && error.code === 'timeout' ? 'timeout' : 'unavailable'
    const rawDetail = error instanceof Error ? error.message : String(error)
    const detail = scrubRateLimitSecrets(rawDetail).trim()
    throw new RateLimitProviderError(
      code,
      detail
        ? `Rate-limit provider "${providerId}" startup healthcheck failed: ${detail}`
        : `Rate-limit provider "${providerId}" startup healthcheck failed`,
      { providerId, cause: error },
    )
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }

  if (outcome === STARTUP_HEALTHCHECK_TIMEOUT) {
    void closeFailedStartupStore(store)
    throw new RateLimitProviderError(
      'timeout',
      scrubRateLimitSecrets(`Rate-limit provider "${providerId}" startup healthcheck timed out after ${timeoutMs}ms`),
      { providerId },
    )
  }

  if (!outcome || outcome.ok !== true) {
    void closeFailedStartupStore(store)
    const rawDetail = typeof outcome?.detail === 'string' ? outcome.detail.trim() : ''
    const detail = rawDetail ? scrubRateLimitSecrets(rawDetail) : ''
    throw new RateLimitProviderError(
      'unavailable',
      detail
        ? `Rate-limit provider "${providerId}" startup healthcheck reported unhealthy: ${detail}`
        : `Rate-limit provider "${providerId}" startup healthcheck reported unhealthy`,
      { providerId },
    )
  }
}

export async function prepareRateLimitProviderSelection(
  options: {
    env?: RateLimitProviderEnv
    registrations?: ReadonlyArray<RateLimitProviderRegistration>
    startupTimeoutMs?: number
    /**
     * Skip the live backend healthcheck during non-serving CLI bootstrap (e.g. `db migrate`, `init`)
     * so maintenance commands remain runnable when the rate-limit backend is temporarily unreachable.
     * HTTP server startup (`instrumentation.ts` / `bootstrapProcessRoot`) keeps this false (fail-closed).
     */
    skipStartupHealthcheck?: boolean
  } = {},
): Promise<PreparedRateLimitProvider | null> {
  const env = options.env ?? process.env
  if (!readRateLimitEnabled(env)) {
    return null
  }
  const selectedId = readSelectedRateLimitProviderId(env)
  if (!selectedId) {
    return null
  }

  const namespace = readRateLimitNamespace(env)
  const digest = resolveRateLimitDigestKey(namespace, env)
  const selectionKey = buildSelectionKey(selectedId, namespace, digest.key)
  const state = getRuntimeState()

  if (state.prepared && state.preparedKey === selectionKey) {
    return state.prepared
  }
  if (state.pending && state.pendingKey === selectionKey) {
    return state.pending
  }

  const task = (async (): Promise<PreparedRateLimitProvider | null> => {
    const registrations = options.registrations ?? await loadRegistrations(state)
    const resolved = await resolveRateLimitProvider(registrations, { env, selectedId, namespace })
    if (!resolved) return null

    if (!digest.explicit) {
      runtimeLogger.warn(
        `${RATE_LIMIT_DIGEST_KEY_ENV} is not set; using a namespace-derived bucket digest key. Set a shared secret ${RATE_LIMIT_DIGEST_KEY_ENV} across all replicas in production.`,
        { providerId: resolved.id, namespace: resolved.namespace },
      )
    }

    const hostLogger: RateLimitProviderLogger = {
      warn: (message, meta) => runtimeLogger.warn(scrubRateLimitSecrets(message), meta),
      error: (message, meta) => runtimeLogger.error(scrubRateLimitSecrets(message), meta),
    }

    let store: RateLimitStore
    try {
      const created = await resolved.definition.create(resolved.config, {
        namespace: resolved.namespace,
        logger: hostLogger,
      })
      try {
        assertRateLimitStoreContract(created, resolved.id)
      } catch (contractError) {
        if (created && typeof (created as Partial<RateLimitStore>).close === 'function') {
          void closeFailedStartupStore(created as RateLimitStore)
        }
        throw contractError
      }
      store = created
    } catch (error) {
      throw toSanitizedRateLimitProviderError(error, {
        code: 'unavailable',
        providerId: resolved.id,
        message: `Rate-limit provider "${resolved.id}" failed to initialize`,
      })
    }

    if (options.skipStartupHealthcheck !== true) {
      const startupTimeoutMs =
        typeof options.startupTimeoutMs === 'number'
        && Number.isFinite(options.startupTimeoutMs)
        && options.startupTimeoutMs > 0
          ? options.startupTimeoutMs
          : DEFAULT_STARTUP_HEALTHCHECK_TIMEOUT_MS
      await verifyRateLimitStoreStartupHealth(store, resolved.id, startupTimeoutMs)
    }

    const redactedSettings = resolved.definition.redact ? resolved.definition.redact(resolved.config) : {}
    const prepared: PreparedRateLimitProvider = {
      id: resolved.id,
      namespace: resolved.namespace,
      placement: resolved.placement,
      digestKey: digest.key,
      store,
      redactedSettings,
    }

    if (state.prepared && state.prepared !== prepared) {
      const previous = state.prepared
      try {
        await previous.store.close()
      } catch (closeError) {
        runtimeLogger.warn('Failed to close previous rate-limit provider store during re-preparation', {
          providerId: previous.id,
          detail: scrubRateLimitSecrets(closeError instanceof Error ? closeError.message : String(closeError)),
        })
      }
    }
    state.prepared = prepared
    state.preparedKey = selectionKey
    return prepared
  })()

  state.pending = task
  state.pendingKey = selectionKey
  try {
    return await task
  } finally {
    if (state.pending === task) {
      state.pending = null
      state.pendingKey = null
    }
  }
}

/**
 * Synchronously retrieve the prepared rate-limit provider for the current process.
 * Returns `null` when rate limiting is disabled or `OM_RATE_LIMIT_PROVIDER` is unset.
 * Throws `RateLimitProviderError('not_resolved')` if a provider is selected but
 * `prepareRateLimitProviderSelection()` has not completed yet.
 */
export function getPreparedRateLimitProvider(env: RateLimitProviderEnv = process.env): PreparedRateLimitProvider | null {
  if (!readRateLimitEnabled(env)) return null
  const selectedId = readSelectedRateLimitProviderId(env)
  if (!selectedId) return null

  const state = getRuntimeState()
  const configuredNamespace = env[RATE_LIMIT_NAMESPACE_ENV]?.trim()
  if (
    state.prepared
    && state.prepared.id === selectedId
    && (!configuredNamespace || state.prepared.namespace === configuredNamespace)
  ) {
    return state.prepared
  }
  throw new RateLimitProviderError(
    'not_resolved',
    `Rate-limit provider "${selectedId}" is selected via ${RATE_LIMIT_PROVIDER_ENV} but was not prepared before request handling. Ensure bootstrap calls prepareRateLimitProviderSelection().`,
    { providerId: selectedId },
  )
}

export async function closePreparedRateLimitProvider(): Promise<void> {
  const state = getRuntimeState()
  const current = state.prepared
  state.prepared = null
  state.preparedKey = null
  state.pending = null
  state.pendingKey = null
  if (current) {
    await current.store.close()
  }
}

export function resetRateLimitProviderSelection(): void {
  const state = getRuntimeState()
  state.manifestLoader = null
  state.registrations = null
  state.prepared = null
  state.preparedKey = null
  state.pending = null
  state.pendingKey = null
}
