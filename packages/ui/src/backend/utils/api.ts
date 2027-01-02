"use client"
// Simple fetch wrapper that redirects to session refresh on 401 (Unauthorized)
// Used across UI data utilities to avoid duplication.
import { flash } from '../FlashMessages'
import { deserializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { getOperationStorageKey, pushOperation } from '../operations/store'
import { pushPartialIndexWarning } from '../indexes/store'
import { createScopedHeaderStack } from './scopedHeaderStack'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { TranslateFn, TranslateParams } from '@open-mercato/shared/lib/i18n/context'
import { translateWithFallback } from '@open-mercato/shared/lib/i18n/translate'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { stripBasePath, withBasePath } from '@open-mercato/shared/lib/url/basePath'

const logger = createLogger('ui').child({ component: 'apiFetch' })

const fallbackAuthNoticeTranslator: TranslateFn = (key) => key
let authNoticeTranslator: TranslateFn | null = null

/**
 * Register the active i18n translator for the session-expired and
 * access-denied flash banners, which fire outside React. Returns a cleanup
 * that unregisters it unless another translator replaced it meanwhile.
 */
export function registerAuthNoticeTranslator(translate: TranslateFn): () => void {
  authNoticeTranslator = translate
  return () => {
    if (authNoticeTranslator === translate) authNoticeTranslator = null
  }
}

function translateAuthNotice(key: string, fallback: string, params?: TranslateParams): string {
  return translateWithFallback(authNoticeTranslator ?? fallbackAuthNoticeTranslator, key, fallback, params)
}

const scopedHeaders = createScopedHeaderStack()

export type ApiRequestHeaderProviderContext = {
  input: RequestInfo | URL
  init?: RequestInit
}

export type ApiRequestHeaderProvider = (context: ApiRequestHeaderProviderContext) => Record<string, string> | null | undefined

const apiRequestHeaderProviders = new Map<string, ApiRequestHeaderProvider>()

/**
 * Register a module-level provider of extra request headers for every `apiFetch` call
 * (for example the explicit effective organization of the current page). Providers are
 * composed after the scoped header stack, so scoped headers and explicit request headers
 * win on conflict. Returns a cleanup that unregisters it unless another provider replaced
 * the same id meanwhile.
 */
export function registerApiRequestHeaderProvider(id: string, provider: ApiRequestHeaderProvider): () => void {
  apiRequestHeaderProviders.set(id, provider)
  return () => {
    if (apiRequestHeaderProviders.get(id) === provider) apiRequestHeaderProviders.delete(id)
  }
}

function resolveProvidedHeaders(context: ApiRequestHeaderProviderContext): Record<string, string> {
  if (apiRequestHeaderProviders.size === 0) return {}
  const provided: Record<string, string> = {}
  for (const provider of apiRequestHeaderProviders.values()) {
    let headers: Record<string, string> | null | undefined = null
    try {
      headers = provider(context)
    } catch (error) {
      logger.warn('Request header provider failed', { err: error })
      continue
    }
    if (!headers) continue
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === 'string') provided[key.toLowerCase()] = value
    }
  }
  return provided
}

function composeRequestHeaders(
  scoped: Record<string, string>,
  provided: Record<string, string>,
): Record<string, string> {
  if (Object.keys(provided).length === 0) return scoped
  const composed: Record<string, string> = { ...provided }
  for (const [key, value] of Object.entries(scoped)) composed[key.toLowerCase()] = value
  return composed
}

function mergeHeaders(base: HeadersInit | undefined, scoped: Record<string, string>): Headers {
  const headers = new Headers(base ?? {})
  for (const [key, value] of Object.entries(scoped)) {
    if (headers.has(key)) continue
    headers.set(key, value)
  }
  return headers
}

function readRedirectOverride(headers: Headers, headerName: string): boolean {
  return headers.get(headerName) === '0'
}

function isBrowserWithHost(): boolean {
  return typeof window !== 'undefined' && Boolean(window.location?.host)
}

function isSameOriginRequest(input: RequestInfo | URL): boolean {
  if (typeof window === 'undefined') return false
  const host = window.location?.host
  if (!host) return false
  let urlString: string
  if (typeof input === 'string') urlString = input
  else if (input instanceof URL) urlString = input.toString()
  else if (typeof Request !== 'undefined' && input instanceof Request) urlString = input.url
  else return false
  const origin = window.location.origin
  const hasOrigin = Boolean(origin && origin !== 'null')
  const base = window.location.href || (hasOrigin ? origin : '')
  try {
    const resolved = base ? new URL(urlString, base) : new URL(urlString)
    return hasOrigin ? resolved.origin === origin : resolved.host === host
  } catch {
    return false
  }
}

export async function withScopedApiHeaders<T>(headers: Record<string, string>, run: () => Promise<T>): Promise<T> {
  return scopedHeaders.withScopedHeaders(headers, run)
}

function readPathname(): string {
  return typeof window !== 'undefined' ? stripBasePath(window.location?.pathname ?? '') : ''
}

function applyBasePathToInput(input: RequestInfo | URL): RequestInfo | URL {
  return typeof input === 'string' ? withBasePath(input) : input
}

// `/start` is the anonymous landing/dashboard page and, like `/login`, runs a
// background auth-probe whose 401 is expected for a logged-out visitor — not a
// real session problem worth surfacing (see GH #6159).
function isLoginPathname(pathname: string): boolean {
  return pathname.startsWith('/login') || pathname.startsWith('/start')
}

function isPortalPathname(pathname: string): boolean {
  return /\/[^/]+\/portal(\/|$)/.test(pathname)
}

export class UnauthorizedError extends Error {
  readonly status = 401
  constructor(message = 'Unauthorized') {
    super(message)
    this.name = 'UnauthorizedError'
  }
}

const SESSION_REFRESH_ATTEMPT_KEY_PREFIX = 'om:session-refresh-attempt:'
const SESSION_REFRESH_COOLDOWN_MS = 10_000

// A genuinely expired session redirects once per target, then goes quiet: the
// refresh always succeeds (the session cookie is fine), bounces back to the
// same URL, and re-triggers the same 401 for any non-session cause — without
// this guard that bounce repeats forever (GH #5186).
function recentlyAttemptedSessionRefresh(target: string): boolean {
  try {
    const raw = window.sessionStorage.getItem(SESSION_REFRESH_ATTEMPT_KEY_PREFIX + target)
    if (!raw) return false
    const attemptedAt = Number(raw)
    return Number.isFinite(attemptedAt) && Date.now() - attemptedAt < SESSION_REFRESH_COOLDOWN_MS
  } catch {
    return false
  }
}

function recordSessionRefreshAttempt(target: string): void {
  try {
    window.sessionStorage.setItem(SESSION_REFRESH_ATTEMPT_KEY_PREFIX + target, String(Date.now()))
  } catch {
    // no-op
  }
}

export function redirectToSessionRefresh() {
  if (typeof window === 'undefined') return
  const appPathname = stripBasePath(window.location.pathname)
  const current = appPathname + window.location.search
  // Avoid redirect loops if already on an auth/session route
  if (appPathname.startsWith('/api/auth')) return
  // Portal routes have their own customer auth — never redirect to staff login
  if (/\/[^/]+\/portal(\/|$)/.test(appPathname)) return
  if (recentlyAttemptedSessionRefresh(current)) return
  recordSessionRefreshAttempt(current)
  try {
    flash(translateAuthNotice('ui.auth.sessionExpired', 'Session expired. Redirecting to sign in…'), 'warning')
    setTimeout(() => {
      window.location.href = withBasePath(`/api/auth/session/refresh?redirect=${encodeURIComponent(current)}`)
    }, 20)
  } catch {
    // no-op
  }
}

export class ForbiddenError extends Error {
  readonly status = 403
  readonly requiredFeatures: string[] | null
  readonly requiredRoles: string[] | null

  constructor(
    message = 'Forbidden',
    options?: { requiredFeatures?: string[] | null; requiredRoles?: string[] | null },
  ) {
    super(message)
    this.name = 'ForbiddenError'
    this.requiredFeatures = options?.requiredFeatures?.length ? [...options.requiredFeatures] : null
    this.requiredRoles = options?.requiredRoles?.length ? [...options.requiredRoles] : null
  }
}

let DEFAULT_FORBIDDEN_ROLES: string[] = ['admin']

export function setAuthRedirectConfig(cfg: { defaultForbiddenRoles?: readonly string[] }) {
  if (cfg?.defaultForbiddenRoles && cfg.defaultForbiddenRoles.length) {
    DEFAULT_FORBIDDEN_ROLES = [...cfg.defaultForbiddenRoles].map(String)
  }
}

function formatForbiddenAccessMessage(options?: { requiredRoles?: string[] | null; requiredFeatures?: string[] | null }): string {
  const features = options?.requiredFeatures?.filter(Boolean) ?? []
  const roles = options?.requiredRoles?.filter(Boolean) ?? []
  const effectiveRoles = roles.length ? roles : DEFAULT_FORBIDDEN_ROLES.filter(Boolean)
  if (features.length) {
    return translateAuthNotice(
      'ui.auth.accessDenied.missingFeatures',
      'Access denied: you are missing the required permission "{features}". Contact your administrator.',
      { features: features.join(', ') },
    )
  }
  if (effectiveRoles.length) {
    return translateAuthNotice(
      'ui.auth.accessDenied.requiredRoles',
      'Access denied: this area requires the role "{roles}". Contact your administrator.',
      { roles: effectiveRoles.join(', ') },
    )
  }
  return translateAuthNotice('ui.auth.accessDenied.generic', 'Access denied: you do not have permission to perform this action.')
}

/**
 * Signal a forbidden access attempt for an authenticated user via a flash banner.
 *
 * Authenticated 403 responses must never redirect to `/login` — that creates an
 * infinite loop because the login page detects the active session and bounces
 * the user back to the failing destination (see GH #2070). Pages that need an
 * inline banner should catch `ForbiddenError` and render `AccessDeniedMessage`
 * from `@open-mercato/ui/backend/detail`.
 */
export function notifyForbiddenAccess(options?: { requiredRoles?: string[] | null; requiredFeatures?: string[] | null }) {
  if (typeof window === 'undefined') return
  // Portal routes have their own customer auth — keep the existing no-op contract.
  if (isPortalPathname(readPathname())) return
  try {
    flash(formatForbiddenAccessMessage(options), 'warning')
  } catch {
    // no-op
  }
}

/**
 * @deprecated Renamed to {@link notifyForbiddenAccess}. The previous name
 * implied a `/login` redirect that no longer happens (see GH #2070). Kept as an
 * exported alias for one minor version so third-party module imports keep
 * building; update imports to `notifyForbiddenAccess`.
 */
export const redirectToForbiddenLogin = notifyForbiddenAccess

export async function apiFetch(
  input: RequestInfo | URL, init?: RequestInit, options?: { inheritScopedHeaders?: boolean },
): Promise<Response> {
  type FetchType = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  const originalFetch =
    typeof window !== 'undefined'
      ? (window as Window & { __omOriginalFetch?: FetchType }).__omOriginalFetch
      : undefined
  const fallbackFetch = (globalThis as typeof globalThis & { fetch?: FetchType }).fetch
  const baseFetch = originalFetch ?? fallbackFetch
  if (!baseFetch) {
    return new Response(
      JSON.stringify({ error: 'Fetch API is not available in this runtime' }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    )
  }
  const sameOrigin = isSameOriginRequest(input)
  const scoped = composeRequestHeaders(
    options?.inheritScopedHeaders === false ? {} : scopedHeaders.resolveScopedHeaders(),
    sameOrigin ? resolveProvidedHeaders({ input, init }) : {},
  )
  const baseInit: RequestInit = Object.keys(scoped).length
    ? { ...(init ?? {}), headers: mergeHeaders(init?.headers, scoped) }
    : init ?? {}
  // Only auto-inject credentials: 'include' for same-origin requests so cookies
  // round-trip across Next.js proxy.ts rewrites (custom-domain portal flows)
  // without leaking session cookies to third-party hosts.
  const mergedInit: RequestInit = baseInit.credentials
    ? baseInit
    : sameOrigin
      ? { ...baseInit, credentials: 'include' }
      : baseInit
  const requestHeaders = new Headers(mergedInit?.headers)
  const disableUnauthorizedRedirect = readRedirectOverride(requestHeaders, 'x-om-unauthorized-redirect')
  const disableForbiddenRedirect = readRedirectOverride(requestHeaders, 'x-om-forbidden-redirect')
  // Snapshot the pathname BEFORE the request is sent. A 401 for a request that
  // started on the login page must stay silent even when the response lands after
  // the post-login client-side navigation to /backend — otherwise the stale
  // pre-auth 401 raises a bogus "Session expired" banner right after signing in.
  const requestPathname = readPathname()
  const requestScopeVersion = getCurrentOrganizationScopeVersion()
  const operationOwner = getOperationStorageKey()
  const res = await baseFetch(applyBasePathToInput(input), mergedInit)
  // The session cookie is bound to this host, so a cross-origin 401/403 says
  // nothing about the staff session. Global `window.fetch` is routed through
  // here (QueryProvider), so hand third-party responses back untouched.
  if (!sameOrigin && isBrowserWithHost()) return res
  const responsePathname = readPathname()
  const onLoginPage = isLoginPathname(requestPathname) || isLoginPathname(responsePathname)
  const onPortalRoute = isPortalPathname(requestPathname) || isPortalPathname(responsePathname)
  if (res.status === 401) {
    // Trigger same redirect flow as protected pages
    // Skip for staff login page and all portal routes (portal has its own auth)
    if (!onLoginPage && !onPortalRoute && !disableUnauthorizedRedirect) {
      redirectToSessionRefresh()
      // Throw a typed error for callers that might still handle it
      throw new UnauthorizedError(await res.text().catch(() => 'Unauthorized'))
    }
    return res
  }
  if (res.status === 403) {
    // Try to read requiredRoles from JSON body; ignore if not JSON
    let roles: string[] | null = null
    let features: string[] | null = null
    let payload: unknown = null
    const aclData = await readJsonSafe<Record<string, unknown>>(res.clone(), null)
    if (aclData && typeof aclData === 'object') {
      if (Array.isArray(aclData.requiredRoles)) {
        roles = aclData.requiredRoles.map((r) => String(r))
      }
      if (Array.isArray(aclData.requiredFeatures)) {
        features = aclData.requiredFeatures.map((f) => String(f))
      }
      payload = aclData
    }
    // Only redirect if not already on login page or a portal route
    if (!onLoginPage && !onPortalRoute && !disableForbiddenRedirect) {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : (typeof Request !== 'undefined' && input instanceof Request)
              ? input.url
              : 'unknown'
      try {
        logger.warn('Forbidden response', {
          url: target,
          status: res.status,
          requiredRoles: roles,
          requiredFeatures: features,
          details: payload,
        })
      } catch {}
      const hasAclHints = Boolean((roles && roles.length) || (features && features.length))
      if (hasAclHints && requestScopeVersion === getCurrentOrganizationScopeVersion()) {
        notifyForbiddenAccess({ requiredRoles: roles, requiredFeatures: features })
      }
      let msg = 'Forbidden'
      if (aclData && typeof aclData === 'object') {
        if (typeof aclData.error === 'string') {
          msg = aclData.error
        } else if (typeof aclData.message === 'string') {
          msg = aclData.message
        }
      } else {
        msg = await res.clone().text().catch(() => 'Forbidden')
      }
      const errorMessage = hasAclHints
        ? formatForbiddenAccessMessage({ requiredRoles: roles, requiredFeatures: features })
        : msg
      throw new ForbiddenError(errorMessage, { requiredFeatures: features, requiredRoles: roles })
    }
    // If already on login, just return the response for the caller to handle
  }
  if (requestScopeVersion !== getCurrentOrganizationScopeVersion()) return res
  try {
    const header = res.headers.get('x-om-operation')
    const metadata = deserializeOperationMetadata(header)
    if (metadata && operationOwner && operationOwner === getOperationStorageKey()) pushOperation(metadata)
  } catch {
    // ignore malformed headers
  }
  try {
    const warningRaw = res.headers.get('x-om-partial-index')
    if (warningRaw) {
      const parsed = JSON.parse(warningRaw) as Record<string, unknown>
      if (parsed && typeof parsed === 'object' && parsed.type === 'partial_index') {
        const entity = typeof parsed.entity === 'string' ? parsed.entity : String(parsed.entity ?? '')
        if (entity) {
          const baseCount = typeof parsed.baseCount === 'number' ? parsed.baseCount : null
          const indexedCount = typeof parsed.indexedCount === 'number' ? parsed.indexedCount : null
          const scope = parsed.scope === 'global' ? 'global' : 'scoped'
          const entityLabel =
            typeof parsed.entityLabel === 'string' && parsed.entityLabel.trim()
              ? parsed.entityLabel.trim()
              : entity
          pushPartialIndexWarning({ entity, entityLabel, baseCount, indexedCount, scope })
        }
      }
    }
  } catch {
    // ignore malformed headers
  }
  return res
}
