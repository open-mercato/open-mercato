<<<<<<< HEAD
=======
import { runWithCacheTenant } from '@open-mercato/cache/tenantContext'
import { isAlternativeApiAuth, readApiAuthMode, readApiMethodMetadata } from '../../modules/api-auth'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
// Phase 1 of spec 2026-04-27-ai-tools-api-backed-dry-refactor.md.
//
// In-process API operation runner used by typed AI tools to reuse existing
// API route handlers without HTTP, fetch, or a second RBAC pass. The runner
// resolves the matched route entry from the generated `apiRoutes` manifest,
// validates that the route is documented (`openApi`) and that mutation routes
// declare `requiredFeatures`, asserts the route's required features are
<<<<<<< HEAD
// covered by the tool definition, then invokes the route handler directly with
// a synthetic Request that carries a Symbol-keyed trusted-auth envelope so the
// shared auth resolver short-circuits cookie/JWT/API-key parsing.
=======
// covered by the tool definition, and applies feature scope to reads and writes.
// The synthetic Request carries a Symbol-keyed trusted-auth envelope so the
// shared auth resolver short-circuits cookie/JWT/API-key parsing.
import { bindRouteFeatureContext, getRouteFeatureContext } from '../access/routeContext'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import {
  attachTrustedAuthContext,
  type AuthContext,
  type TrustedAuthContextEnvelope,
} from '../auth/server'
import type { OrganizationScope } from '../auth/principal-service'
import {
  findApiRouteManifestMatch,
  getApiRouteManifests,
  type ApiRouteManifestEntry,
  type RouteMatchParams,
} from '../../modules/registry'
import { hasAllFeatures } from '../../security/features'
import { checkFeatureSetsWithLegacy, readLegacyFeatureSets } from '../../security/featurePolicy'
import type { InterceptorContext } from '../crud/api-interceptor'
import { isCrudHttpError } from '../crud/errors'
import { getApiInterceptorsForRoute } from '../crud/interceptor-registry'
import { runApiInterceptorsBefore } from '../crud/interceptor-runner'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '../crud/optimistic-lock-headers'
import { normalizeIsoToken } from '../crud/optimistic-lock'
<<<<<<< HEAD
=======
import { runRequestScopeAfterInterceptors } from '../crud/request-after-interceptors'
import { runWithDatabaseExecutionContext } from '../db/runtime'
import { resolveApiInterceptorRoutePath } from '../modules/api-route-identity'
import { reportTelemetryError } from '../telemetry/runtime'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import type { AiToolDefinition, McpToolContext } from './tool-types'

export type AiApiHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

const MUTATION_METHODS: ReadonlySet<AiApiHttpMethod> = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

const SYNTHETIC_ORIGIN = 'http://internal.local'

export type AiApiOperationRequest = {
  method: AiApiHttpMethod
  path: string
  query?: Record<string, string | number | boolean | null | undefined>
  body?: Record<string, unknown>
  allowFeaturelessMutation?: boolean
  /**
   * The target record's `updated_at` as an ISO timestamp, which the write must
   * still match. Sent as the optimistic-lock header so the CRUD guard answers
   * 409 instead of overwriting a record that changed since the operator's
   * preview. Pass only `updated_at` versions; counters or hashes never match.
   */
  expectedUpdatedAt?: string | null
}

export type AiApiOperationResponse<T = unknown> = {
  success: boolean
  statusCode: number
  data?: T
  error?: string
  details?: unknown
}

export interface AiToolExecutionContext extends McpToolContext {
  tool: AiToolDefinition
}

export type AiApiOperationRunnerOptions = {
  /** Optional override of the API route manifest (used by tests). */
  apiRoutes?: ApiRouteManifestEntry[]
  /** Custom loader for the API route manifest (used by tests). */
  loadApiRoutes?: () => Promise<ApiRouteManifestEntry[]>
}

export type AiApiOperationRunner = {
  run<T = unknown>(request: AiApiOperationRequest): Promise<AiApiOperationResponse<T>>
}

type ResolvedHandler = (req: Request, ctx?: { params: RouteMatchParams }) => Promise<Response> | Response

type LoadedRouteModule = Record<string, unknown>

type MethodMetadata = {
  requireAuth?: boolean
  requireFeatures?: string[]
  /** @deprecated Scoped alternatives for migrating to requireFeatures. earliest-removal=0.13.0 */
  legacyRequireFeatures?: string[][]
}
<<<<<<< HEAD
=======
type FeatureReadAuthorization = {
  authorizeFeatureRead(input: {
    auth: NonNullable<AuthContext>
    request: Request
    requiredFeatures: string[]
    legacyFeatureSets?: string[][]
  }): Promise<boolean>
  resolveForRequest?(input: {
    auth: AuthContext | null | undefined
    request?: Request
    selectedId?: string | null
    tenantId?: string | null
  }): Promise<OrganizationScope>
}

const UNSAFE_ENCODED_PATH_RE = /%(?:2f|5c|3f|23)/i
const UNSAFE_DOT_SEGMENTS = new Set(['.', '..', '%2e', '.%2e', '%2e.', '%2e%2e'])

function isUnsafeOperationPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return true
  if (/[\u0000-\u0020\u007f\\?#]/.test(rawPath)) return true
  if (UNSAFE_ENCODED_PATH_RE.test(rawPath)) return true
  for (const segment of rawPath.split('/')) {
    if (UNSAFE_DOT_SEGMENTS.has(segment.toLowerCase())) return true
  }
  return false
}
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

function normalizeMethod(method: string): AiApiHttpMethod {
  const upper = method.toUpperCase()
  if (upper === 'GET' || upper === 'POST' || upper === 'PUT' || upper === 'PATCH' || upper === 'DELETE') {
    return upper
  }
  throw new Error(`Unsupported method "${method}"`)
}

// Exported for unit testing — see __tests__/ai-api-operation-runner.test.ts.
// `path` arrives from agent tool inputs (LLM-controlled), so trailing-slash
// stripping is implemented as a linear character-code scan rather than the
// /\/+$/ regex (CodeQL js/polynomial-redos: regex exhibits polynomial
// backtracking on long runs of `/`). The loop is O(n) regardless of input.
export function normalizePath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) return '/'
  const trimmed = path.startsWith('/') ? path : `/${path}`
  let end = trimmed.length
  while (end > 1 && trimmed.charCodeAt(end - 1) === 47 /* '/' */) end--
  return trimmed.slice(0, end)
}

export function expectedRecordVersionFor(
  ctx: Pick<McpToolContext, 'expectedRecordVersions'>,
  recordId: string,
): string | null {
  const versions = ctx.expectedRecordVersions
  if (!versions || typeof recordId !== 'string' || recordId.length === 0) return null
  const version = Object.prototype.hasOwnProperty.call(versions, recordId) ? versions[recordId] : undefined
  return typeof version === 'string' && version.length > 0 ? version : null
}

function buildUrl(path: string, query?: AiApiOperationRequest['query']): URL {
  const url = new URL(`${SYNTHETIC_ORIGIN}/api${normalizePath(path)}`)
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === null || value === undefined) continue
      url.searchParams.append(key, String(value))
    }
  }
  return url
}

function decodePathForManifestMatch(path: string): string | null {
  try {
    const decodedSegments: string[] = []
    for (const segment of path.split('/')) {
      const decoded = decodeURIComponent(segment)
      if (decoded === '.' || decoded === '..') return null
      if (/[\u0000-\u0020\u007f/\\?#]/.test(decoded)) return null
      decodedSegments.push(decoded)
    }
    return decodedSegments.join('/')
  } catch {
    return null
  }
}

function buildAuthEnvelope(ctx: AiToolExecutionContext): TrustedAuthContextEnvelope {
  const userId = ctx.userId
  if (!userId && !principalApiKeyId) {
    return { auth: null, status: 'invalid' }
  }
  // Match HTTP API-key auth so routes can distinguish a key from a staff user.
<<<<<<< HEAD
  const apiKeyId = userId.startsWith('api_key:')
    ? userId.slice('api_key:'.length)
    : undefined
  const auth: AuthContext = {
    sub: userId,
=======
  const apiKeyId = principalApiKeyId ?? (userId?.startsWith('api_key:')
    ? userId.slice('api_key:'.length)
    : undefined)
  const apiKeyUserId = apiKeyId ? ctx.apiKeyUserId ?? null : null
  const auth: AuthContext = {
    sub: principalApiKeyId ? `api_key:${principalApiKeyId}` : (userId as string),
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
    tenantId: ctx.tenantId,
    orgId: ctx.organizationId,
    roles: [],
    isSuperAdmin: ctx.isSuperAdmin,
<<<<<<< HEAD
    ...(apiKeyId ? { isApiKey: true, keyId: apiKeyId } : { userId }),
=======
    ...(apiKeyId
      ? { isApiKey: true, keyId: apiKeyId, ...(apiKeyUserId ? { userId: apiKeyUserId } : {}) }
      : { userId: userId as string }),
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  }
  return { auth, status: 'authenticated' }
}

function pickHandler(entry: ApiRouteManifestEntry, mod: LoadedRouteModule, method: AiApiHttpMethod): ResolvedHandler | null {
  const direct = mod[method]
  if (typeof direct === 'function') return direct as ResolvedHandler
  if (entry.kind === 'legacy') {
    const fallback = mod.default ?? mod.handler
    if (typeof fallback === 'function') return fallback as ResolvedHandler
  }
  return null
}

function extractMethodMetadata(metadata: unknown, method: AiApiHttpMethod): MethodMetadata | null {
  if (!metadata || typeof metadata !== 'object') return null
  const record = metadata as Record<string, unknown>
  const perMethod = record[method]
  const source: Record<string, unknown> = perMethod && typeof perMethod === 'object'
    ? (perMethod as Record<string, unknown>)
    : record
  const result: MethodMetadata = {}
  if (typeof source.requireAuth === 'boolean') {
    result.requireAuth = source.requireAuth
  }
  if (Array.isArray(source.requireFeatures)) {
    const features = source.requireFeatures.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    if (features.length > 0) result.requireFeatures = features
  }
  if (Object.hasOwn(source, 'legacyRequireFeatures')) {
    result.legacyRequireFeatures = readLegacyFeatureSets(source.legacyRequireFeatures)
  }
  return result
}

async function readResponseBody(res: Response): Promise<unknown> {
  const contentType = res.headers.get('content-type') ?? ''
  if (contentType.includes('application/json')) {
    try {
      return await res.json()
    } catch {
      return null
    }
  }
  try {
    const text = await res.text()
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  } catch {
    return null
  }
}

function failure(statusCode: number, error: string, details?: unknown): AiApiOperationResponse {
  const response: AiApiOperationResponse = { success: false, statusCode, error }
  if (details !== undefined) response.details = details
  return response
}

function normalizeError(body: unknown): { error: string; details?: unknown } {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>
    const message = typeof record.error === 'string'
      ? record.error
      : typeof record.message === 'string'
        ? record.message
        : null
    if (message) {
      const { error: _ignored, message: _ignoredMessage, ...rest } = record
      void _ignored
      void _ignoredMessage
      return Object.keys(rest).length > 0 ? { error: message, details: rest } : { error: message }
    }
  }
  if (typeof body === 'string' && body.length > 0) {
    return { error: body }
  }
  return { error: 'Request failed' }
}

export function createAiApiOperationRunner(
  ctx: AiToolExecutionContext,
  options: AiApiOperationRunnerOptions = {},
): AiApiOperationRunner {
  let manifestPromise: Promise<ApiRouteManifestEntry[]> | null = null

  const loadManifest = async (): Promise<ApiRouteManifestEntry[]> => {
    if (options.apiRoutes) return options.apiRoutes
    if (manifestPromise) return manifestPromise
    const loader = options.loadApiRoutes ?? defaultLoadApiRoutes
    manifestPromise = loader()
    try {
      return await manifestPromise
    } catch (error) {
      manifestPromise = null
      throw error
    }
  }

  return {
    async run<T = unknown>(request: AiApiOperationRequest): Promise<AiApiOperationResponse<T>> {
      let method: AiApiHttpMethod
      try {
        method = normalizeMethod(request.method)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid method'
        return failure(400, message) as AiApiOperationResponse<T>
      }
      if (isUnsafeOperationPath(request.path)) {
        return failure(400, `Unsafe request path for ${method}`) as AiApiOperationResponse<T>
      }
      const path = normalizePath(request.path)
      const manifestPath = decodePathForManifestMatch(path)
      if (manifestPath === null) {
        return failure(400, `Invalid path encoding for ${method} ${path}`) as AiApiOperationResponse<T>
      }

      let expectedUpdatedAt: string | null = null
      if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== null) {
        expectedUpdatedAt = normalizeIsoToken(String(request.expectedUpdatedAt))
        if (!expectedUpdatedAt) {
          return failure(400, `Invalid expectedUpdatedAt for ${method} ${path}`) as AiApiOperationResponse<T>
        }
      }

      const url = buildUrl(path, request.query)
      const decodedUrlPathname = decodePathForManifestMatch(url.pathname)
      if (
        url.origin !== SYNTHETIC_ORIGIN
        || url.hash !== ''
        || decodedUrlPathname !== `/api${manifestPath}`
      ) {
        return failure(400, `Unsafe request path for ${method} ${path}`) as AiApiOperationResponse<T>
      }
      const headers = new Headers()
      if (expectedUpdatedAt) headers.set(OPTIMISTIC_LOCK_HEADER_NAME, expectedUpdatedAt)
      const requestInit: RequestInit = { method, headers }
      if (request.body !== undefined && method !== 'GET') {
        headers.set('content-type', 'application/json')
        requestInit.body = JSON.stringify(request.body)
      }
      const syntheticRequest = new Request(url, requestInit)

      let routes: ApiRouteManifestEntry[]
      try {
        routes = await loadManifest()
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to load API route manifest'
        return failure(500, `Operation runner manifest unavailable: ${message}`) as AiApiOperationResponse<T>
      }

      const match = findApiRouteManifestMatch(routes, method, manifestPath, syntheticRequest)
      if (!match) {
        return failure(
          404,
          `No documented API route matches ${method} ${path}`,
        ) as AiApiOperationResponse<T>
      }

      let mod: LoadedRouteModule
      try {
        mod = (await match.route.load()) as LoadedRouteModule
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to load route module'
        return failure(500, `Failed to load route module: ${message}`) as AiApiOperationResponse<T>
      }

      if (!('openApi' in mod) || mod.openApi === undefined || mod.openApi === null) {
        return failure(
          501,
          `Route ${method} ${path} is undocumented (missing openApi export); refusing to call from AI tool`,
        ) as AiApiOperationResponse<T>
      }

      const handler = pickHandler(match.route, mod, method)
      if (!handler) {
        return failure(
          405,
          `Route ${path} does not export a handler for method ${method}`,
        ) as AiApiOperationResponse<T>
      }

<<<<<<< HEAD
=======
      if (typeof mod.beforeAuth === 'function') {
        const beforeAuthFn = mod.beforeAuth as (
          req: Request,
          context: { method: AiApiHttpMethod; params: RouteMatchParams },
        ) => Promise<Response | null | undefined> | Response | null | undefined
        const beforeAuthResponse = await beforeAuthFn(syntheticRequest, { method, params: match.params })
        if (beforeAuthResponse instanceof Response) {
          const beforeStatus = beforeAuthResponse.status
          const beforeBody = await readResponseBody(beforeAuthResponse)
          if (beforeStatus >= 200 && beforeStatus < 300) {
            return { success: true, statusCode: beforeStatus, data: beforeBody as T }
          }
          const normalizedBefore = normalizeError(beforeBody)
          return failure(beforeStatus, normalizedBefore.error, normalizedBefore.details) as AiApiOperationResponse<T>
        }
      }

      const authMode = readApiAuthMode(readApiMethodMetadata(mod.metadata, method)?.requireAuth)
      if (isAlternativeApiAuth(authMode) || authMode === 'invalid') {
        return failure(
          403,
          `[internal] Route ${method} ${path} uses authentication mode "${String(authMode)}" unavailable to staff AI tools`,
        ) as AiApiOperationResponse<T>
      }
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
      const methodMetadata = extractMethodMetadata(mod.metadata, method)
      const routeFeatures = methodMetadata?.requireFeatures ?? []
      const isMutation = MUTATION_METHODS.has(method)

      if (isMutation && routeFeatures.length === 0 && !request.allowFeaturelessMutation) {
        return failure(
          403,
          `Mutation route ${method} ${path} declares no requiredFeatures; refusing to call without allowFeaturelessMutation opt-in`,
        ) as AiApiOperationResponse<T>
      }

      const toolFeatures = ctx.tool.requiredFeatures ?? []
      if (routeFeatures.length > 0 && !await checkFeatureSetsWithLegacy(
        routeFeatures,
        methodMetadata?.legacyRequireFeatures,
        (features) => hasAllFeatures(toolFeatures, features),
      )) {
        return failure(
          403,
          `AI tool "${ctx.tool.name}" requiredFeatures do not cover route ${method} ${path} requiredFeatures`,
          { toolFeatures, routeFeatures },
        ) as AiApiOperationResponse<T>
      }

<<<<<<< HEAD
      attachTrustedAuthContext(syntheticRequest, buildAuthEnvelope(ctx))
=======
      const envelope = buildAuthEnvelope(ctx, ctx.principalApiKeyId)
      let effectiveOrganizationId: string | null = envelope.auth?.orgId ?? null

      if (routeFeatures.length > 0) {
        const { auth } = envelope
        if (!auth) return failure(401, 'Unauthorized') as AiApiOperationResponse<T>
        try {
          const scopeService = ctx.container.resolve<FeatureReadAuthorization>('organizationScopeService')
          const allowed = await scopeService.authorizeFeatureRead({
            auth,
            request: syntheticRequest,
            requiredFeatures: routeFeatures,
            ...(methodMetadata?.legacyRequireFeatures?.length
              ? { legacyFeatureSets: methodMetadata.legacyRequireFeatures }
              : {}),
          })
          if (!allowed) return failure(403, 'Forbidden') as AiApiOperationResponse<T>
          if (typeof scopeService.resolveForRequest === 'function') {
            const resolvedScope = await scopeService.resolveForRequest({
              auth,
              request: syntheticRequest,
            })
            if (isMutation && resolvedScope.selectionRejected) {
              return failure(403, 'Forbidden') as AiApiOperationResponse<T>
            }
            effectiveOrganizationId = resolvedScope.selectedId
              ?? (auth.orgId && (!Array.isArray(resolvedScope.allowedIds) || resolvedScope.allowedIds.includes(auth.orgId))
                ? auth.orgId
                : resolvedScope.allowedIds?.[0] ?? auth.orgId ?? null)
          }
        } catch (error) {
          reportTelemetryError(error, { module: 'shared', code: 'shared.ai_operation_scope_resolution_failed' })
          return failure(503, 'Service temporarily unavailable') as AiApiOperationResponse<T>
        }
      } else if (authMode !== false && !envelope.auth) {
        return failure(401, 'Unauthorized') as AiApiOperationResponse<T>
      }

      bindRouteFeatureContext(syntheticRequest, {
        requireFeatures: routeFeatures,
        effectiveOrganizationId,
      })
      attachTrustedAuthContext(syntheticRequest, envelope)
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

      const executeDispatch = async (): Promise<Response> => {
        const auth = envelope.auth
        const routePath = auth ? resolveApiInterceptorRoutePath(syntheticRequest) ?? '' : ''
        const requestInterceptors = auth && routePath.length > 0
          ? getApiInterceptorsForRoute(routePath, method, 'request')
              .filter((entry) => entry.interceptor.before || entry.interceptor.after)
          : []
        const interceptorRequest = auth && requestInterceptors.length > 0
          ? { method, url: syntheticRequest.url, headers: Object.fromEntries(syntheticRequest.headers.entries()) }
          : null
        let interceptorContext: Omit<InterceptorContext, 'metadata'> | null = null
        if (auth && interceptorRequest) {
          let userFeatures = ctx.isSuperAdmin ? ['*'] : [...(ctx.userFeatures ?? [])]
          if (requestInterceptors.some((entry) => entry.interceptor.features?.length)) {
            try {
              const rbac = ctx.container.resolve<{
                loadAcl(subject: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<{
                  isSuperAdmin?: boolean
                  features?: string[]
                }>
              }>('rbacService')
              const acl = await rbac.loadAcl(auth.sub, {
                tenantId: auth.tenantId ?? null,
                organizationId: effectiveOrganizationId ?? auth.orgId ?? null,
              })
              userFeatures = acl?.isSuperAdmin ? ['*'] : (acl?.features ?? [])
            } catch {
              // Fall back to caller features if rbacService is absent in minimal test containers.
            }
          }
          let em: InterceptorContext['em'] = {} as InterceptorContext['em']
          try {
            em = ctx.container.resolve<InterceptorContext['em']>('em')
          } catch {
            // Optional in minimal test containers.
          }
          interceptorContext = {
            auth,
            routePattern: match.route.path,
            userId: auth.sub,
            tenantId: auth.tenantId ?? '',
            organizationId: effectiveOrganizationId ?? auth.orgId ?? '',
            effectiveOrganizationId: getRouteFeatureContext(syntheticRequest)?.effectiveOrganizationId ?? effectiveOrganizationId,
            requireFeatures: getRouteFeatureContext(syntheticRequest)?.requireFeatures ?? routeFeatures,
            em,
            container: ctx.container,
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
            return new Response(JSON.stringify(admission.body), {
              status: admission.statusCode,
              headers: { 'content-type': 'application/json' },
            })
          }
        }
        const handlerResponse = await runWithCacheTenant(
          auth?.tenantId ?? null,
          () => handler(syntheticRequest, { params: match.params }),
        )
        if (interceptorRequest && interceptorContext && requestInterceptors.some((entry) => entry.interceptor.after)) {
          return runRequestScopeAfterInterceptors({
            response: handlerResponse,
            routePath,
            method,
            request: interceptorRequest,
            context: interceptorContext,
          })
        }
        return handlerResponse
      }

      let response: Response
      try {
        const tenantId = envelope.auth?.tenantId ?? null
        response = authMode === false
          ? await executeDispatch()
          : await runWithDatabaseExecutionContext(
              tenantId
                ? { kind: 'tenant', tenantId, source: 'api', operation: `${method} ${match.route.path}` }
                : { kind: 'identity', tenantId: null, source: 'identity', operation: `${method} ${match.route.path}` },
              executeDispatch,
            )
      } catch (error) {
        if (isCrudHttpError(error)) {
          const normalized = normalizeError(error.body)
          return failure(error.status, normalized.error, normalized.details) as AiApiOperationResponse<T>
        }
        const message = error instanceof Error ? error.message : 'Route handler threw'
        return failure(500, message) as AiApiOperationResponse<T>
      }

      const status = response.status
      const body = await readResponseBody(response)
      if (status >= 200 && status < 300) {
        return {
          success: true,
          statusCode: status,
          data: body as T,
        }
      }
      const normalized = normalizeError(body)
      return {
        success: false,
        statusCode: status,
        error: normalized.error,
        ...(normalized.details !== undefined ? { details: normalized.details } : {}),
      }
    },
  }
}

async function defaultLoadApiRoutes(): Promise<ApiRouteManifestEntry[]> {
  const registered = getApiRouteManifests()
  if (registered.length === 0) {
    throw new Error(
      'No API route manifest registered. Call registerApiRouteManifests(...) at app bootstrap or pass apiRoutes/loadApiRoutes to createAiApiOperationRunner.',
    )
  }
  return registered
}
