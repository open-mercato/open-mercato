export const SESSION_COOKIE = 'customer_auth_token'
export const REFRESH_COOKIE = 'customer_session_token'

const API_PREFIX = '/api/ecommerce/storefront'

export type IncomingRequest = {
  host: string | null
  acceptLanguage: string | null
  sessionToken: string | null
}

export type StorefrontEnvironment = {
  apiUrl: string
  devStoreSlug: string | null
  /** Sent with sign-in on platform domains, where the host alone does not identify the tenant. */
  organizationId: string | null
}

export type StorefrontRequestOptions = {
  query?: URLSearchParams
  revalidate?: number
  tags?: string[]
}

export type StorefrontRequestInit = RequestInit & { next?: { revalidate: number; tags?: string[] } }

export class StorefrontApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`[internal] storefront API responded ${status}: ${code}`)
    this.name = 'StorefrontApiError'
    this.status = status
    this.code = code
  }
}

export function isStorefrontApiError(error: unknown): error is StorefrontApiError {
  return error instanceof StorefrontApiError
}

export function readEnvironment(env: Record<string, string | undefined> = process.env): StorefrontEnvironment {
  const devStoreSlug = env.STOREFRONT_DEV_STORE_SLUG?.trim()
  const organizationId = env.STOREFRONT_ORGANIZATION_ID?.trim()
  return {
    apiUrl: (env.STOREFRONT_API_URL?.trim() || 'http://localhost:3000').replace(/\/+$/, ''),
    devStoreSlug: devStoreSlug ? devStoreSlug : null,
    organizationId: organizationId ? organizationId : null,
  }
}

function primaryLanguage(acceptLanguage: string | null): string | null {
  const first = acceptLanguage?.split(',')[0]?.split(';')[0]?.trim()
  return first ? first : null
}

export function buildStorefrontRequest(
  path: string,
  incoming: IncomingRequest,
  environment: StorefrontEnvironment,
  options: StorefrontRequestOptions = {},
): { url: string; init: StorefrontRequestInit } {
  const query = new URLSearchParams(options.query)
  if (environment.devStoreSlug) query.set('storeSlug', environment.devStoreSlug)
  const queryString = query.toString()
  const url = `${environment.apiUrl}${API_PREFIX}${path}${queryString ? `?${queryString}` : ''}`

  const headers: Record<string, string> = { Accept: 'application/json' }
  if (incoming.host) {
    headers.Host = incoming.host
    headers['X-Forwarded-Host'] = incoming.host
  }
  const language = primaryLanguage(incoming.acceptLanguage)
  if (language) headers['Accept-Language'] = language

  if (incoming.sessionToken) {
    headers.Cookie = `${SESSION_COOKIE}=${incoming.sessionToken}`
    return { url, init: { headers, cache: 'no-store' } }
  }
  return {
    url,
    init: { headers, next: { revalidate: options.revalidate ?? 30, tags: options.tags } },
  }
}

export const CART_TOKEN_HEADER = 'X-Cart-Token'
export const OPTIMISTIC_LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

const CART_PREFIX = '/api/cart/current'

export type CartRequestOptions = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  cartToken: string | null
  body?: unknown
  expectedUpdatedAt?: string | null
  idempotencyKey?: string | null
}

/** Cart routes identify the cart only by the `X-Cart-Token` header and are never cached. */
export function buildCartRequest(
  path: string,
  incoming: IncomingRequest,
  environment: StorefrontEnvironment,
  options: CartRequestOptions,
): { url: string; init: RequestInit } {
  const query = new URLSearchParams()
  if (environment.devStoreSlug) query.set('storeSlug', environment.devStoreSlug)
  const queryString = query.toString()
  const url = `${environment.apiUrl}${CART_PREFIX}${path}${queryString ? `?${queryString}` : ''}`

  const headers: Record<string, string> = { Accept: 'application/json' }
  if (incoming.host) {
    headers.Host = incoming.host
    headers['X-Forwarded-Host'] = incoming.host
  }
  const language = primaryLanguage(incoming.acceptLanguage)
  if (language) headers['Accept-Language'] = language
  if (incoming.sessionToken) headers.Cookie = `${SESSION_COOKIE}=${incoming.sessionToken}`
  if (options.cartToken) headers[CART_TOKEN_HEADER] = options.cartToken
  if (options.expectedUpdatedAt) headers[OPTIMISTIC_LOCK_HEADER] = options.expectedUpdatedAt
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey

  const init: RequestInit = { method: options.method, headers, cache: 'no-store' }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  return { url, init }
}

const ACCOUNT_PREFIX = '/api/customer_accounts'

export type AccountRequestOptions = {
  method: 'GET' | 'POST' | 'PUT'
  body?: unknown
  refreshToken?: string | null
}

/** Customer account routes: never cached, the session travels as cookies. */
export function buildAccountRequest(
  path: string,
  incoming: IncomingRequest,
  environment: StorefrontEnvironment,
  options: AccountRequestOptions,
): { url: string; init: RequestInit } {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (incoming.host) {
    headers.Host = incoming.host
    headers['X-Forwarded-Host'] = incoming.host
  }
  const language = primaryLanguage(incoming.acceptLanguage)
  if (language) headers['Accept-Language'] = language
  const cookies = [
    incoming.sessionToken ? `${SESSION_COOKIE}=${incoming.sessionToken}` : null,
    options.refreshToken ? `${REFRESH_COOKIE}=${options.refreshToken}` : null,
  ].filter(Boolean)
  if (cookies.length) headers.Cookie = cookies.join('; ')
  const init: RequestInit = { method: options.method, headers, cache: 'no-store' }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  return { url: `${environment.apiUrl}${ACCOUNT_PREFIX}${path}`, init }
}

export type SessionCookie = { name: string; value: string; maxAge: number | null }

/** Reads the two session cookies out of the API's `Set-Cookie` headers so they can be set again on the storefront's own host. */
export function parseSessionCookies(setCookieHeaders: string[]): SessionCookie[] {
  const wanted = new Set([SESSION_COOKIE, REFRESH_COOKIE])
  const found: SessionCookie[] = []
  for (const header of setCookieHeaders) {
    const [pair, ...attributes] = header.split(';')
    const separator = pair.indexOf('=')
    if (separator < 1) continue
    const name = pair.slice(0, separator).trim()
    const value = pair.slice(separator + 1).trim()
    if (!wanted.has(name) || !value) continue
    const maxAgeAttribute = attributes.map((attribute) => attribute.trim()).find((attribute) => attribute.toLowerCase().startsWith('max-age='))
    const maxAge = maxAgeAttribute ? Number(maxAgeAttribute.slice('max-age='.length)) : null
    found.push({ name, value, maxAge: maxAge !== null && Number.isFinite(maxAge) && maxAge > 0 ? maxAge : null })
  }
  return found
}

export type SessionCookieOptions = { httpOnly: true; sameSite: 'lax'; secure: boolean; path: '/'; maxAge?: number }

/** The storefront sets the session cookies on its own host with the lifetime the API gave them. */
export function sessionCookieOptions(cookie: SessionCookie, production: boolean = process.env.NODE_ENV === 'production'): SessionCookieOptions {
  return { httpOnly: true, sameSite: 'lax', secure: production, path: '/', ...(cookie.maxAge ? { maxAge: cookie.maxAge } : {}) }
}

const SAFE_NEXT_ORIGIN = 'https://storefront.invalid'

/** Only same-site paths are accepted as a return address after sign-in. */
export function safeNextPath(raw: string | null | undefined, fallback = '/account'): string {
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw) || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || raw.includes('://')) {
    return fallback
  }
  try {
    const base = new URL(SAFE_NEXT_ORIGIN)
    const resolved = new URL(raw, base)
    if (resolved.origin !== base.origin || !resolved.pathname.startsWith('/') || resolved.pathname.includes('//')) {
      return fallback
    }
    const decodedPathname = decodeURIComponent(resolved.pathname)
    if (/[\u0000-\u001f\u007f]/.test(decodedPathname) || decodedPathname.includes('\\') || decodedPathname.includes('//')) {
      return fallback
    }
    const decodedResolved = new URL(decodedPathname, base)
    if (decodedResolved.origin !== base.origin || !decodedResolved.pathname.startsWith('/') || decodedResolved.pathname.includes('//')) {
      return fallback
    }
    return resolved.pathname + resolved.search + resolved.hash
  } catch {
    return fallback
  }
}

export async function readStorefrontResponse<T>(response: Response): Promise<T> {
  if (response.ok) return (await response.json()) as T
  let code = 'unknown_error'
  try {
    const body = (await response.json()) as { error?: unknown }
    if (typeof body.error === 'string') code = body.error
  } catch {
    code = 'unreadable_error'
  }
  throw new StorefrontApiError(response.status, code)
}

const ATTACHMENT_FILE = /^\/api\/attachments\/file\/([0-9a-f-]{36})$/i
const ATTACHMENT_IMAGE = /^\/api\/attachments\/image\//i

/**
 * Absolute media address. With `width`, attachment photos are asked for at that width instead of the uploaded size:
 * the image route resizes, the file route does not, so a file address is moved to the image route.
 */
export function resolveMediaUrl(url: string | null, environment: StorefrontEnvironment, width?: number): string | null {
  if (!url) return null
  if (/^https?:\/\//i.test(url)) return url
  let path = url.startsWith('/') ? url : `/${url}`
  if (width) {
    const file = ATTACHMENT_FILE.exec(path)
    if (file) path = `/api/attachments/image/${file[1]}`
    if (ATTACHMENT_IMAGE.test(path)) path = `${path}${path.includes('?') ? '&' : '?'}width=${width}`
  }
  return `${environment.apiUrl}${path}`
}
