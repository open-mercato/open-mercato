import { isCrossOriginSessionMutation } from '@open-mercato/shared/lib/url'
import { API_KEY_VERIFICATION_THROTTLE_HEADER } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { runWithDatabaseRequest } from '@open-mercato/shared/lib/db/request'
import { attachRequestCostHeaders } from '@open-mercato/shared/lib/db/requestCost'
import { isDatabaseRuntimeEnabled, isInvalidDatabaseExecutionContextError, runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { crudFormSectionsPrivateHeaders, crudFormSectionsResolvePath } from '@open-mercato/shared/lib/crud/form-sections/protocol'
import { NextResponse, type NextRequest } from 'next/server'
import { findApiRouteManifestMatch, getApiRouteManifests, registerApiRouteManifests, type ApiRouteBeforeAuth, type ApiRouteManifestEntry, type HttpMethod } from '@open-mercato/shared/modules/registry'
import {
  hasStaffApiAuthGuards,
  isAlternativeApiAuth,
  readApiAuthMode,
  readApiMethodMetadata,
  type RequireAuth,
  type ScimRouteAuthenticator,
  type ScimRouteAuthScope,
} from '@open-mercato/shared/modules/api-auth'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ENCRYPTION_UNAVAILABLE_ERROR_KEY, isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { resolveEncryptionWriteHttpError } from '@open-mercato/shared/lib/encryption/encryptionWriteHttpError'
import {
  ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE,
  containsEmbeddedEncryptedPayloadShape,
  containsEncryptedPayloadShape,
} from '@open-mercato/shared/lib/encryption/inputGuard'
import {
  getTelemetryRuntime,
  hasTelemetryHttpObserver,
  hasTelemetryMetricConsumer,
  hasTelemetryRateLimitObserver,
  recordTelemetryHttpDuration,
  recordTelemetryRateLimitEvent,
  reportTelemetryError,
  type TelemetryRateLimitClientKindHint,
} from '@open-mercato/shared/lib/telemetry/runtime'
import {
  buildClearSessionCookieOptions,
  getStaffAuthCookieName,
  getStaffSessionCookieName,
} from '@open-mercato/shared/lib/auth/cookies'
import { attachTrustedAuthContext, resolveAuthFromRequestDetailed, shareDispatcherAuthResolution } from '@open-mercato/shared/lib/auth/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { checkFeatureSetsWithLegacy, readLegacyFeatureSets } from '@open-mercato/shared/security/featurePolicy'
import { enforceTenantSelection, normalizeTenantId, resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { runWithCacheTenant } from '@open-mercato/cache'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { checkRateLimit, getClientIp, RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_FALLBACK_KEY, RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  getRateLimitRequestTelemetryContext,
  markRateLimitRequestObserved,
  markRateLimitUnavailableObserved,
  setRateLimitRequestTelemetryContext,
} from '@open-mercato/shared/lib/ratelimit/telemetryContext'
import { readRateLimitEnabled, readRateLimitTrustProxyDepth } from '@open-mercato/shared/lib/ratelimit/config'
import {
  evaluateRateLimitAdmissionGuard,
  prepareRateLimitAdmissionProvider,
  readSelectedRateLimitAdmissionProviderId,
} from '@open-mercato/shared/lib/ratelimit/admission'
import { getGlobalEventBus } from '@open-mercato/shared/modules/events'
import { applicationLifecycleEvents, type ApplicationLifecycleEventId } from '@open-mercato/shared/lib/runtime/events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { withModuleResourceUsage } from '@open-mercato/shared/lib/modules/resource-usage'
import { admitRequest } from '@open-mercato/shared/lib/runtime/request-gate'
import { resolveApiInterceptorRoutePath } from '@open-mercato/shared/lib/modules/api-route-identity'
import { getApiInterceptorsForRoute } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { runRequestScopeAfterInterceptors } from '@open-mercato/shared/lib/crud/request-after-interceptors'
import type { InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import { bindRouteFeatureContext, getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import {
  isReadHttpMethod,
  ORGANIZATION_ADJUSTED_HEADER,
  ORGANIZATION_OUTSIDE_SCOPE_CODE,
  ORGANIZATION_SELECTION_ADJUSTED_CODE,
} from '@open-mercato/shared/lib/access/effectiveOrganization'

const logger = createLogger('api')
const ADMISSION_REJECTED_ROUTE_LABEL = '<admission>'
const UNMATCHED_ROUTE_LABEL = '<unmatched>'
const SAFE_API_KEY_PREFIX_PATTERN = /^(omk_[0-9a-f]{8})(?:\.|$)/i

function isRateLimitTelemetryActive(): boolean {
  return (
    (typeof hasTelemetryRateLimitObserver === 'function' && hasTelemetryRateLimitObserver())
    || (typeof hasTelemetryMetricConsumer === 'function' && hasTelemetryMetricConsumer())
  )
}

function extractSafeApiKeyPrefix(req: Request): string | null {
  const header = (req.headers.get('x-api-key') || '').trim()
  let candidate = header
  if (!candidate) {
    const authHeader = (req.headers.get('authorization') || '').trim()
    if (authHeader.toLowerCase().startsWith('apikey ')) {
      candidate = authHeader.slice(7).trim()
    }
  }
  if (!candidate) return null
  const match = SAFE_API_KEY_PREFIX_PATTERN.exec(candidate)
  return match ? match[1].toLowerCase() : null
}

function readTelemetryClientIp(req: Request): string | null {
  const trustProxyDepth = typeof readRateLimitTrustProxyDepth === 'function'
    ? readRateLimitTrustProxyDepth()
    : 0
  return getClientIp(req, trustProxyDepth)
}

function resolveAdmissionInitFailureClientTelemetry(
  auth: AuthContext,
): { clientKey: string; clientKindHint: TelemetryRateLimitClientKindHint } {
  if (auth?.isApiKey === true) {
    const keyId = typeof auth.keyId === 'string' ? auth.keyId.trim() : ''
    if (keyId) {
      return { clientKey: `api_key:${keyId}`, clientKindHint: 'api_key' }
    }
    return { clientKey: RATE_LIMIT_FALLBACK_KEY, clientKindHint: 'fallback' }
  }
  const userId = typeof auth?.userId === 'string' && auth.userId.trim().length > 0
    ? auth.userId.trim()
    : typeof auth?.sub === 'string'
      ? auth.sub.trim()
      : ''
  if (userId) {
    return { clientKey: `actor:${auth?.tenantId ?? 'instance'}:${userId}`, clientKindHint: 'user' }
  }
  return { clientKey: RATE_LIMIT_FALLBACK_KEY, clientKindHint: 'fallback' }
}

const warnedDeprecatedRequireRoles = new Set<string>()

function warnDeprecatedRequireRoles(pathname: string, method: HttpMethod): void {
  const warnKey = `${method} ${pathname}`
  if (warnedDeprecatedRequireRoles.has(warnKey)) return
  warnedDeprecatedRequireRoles.add(warnKey)
  logger.warn(
    'Ignoring deprecated `requireRoles` guard — role names are mutable and spoofable, so they no longer authorize requests. Migrate to `requireFeatures` with immutable acl.ts feature IDs.',
    { path: pathname, method },
  )
}

type MethodMetadata = {
  requireAuth?: RequireAuth
  skipPlatformAuth?: boolean
  /** @deprecated Ignored at runtime — role names are mutable and can be spoofed. Use `requireFeatures` instead. */
  requireRoles?: string[]
  requireFeatures?: string[]
  /** @deprecated Scoped alternatives for migrating to requireFeatures. earliest-removal=0.13.0 */
  legacyRequireFeatures?: string[][]
  rateLimit?: RateLimitConfig
  /** Optional opt-in policy ID for regional rate-limit admission providers (e.g. Vercel Firewall). */
  rateLimitAdmissionPolicy?: string
  /** Route-declared opt-out from module-resource-usage tracking (e.g. an endpoint that itself
   * reads/clears that telemetry, so tracking it would perturb the data it just reported). Set
   * `skipModuleResourceUsageTracking: true` in the route's `metadata` export for the method. */
  skipModuleResourceUsageTracking?: boolean
  /** Route-declared opt-out from the in-process HTTP APM observer (e.g. `/api/apm/*` self-calls)
   * while leaving OTel HTTP duration recording intact. */
  skipApmTracking?: boolean
  /** Route-declared acknowledgement that its handler reads a body-supplied `tenantId` by some path
   * OTHER than the shared `withScopedPayload`/`parseScopedCommandInput` helpers (issue #7877) — the
   * convention (`packages/core/AGENTS.md`: "Always derive `tenantId` from the authenticated context,
   * never from request input") makes this rare; it is true only for a few superadmin/cross-tenant
   * management endpoints (e.g. `auth/roles`, `auth/roles/acl`, `auth/users/acl`). When the
   * dispatcher's body-peek cannot determine whether an oversized body carries a `tenantId` at all,
   * it fails closed (403 for a non-superadmin) ONLY for a route that sets this — every other route
   * (the overwhelming majority, including every CRUD-factory route and every upload/bulk endpoint)
   * keeps the pre-existing behavior of treating an unreadable body as "no candidate" for this
   * oversized-body case specifically; within-budget bodies are always fully checked regardless of
   * this flag.
   *
   * This is a narrow, best-effort backstop, not the only line of defense: a handler that reads a
   * body `tenantId` through `withScopedPayload`/`parseScopedCommandInput`
   * (`packages/shared/src/lib/api/scoped.ts`) is independently protected regardless of body size or
   * this flag — those helpers reject a non-superadmin's foreign `tenantId` unconditionally. This flag
   * only matters for a handler that reads a body `tenantId` by some other path and does not already
   * call `enforceTenantSelection` itself. */
  honorsBodyTenantId?: boolean
}

type HandlerContext = {
  params: Record<string, string | string[]>
  auth: AuthContext
  customerAuth?: CustomerAuthContext
  scimContext?: ScimRouteAuthScope
}

type LifecycleEventBus = {
  emit?: (event: string, payload: unknown) => Promise<void>
  emitEvent?: (event: string, payload: unknown) => Promise<void>
}

function clearStaffAuthCookies(response: Response): Response {
  const nextResponse = response instanceof NextResponse
    ? response
    : new NextResponse(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
  const clearOptions = buildClearSessionCookieOptions()
  nextResponse.cookies.set(getStaffAuthCookieName(), '', clearOptions)
  nextResponse.cookies.set(getStaffSessionCookieName(), '', clearOptions)
  return nextResponse
}

function buildRequestId(req: NextRequest): string {
  return req.headers.get('x-request-id') ?? crypto.randomUUID()
}

async function resolveLifecycleEventBus(): Promise<LifecycleEventBus | null> {
  const globalEventBus = getGlobalEventBus() as LifecycleEventBus | null
  if (globalEventBus) return globalEventBus

  try {
    const container = await createRequestContainer()
    return container.resolve('eventBus') as LifecycleEventBus
  } catch {
    return null
  }
}

async function emitLifecycleEvent(eventId: ApplicationLifecycleEventId, payload: Record<string, unknown>): Promise<void> {
  try {
    const eventBus = await resolveLifecycleEventBus()
    if (!eventBus) return
    if (typeof eventBus.emit === 'function') {
      await eventBus.emit(eventId, payload)
      return
    }
    if (typeof eventBus.emitEvent === 'function') {
      await eventBus.emitEvent(eventId, payload)
    }
  } catch {
    // Best-effort observability hook; never break API handling on lifecycle events.
  }
}

function normalizeMethodMetadata(source: Record<string, unknown> | null): MethodMetadata | null {
  if (!source) return null
  const normalized: MethodMetadata = {}
  const mode = readApiAuthMode(source.requireAuth)
  if (mode !== undefined && mode !== 'invalid') normalized.requireAuth = mode
  if (source.skipPlatformAuth === true) normalized.skipPlatformAuth = true
  if (Array.isArray(source.requireRoles)) {
    normalized.requireRoles = source.requireRoles.filter((role): role is string => typeof role === 'string' && role.length > 0)
  }
  if (Array.isArray(source.requireFeatures)) {
    normalized.requireFeatures = source.requireFeatures.filter((feature): feature is string => typeof feature === 'string' && feature.length > 0)
  }
  if (Object.hasOwn(source, 'legacyRequireFeatures')) {
    normalized.legacyRequireFeatures = readLegacyFeatureSets(source.legacyRequireFeatures)
  }
  if (source.rateLimit && typeof source.rateLimit === 'object') {
    const rl = source.rateLimit as Record<string, unknown>
    if (typeof rl.points === 'number' && typeof rl.duration === 'number') {
      normalized.rateLimit = {
        points: rl.points,
        duration: rl.duration,
        blockDuration: typeof rl.blockDuration === 'number' ? rl.blockDuration : undefined,
        keyPrefix: typeof rl.keyPrefix === 'string' ? rl.keyPrefix : undefined,
      }
    }
  }
  if (typeof source.rateLimitAdmissionPolicy === 'string' && source.rateLimitAdmissionPolicy.trim().length > 0) {
    normalized.rateLimitAdmissionPolicy = source.rateLimitAdmissionPolicy.trim()
  }
  if (typeof source.skipModuleResourceUsageTracking === 'boolean') {
    normalized.skipModuleResourceUsageTracking = source.skipModuleResourceUsageTracking
  }
  if (typeof source.skipApmTracking === 'boolean') {
    normalized.skipApmTracking = source.skipApmTracking
  }
  if (typeof source.honorsBodyTenantId === 'boolean') {
    normalized.honorsBodyTenantId = source.honorsBodyTenantId
  }
  return Object.keys(normalized).length > 0 ? normalized : null
}

function markOrganizationAdjusted(req: NextRequest, response: Response): Response {
  if (!getRouteFeatureContext(req)?.organizationAdjusted) return response
  try {
    response.headers.set(ORGANIZATION_ADJUSTED_HEADER, '1')
    return response
  } catch {
    const nextResponse = new NextResponse(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
    nextResponse.headers.set(ORGANIZATION_ADJUSTED_HEADER, '1')
    return nextResponse
  }
}

export async function checkAuthorization(
  methodMetadata: MethodMetadata | null,
  auth: AuthContext,
  req: NextRequest,
  provideContainer?: () => ReturnType<typeof createRequestContainer>,
): Promise<NextResponse | null> {
  const { t } = await resolveTranslations()
  const requiresAuthentication = methodMetadata?.requireAuth !== false
  if (requiresAuthentication && !auth) {
    return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const requiredFeatures = methodMetadata?.requireFeatures ?? []

  // `requireRoles` is deprecated and intentionally NOT enforced: role names are
  // tenant-mutable and spoofable, so honoring them would let a tenant admin create
  // or rename a role to satisfy the guard. Authorization decisions must use
  // immutable feature IDs via `requireFeatures`. We warn so operators migrate.
  if (methodMetadata?.requireRoles?.length) {
    warnDeprecatedRequireRoles(req.nextUrl.pathname, req.method.toUpperCase() as HttpMethod)
  }

  let containerPromise: ReturnType<typeof createRequestContainer> | null = null
  const ensureContainer = provideContainer ?? (() => {
    containerPromise ??= createRequestContainer()
    return containerPromise
  })

  // Feature authorization runs before the tenant-candidate check below
  // (issue #7811): the tenant check extracts its candidates from the full
  // request body, which — even with the bound in `extractBodyTenantCandidate`
  // — is still unnecessary work for a caller who doesn't hold the route's
  // required feature at all. Checking features first means a request that
  // will be rejected on authorization never reaches body inspection.
  if (requiredFeatures.length) {
    if (!auth) {
      return NextResponse.json({ error: t('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }
    const featureContainer = await ensureContainer()
    const rbac = featureContainer.resolve<RbacService>('rbacService')
    const featureContext = await resolveFeatureCheckContext({
      container: featureContainer,
      auth,
      request: req,
      requiredFeatures,
      legacyFeatureSets: methodMetadata?.legacyRequireFeatures,
    }).catch((error: unknown) => {
      reportTelemetryError(error, { module: 'api', code: 'api.organization_scope_resolution_failed' })
      return null
    })
    if (!featureContext) {
      return NextResponse.json(
        { error: t('api.errors.serviceUnavailable', 'Service temporarily unavailable'), code: 'organization_scope_unavailable' },
        { status: 503, headers: { 'retry-after': '2' } },
      )
    }
    const { organizationId } = featureContext
    if (featureContext.outsideScope) {
      return NextResponse.json(
        { error: t('api.errors.organizationOutsideScope', 'The selected organization is outside your access scope.'), code: ORGANIZATION_OUTSIDE_SCOPE_CODE },
        { status: 403 },
      )
    }
    // An organization scope that resolved to no organization at all is deny-all. The
    // ACL list alone cannot tell: ids that no longer resolve (a soft-deleted
    // organization) leave it non-empty while the resolved scope is empty, and the
    // feature check below would then run with `organizationId: null` and pass.
    const hasEmptyOrganizationScope = Array.isArray(featureContext.allowedOrganizationIds)
      && featureContext.allowedOrganizationIds.length === 0
    const featureScope = { tenantId: featureContext.scope.tenantId ?? auth.tenantId ?? null, organizationId }
    const ok = !hasEmptyOrganizationScope && await checkFeatureSetsWithLegacy(
      requiredFeatures,
      methodMetadata?.legacyRequireFeatures,
      (features) => rbac.userHasAllFeatures(auth.sub, features, featureScope),
    )
    if (!ok) {
      emitDiagnosticSafely(() => logger.debug('Forbidden - missing required features', {
        path: req.nextUrl.pathname,
        method: req.method,
        userId: auth.sub,
        ...featureScope,
        requiredFeatures,
      }))
      return NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden'), requiredFeatures }, { status: 403 })
    }
    if (featureContext.adjusted && !isReadHttpMethod(req.method)) {
      return NextResponse.json(
        { error: t('api.errors.organizationSelectionAdjusted', 'Your organization selection was adjusted. Review the page and try again.'), code: ORGANIZATION_SELECTION_ADJUSTED_CODE },
        { status: 409 },
      )
    }
    bindRouteFeatureContext(req, {
      requireFeatures: requiredFeatures,
      effectiveOrganizationId: organizationId,
      organizationAdjusted: featureContext.adjusted === true,
    })
  }

  if (auth && requiresAuthentication) {
    // HTTP parameter pollution hardening (issue #2665): a request can carry `tenantId`
    // more than once — repeated `?tenantId=` query params, or in both the query string
    // and the body. The dispatcher and downstream handlers may disagree on which
    // occurrence wins (here historically `getAll().last`, handlers use `get()` first),
    // so the authorization gate must validate EVERY distinct candidate. If any one
    // targets a tenant the actor may not select, the request is rejected — making this
    // decision binding regardless of how a handler later parses the same request.
    const rawTenantCandidates = await extractTenantCandidates(req)
    const actorTenant = normalizeTenantId(auth.tenantId ?? null) ?? null
    const enforcedCandidates = new Set<string | null>()
    for (const rawTenantCandidate of rawTenantCandidates) {
      // The body exceeded the dispatcher's tenant-extraction budget, so we never learned
      // whether it carries a `tenantId` at all. Only a route that declared
      // `honorsBodyTenantId` can actually act on a body-supplied `tenantId` (issue #7877) —
      // for every other route (the default; see the `MethodMetadata` doc comment) this is
      // "no candidate", same as before, so a legitimately large authenticated body (an
      // upload, a bulk write, a telemetry batch — none of which read `tenantId` from body)
      // keeps working. A superadmin may select any tenant regardless, so the fail-closed
      // check only ever applies below that.
      if (rawTenantCandidate === TENANT_CANDIDATE_UNREADABLE) {
        if (!methodMetadata?.honorsBodyTenantId) continue
        const guardContainer = await ensureContainer()
        const isSuperAdmin = await resolveIsSuperAdmin({ auth, container: guardContainer })
        if (!isSuperAdmin) {
          return NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
        }
        continue
      }
      const tenantCandidate = sanitizeTenantCandidate(rawTenantCandidate)
      if (tenantCandidate === undefined) continue
      const normalizedCandidate = normalizeTenantId(tenantCandidate) ?? null
      if (normalizedCandidate === actorTenant) continue
      if (enforcedCandidates.has(normalizedCandidate)) continue
      enforcedCandidates.add(normalizedCandidate)
      try {
        const guardContainer = await ensureContainer()
        await enforceTenantSelection({ auth, container: guardContainer }, tenantCandidate)
      } catch (error) {
        if (isCrudHttpError(error)) {
          return NextResponse.json(error.body ?? { error: t('api.errors.forbidden', 'Forbidden') }, { status: error.status })
        }
        throw error
      }
    }
  }

  return null
}

function sanitizeTenantCandidate(candidate: unknown): unknown {
  if (typeof candidate === 'string') {
    const lowered = candidate.trim().toLowerCase()
    if (lowered === 'null') return null
    if (lowered === 'undefined') return undefined
    return candidate.trim()
  }
  return candidate
}

function bodyCarriesTenantId(req: NextRequest): boolean {
  const method = (req.method || 'GET').toUpperCase()
  return method !== 'GET'
}

const DISPATCHER_BODY_PEEK_MAX_BYTES_ENV_KEY = 'OM_API_TENANT_EXTRACT_MAX_BYTES'
const DEFAULT_DISPATCHER_BODY_PEEK_MAX_BYTES = 64 * 1024

// This dispatcher only needs to peek at a `tenantId` field before route-level
// authorization has run (issue #7811: an authenticated caller lacking the
// route's required feature could otherwise force a full JSON/multipart body
// to be buffered just to extract that one field). The budget below is
// deliberately small relative to route-specific upload limits (e.g.
// attachments' own, much larger `resolveAttachmentMaxBytes`), which still
// apply unchanged once the real handler parses the body itself.
function resolveDispatcherBodyPeekMaxBytes(): number {
  const raw = process.env[DISPATCHER_BODY_PEEK_MAX_BYTES_ENV_KEY]
  const parsed = raw ? Number(raw) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_DISPATCHER_BODY_PEEK_MAX_BYTES
}

class BodyPeekLimitExceededError extends Error {}

// Distinguishes "the body was read and carries no tenantId" (`undefined`, safe to
// skip) from "the body exceeds the peek budget, so we never learned whether it
// carries one" — returning `undefined` for the latter made an oversized body skip
// `enforceTenantSelection` entirely, letting a foreign `tenantId` past tenant scoping
// unexamined (issue #7877). Callers must fail closed on this sentinel for anyone who
// isn't a superadmin instead of treating it as "no candidate".
export const TENANT_CANDIDATE_UNREADABLE = Symbol('om.api.dispatcher.tenantCandidateUnreadable')

function boundBodyStream(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let consumedBytes = 0
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      consumedBytes += chunk.byteLength
      if (consumedBytes > maxBytes) {
        controller.error(new BodyPeekLimitExceededError())
        return
      }
      controller.enqueue(chunk)
    },
  }))
}

async function extractBodyTenantCandidate(req: NextRequest): Promise<unknown> {
  const rawContentType = req.headers.get('content-type')
  if (!rawContentType) return undefined
  const contentType = rawContentType.split(';')[0].trim().toLowerCase()
  if (
    contentType !== 'application/json'
    && contentType !== 'application/x-www-form-urlencoded'
    && contentType !== 'multipart/form-data'
  ) {
    return undefined
  }

  const maxBytes = resolveDispatcherBodyPeekMaxBytes()
  const contentLengthHeader = req.headers.get('content-length')
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader)
    // A declared size already over budget is rejected without cloning or
    // touching the body at all — the cheapest possible bound. The caller must
    // still fail closed on this, not treat it as "no tenantId".
    if (Number.isFinite(contentLength) && contentLength > maxBytes) return TENANT_CANDIDATE_UNREADABLE
  }

  const cloned = req.clone()
  const boundedBody = cloned.body ? boundBodyStream(cloned.body, maxBytes) : null
  const headers = new Headers({ 'content-type': rawContentType })
  const bounded = new Response(boundedBody, { headers })

  try {
    if (contentType === 'application/json') {
      const payload = await bounded.json()
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'tenantId' in payload) {
        return (payload as Record<string, unknown>).tenantId
      }
    } else {
      const form = await bounded.formData()
      if (form.has('tenantId')) {
        const value = form.get('tenantId')
        if (value instanceof File) return undefined
        return value
      }
    }
  } catch (error) {
    if (error instanceof BodyPeekLimitExceededError) return TENANT_CANDIDATE_UNREADABLE
    // Ignore parsing failures; downstream handlers can deal with malformed payloads.
  }

  return undefined
}

export async function extractTenantCandidate(req: NextRequest): Promise<unknown> {
  const tenantParams = req.nextUrl?.searchParams?.getAll?.('tenantId') ?? []
  if (tenantParams.length > 0) {
    return tenantParams[tenantParams.length - 1]
  }

  if (!bodyCarriesTenantId(req)) {
    return undefined
  }

  return extractBodyTenantCandidate(req)
}

// Returns every `tenantId` candidate the request carries — each repeated `?tenantId=`
// query param plus any body-level value. The dispatcher enforces tenant selection
// against all of them so a downstream handler that reads a different occurrence
// (e.g. `searchParams.get()` first vs. `getAll()` last) cannot be tricked into using a
// candidate that was never authorized (issue #2665).
export async function extractTenantCandidates(req: NextRequest): Promise<unknown[]> {
  const candidates: unknown[] = [...(req.nextUrl?.searchParams?.getAll?.('tenantId') ?? [])]

  if (bodyCarriesTenantId(req)) {
    const bodyCandidate = await extractBodyTenantCandidate(req)
    if (bodyCandidate !== undefined) candidates.push(bodyCandidate)
  }

  return candidates
}

function emitDiagnosticSafely(report: () => void): void {
  try {
    report()
  } catch {
    return
  }
}

async function cancelHeadResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch (error) {
    emitDiagnosticSafely(() => logger.error('Failed to cancel suppressed HEAD response body', { err: error }))
    emitDiagnosticSafely(() => getTelemetryRuntime()?.reportError(error, { module: 'api', code: 'api.head_body_cancel_failed' }))
  }
}

async function handleRequest(
  method: HttpMethod,
  req: NextRequest,
  paramsPromise: Promise<{ slug: string[] }>
): Promise<Response> {
  if (isCrossOriginSessionMutation(req)) {
    const { t } = await resolveTranslations()
    return NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }

  const response = await runInOwnedRequestScope(async () =>
    attachRequestCostHeaders(await runWithDatabaseRequest(req, () => dispatchRequest(method, req, paramsPromise))),
  )
  if (req.method.toUpperCase() !== 'HEAD') return response
  void cancelHeadResponseBody(response)
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

async function dispatchRequest(
  method: HttpMethod,
  req: NextRequest,
  paramsPromise: Promise<{ slug: string[] }>
): Promise<Response> {
  const startedAt = Date.now()
  const startedPerfMs = typeof hasTelemetryHttpObserver === 'function' && hasTelemetryHttpObserver()
    ? performance.now()
    : null
  const routeContext: AdmittedRouteTelemetryContext = {
    routePath: null,
    moduleId: null,
    tenantId: null,
    skipApm: false,
    admissionRejected: false,
    skipDuration: false,
    reported5xx: false,
  }
  if (isRateLimitTelemetryActive()) {
    setRateLimitRequestTelemetryContext({
      method,
      route: UNMATCHED_ROUTE_LABEL,
      skipApm: false,
      rateLimitObserved: false,
      rateLimitUnavailableObserved: false,
    })
  }
  let releaseAdmission: (() => void) | null = null
  let responseStatus: number | null = null
  let threw = false
  try {
    const requestId = buildRequestId(req)
    const { t } = await resolveTranslations()
    const params = await paramsPromise
    const pathname = '/' + (params.slug?.join('/') ?? '')
    const receivedPayload = {
      requestId,
      method,
      pathname,
      receivedAt: new Date().toISOString(),
    }
    await emitLifecycleEvent(applicationLifecycleEvents.requestReceived, receivedPayload)
    const admission = await admitRequest({
      surface: 'api',
      method,
      pathname: req.nextUrl.pathname,
      headers: req.headers,
      cookies: { get: (name: string) => req.cookies.get(name)?.value },
    })
    if (!admission.admitted) {
      routeContext.admissionRejected = true
      await emitLifecycleEvent(applicationLifecycleEvents.requestCompleted, {
        ...receivedPayload,
        status: admission.response.status,
        userId: null,
        tenantId: null,
        durationMs: Date.now() - startedAt,
      })
      responseStatus = admission.response.status
      return admission.response
    }
    releaseAdmission = admission.release
    const response = await routeAdmittedRequest(method, req, t, pathname, receivedPayload, startedAt, routeContext)
    responseStatus = response.status
    return response
  } catch (error) {
    threw = true
    if (!routeContext.reported5xx) {
      reportDispatcher5xx(method, routeContext.routePath ?? UNMATCHED_ROUTE_LABEL, error)
    }
    throw error
  } finally {
    try {
      const durationRouteLabel = threw
        ? (routeContext.routePath ?? UNMATCHED_ROUTE_LABEL)
        : routeContext.admissionRejected
          ? ADMISSION_REJECTED_ROUTE_LABEL
          : routeContext.routePath !== null && !routeContext.skipDuration
            ? routeContext.routePath
            : null
      const durationStatus = threw ? 500 : responseStatus
      if (
        durationStatus === 429
        && !routeContext.skipApm
        && isRateLimitTelemetryActive()
        && typeof recordTelemetryRateLimitEvent === 'function'
      ) {
        try {
          const rlCtx = getRateLimitRequestTelemetryContext()
          if (!rlCtx?.rateLimitObserved) {
            const clientIp = readTelemetryClientIp(req)
            recordTelemetryRateLimitEvent({
              outcome: 'limited_429',
              source: 'http_fallback',
              policyKey: 'custom_429',
              route: durationRouteLabel ?? UNMATCHED_ROUTE_LABEL,
              method,
              moduleId: routeContext.moduleId ?? undefined,
              tenantId: rlCtx?.tenantId ?? routeContext.tenantId,
              organizationId: rlCtx?.organizationId ?? null,
              clientKey: clientIp ?? RATE_LIMIT_FALLBACK_KEY,
              clientKindHint: clientIp ? 'ip' : 'fallback',
            })
            markRateLimitRequestObserved()
          }
        } catch {
          emitDiagnosticSafely(() => logger.warn('Failed to record rate-limit telemetry', {
            outcome: 'limited_429',
            source: 'http_fallback',
          }))
        }
      }
      if (durationRouteLabel !== null && durationStatus !== null) {
        const hasHttpObserver = !routeContext.skipApm
          && typeof hasTelemetryHttpObserver === 'function'
          && hasTelemetryHttpObserver()
        const telemetryRuntime = getTelemetryRuntime()
        if (hasHttpObserver || telemetryRuntime?.recordHttpDuration) {
          try {
            if (hasHttpObserver) {
              recordTelemetryHttpDuration({
                method,
                route: durationRouteLabel,
                moduleId: routeContext.moduleId ?? undefined,
                status: durationStatus,
                durationMs: Math.max(
                  0,
                  startedPerfMs !== null ? performance.now() - startedPerfMs : Date.now() - startedAt,
                ),
                wallStartEpochMs: startedAt,
                tenantId: routeContext.tenantId,
              })
            } else {
              telemetryRuntime?.recordHttpDuration(method, durationRouteLabel, durationStatus, startedAt)
            }
          } catch (telemetryError) {
            // Do not call reportError here — recursing into a failing telemetry sink would compound the failure.
            logger.warn('Failed to record HTTP request duration telemetry', {
              method,
              route: durationRouteLabel,
              status: durationStatus,
              err: telemetryError,
            })
          }
        }
      }
    } finally {
      releaseAdmission?.()
    }
  }
}

type AdmittedRouteTelemetryContext = {
  routePath: string | null
  moduleId: string | null
  tenantId: string | null
  skipApm: boolean
  admissionRejected: boolean
  skipDuration: boolean
  reported5xx: boolean
}

function reportDispatcher5xx(
  method: HttpMethod,
  routePath: string,
  error: unknown,
): void {
  getTelemetryRuntime()?.reportError(error, {
    attributes: {
      'http.request.method': method,
      'http.route': routePath,
      'http.response.status_code': 500,
    },
  })
}

type ReceivedPayload = {
  requestId: string
  method: HttpMethod
  pathname: string
  receivedAt: string
}

async function routeAdmittedRequest(
  method: HttpMethod,
  req: NextRequest,
  t: Awaited<ReturnType<typeof resolveTranslations>>['t'],
  pathname: string,
  receivedPayload: ReceivedPayload,
  startedAt: number,
  routeContext: AdmittedRouteTelemetryContext,
): Promise<Response> {
  const match = findApiRouteManifestMatch(getApiRouteManifests(), method, pathname, req)
  if (!match) {
    routeContext.skipDuration = true
    const response = NextResponse.json({ error: t('api.errors.notFound', 'Not Found') }, { status: 404 })
    await emitLifecycleEvent(applicationLifecycleEvents.requestNotFound, {
      ...receivedPayload,
      status: response.status,
      durationMs: Date.now() - startedAt,
    })
    return response
  }
  routeContext.routePath = match.route.path
  routeContext.moduleId = match.route.moduleId ?? null
  if (isRateLimitTelemetryActive()) {
    setRateLimitRequestTelemetryContext({
      method,
      route: match.route.path,
      moduleId: match.route.moduleId ?? undefined,
    })
  }
  const loadedRouteModule = await match.route.load()
  const rawHandler = match.route.kind === 'legacy'
    ? (loadedRouteModule.default ?? loadedRouteModule[method] ?? loadedRouteModule.handler)
    : loadedRouteModule[method]
  if (typeof rawHandler !== 'function') {
    routeContext.skipDuration = true
    const response = NextResponse.json({ error: t('api.errors.notFound', 'Not Found') }, { status: 404 })
    await emitLifecycleEvent(applicationLifecycleEvents.requestNotFound, {
      ...receivedPayload,
      status: response.status,
      durationMs: Date.now() - startedAt,
    })
    return response
  }
  const handler = rawHandler as (req: NextRequest, ctx?: HandlerContext) => Promise<Response> | Response
  const rawMetadata = readApiMethodMetadata(loadedRouteModule.metadata, method)
  const authMode = readApiAuthMode(rawMetadata?.requireAuth)
  const alternativeAuth = isAlternativeApiAuth(authMode)
  const requiresAlternativeVerification = authMode === 'customer' || authMode === 'scim'
  const methodMetadata = normalizeMethodMetadata(rawMetadata)
  routeContext.skipApm = methodMetadata?.skipApmTracking === true
  if (isRateLimitTelemetryActive()) {
    setRateLimitRequestTelemetryContext({
      skipApm: routeContext.skipApm,
    })
  }
  const unavailable = () => NextResponse.json(
    { error: t('api.errors.serviceUnavailable', 'Service temporarily unavailable') },
    { status: 503 },
  )
  const scimUnavailable = () => new Response(
    JSON.stringify({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '503',
      detail: t('api.errors.serviceUnavailable', 'Service temporarily unavailable'),
    }),
    { status: 503, headers: { 'Content-Type': 'application/scim+json' } },
  )
  const denyAlternativeAuth = async (response: Response) => {
    await emitLifecycleEvent(
      response.status === 429 ? applicationLifecycleEvents.requestRateLimited : applicationLifecycleEvents.requestAuthorizationDenied,
      { ...receivedPayload, status: response.status, userId: null, tenantId: null, durationMs: Date.now() - startedAt },
    )
    return response
  }
  if (authMode === 'invalid' || (alternativeAuth && rawMetadata && hasStaffApiAuthGuards(rawMetadata))) {
    logger.error('Invalid API authentication metadata', { path: match.route.path, method })
    return denyAlternativeAuth(authMode === 'scim' ? scimUnavailable() : unavailable())
  }
  if (typeof loadedRouteModule.beforeAuth === 'function') {
    const beforeAuth = loadedRouteModule.beforeAuth as ApiRouteBeforeAuth
    const response = await beforeAuth(req, { method, params: match.params })
    if (response) {
      if (requiresAlternativeVerification && response.status < 400) {
        logger.error('API admission returned a successful response before authentication', { path: match.route.path, method })
        return denyAlternativeAuth(authMode === 'scim' ? scimUnavailable() : unavailable())
      }
      await emitLifecycleEvent(
        response.status === 429 ? applicationLifecycleEvents.requestRateLimited : applicationLifecycleEvents.requestCompleted,
        { ...receivedPayload, status: response.status, userId: null, tenantId: null, durationMs: Date.now() - startedAt },
      )
      return response
    }
  }
  let containerPromise: ReturnType<typeof createRequestContainer> | null = null
  const ensureContainer = () => {
    containerPromise ??= createRequestContainer()
    return containerPromise
  }
  const verifiedContext: Pick<HandlerContext, 'customerAuth' | 'scimContext'> = {}
  if (requiresAlternativeVerification) {
    try {
      if (authMode === 'customer') {
        const { resolveCustomerAuthFromRequestDetailed } = await import('@open-mercato/core/modules/customer_accounts/lib/customerAuth')
        const resolution = await resolveCustomerAuthFromRequestDetailed(req)
        if (resolution.status === 'error') return denyAlternativeAuth(unavailable())
        if (resolution.status !== 'authenticated' || !resolution.auth) {
          return denyAlternativeAuth(NextResponse.json(
            { error: t('api.errors.unauthorized', 'Unauthorized') },
            { status: 401 },
          ))
        }
        if (typeof resolution.auth.tenantId !== 'string' || resolution.auth.tenantId.trim().length === 0) {
          logger.error('Verified customer auth context missing tenantId', { path: match.route.path, method })
          return denyAlternativeAuth(unavailable())
        }
        verifiedContext.customerAuth = resolution.auth
      } else {
        const container = await ensureContainer()
        const resolveScim = container.resolve<ScimRouteAuthenticator>('scimRouteAuthenticator', { allowUnregistered: true })
        if (typeof resolveScim !== 'function') return denyAlternativeAuth(scimUnavailable())
        const resolution = await resolveScim(req)
        if (resolution.ok === false && resolution.response.status >= 400) {
          return denyAlternativeAuth(resolution.response)
        }
        if (resolution.ok !== true || !resolution.scope) return denyAlternativeAuth(scimUnavailable())
        if (typeof resolution.scope.tenantId !== 'string' || resolution.scope.tenantId.trim().length === 0) {
          logger.error('Verified SCIM auth scope missing tenantId', { path: match.route.path, method })
          return denyAlternativeAuth(scimUnavailable())
        }
        verifiedContext.scimContext = resolution.scope
      }
    } catch (error) {
      reportDispatcher5xx(method, match.route.path, error)
      return denyAlternativeAuth(authMode === 'scim' ? scimUnavailable() : unavailable())
    }
  }
  const verifiedTenantId = verifiedContext.customerAuth?.tenantId ?? verifiedContext.scimContext?.tenantId ?? null
  const skipPlatformAuth = alternativeAuth || (
    authMode === false && methodMetadata?.skipPlatformAuth === true && !methodMetadata.requireFeatures?.length
  )
  const authResolution = skipPlatformAuth
    ? { auth: null, status: 'missing' as const }
    : await resolveAuthFromRequestDetailed(req)
  const auth = authResolution.auth
  const cacheTenantId = auth?.tenantId ?? verifiedTenantId ?? null
  routeContext.tenantId = verifiedTenantId ?? auth?.tenantId ?? null
  const initialOrganizationId = verifiedContext.customerAuth?.orgId ?? auth?.orgId ?? null
  if (isRateLimitTelemetryActive()) {
    setRateLimitRequestTelemetryContext({
      tenantId: routeContext.tenantId,
      organizationId: initialOrganizationId,
    })
  }
  const sharedResolution = shareDispatcherAuthResolution(req, authResolution)
  if (!sharedResolution && isDatabaseRuntimeEnabled() && authResolution.status === 'authenticated' && auth) {
    attachTrustedAuthContext(req, { auth, status: authResolution.status })
  }
  const runAuthorizedContinuation = async (): Promise<Response> => {
    await emitLifecycleEvent(applicationLifecycleEvents.requestAuthResolved, {
      ...receivedPayload,
      authenticated: !!auth || requiresAlternativeVerification,
      userId: auth?.sub ?? null,
      tenantId: verifiedTenantId ?? auth?.tenantId ?? null,
    })

    bindRouteFeatureContext(req, {
      requireFeatures: methodMetadata?.requireFeatures ?? [],
      effectiveOrganizationId: null,
    })
    const authError = alternativeAuth
      ? null
      : await runWithCacheTenant(cacheTenantId, () => checkAuthorization(methodMetadata, auth, req, ensureContainer))
    if (authError) {
      // Auth could not be verified because of a transient/unexpected failure (DB
      // unavailable, pool exhausted, timeout). Do NOT clear the session cookies or
      // return 401 — that would force-log-out every active user at once during a
      // shared infrastructure blip (issue #4176). Return a retryable 503 or verification-throttle 429 instead
      // and leave the cookies intact so the session survives once the DB recovers.
      if (authResolution.status === 'error' && authError.status === 401) {
        const retryAfterMs = authResolution.retryAfterMs
        const retryAfterSec = retryAfterMs !== undefined ? Math.ceil(retryAfterMs / 1000) : undefined
        if (
          retryAfterSec !== undefined
          && !routeContext.skipApm
          && isRateLimitTelemetryActive()
          && typeof recordTelemetryRateLimitEvent === 'function'
        ) {
          try {
            const clientIp = readTelemetryClientIp(req)
            const apiKeyPrefix = clientIp ? null : extractSafeApiKeyPrefix(req)
            const clientKey = clientIp ?? apiKeyPrefix ?? RATE_LIMIT_FALLBACK_KEY
            const clientKindHint = clientIp ? 'ip' : apiKeyPrefix ? 'api_key' : 'fallback'
            recordTelemetryRateLimitEvent({
              outcome: 'limited_429',
              source: 'api_key_verify',
              policyKey: 'api_key_verification',
              route: match.route.path,
              method,
              moduleId: match.route.moduleId ?? undefined,
              tenantId: routeContext.tenantId,
              organizationId: initialOrganizationId,
              clientKey,
              clientKindHint,
              retryAfterSec,
            })
            markRateLimitRequestObserved()
          } catch {
            emitDiagnosticSafely(() => logger.warn('Failed to record rate-limit telemetry', {
              outcome: 'limited_429',
              source: 'api_key_verify',
            }))
          }
        }
        const response = retryAfterSec !== undefined
          ? NextResponse.json(
            { error: t('api.errors.rateLimit', 'Too many requests. Please try again later.') },
            { status: 429, headers: { 'retry-after': String(retryAfterSec), [API_KEY_VERIFICATION_THROTTLE_HEADER]: '1' } },
          )
          : NextResponse.json(
            { error: t('api.errors.serviceUnavailable', 'Service temporarily unavailable') },
            { status: 503, headers: { 'retry-after': '2' } },
          )
        await emitLifecycleEvent(applicationLifecycleEvents.requestAuthorizationDenied, {
          ...receivedPayload,
          status: response.status,
          userId: auth?.sub ?? null,
          tenantId: auth?.tenantId ?? null,
          durationMs: Date.now() - startedAt,
        })
        return response
      }
      const response = authResolution.status === 'invalid' && authError.status === 401
        ? clearStaffAuthCookies(authError)
        : authError
      await emitLifecycleEvent(applicationLifecycleEvents.requestAuthorizationDenied, {
        ...receivedPayload,
        status: response.status,
        userId: auth?.sub ?? null,
        tenantId: auth?.tenantId ?? null,
        durationMs: Date.now() - startedAt,
      })
      return response
    }

    const resolvedOrganizationId = (methodMetadata?.requireFeatures?.length && !alternativeAuth)
      ? (getRouteFeatureContext(req)?.effectiveOrganizationId ?? null)
      : initialOrganizationId
    if (isRateLimitTelemetryActive()) {
      setRateLimitRequestTelemetryContext({
        tenantId: routeContext.tenantId,
        organizationId: resolvedOrganizationId,
      })
    }

    // Opt-in regional rate-limit admission guard (e.g. Enterprise Vercel Firewall SDK).
    // Deliberate ordering:
    //   1. Runs AFTER verified authentication and checkAuthorization (401/403/409 do not burn quota).
    //   2. Runs BEFORE existing store rate limits, interceptors, and handler execution so regional
    //      admission sheds excess traffic or fails closed (503) before backend work.
    //   3. Complementary to — never replaces — methodMetadata.rateLimit, handler login resets, or
    //      handler-level requireShared store checks.
    if (readRateLimitEnabled() && readSelectedRateLimitAdmissionProviderId()) {
      try {
        await prepareRateLimitAdmissionProvider()
      } catch (admissionPrepareError) {
        const selectedAdmissionProviderId = readSelectedRateLimitAdmissionProviderId() ?? undefined
        logger.error('Selected rate-limit admission provider failed to initialize', {
          providerId: selectedAdmissionProviderId ?? null,
        })
        reportTelemetryError(
          new Error('[internal] Selected rate-limit admission provider failed to initialize'),
          { module: 'api', code: 'api.rate_limit_admission_init_failed' },
        )
        void admissionPrepareError
        if (
          !routeContext.skipApm
          && isRateLimitTelemetryActive()
          && typeof recordTelemetryRateLimitEvent === 'function'
        ) {
          try {
            const { clientKey, clientKindHint } = resolveAdmissionInitFailureClientTelemetry(auth)
            recordTelemetryRateLimitEvent({
              outcome: 'fail_closed_503',
              source: 'admission',
              policyKey: methodMetadata?.rateLimitAdmissionPolicy ?? 'admission_init',
              providerId: selectedAdmissionProviderId,
              route: match.route.path,
              method,
              moduleId: match.route.moduleId ?? undefined,
              tenantId: routeContext.tenantId,
              organizationId: resolvedOrganizationId,
              clientKey,
              clientKindHint,
              reason: 'init_failed',
            })
            markRateLimitUnavailableObserved()
          } catch {
            emitDiagnosticSafely(() => logger.warn('Failed to record rate-limit telemetry', {
              outcome: 'fail_closed_503',
              source: 'admission',
            }))
          }
        }
        const unavailableResponse = NextResponse.json(
          { error: t(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK) },
          { status: 503 },
        )
        await emitLifecycleEvent(applicationLifecycleEvents.requestCompleted, {
          ...receivedPayload,
          status: unavailableResponse.status,
          userId: auth?.sub ?? null,
          tenantId: auth?.tenantId ?? null,
          durationMs: Date.now() - startedAt,
        })
        return unavailableResponse
      }

      const admissionOutcome = await evaluateRateLimitAdmissionGuard(req, {
        auth,
        method,
        pathname,
        policyId: methodMetadata?.rateLimitAdmissionPolicy,
        translate: (key, fallback) => t(key, fallback),
      })
      if (admissionOutcome.action === 'reject') {
        await emitLifecycleEvent(
          admissionOutcome.response.status === 429
            ? applicationLifecycleEvents.requestRateLimited
            : applicationLifecycleEvents.requestCompleted,
          {
            ...receivedPayload,
            status: admissionOutcome.response.status,
            userId: auth?.sub ?? null,
            tenantId: auth?.tenantId ?? null,
            durationMs: Date.now() - startedAt,
          },
        )
        return admissionOutcome.response
      }
    }

    if (methodMetadata?.rateLimit) {
      const rateLimiterService = getCachedRateLimiterService()
      if (rateLimiterService) {
        const clientIp = getClientIp(req, rateLimiterService.trustProxyDepth)
        const rateLimitError = await checkRateLimit(
          rateLimiterService,
          methodMetadata.rateLimit,
          clientIp ?? (auth?.sub ? `actor:${auth.tenantId ?? "instance"}:${auth.sub}` : RATE_LIMIT_FALLBACK_KEY),
          t(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
        )
        if (rateLimitError) {
          await emitLifecycleEvent(applicationLifecycleEvents.requestRateLimited, {
            ...receivedPayload,
            status: rateLimitError.status,
            clientIp,
            userId: auth?.sub ?? null,
            tenantId: auth?.tenantId ?? null,
            durationMs: Date.now() - startedAt,
          })
          return rateLimitError
        }
      }
    }

    try {
      const routePath = auth ? resolveApiInterceptorRoutePath(req) ?? '' : ''
      const requestInterceptors = auth
        ? getApiInterceptorsForRoute(routePath, method, 'request')
            .filter((entry) => entry.interceptor.before || entry.interceptor.after)
        : []
      const interceptorRequest = auth && requestInterceptors.length > 0
        ? { method, url: req.url, headers: Object.fromEntries(req.headers.entries()) }
        : null
      let interceptorContext: Omit<InterceptorContext, 'metadata'> | null = null
      if (auth && interceptorRequest) {
        const container = await ensureContainer()
        const acl = requestInterceptors.some((entry) => entry.interceptor.features?.length)
          ? await container.resolve<RbacService>('rbacService').loadAcl(auth.sub, {
              tenantId: auth.tenantId ?? null,
              organizationId: auth.orgId ?? null,
            })
          : null
        const userFeatures = acl?.isSuperAdmin ? ['*'] : acl?.features ?? []
        interceptorContext = {
          auth,
          routePattern: match.route.path,
          userId: auth.sub,
          tenantId: auth.tenantId ?? '',
          organizationId: auth.orgId ?? '',
          effectiveOrganizationId: getRouteFeatureContext(req)?.effectiveOrganizationId ?? null,
          requireFeatures: getRouteFeatureContext(req)?.requireFeatures ?? methodMetadata?.requireFeatures ?? [],
          em: container.resolve<InterceptorContext['em']>('em'),
          container,
          userFeatures,
        }
      }
      if (auth && interceptorRequest && interceptorContext && requestInterceptors.some((entry) => entry.interceptor.before)) {
        const admission = await runApiInterceptorsBefore({
          routePath,
          method,
          scope: 'request',
          request: interceptorRequest,
          context: interceptorContext,
        })
        if (!admission.ok) {
          await emitLifecycleEvent(applicationLifecycleEvents.requestAuthorizationDenied, {
            ...receivedPayload,
            status: admission.statusCode,
            userId: auth.sub,
            tenantId: auth.tenantId ?? null,
            durationMs: Date.now() - startedAt,
          })
          return NextResponse.json(admission.body, { status: admission.statusCode })
        }
      }
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        const rejectCiphertextInput = async () => {
          void req.body?.cancel().catch(() => undefined)
          const { t } = await resolveTranslations()
          return NextResponse.json(
            {
              error: t('api.errors.invalidPayload', 'Invalid payload.'),
              code: ENCRYPTED_PAYLOAD_INPUT_ERROR_CODE,
            },
            { status: 400 },
          )
        }

        for (const paramValue of new URL(req.url).searchParams.values()) {
          if (containsEncryptedPayloadShape(paramValue)) {
            return await rejectCiphertextInput()
          }
        }

        const MAX_TEXT_INSPECT_BYTES = 16 * 1024 * 1024
        const MAX_MULTIPART_FULL_INSPECT_BYTES = 1024 * 1024
        const MAX_MULTIPART_STREAM_PREFIX_BYTES = 64 * 1024
        const OVERLAP_CHARS = 512

        const scanBodyStreamForCiphertext = async (
          clonedReq: Request,
          maxBytes: number,
          rejectOnLimit: boolean,
        ): Promise<'ok' | 'ciphertext' | 'too_large'> => {
          const stream = clonedReq.body
          if (!stream) {
            const textBody = await clonedReq.text()
            if (Buffer.byteLength(textBody, 'utf8') > maxBytes) {
              return rejectOnLimit ? 'too_large' : 'ok'
            }
            return containsEmbeddedEncryptedPayloadShape(textBody) ? 'ciphertext' : 'ok'
          }
          const reader = stream.getReader()
          const decoder = new TextDecoder('utf-8', { fatal: false })
          let totalBytes = 0
          let tail = ''
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              if (!value || value.byteLength === 0) continue
              totalBytes += value.byteLength
              if (totalBytes > maxBytes) {
                if (rejectOnLimit) return 'too_large'
                const remaining = maxBytes - (totalBytes - value.byteLength)
                const slice = remaining > 0 ? value.subarray(0, remaining) : new Uint8Array(0)
                if (slice.byteLength > 0) {
                  const windowText = tail + decoder.decode(slice, { stream: false })
                  if (containsEmbeddedEncryptedPayloadShape(windowText)) return 'ciphertext'
                }
                return 'ok'
              }
              const chunkText = decoder.decode(value, { stream: true })
              const windowText = tail + chunkText
              if (containsEmbeddedEncryptedPayloadShape(windowText)) {
                return 'ciphertext'
              }
              tail = windowText.length > OVERLAP_CHARS ? windowText.slice(-OVERLAP_CHARS) : windowText
            }
            const finalText = tail + decoder.decode()
            if (containsEmbeddedEncryptedPayloadShape(finalText)) {
              return 'ciphertext'
            }
            return 'ok'
          } finally {
            // Do NOT await reader.cancel() on a Request.clone() tee branch: per WHATWG
            // ReadableStreamDefaultTee, cancel() on one branch blocks until the sibling
            // branch (req.body) is also cancelled or drained, which deadlocks early
            // rejection and prefix-only multipart scans. Fire-and-forget marks branch2
            // cancelled immediately so it buffers zero further chunks.
            void reader.cancel().catch(() => undefined)
            try {
              reader.releaseLock()
            } catch {
              // ignore lock release errors
            }
          }
        }

        const cancelOriginalBody = () => {
          void req.body?.cancel().catch(() => undefined)
        }

        const contentLengthHeader = req.headers.get('content-length')
        const contentLength = contentLengthHeader ? Number(contentLengthHeader) : Number.NaN
        const contentType = (req.headers.get('content-type') ?? '').toLowerCase()
        if (contentType.includes('multipart/form-data')) {
          if (Number.isFinite(contentLength) && contentLength >= 0 && contentLength <= MAX_MULTIPART_FULL_INSPECT_BYTES) {
            try {
              const formData = await req.clone().formData()
              for (const entry of formData.values()) {
                if (typeof entry === 'string' && (containsEncryptedPayloadShape(entry) || containsEmbeddedEncryptedPayloadShape(entry))) {
                  return await rejectCiphertextInput()
                }
              }
            } catch {
              // Unreadable multipart bodies are handled by the route handler itself.
            }
          } else {
            // Chunked or large multipart uploads (e.g., streaming file uploads): inspect a
            // bounded prefix and immediately cancel the cloned reader so the route handler's
            // own streaming upload limits can run without buffering the entire upload.
            try {
              const outcome = await scanBodyStreamForCiphertext(req.clone(), MAX_MULTIPART_STREAM_PREFIX_BYTES, false)
              if (outcome === 'ciphertext') {
                return await rejectCiphertextInput()
              }
            } catch {
              // Let the route handler report unreadable multipart streams.
            }
          }
        } else if (contentType.includes('application/x-www-form-urlencoded')) {
          if (Number.isFinite(contentLength) && contentLength > MAX_TEXT_INSPECT_BYTES) {
            const { t } = await resolveTranslations()
            return NextResponse.json(
              { error: t('api.errors.payloadTooLarge', 'Payload too large.') },
              { status: 413 },
            )
          }
          try {
            const outcome = await scanBodyStreamForCiphertext(req.clone(), MAX_TEXT_INSPECT_BYTES, true)
            if (outcome === 'ciphertext') return await rejectCiphertextInput()
            if (outcome === 'too_large') {
              cancelOriginalBody()
              const { t } = await resolveTranslations()
              return NextResponse.json(
                { error: t('api.errors.payloadTooLarge', 'Payload too large.') },
                { status: 413 },
              )
            }
          } catch {
            // Ignore unreadable form bodies and let the route handler respond.
          }
        } else if (
          !contentType ||
          contentType.includes('json') ||
          contentType.startsWith('text/')
        ) {
          if (Number.isFinite(contentLength) && contentLength > MAX_TEXT_INSPECT_BYTES) {
            const { t } = await resolveTranslations()
            return NextResponse.json(
              { error: t('api.errors.payloadTooLarge', 'Payload too large.') },
              { status: 413 },
            )
          }
          try {
            const outcome = await scanBodyStreamForCiphertext(req.clone(), MAX_TEXT_INSPECT_BYTES, true)
            if (outcome === 'ciphertext') return await rejectCiphertextInput()
            if (outcome === 'too_large') {
              cancelOriginalBody()
              const { t } = await resolveTranslations()
              return NextResponse.json(
                { error: t('api.errors.payloadTooLarge', 'Payload too large.') },
                { status: 413 },
              )
            }
          } catch {
            // Invalid or unreadable body is handled by the route handler itself.
          }
        }
      }
      const handlerContext: HandlerContext = { params: match.params, auth, ...verifiedContext }
      const runHandler = () => runWithCacheTenant(cacheTenantId, () => handler(req, handlerContext))
      const handlerResponse = methodMetadata?.skipModuleResourceUsageTracking !== true
        ? await withModuleResourceUsage(
          {
            moduleId: match.route.moduleId,
            surface: 'api',
            operation: `${method} ${match.route.path}`,
            resourceId: `${method} ${match.route.path}`,
          },
          runHandler,
        )
        : await runHandler()
      const response = interceptorRequest && interceptorContext
        && requestInterceptors.some((entry) => entry.interceptor.after)
        ? await runRequestScopeAfterInterceptors({
            response: handlerResponse,
            routePath,
            method,
            request: interceptorRequest,
            context: interceptorContext,
          })
        : handlerResponse
      const finalResponse = markOrganizationAdjusted(
        req,
        authResolution.status === 'invalid' && response.status === 401
          ? clearStaffAuthCookies(response)
          : response,
      )
      await emitLifecycleEvent(applicationLifecycleEvents.requestCompleted, {
        ...receivedPayload,
        status: finalResponse.status,
        userId: auth?.sub ?? null,
        tenantId: verifiedTenantId ?? auth?.tenantId ?? null,
        durationMs: Date.now() - startedAt,
      })
      return finalResponse
    } catch (error) {
      // A CrudHttpError is a deliberate, typed HTTP outcome (403 from an org-scope
      // deny, 404 from a guard, 409 from an optimistic lock) that a handler threw
      // instead of returning. Without this branch it reaches Next as an unhandled
      // throw and the caller sees a 500 with a leaked stack, hiding the real
      // decision — so it is answered with its own status and body here rather than
      // funnelled through the 5xx path below.
      const httpError = resolveEncryptionWriteHttpError(error, method) ?? error
      if (isCrudHttpError(httpError)) {
        const response = isEncryptionUnavailableError(httpError)
          ? NextResponse.json(
            { ...httpError.body, error: t(ENCRYPTION_UNAVAILABLE_ERROR_KEY, 'Service temporarily unavailable') },
            { status: httpError.status, headers: httpError.headers },
          )
          : NextResponse.json(httpError.body, { status: httpError.status, headers: httpError.headers })
        await emitLifecycleEvent(applicationLifecycleEvents.requestCompleted, {
          ...receivedPayload,
          status: response.status,
          userId: auth?.sub ?? null,
          tenantId: auth?.tenantId ?? null,
          durationMs: Date.now() - startedAt,
        })
        return response
      }
      // Unhandled throws become 500s (Next renders the error). This is the 5xx
      // error funnel: record the exception (correlated to the active trace) here,
      // while dispatchRequest records the duration metric in finally, then re-throw unchanged.
      routeContext.reported5xx = true
      reportDispatcher5xx(method, match.route.path, error)
      await emitLifecycleEvent(applicationLifecycleEvents.requestFailed, {
        ...receivedPayload,
        userId: auth?.sub ?? null,
        tenantId: auth?.tenantId ?? null,
        durationMs: Date.now() - startedAt,
        errorMessage: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }
  try {
    const tenantId = verifiedTenantId ?? auth?.tenantId
    if (authMode === false || authMode === 'custom') return await runAuthorizedContinuation()
    return await runWithDatabaseExecutionContext(
      tenantId
        ? { kind: 'tenant', tenantId, source: 'api', operation: `${method} ${match.route.path}` }
        : { kind: 'identity', tenantId: null, source: 'identity', operation: `${method} ${match.route.path}` },
      runAuthorizedContinuation,
    )
  } catch (error) {
    if (isInvalidDatabaseExecutionContextError(error)) {
      return NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden') }, { status: 403 })
    }
    throw error
  }
}

function applyDatabaseUsageNoStoreHeaders(pathname: string, response: Response): Response {
  if (
    pathname === '/api/database_usage'
    || pathname.startsWith('/api/database_usage/')
    || pathname === '/api/apm'
    || pathname.startsWith('/api/apm/')
  ) {
    response.headers.set('Cache-Control', 'private, no-store')
  }
  return response
}

async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  const response = await handleRequest('GET', req, params)
  return applyDatabaseUsageNoStoreHeaders(req.nextUrl.pathname, response)
}

async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  const response = await handleRequest('POST', req, params)
  if (req.nextUrl.pathname === `/api${crudFormSectionsResolvePath}`) {
    for (const [name, value] of Object.entries(crudFormSectionsPrivateHeaders)) response.headers.set(name, value)
  }
  return applyDatabaseUsageNoStoreHeaders(req.nextUrl.pathname, response)
}

async function PUT(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  return handleRequest('PUT', req, params)
}

async function PATCH(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  return handleRequest('PATCH', req, params)
}

async function DELETE(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  return handleRequest('DELETE', req, params)
}

export function createApiDispatcher({ bootstrap, apiRouteFacades }: {
  bootstrap: () => void
  apiRouteFacades: ApiRouteManifestEntry[]
}) {
  bootstrap()
  registerApiRouteManifests(apiRouteFacades)
  return { GET, POST, PUT, PATCH, DELETE }
}
