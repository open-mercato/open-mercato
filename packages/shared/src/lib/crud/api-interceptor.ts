import type { CrudFormSectionCapabilityProviderFact } from '../../modules/form-section-facts'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ParsedExtensionHeaders } from '../umes/extension-headers'
import type { AuthContext } from '../auth/server'

export type ApiInterceptorMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
export type ApiInterceptorScope = 'route' | 'request'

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
  /** Tenant the request is scoped to, or `''` when the caller has none. Same sentinel rule as `organizationId`. */
  tenantId: string
  em: EntityManager
  container: AwilixContainer
  userFeatures?: string[]
  metadata?: Record<string, unknown>
  extensionHeaders?: ParsedExtensionHeaders
  auth?: AuthContext
  routePattern?: string
}

export type InterceptorBeforeResult = {
  ok: boolean
  body?: Record<string, unknown>
  query?: Record<string, unknown>
  headers?: Record<string, string>
  message?: string
  statusCode?: number
  metadata?: Record<string, unknown>
}

export type InterceptorAfterResult = {
  merge?: Record<string, unknown>
  replace?: Record<string, unknown>
  /**
   * Response headers to add or overwrite. Merged over the headers the route seeded, in
   * execution order, so the LAST interceptor to run wins a collision - the same precedence the
   * body `merge` already follows. Note interceptors run in descending `priority`, so the
   * lowest-priority entry is the one that wins.
   *
   * Names are matched case-insensitively: the runner lower-cases every name before merging, so
   * `X-Foo` and `x-foo` are one header and the last writer wins. Without that they would survive
   * as two object keys and `new Headers()` would APPEND them (`x-foo: a, b`) instead.
   *
   * A name that is not an RFC 9110 token, or a value containing NUL/CR/LF, fails the response
   * with the runner's attributed 500 rather than throwing unattributed inside `new Headers()`
   * at whichever call site builds the response.
   */
  headers?: Record<string, string>
}

export type ApiInterceptor = {
  id: string

  crudFormSectionCapabilities?: readonly CrudFormSectionCapabilityProviderFact[]
  targetRoute: string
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
