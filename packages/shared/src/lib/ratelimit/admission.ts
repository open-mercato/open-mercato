import crypto from 'node:crypto'
import { NextResponse } from 'next/server.js'
import type { AuthContext } from '../auth/server'
import { resolveTranslations } from '../i18n/server'
import { createLogger } from '../logger'
import {
  hasTelemetryMetricConsumer,
  hasTelemetryRateLimitObserver,
  recordTelemetryRateLimitEvent,
  reportTelemetryError,
  type TelemetryRateLimitClientKindHint,
  type TelemetryRateLimitOutcome,
} from '../telemetry/runtime'
import { readRateLimitEnabled } from './config'
import {
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  RATE_LIMIT_FALLBACK_KEY,
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
} from './messages'
import {
  getRateLimitRequestTelemetryContext,
  markRateLimitRequestObserved,
  markRateLimitUnavailableObserved,
} from './telemetryContext'

export const RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION = 1 as const
export const RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY = 'OM_RATE_LIMIT_ADMISSION_PROVIDER' as const
export const RATE_LIMIT_ADMISSION_NAMESPACE_ENV_KEY = 'OM_RATE_LIMIT_ADMISSION_NAMESPACE' as const
export const RATE_LIMIT_ADMISSION_DIGEST_KEY_ENV_KEY = 'OM_RATE_LIMIT_ADMISSION_DIGEST_KEY' as const
export const RATE_LIMIT_DIGEST_KEY_FALLBACK_ENV_KEY = 'OM_RATE_LIMIT_DIGEST_KEY' as const

const RESERVED_NAMESPACE = 'open-mercato'
const FIRST_PARTY_PACKAGE_SCOPE = '@open-mercato/'
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/
const POLICY_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
const NAMESPACE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const MIN_DIGEST_KEY_LENGTH = 16

const REGISTRY_SYMBOL = Symbol.for('@open-mercato/shared/rate-limit-admission-provider')

const logger = createLogger('ratelimit').child({ component: 'admission' })

export type RateLimitAdmissionProviderEdition = 'oss' | 'enterprise'

export type RateLimitAdmissionIdentityScope = 'tenant' | 'user' | 'api_key'

export type RateLimitAdmissionUnavailableReason =
  | 'not_configured'
  | 'provider_disabled'
  | 'enterprise_required'
  | 'rule_not_found'
  | 'firewall_blocked'
  | 'timeout'
  | 'transport_error'
  | 'unexpected_response'
  | 'unsupported_environment'
  | 'development_host_required'
  | 'missing_runtime_context'
  | 'missing_identity'
  | 'unsupported_policy'
  | 'internal_error'

/**
 * Typed admission decision returned by regional/edge request-admission providers.
 * Deliberately distinct from `RateLimitResult` so providers never fabricate
 * `remainingPoints`, `msBeforeNext`, or `consumedPoints`.
 */
export type RateLimitAdmissionDecision =
  | { readonly status: 'allowed'; readonly providerId: string; readonly policyId: string }
  | { readonly status: 'limited'; readonly providerId: string; readonly policyId: string }
  | {
      readonly status: 'unavailable'
      readonly providerId: string
      readonly policyId: string
      readonly reason: RateLimitAdmissionUnavailableReason
    }

export type RateLimitAdmissionSubject =
  | { readonly scope: 'tenant'; readonly tenantId: string }
  | { readonly scope: 'user'; readonly tenantId: string; readonly userId: string }
  | { readonly scope: 'api_key'; readonly tenantId: string; readonly apiKeyId: string }

export type RateLimitAdmissionRouteMatcher = {
  /** Normalized API route path without leading `/api` (e.g. `/customers/people` or `/customers/*`). */
  readonly path: string
  /** Optional HTTP method allowlist (uppercase, e.g. `['POST', 'PATCH']`). Defaults to all methods. */
  readonly methods?: readonly string[]
}

export type RateLimitAdmissionPolicyRequirements = {
  /** True when caller demands strong global cross-region consistency (unsupported by regional admission). */
  readonly globalConsistency?: boolean
  /** True when caller expects dynamic per-call points/window thresholds (unsupported by published rules). */
  readonly dynamicThreshold?: boolean
  /** Event weight per check; admission providers support only weight === 1. */
  readonly weight?: number
  /** True when caller requires counter deletion/reset support (e.g. successful-login reset). */
  readonly requiresReset?: boolean
  /** True when caller requires the shared store `requireShared` contract; admission never satisfies it. */
  readonly requireShared?: boolean
}

export type RateLimitAdmissionPolicyDefinition = {
  readonly policyId: string
  readonly identityScope: RateLimitAdmissionIdentityScope
  readonly routes?: readonly RateLimitAdmissionRouteMatcher[]
  /** Default true: unavailable decisions fail closed with 503. Set false only to opt into fail-open. */
  readonly failClosed?: boolean
  readonly requirements?: RateLimitAdmissionPolicyRequirements
}

export type RateLimitAdmissionCheckInput = {
  readonly policyId: string
  readonly subject: RateLimitAdmissionSubject
  readonly requirements?: RateLimitAdmissionPolicyRequirements
}

export type RateLimitAdmissionProviderCapabilities = {
  readonly consistency: 'regional'
  readonly supportsReset: false
  readonly supportsDynamicThreshold: false
  readonly supportsWeightedConsume: false
  readonly supportsRequireShared: false
}

export interface RateLimitAdmissionProvider {
  readonly id: string
  readonly capabilities: RateLimitAdmissionProviderCapabilities
  getPolicy(policyId: string): RateLimitAdmissionPolicyDefinition | null
  matchRoutePolicy(input: { method: string; pathname: string }): RateLimitAdmissionPolicyDefinition | null
  /** Skip admission for provider-owned infrastructure endpoints before resolving a policy. */
  excludesPath?(pathname: string): boolean
  check(input: RateLimitAdmissionCheckInput): Promise<RateLimitAdmissionDecision>
  close?(): Promise<void>
}

export type RateLimitAdmissionProviderErrorCode =
  | 'invalid_registration'
  | 'duplicate_id'
  | 'reserved_id'
  | 'incompatible_contract'
  | 'descriptor_mismatch'
  | 'invalid_settings'
  | 'enterprise_required'
  | 'load_failed'
  | 'not_registered'
  | 'not_initialized'

export type RateLimitAdmissionSettingsIssue = {
  readonly path: ReadonlyArray<PropertyKey>
  readonly code: string
}

/**
 * Sanitized configuration/selection error. Never echoes secrets, credentials,
 * raw tokens, or raw tenant/user identifiers.
 */
export class RateLimitAdmissionProviderError extends Error {
  readonly code: RateLimitAdmissionProviderErrorCode
  readonly issues: ReadonlyArray<RateLimitAdmissionSettingsIssue>

  constructor(
    code: RateLimitAdmissionProviderErrorCode,
    message: string,
    options: { cause?: unknown; issues?: ReadonlyArray<RateLimitAdmissionSettingsIssue> } = {},
  ) {
    super(message)
    this.name = 'RateLimitAdmissionProviderError'
    this.code = code
    this.issues = options.issues ?? []
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false, configurable: true })
    }
  }
}

export function isRateLimitAdmissionProviderError(error: unknown): error is RateLimitAdmissionProviderError {
  return error instanceof RateLimitAdmissionProviderError
    || (
      typeof error === 'object'
      && error !== null
      && (error as { name?: unknown }).name === 'RateLimitAdmissionProviderError'
    )
}

export type RateLimitAdmissionProviderPackageMetadata = {
  readonly name?: string
  readonly openMercato?: {
    readonly rateLimitAdmissionProvider?: {
      readonly contractVersion?: number
      readonly id?: string
      readonly edition?: string
    }
  }
}

export type RateLimitAdmissionProviderDefinition<TSettings = unknown> = {
  readonly contractVersion: typeof RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION
  readonly id: string
  readonly edition: RateLimitAdmissionProviderEdition
  create(options: {
    readonly settings: TSettings
    readonly env: NodeJS.ProcessEnv
  }): Promise<RateLimitAdmissionProvider> | RateLimitAdmissionProvider
}

export type RateLimitAdmissionProviderRegistration<TSettings = unknown> = {
  readonly packageMetadata: RateLimitAdmissionProviderPackageMetadata
  readonly load: () => Promise<RateLimitAdmissionProviderDefinition<TSettings>>
  readonly settings: (env: NodeJS.ProcessEnv) => TSettings
}

export type RateLimitAdmissionProviderManifest = {
  readonly rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration>
}

export type RateLimitAdmissionProviderManifestLoader = () => Promise<RateLimitAdmissionProviderManifest>

export function defineRateLimitAdmissionProviderRegistration<TSettings = unknown>(
  registration: RateLimitAdmissionProviderRegistration<TSettings>,
): RateLimitAdmissionProviderRegistration<TSettings> {
  return registration
}

type PreparedAdmissionSelection =
  | { readonly kind: 'disabled' }
  | { readonly kind: 'provider'; readonly id: string; readonly provider: RateLimitAdmissionProvider }

type AdmissionRegistryState = {
  manifestLoader: RateLimitAdmissionProviderManifestLoader | null
  registrations: ReadonlyArray<RateLimitAdmissionProviderRegistration> | null
  prepared: PreparedAdmissionSelection | null
  preparePromise: Promise<PreparedAdmissionSelection> | null
  selectedId: string | null
}

function getRegistryState(): AdmissionRegistryState {
  const scope = globalThis as unknown as Record<symbol, AdmissionRegistryState | undefined>
  let state = scope[REGISTRY_SYMBOL]
  if (!state) {
    state = {
      manifestLoader: null,
      registrations: null,
      prepared: null,
      preparePromise: null,
      selectedId: null,
    }
    scope[REGISTRY_SYMBOL] = state
  }
  return state
}

export function readSelectedRateLimitAdmissionProviderId(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY]
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function readRateLimitAdmissionNamespace(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[RATE_LIMIT_ADMISSION_NAMESPACE_ENV_KEY]
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return trimmed.length > 0 ? trimmed : 'default'
}

export function readRateLimitAdmissionDigestKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const primary = env[RATE_LIMIT_ADMISSION_DIGEST_KEY_ENV_KEY]
  if (typeof primary === 'string' && primary.trim().length > 0) return primary.trim()
  const fallback = env[RATE_LIMIT_DIGEST_KEY_FALLBACK_ENV_KEY]
  if (typeof fallback === 'string' && fallback.trim().length > 0) return fallback.trim()
  return undefined
}

export function validateRateLimitAdmissionProviderRegistrations(
  registrations: ReadonlyArray<RateLimitAdmissionProviderRegistration>,
): ReadonlyArray<RateLimitAdmissionProviderRegistration> {
  if (!Array.isArray(registrations)) {
    throw new RateLimitAdmissionProviderError(
      'invalid_registration',
      '[internal] rateLimitAdmissionProviders must be an array.',
    )
  }
  const seen = new Set<string>()
  for (const entry of registrations) {
    if (!entry || typeof entry !== 'object') {
      throw new RateLimitAdmissionProviderError(
        'invalid_registration',
        '[internal] Each rate-limit admission provider registration must be an object.',
      )
    }
    if (typeof entry.load !== 'function' || typeof entry.settings !== 'function') {
      throw new RateLimitAdmissionProviderError(
        'invalid_registration',
        '[internal] Each rate-limit admission provider registration must provide load() and settings() functions.',
      )
    }
    const meta = entry.packageMetadata?.openMercato?.rateLimitAdmissionProvider
    const pkgName = entry.packageMetadata?.name
    if (!meta || typeof meta !== 'object') {
      throw new RateLimitAdmissionProviderError(
        'invalid_registration',
        '[internal] Rate-limit admission provider packageMetadata is missing openMercato.rateLimitAdmissionProvider.',
      )
    }
    if (meta.contractVersion !== RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION) {
      throw new RateLimitAdmissionProviderError(
        'incompatible_contract',
        `[internal] Unsupported rate-limit admission provider contractVersion (${String(meta.contractVersion)}); expected ${RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION}.`,
      )
    }
    const id = typeof meta.id === 'string' ? meta.id.trim() : ''
    if (!PROVIDER_ID_PATTERN.test(id)) {
      throw new RateLimitAdmissionProviderError(
        'invalid_registration',
        '[internal] Rate-limit admission provider id must match "<namespace>/<name>".',
      )
    }
    const namespace = id.split('/')[0]
    if (
      namespace === RESERVED_NAMESPACE
      && (typeof pkgName !== 'string' || !pkgName.startsWith(FIRST_PARTY_PACKAGE_SCOPE))
    ) {
      throw new RateLimitAdmissionProviderError(
        'reserved_id',
        '[internal] The "open-mercato/*" rate-limit admission provider namespace is reserved for @open-mercato/* packages.',
      )
    }
    if (meta.edition !== 'oss' && meta.edition !== 'enterprise') {
      throw new RateLimitAdmissionProviderError(
        'invalid_registration',
        '[internal] Rate-limit admission provider edition must be "oss" or "enterprise".',
      )
    }
    if (seen.has(id)) {
      throw new RateLimitAdmissionProviderError(
        'duplicate_id',
        `[internal] Duplicate rate-limit admission provider registration for "${id}".`,
      )
    }
    seen.add(id)
  }
  return registrations
}

export function setRateLimitAdmissionProviderManifestLoader(
  loader: RateLimitAdmissionProviderManifestLoader | null,
): void {
  const state = getRegistryState()
  state.manifestLoader = loader
  state.prepared = null
  state.preparePromise = null
  state.selectedId = null
}

export function setRateLimitAdmissionProviderRegistrations(
  registrations: ReadonlyArray<RateLimitAdmissionProviderRegistration> | null,
): void {
  const state = getRegistryState()
  state.registrations = registrations ? validateRateLimitAdmissionProviderRegistrations(registrations) : null
  state.prepared = null
  state.preparePromise = null
  state.selectedId = null
}

export async function prepareRateLimitAdmissionProvider(options: {
  readonly env?: NodeJS.ProcessEnv
  readonly force?: boolean
} = {}): Promise<PreparedAdmissionSelection> {
  const env = options.env ?? process.env
  const selectedId = readSelectedRateLimitAdmissionProviderId(env)

  // Fast path: when unselected, never load the manifest, never evaluate settings, never import any SDK.
  if (!selectedId) {
    const state = getRegistryState()
    if (options.force || state.selectedId !== null) {
      state.prepared = { kind: 'disabled' }
      state.preparePromise = null
      state.selectedId = null
    }
    return { kind: 'disabled' }
  }

  const state = getRegistryState()
  if (!options.force && state.prepared && state.selectedId === selectedId) {
    return state.prepared
  }
  if (!options.force && state.preparePromise && state.selectedId === selectedId) {
    return state.preparePromise
  }

  state.selectedId = selectedId
  const task = (async (): Promise<PreparedAdmissionSelection> => {
    let registrations = state.registrations
    if (!registrations) {
      if (!state.manifestLoader) {
        throw new RateLimitAdmissionProviderError(
          'not_registered',
          `[internal] Rate-limit admission provider "${selectedId}" was selected via ${RATE_LIMIT_ADMISSION_PROVIDER_ENV_KEY}, but no provider manifest loader is registered.`,
        )
      }
      let loaded: RateLimitAdmissionProviderManifest
      try {
        loaded = await state.manifestLoader()
      } catch (error) {
        if (isRateLimitAdmissionProviderError(error)) throw error
        throw new RateLimitAdmissionProviderError(
          'load_failed',
          '[internal] Failed to load rate-limit admission provider manifest. Check src/providers/rate-limit-admission.ts.',
          { cause: error },
        )
      }
      if (!loaded || typeof loaded !== 'object' || !Array.isArray(loaded.rateLimitAdmissionProviders)) {
        throw new RateLimitAdmissionProviderError(
          'invalid_registration',
          '[internal] Rate-limit admission provider manifest must export a rateLimitAdmissionProviders array.',
        )
      }
      registrations = validateRateLimitAdmissionProviderRegistrations(loaded.rateLimitAdmissionProviders)
      state.registrations = registrations
    }

    const registration = registrations.find(
      (entry) => entry.packageMetadata?.openMercato?.rateLimitAdmissionProvider?.id === selectedId,
    )
    if (!registration) {
      throw new RateLimitAdmissionProviderError(
        'not_registered',
        `[internal] Rate-limit admission provider "${selectedId}" is not registered in src/providers/rate-limit-admission.ts.`,
      )
    }

    let definition: RateLimitAdmissionProviderDefinition
    try {
      definition = await registration.load()
    } catch (error) {
      if (isRateLimitAdmissionProviderError(error)) throw error
      throw new RateLimitAdmissionProviderError(
        'load_failed',
        `[internal] Failed to load rate-limit admission provider "${selectedId}".`,
        { cause: error },
      )
    }

    const expectedMeta = registration.packageMetadata.openMercato!.rateLimitAdmissionProvider!
    if (
      !definition
      || typeof definition !== 'object'
      || typeof definition.create !== 'function'
      || definition.contractVersion !== RATE_LIMIT_ADMISSION_PROVIDER_CONTRACT_VERSION
      || definition.id !== expectedMeta.id
      || definition.edition !== expectedMeta.edition
    ) {
      throw new RateLimitAdmissionProviderError(
        'descriptor_mismatch',
        `[internal] Loaded rate-limit admission provider definition does not match package metadata for "${selectedId}".`,
      )
    }

    let settings: unknown
    try {
      settings = registration.settings(env)
    } catch (error) {
      if (isRateLimitAdmissionProviderError(error)) throw error
      throw new RateLimitAdmissionProviderError(
        'invalid_settings',
        `[internal] Failed to read settings for rate-limit admission provider "${selectedId}".`,
        { cause: error },
      )
    }

    const provider = await definition.create({ settings, env })
    const result: PreparedAdmissionSelection = { kind: 'provider', id: selectedId, provider }
    state.prepared = result
    return result
  })()

  state.preparePromise = task
  try {
    return await task
  } catch (error) {
    if (state.preparePromise === task) {
      state.preparePromise = null
      state.prepared = null
    }
    throw error
  }
}

export function getPreparedRateLimitAdmissionProvider(): RateLimitAdmissionProvider | null {
  const state = getRegistryState()
  return state.prepared?.kind === 'provider' ? state.prepared.provider : null
}

export async function closePreparedRateLimitAdmissionProvider(): Promise<void> {
  const state = getRegistryState()
  const current = state.prepared
  state.prepared = null
  state.preparePromise = null
  state.selectedId = null
  if (current?.kind === 'provider' && typeof current.provider.close === 'function') {
    await current.provider.close()
  }
}

export function resetRateLimitAdmissionProviderForTests(): void {
  const state = getRegistryState()
  state.manifestLoader = null
  state.registrations = null
  state.prepared = null
  state.preparePromise = null
  state.selectedId = null
}

function encodeLengthPrefixed(label: string, value: string): string {
  return `${label}:${Buffer.byteLength(value, 'utf8')}:${value}`
}

/**
 * Derive an opaque deployment-scoped HMAC-SHA256 bucket key.
 * Includes namespace, policyId, identityScope, and ONLY the subject fields
 * belonging to that scope (e.g. `tenant` scope never mixes in `userId`).
 */
export function deriveAdmissionBucketKey(input: {
  readonly digestKey: string
  readonly namespace: string
  readonly policyId: string
  readonly subject: RateLimitAdmissionSubject
}): string {
  if (!input.digestKey || input.digestKey.length < MIN_DIGEST_KEY_LENGTH) {
    throw new RateLimitAdmissionProviderError(
      'invalid_settings',
      `[internal] Rate-limit admission digest key must be at least ${MIN_DIGEST_KEY_LENGTH} characters.`,
    )
  }
  if (!NAMESPACE_PATTERN.test(input.namespace)) {
    throw new RateLimitAdmissionProviderError(
      'invalid_settings',
      '[internal] Rate-limit admission namespace contains invalid characters.',
    )
  }
  if (!POLICY_ID_PATTERN.test(input.policyId)) {
    throw new RateLimitAdmissionProviderError(
      'invalid_settings',
      '[internal] Rate-limit admission policyId contains invalid characters.',
    )
  }

  const parts = [
    'v1',
    encodeLengthPrefixed('ns', input.namespace),
    encodeLengthPrefixed('policy', input.policyId),
    encodeLengthPrefixed('scope', input.subject.scope),
    encodeLengthPrefixed('tenant', input.subject.tenantId),
  ]

  if (input.subject.scope === 'user') {
    parts.push(encodeLengthPrefixed('user', input.subject.userId))
  } else if (input.subject.scope === 'api_key') {
    parts.push(encodeLengthPrefixed('api_key', input.subject.apiKeyId))
  }

  return crypto
    .createHmac('sha256', input.digestKey)
    .update(parts.join('|'), 'utf8')
    .digest('hex')
}

/**
 * Extract a verified subject from OM's verified `AuthContext`.
 * Never reads inbound headers, cookies, query params, emails, or raw credentials.
 */
export function deriveAdmissionSubjectFromAuth(
  auth: AuthContext,
  scope: RateLimitAdmissionIdentityScope,
): RateLimitAdmissionSubject | null {
  if (!auth) return null
  const tenantId = typeof auth.tenantId === 'string' ? auth.tenantId.trim() : ''
  if (!tenantId) return null

  if (scope === 'tenant') {
    return { scope: 'tenant', tenantId }
  }

  if (scope === 'user') {
    const rawUserId = typeof auth.userId === 'string' && auth.userId.trim().length > 0
      ? auth.userId.trim()
      : !auth.isApiKey && typeof auth.sub === 'string'
        ? auth.sub.trim()
        : ''
    if (!rawUserId) return null
    return { scope: 'user', tenantId, userId: rawUserId }
  }

  if (scope === 'api_key') {
    if (auth.isApiKey !== true) return null
    const keyId = typeof auth.keyId === 'string' ? auth.keyId.trim() : ''
    if (!keyId) return null
    return { scope: 'api_key', tenantId, apiKeyId: keyId }
  }

  return null
}

/**
 * Validate whether a policy's declared or per-call requirements can be satisfied
 * by a regional single-event admission provider. Returns an unsupported reason
 * string, or `null` when compatible.
 */
export function validateAdmissionPolicyRequirements(
  requirements?: RateLimitAdmissionPolicyRequirements | null,
): string | null {
  if (!requirements) return null
  if (requirements.globalConsistency === true) return 'global_consistency_unsupported'
  if (requirements.dynamicThreshold === true) return 'dynamic_threshold_unsupported'
  if (requirements.weight !== undefined && requirements.weight !== 1) return 'weighted_consume_unsupported'
  if (requirements.requiresReset === true) return 'counter_reset_unsupported'
  if (requirements.requireShared === true) return 'require_shared_unsupported'
  return null
}

const EXCLUDED_EXACT_PATHS = new Set<string>([
  '/healthz',
  '/api/healthz',
  '/readyz',
  '/api/readyz',
  '/livez',
  '/api/livez',
])

export function normalizeAdmissionPathname(pathname: string): string {
  const trimmed = pathname.trim()
  if (!trimmed) return '/'
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  if (withSlash.length > 1 && withSlash.endsWith('/')) {
    return withSlash.slice(0, -1)
  }
  return withSlash
}

export function isAdmissionExcludedPath(pathname: string): boolean {
  return EXCLUDED_EXACT_PATHS.has(normalizeAdmissionPathname(pathname).toLowerCase())
}

export function matchAdmissionRoute(
  matcher: RateLimitAdmissionRouteMatcher,
  method: string,
  pathname: string,
): boolean {
  if (matcher.methods && matcher.methods.length > 0) {
    const upperMethod = method.toUpperCase()
    if (!matcher.methods.some((allowed) => allowed.toUpperCase() === upperMethod)) {
      return false
    }
  }
  const normalizedTarget = normalizeAdmissionPathname(pathname)
  const strippedApiTarget = normalizedTarget.startsWith('/api/')
    ? normalizedTarget.slice(4)
    : normalizedTarget === '/api'
      ? '/'
      : normalizedTarget
  const normalizedPattern = normalizeAdmissionPathname(matcher.path)
  const strippedApiPattern = normalizedPattern.startsWith('/api/')
    ? normalizedPattern.slice(4)
    : normalizedPattern

  if (strippedApiPattern.endsWith('/*')) {
    const prefix = strippedApiPattern.slice(0, -2)
    return strippedApiTarget === prefix || strippedApiTarget.startsWith(`${prefix}/`)
  }
  return strippedApiTarget === strippedApiPattern
}

// Per-request deduplication tracking keyed by the Request object itself.
// Never retains references across requests (WeakMap is GC'd with the Request)
// and never stores headers, tenants, or keys on a process singleton.
const admissionDecisionsByRequest = new WeakMap<Request, Map<string, Promise<RateLimitAdmissionDecision>>>()

export type GuardRateLimitAdmissionOptions = {
  /** Explicit policy ID; if omitted, matches the active provider's route policies using method + pathname. */
  readonly policyId?: string
  /** Verified OM AuthContext (never pass unverified headers or raw credentials). */
  readonly auth: AuthContext
  /** HTTP method (defaults to `req.method`). */
  readonly method?: string
  /** Normalized pathname (defaults to pathname parsed from `req.url`). */
  readonly pathname?: string
  /** Optional explicit per-call requirements to validate against provider capabilities. */
  readonly requirements?: RateLimitAdmissionPolicyRequirements
  /** Override provider instance (mainly for tests). Defaults to the prepared process provider. */
  readonly provider?: RateLimitAdmissionProvider | null
  /** Optional pre-resolved translation helper. */
  readonly translate?: (key: string, fallback: string) => string
}

export type GuardRateLimitAdmissionOutcome =
  | { readonly action: 'skip' }
  | { readonly action: 'deduped'; readonly policyId: string }
  | { readonly action: 'allow'; readonly decision: RateLimitAdmissionDecision }
  | { readonly action: 'reject'; readonly decision: RateLimitAdmissionDecision; readonly response: NextResponse }

function resolvePathnameFromRequest(req: Request, explicitPathname?: string): string {
  if (explicitPathname && explicitPathname.trim().length > 0) {
    return normalizeAdmissionPathname(explicitPathname)
  }
  try {
    return normalizeAdmissionPathname(new URL(req.url).pathname)
  } catch {
    return '/'
  }
}

/**
 * Evaluate the active opt-in rate-limit admission provider for an incoming request.
 *
 * - Returns `{ action: 'skip' }` when rate limiting is globally disabled, no admission
 *   provider is active, the path is excluded by the host or provider,
 *   or no policy applies to the request.
 * - Deduplicates `(req, policyId)` via a request-local `WeakMap` so dispatcher + custom-route
 *   guards never double-consume quota for the same request.
 * - Maps genuine `limited` decisions to HTTP `429` with NO fabricated `Retry-After` or `X-RateLimit-*` headers.
 * - Maps `unavailable` decisions to sanitized HTTP `503` when `failClosed !== false` (default `true`).
 */
export async function evaluateRateLimitAdmissionGuard(
  req: Request,
  options: GuardRateLimitAdmissionOptions,
): Promise<GuardRateLimitAdmissionOutcome> {
  if (!readRateLimitEnabled()) {
    return { action: 'skip' }
  }

  const provider = options.provider !== undefined
    ? options.provider
    : getPreparedRateLimitAdmissionProvider()
  if (!provider) {
    return { action: 'skip' }
  }

  const pathname = resolvePathnameFromRequest(req, options.pathname)
  if (isAdmissionExcludedPath(pathname) || provider.excludesPath?.(pathname)) {
    return { action: 'skip' }
  }

  const method = (options.method ?? req.method ?? 'GET').toUpperCase()
  const policy = options.policyId
    ? provider.getPolicy(options.policyId)
    : provider.matchRoutePolicy({ method, pathname })

  const routePattern = resolveAdmissionTelemetryRoutePattern(policy, method, pathname)

  if (!policy) {
    if (!options.policyId) {
      return { action: 'skip' }
    }
    const decision: RateLimitAdmissionDecision = {
      status: 'unavailable',
      providerId: provider.id,
      policyId: options.policyId,
      reason: 'not_configured',
    }
    return buildUnavailableOutcome(decision, true, options.translate, {
      method,
      routePattern: null,
      auth: options.auth,
      subject: null,
      deduped: false,
    })
  }

  const mergedRequirements: RateLimitAdmissionPolicyRequirements | undefined =
    policy.requirements || options.requirements
      ? { ...policy.requirements, ...options.requirements }
      : undefined
  const unsupportedReason = validateAdmissionPolicyRequirements(mergedRequirements)
  if (unsupportedReason) {
    const decision: RateLimitAdmissionDecision = {
      status: 'unavailable',
      providerId: provider.id,
      policyId: policy.policyId,
      reason: 'unsupported_policy',
    }
    return buildUnavailableOutcome(decision, policy.failClosed !== false, options.translate, {
      method,
      routePattern,
      auth: options.auth,
      subject: null,
      deduped: false,
    })
  }

  const subject = deriveAdmissionSubjectFromAuth(options.auth, policy.identityScope)
  if (!subject) {
    const decision: RateLimitAdmissionDecision = {
      status: 'unavailable',
      providerId: provider.id,
      policyId: policy.policyId,
      reason: 'missing_identity',
    }
    return buildUnavailableOutcome(decision, policy.failClosed !== false, options.translate, {
      method,
      routePattern,
      auth: options.auth,
      subject: null,
      deduped: false,
    })
  }

  let requestDecisions = admissionDecisionsByRequest.get(req)
  if (!requestDecisions) {
    requestDecisions = new Map()
    admissionDecisionsByRequest.set(req, requestDecisions)
  }

  const previousCheck = requestDecisions.get(policy.policyId)
  const check = previousCheck ?? checkAdmissionProvider(provider, policy.policyId, subject, mergedRequirements)
  requestDecisions.set(policy.policyId, check)
  const decision = await check

  if (decision.status === 'allowed') {
    return previousCheck ? { action: 'deduped', policyId: policy.policyId } : { action: 'allow', decision }
  }

  if (decision.status === 'limited') {
    if (!previousCheck) {
      emitAdmissionRateLimitTelemetry({
        outcome: 'limited_429',
        policyKey: decision.policyId,
        providerId: decision.providerId,
        method,
        routePattern,
        auth: options.auth,
        subject,
        markObserved: true,
      })
    }
    const translate = await resolveTranslateFn(options.translate)
    const errorMessage = translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
    // Deliberately emit NO Retry-After or X-RateLimit-* headers because regional
    // admission providers do not supply authoritative remaining/reset values.
    const response = NextResponse.json({ error: errorMessage }, { status: 429 })
    return { action: 'reject', decision, response }
  }

  return buildUnavailableOutcome(decision, policy.failClosed !== false, options.translate, {
    method,
    routePattern,
    auth: options.auth,
    subject,
    deduped: Boolean(previousCheck),
  })
}

async function checkAdmissionProvider(
  provider: RateLimitAdmissionProvider,
  policyId: string,
  subject: RateLimitAdmissionSubject,
  requirements?: RateLimitAdmissionPolicyRequirements,
): Promise<RateLimitAdmissionDecision> {
  try {
    return await provider.check({
      policyId,
      subject,
      requirements,
    })
  } catch (error) {
    logger.error('Rate-limit admission provider threw unexpectedly', {
      providerId: provider.id,
      policyId,
    })
    reportTelemetryError(
      new Error(`[internal] Rate-limit admission provider "${provider.id}" threw unexpectedly`),
      {
        module: 'ratelimit',
        code: 'ratelimit.admission_provider_error',
        attributes: {
          'ratelimit.provider': provider.id,
          'ratelimit.policy': policyId,
        },
      },
    )
    void error
    return {
      status: 'unavailable',
      providerId: provider.id,
      policyId,
      reason: 'internal_error',
    }
  }
}

/**
 * Convenience guard for the API dispatcher and custom routes outside the dispatcher.
 * Returns a `429` or `503` `NextResponse` when rejected, or `null` when allowed/skipped/deduped.
 */
export async function guardRateLimitAdmission(
  req: Request,
  options: GuardRateLimitAdmissionOptions,
): Promise<NextResponse | null> {
  const outcome = await evaluateRateLimitAdmissionGuard(req, options)
  return outcome.action === 'reject' ? outcome.response : null
}

async function resolveTranslateFn(
  provided?: (key: string, fallback: string) => string,
): Promise<(key: string, fallback: string) => string> {
  if (provided) return provided
  try {
    const { t } = await resolveTranslations()
    return (key, fallback) => t(key, fallback)
  } catch {
    return (_key, fallback) => fallback
  }
}

type AdmissionTelemetryContext = {
  method: string
  routePattern: string | null
  auth: AuthContext
  subject: RateLimitAdmissionSubject | null
  deduped: boolean
}

function normalizeAdmissionRoutePattern(pattern: string): string {
  const normalized = normalizeAdmissionPathname(pattern)
  if (normalized.startsWith('/api/')) return normalized.slice(4)
  if (normalized === '/api') return '/'
  return normalized
}

function resolveAdmissionTelemetryRoutePattern(
  policy: RateLimitAdmissionPolicyDefinition | null,
  method: string,
  pathname: string,
): string | null {
  if (!policy?.routes || policy.routes.length === 0) return null
  const matched = policy.routes.find((matcher) => matchAdmissionRoute(matcher, method, pathname))
  return matched ? normalizeAdmissionRoutePattern(matched.path) : null
}

function mapAdmissionSubjectToClientTelemetry(
  subject: RateLimitAdmissionSubject | null,
): { clientKey: string; clientKindHint: TelemetryRateLimitClientKindHint } {
  if (!subject) {
    return { clientKey: RATE_LIMIT_FALLBACK_KEY, clientKindHint: 'fallback' }
  }
  if (subject.scope === 'api_key') {
    return { clientKey: `api_key:${subject.apiKeyId}`, clientKindHint: 'api_key' }
  }
  if (subject.scope === 'user') {
    return { clientKey: `actor:${subject.tenantId}:${subject.userId}`, clientKindHint: 'user' }
  }
  return { clientKey: `tenant:${subject.tenantId}`, clientKindHint: 'tenant' }
}

function emitAdmissionRateLimitTelemetry(input: {
  outcome: TelemetryRateLimitOutcome
  policyKey: string
  providerId: string
  method: string
  routePattern: string | null
  auth: AuthContext
  subject: RateLimitAdmissionSubject | null
  reason?: string
  markObserved: boolean
}): void {
  const active =
    (typeof hasTelemetryRateLimitObserver === 'function' && hasTelemetryRateLimitObserver())
    || (typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer())
  if (!active || typeof recordTelemetryRateLimitEvent !== 'function') return
  const ctx = getRateLimitRequestTelemetryContext()
  if (ctx?.skipApm) return
  const { clientKey, clientKindHint } = mapAdmissionSubjectToClientTelemetry(input.subject)
  recordTelemetryRateLimitEvent({
    outcome: input.outcome,
    source: 'admission',
    policyKey: input.policyKey,
    providerId: input.providerId,
    route: ctx?.route ?? input.routePattern ?? '<unscoped>',
    method: ctx?.method ?? input.method,
    moduleId: ctx?.moduleId,
    tenantId: ctx?.tenantId ?? input.subject?.tenantId ?? input.auth?.tenantId ?? null,
    organizationId: ctx && ctx.organizationId !== undefined ? ctx.organizationId : (input.auth?.orgId ?? null),
    clientKey,
    clientKindHint,
    reason: input.reason,
  })
  if (input.markObserved) {
    if (input.outcome === 'fail_closed_503') {
      markRateLimitUnavailableObserved()
    } else if (input.outcome === 'limited_429') {
      markRateLimitRequestObserved()
    }
  }
}

async function buildUnavailableOutcome(
  decision: Extract<RateLimitAdmissionDecision, { status: 'unavailable' }>,
  failClosed: boolean,
  providedTranslate?: (key: string, fallback: string) => string,
  telemetryContext?: AdmissionTelemetryContext,
): Promise<GuardRateLimitAdmissionOutcome> {
  logger.warn('Rate-limit admission decision unavailable', {
    providerId: decision.providerId,
    policyId: decision.policyId,
    reason: decision.reason,
    failClosed,
  })
  reportTelemetryError(
    new Error(`[internal] Rate-limit admission unavailable (${decision.reason})`),
    {
      module: 'ratelimit',
      code: 'ratelimit.admission_unavailable',
      attributes: {
        'ratelimit.provider': decision.providerId,
        'ratelimit.policy': decision.policyId,
        'ratelimit.reason': decision.reason,
      },
    },
  )

  if (telemetryContext && !telemetryContext.deduped) {
    emitAdmissionRateLimitTelemetry({
      outcome: failClosed ? 'fail_closed_503' : 'fail_open_degraded',
      policyKey: decision.policyId,
      providerId: decision.providerId,
      method: telemetryContext.method,
      routePattern: telemetryContext.routePattern,
      auth: telemetryContext.auth,
      subject: telemetryContext.subject,
      reason: decision.reason,
      markObserved: failClosed,
    })
  }

  if (!failClosed) {
    return { action: 'allow', decision }
  }

  const translate = await resolveTranslateFn(providedTranslate)
  const message = translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK)
  return {
    action: 'reject',
    decision,
    response: NextResponse.json({ error: message }, { status: 503 }),
  }
}
