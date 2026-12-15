import type { CrudFormSectionCapabilityProviderFact } from '../../modules/form-section-facts'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ParsedExtensionHeaders } from '../umes/extension-headers'
import type { AuthContext } from '../auth/server'
import type { RowAccessTerm } from '../access/types'

export type ApiInterceptorMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type ApiInterceptorScope = 'route' | 'request'
export type InterceptorResponseKind = 'json' | 'stream' | 'other'

export type InterceptorRequest = {
  method: ApiInterceptorMethod
  url: string
  body?: Record<string, unknown>
  query?: Record<string, unknown>
  headers: Record<string, string>
}

export type InterceptorResponse = {
  statusCode: number
  body: Record<string, unknown>
  headers: Record<string, string>
}

export type InterceptorContext = {
  userId: string
  /**
   * Organization the request is scoped to, or `''` when no single organization is in
   * scope (for example an API key created for all organizations). The empty string is
   * a "no organization" sentinel kept for type compatibility, never an id: check it for
   * truthiness (`context.organizationId || null`) before binding it to a uuid column or
   * a decryption scope. `?? null` does not catch it.
   */
  organizationId: string
  /** Organizations in the request read scope. Null means tenant-wide, undefined means not supplied. */
  organizationIds?: readonly string[] | null
  /**
   * Organization the dispatcher resolved for the route's feature check (the explicit
   * effective organization when an `rbacService.resolveEffectiveOrganization` override is
   * registered). Null when the route declares no `requireFeatures`; undefined when not supplied.
   * Does not change the meaning of `organizationId`.
   */
  effectiveOrganizationId?: string | null
  /**
   * Request-scope interceptors only: the `requireFeatures` the matched route declares for the
   * request method (empty when it declares none). Undefined when not supplied.
   */
  requireFeatures?: readonly string[]
  /** Tenant the request is scoped to, or `''` when the caller has none. Same sentinel rule as `organizationId`. */
  tenantId: string
  em: EntityManager
  container: AwilixContainer
  userFeatures?: string[]
  metadata?: Record<string, unknown>
  extensionHeaders?: ParsedExtensionHeaders
  auth?: AuthContext
  routePattern?: string
  /**
   * Set for request-scope `after` hooks only. `json` responses can be rewritten; `stream` and
   * `other` responses pass through untouched and the hook result is ignored.
   */
  responseKind?: InterceptorResponseKind
}

export type InterceptorBeforeResult = {
  ok: boolean
  body?: Record<string, unknown>
  query?: Record<string, unknown>
  headers?: Record<string, string>
  message?: string
  statusCode?: number
  /**
   * Stable machine-readable code for a rejection (`ok: false`), for example
   * `ACCESS_SCOPE_WRITE_DENIED`. Returned as `code` in the JSON error body next to `error`.
   * Ignored when `ok` is true.
   */
  code?: string
  /**
   * Route-scope `before` hooks on a `makeCrudRoute` GET only: row-access terms ANDed with the
   * `accessScopeQueryHook` decision for the list entity (list pages, exports and `?id=` reads
   * through the list handler). They can only narrow; with no hook registered they still apply;
   * an empty array changes nothing. Terms from several interceptors are concatenated.
   * Request-scope hooks must not return them.
   */
  accessTerms?: RowAccessTerm[]
  metadata?: Record<string, unknown>
}

export type InterceptorAfterResult = {
  merge?: Record<string, unknown>
  replace?: Record<string, unknown>
  /**
   * Response headers to add or overwrite. Merged over the headers the route seeded, in
   * execution order, so the LAST interceptor to run wins a collision — the same precedence the
   * body `merge` already follows. Note interceptors run in descending `priority`, so the
   * lowest-priority entry is the one that wins.
   *
   * Names are matched case-insensitively: the runner lower-cases every name before merging, so
   * `X-Foo` and `x-foo` are one header and the last writer wins. Without that they would survive
   * as two object keys and `new Headers()` would APPEND them (`x-foo: a, b`) instead.
   *
   * A name that is not an RFC 9110 token, or a value containing NUL/CR/LF or a code point above
   * U+00FF, fails the response with the runner's attributed 500 rather than throwing unattributed
   * inside `new Headers()` at whichever call site builds the response.
   */
  headers?: Record<string, string>
  /**
   * Request-scope `after` hooks only: replaces the response status (200-599), for example 404
   * together with `replace: { error: 'Not found' }`. A non-2xx status ends the chain.
   * Route-scope runners ignore it.
   */
  statusCode?: number
}

export type ApiInterceptorMatchInput = {
  path: string
  method: ApiInterceptorMethod
  scope: ApiInterceptorScope
}

export type ApiInterceptor = {
  id: string

  crudFormSectionCapabilities?: readonly CrudFormSectionCapabilityProviderFact[]
  targetRoute: string
  /**
   * Optional dynamic matcher evaluated after `targetRoute`, `methods` and `scope` match. When it
   * returns false the interceptor is skipped for that request: neither `before` nor `after`
   * runs, and a request-scope `after` does not make the dispatcher read the response body.
   * Must be synchronous and cheap; a thrown error fails the request.
   */
  matches?: (input: ApiInterceptorMatchInput) => boolean
  scope?: ApiInterceptorScope
  methods: ApiInterceptorMethod[]
  priority?: number
  features?: string[]
  timeoutMs?: number
  before?: (request: InterceptorRequest, context: InterceptorContext) => Promise<InterceptorBeforeResult>
  after?: (
    request: InterceptorRequest,
    response: InterceptorResponse,
    context: InterceptorContext,
  ) => Promise<InterceptorAfterResult>
}

export type ApiInterceptorRegistryEntry = {
  moduleId: string
  interceptor: ApiInterceptor
  moduleOrder: number
  interceptorOrder: number
}
