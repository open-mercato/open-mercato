import { NextResponse, type NextRequest } from 'next/server'
import { findApiRouteManifestMatch, getApiRouteManifests, registerApiRouteManifests, type ApiRouteBeforeAuth, type HttpMethod } from '@open-mercato/shared/modules/registry'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { apiRouteFacades } from '@/.mercato/generated/api-route-shards.generated'
import { resolveAuthFromRequestDetailed } from '@open-mercato/shared/lib/auth/server'
import { bootstrap } from '@/bootstrap-api'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { enforceTenantSelection, normalizeTenantId } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { runWithCacheTenant } from '@open-mercato/cache'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { getCachedRateLimiterService } from '@open-mercato/core/bootstrap'
import { checkRateLimit, getClientIp, RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_FALLBACK_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import { getGlobalEventBus } from '@open-mercato/shared/modules/events'
import { applicationLifecycleEvents, type ApplicationLifecycleEventId } from '@open-mercato/shared/lib/runtime/events'
import { withModuleResourceUsage } from '@open-mercato/shared/lib/modules/resource-usage'
import { resolveApiInterceptorRoutePath } from '@open-mercato/shared/lib/modules/api-route-identity'
import { getApiInterceptorsForRoute } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import type { InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'

// Ensure all package registrations are initialized for API routes.
bootstrap()
registerApiRouteManifests(apiRouteFacades)

const logger = createLogger('api')

const warnedDeprecatedRequireRoles = new Set<string>()

function warnDeprecatedRequireRoles(pathname: string, method: HttpMethod): void {
  const warnKey = `${method} ${pathname}`
  if (warnedDeprecatedRequireRoles.has(warnKey)) return
  warnedDeprecatedRequireRoles.add(warnKey)
  console.warn(
    '[api] Ignoring deprecated `requireRoles` guard — role names are mutable and spoofable, so they no longer authorize requests. Migrate to `requireFeatures` with immutable acl.ts feature IDs.',
    { path: pathname, method },
  )
}

type MethodMetadata = {
  requireAuth?: boolean
  /** @deprecated Ignored at runtime — role names are mutable and can be spoofed. Use `requireFeatures` instead. */
  requireRoles?: string[]
  requireFeatures?: string[]
  rateLimit?: RateLimitConfig
  /** Route-declared opt-out from module-resource-usage tracking (e.g. an endpoint that itself
   * reads/clears that telemetry, so tracking it would perturb the data it just reported). Set
   * `skipModuleResourceUsageTracking: true` in the route's `metadata` export for the method. */
  skipModuleResourceUsageTracking?: boolean
}

type HandlerContext = {
  params: Record<string, string | string[]>
  auth: AuthContext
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
  nextResponse.cookies.set('auth_token', '', { path: '/', maxAge: 0 })
  nextResponse.cookies.set('session_token', '', { path: '/', maxAge: 0 })
  return nextResponse
}

function buildRequestId(req: NextRequest): string {
  return req.headers.get('x-request-id') ?? crypto.randomUUID()
}

async function resolveLifecycleEventBus(allowContainer = true): Promise<LifecycleEventBus | null> {
  const globalEventBus = getGlobalEventBus() as LifecycleEventBus | null
  if (globalEventBus) return globalEventBus
  if (!allowContainer) return null

  try {
    const container = await createRequestContainer()
    return container.resolve('eventBus') as LifecycleEventBus
  } catch {
    return null
  }
}

async function emitLifecycleEvent(eventId: ApplicationLifecycleEventId, payload: Record<string, unknown>, allowContainer = true): Promise<void> {
  try {
    const eventBus = await resolveLifecycleEventBus(allowContainer)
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

function extractMethodMetadata(metadata: unknown, method: HttpMethod): MethodMetadata | null {
  if (!metadata || typeof metadata !== 'object') return null
  const metadataRecord = metadata as Partial<Record<HttpMethod, unknown>>
  const entry = metadataRecord[method]
  const source = entry && typeof entry === 'object'
    ? entry as Record<string, unknown>
    : metadata as Record<string, unknown>
  const normalized: MethodMetadata = {}
  if (typeof source.requireAuth === 'boolean') normalized.requireAuth = source.requireAuth
  if (Array.isArray(source.requireRoles)) {
    normalized.requireRoles = source.requireRoles.filter((role): role is string => typeof role === 'string' && role.length > 0)
  }
  if (Array.isArray(source.requireFeatures)) {
    normalized.requireFeatures = source.requireFeatures.filter((feature): feature is string => typeof feature === 'string' && feature.length > 0)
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
  if (typeof source.skipModuleResourceUsageTracking === 'boolean') {
    normalized.skipModuleResourceUsageTracking = source.skipModuleResourceUsageTracking
  }
  return Object.keys(normalized).length > 0 ? normalized : null
}

function normalizeLoadedMetadata(
  metadata: unknown,
  method: HttpMethod,
  routeKind: 'route-file' | 'legacy'
): unknown {
  if (routeKind !== 'legacy') return metadata
  if (!metadata || typeof metadata !== 'object') return metadata
  const source = metadata as Record<string, unknown>
  if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].some((entryMethod) => entryMethod in source)) {
    return metadata
  }
  return { [method]: metadata }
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
    })
    const { organizationId } = featureContext
    // An organization scope that resolved to no organization at all is deny-all. The
    // ACL list alone cannot tell: ids that no longer resolve (a soft-deleted
    // organization) leave it non-empty while the resolved scope is empty, and the
    // feature check below would then run with `organizationId: null` and pass.
    const hasEmptyOrganizationScope = Array.isArray(featureContext.allowedOrganizationIds)
      && featureContext.allowedOrganizationIds.length === 0
    const ok = !hasEmptyOrganizationScope && await rbac.userHasAllFeatures(auth.sub, requiredFeatures, {
      tenantId: featureContext.scope.tenantId ?? auth.tenantId ?? null,
      organizationId,
    })
    if (!ok) {
      try {
        const acl = await rbac.loadAcl(auth.sub, { tenantId: featureContext.scope.tenantId ?? auth.tenantId ?? null, organizationId })
        console.warn('[api] Forbidden - missing required features', {
          path: req.nextUrl.pathname,
          method: req.method,
          userId: auth.sub,
          tenantId: featureContext.scope.tenantId ?? auth.tenantId ?? null,
          selectedOrganizationId: featureContext.scope.selectedId,
          organizationId,
          requiredFeatures,
          grantedFeatures: acl.features,
          isSuperAdmin: acl.isSuperAdmin,
          allowedOrganizations: acl.organizations,
        })
      } catch (err) {
        try {
          console.warn('[api] Forbidden - could not resolve ACL for logging', {
            path: req.nextUrl.pathname,
            method: req.method,
            userId: auth.sub,
            tenantId: featureContext.scope.tenantId ?? auth.tenantId ?? null,
            organizationId,
            requiredFeatures,
            error: err instanceof Error ? err.message : err,
          })
        } catch {
          // best-effort logging; ignore secondary failures
        }
      }
      return NextResponse.json({ error: t('api.errors.forbidden', 'Forbidden'), requiredFeatures }, { status: 403 })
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
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
}

async function extractBodyTenantCandidate(req: NextRequest): Promise<unknown> {
  const rawContentType = req.headers.get('content-type')
  if (!rawContentType) return undefined
  const contentType = rawContentType.split(';')[0].trim().toLowerCase()

  try {
    if (contentType === 'application/json') {
      const payload = await req.clone().json()
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'tenantId' in payload) {
        return (payload as Record<string, unknown>).tenantId
      }
    } else if (contentType === 'application/x-www-form-urlencoded' || contentType === 'multipart/form-data') {
      const form = await req.clone().formData()
      if (form.has('tenantId')) {
        const value = form.get('tenantId')
        if (value instanceof File) return undefined
        return value
      }
    }
  } catch {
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

function observeHeadCleanupFailure(report: () => void): void {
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
    observeHeadCleanupFailure(() => logger.error('Failed to cancel suppressed HEAD response body', { err: error }))
    observeHeadCleanupFailure(() => getTelemetryRuntime()?.reportError(error, { module: 'api', code: 'api.head_body_cancel_failed' }))
  }
}

async function handleRequest(
  method: HttpMethod,
  req: NextRequest,
  paramsPromise: Promise<{ slug: string[] }>
): Promise<Response> {
  const response = await runInOwnedRequestScope(() => dispatchRequest(method, req, paramsPromise))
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
  const match = findApiRouteManifestMatch(getApiRouteManifests(), method, pathname, req)
  if (!match) {
    await emitLifecycleEvent(applicationLifecycleEvents.requestReceived, receivedPayload)
    const response = NextResponse.json({ error: t('api.errors.notFound', 'Not Found') }, { status: 404 })
    await emitLifecycleEvent(applicationLifecycleEvents.requestNotFound, {
      ...receivedPayload,
      status: response.status,
      durationMs: Date.now() - startedAt,
    })
    return response
  }
  const loadedRouteModule = await match.route.load()
  const rawHandler = match.route.kind === 'legacy'
    ? (loadedRouteModule.default ?? loadedRouteModule[method] ?? loadedRouteModule.handler)
    : loadedRouteModule[method]
  if (typeof rawHandler !== 'function') {
    await emitLifecycleEvent(applicationLifecycleEvents.requestReceived, receivedPayload)
    const response = NextResponse.json({ error: t('api.errors.notFound', 'Not Found') }, { status: 404 })
    await emitLifecycleEvent(applicationLifecycleEvents.requestNotFound, {
      ...receivedPayload,
      status: response.status,
      durationMs: Date.now() - startedAt,
    })
    return response
  }
  const handler = rawHandler as (req: NextRequest, ctx?: HandlerContext) => Promise<Response> | Response
  const routeMetadata = normalizeLoadedMetadata(loadedRouteModule.metadata, method, match.route.kind)
  if (typeof loadedRouteModule.beforeAuth === 'function') {
    const beforeAuth = loadedRouteModule.beforeAuth as ApiRouteBeforeAuth
    let response: Response | null
    try {
      response = await beforeAuth(req, { method, params: match.params })
    } catch (error) {
      await emitLifecycleEvent(applicationLifecycleEvents.requestReceived, receivedPayload, false)
      throw error
    }
    if (response) {
      await emitLifecycleEvent(applicationLifecycleEvents.requestReceived, receivedPayload, false)
      await emitLifecycleEvent(
        response.status === 429 ? applicationLifecycleEvents.requestRateLimited : applicationLifecycleEvents.requestCompleted,
        { ...receivedPayload, status: response.status, userId: null, tenantId: null, durationMs: Date.now() - startedAt },
        false,
      )
      getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, response.status, startedAt)
      return response
    }
  }
  await emitLifecycleEvent(applicationLifecycleEvents.requestReceived, receivedPayload)
  const authResolution = await resolveAuthFromRequestDetailed(req)
  const auth = authResolution.auth
  await emitLifecycleEvent(applicationLifecycleEvents.requestAuthResolved, {
    ...receivedPayload,
    authenticated: !!auth,
    userId: auth?.sub ?? null,
    tenantId: auth?.tenantId ?? null,
  })

  const methodMetadata = extractMethodMetadata(routeMetadata, method)
  let containerPromise: ReturnType<typeof createRequestContainer> | null = null
  const ensureContainer = () => {
    containerPromise ??= createRequestContainer()
    return containerPromise
  }
  const authError = await checkAuthorization(methodMetadata, auth, req, ensureContainer)
  if (authError) {
    // Auth could not be verified because of a transient/unexpected failure (DB
    // unavailable, pool exhausted, timeout). Do NOT clear the session cookies or
    // return 401 — that would force-log-out every active user at once during a
    // shared infrastructure blip (issue #4176). Return a retryable 503 instead
    // and leave the cookies intact so the session survives once the DB recovers.
    if (authResolution.status === 'error' && authError.status === 401) {
      const response = NextResponse.json(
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

  if (methodMetadata?.rateLimit) {
    const rateLimiterService = getCachedRateLimiterService()
    if (rateLimiterService) {
      const clientIp = getClientIp(req, rateLimiterService.trustProxyDepth)
      const rateLimitError = await checkRateLimit(
        rateLimiterService,
        methodMetadata.rateLimit,
        clientIp ?? RATE_LIMIT_FALLBACK_KEY,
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
      ? getApiInterceptorsForRoute(routePath, method, 'request').filter((entry) => entry.interceptor.before)
      : []
    if (auth && requestInterceptors.length > 0) {
      const container = await ensureContainer()
      const acl = requestInterceptors.some((entry) => entry.interceptor.features?.length)
        ? await container.resolve<RbacService>('rbacService').loadAcl(auth.sub, {
            tenantId: auth.tenantId ?? null,
            organizationId: auth.orgId ?? null,
          })
        : null
      const userFeatures = acl?.isSuperAdmin ? ['*'] : acl?.features ?? []
      const admission = await runApiInterceptorsBefore({
        routePath,
        method,
        scope: 'request',
        request: { method, url: req.url, headers: Object.fromEntries(req.headers.entries()) },
        context: {
          auth,
          routePattern: match.route.path,
          userId: auth.sub,
          tenantId: auth.tenantId ?? '',
          organizationId: auth.orgId ?? '',
          em: container.resolve<InterceptorContext['em']>('em'),
          container,
          userFeatures,
        },
      })
      if (!admission.ok) {
        await emitLifecycleEvent(applicationLifecycleEvents.requestAuthorizationDenied, {
          ...receivedPayload,
          status: admission.statusCode,
          userId: auth.sub,
          tenantId: auth.tenantId ?? null,
          durationMs: Date.now() - startedAt,
        })
        getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, admission.statusCode, startedAt)
        return NextResponse.json(admission.body, { status: admission.statusCode })
      }
    }
    const handlerContext: HandlerContext = { params: match.params, auth }
    const runHandler = () => runWithCacheTenant(auth?.tenantId ?? null, () => handler(req, handlerContext))
    const response = methodMetadata?.skipModuleResourceUsageTracking !== true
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
    const finalResponse = authResolution.status === 'invalid' && response.status === 401
      ? clearStaffAuthCookies(response)
      : response
    await emitLifecycleEvent(applicationLifecycleEvents.requestCompleted, {
      ...receivedPayload,
      status: finalResponse.status,
      userId: auth?.sub ?? null,
      tenantId: auth?.tenantId ?? null,
      durationMs: Date.now() - startedAt,
    })
    getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, finalResponse.status, startedAt)
    return finalResponse
  } catch (error) {
    // A CrudHttpError is a deliberate, typed HTTP outcome (403 from an org-scope
    // deny, 404 from a guard, 409 from an optimistic lock) that a handler threw
    // instead of returning. Without this branch it reaches Next as an unhandled
    // throw and the caller sees a 500 with a leaked stack, hiding the real
    // decision — so it is answered with its own status and body here rather than
    // funnelled through the 5xx path below.
    if (isCrudHttpError(error)) {
      const response = NextResponse.json(error.body, { status: error.status })
      await emitLifecycleEvent(applicationLifecycleEvents.requestCompleted, {
        ...receivedPayload,
        status: response.status,
        userId: auth?.sub ?? null,
        tenantId: auth?.tenantId ?? null,
        durationMs: Date.now() - startedAt,
      })
      getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, response.status, startedAt)
      return response
    }
    // Unhandled throws become 500s (Next renders the error). This is the 5xx
    // error funnel: record the exception (correlated to the active trace) and
    // the request-duration metric, then re-throw unchanged.
    getTelemetryRuntime()?.reportError(error, {
      attributes: { 'http.request.method': method, 'http.route': match.route.path, 'http.response.status_code': 500 },
    })
    getTelemetryRuntime()?.recordHttpDuration(method, match.route.path, 500, startedAt)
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

export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  return handleRequest('GET', req, params)
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  return handleRequest('POST', req, params)
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  return handleRequest('PUT', req, params)
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  return handleRequest('PATCH', req, params)
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ slug: string[] }> }) {
  return handleRequest('DELETE', req, params)
}
