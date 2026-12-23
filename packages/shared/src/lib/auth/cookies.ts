export const SESSION_COOKIE_PREFIX_ENV = 'OM_SESSION_COOKIE_PREFIX'

export const STAFF_AUTH_COOKIE_NAME = 'auth_token'
export const STAFF_SESSION_COOKIE_NAME = 'session_token'
export const CUSTOMER_AUTH_COOKIE_NAME = 'customer_auth_token'
export const CUSTOMER_SESSION_COOKIE_NAME = 'customer_session_token'

export type SessionCookiePrefix = '' | '__Host-' | '__Secure-'

export type SessionCookieBaseName =
  | typeof STAFF_AUTH_COOKIE_NAME
  | typeof STAFF_SESSION_COOKIE_NAME
  | typeof CUSTOMER_AUTH_COOKIE_NAME
  | typeof CUSTOMER_SESSION_COOKIE_NAME

export type SessionCookieOptions = {
  httpOnly: boolean
  path: string
  sameSite: 'lax' | 'strict' | 'none'
  secure: boolean
  maxAge?: number
  expires?: Date
}

export type UniqueCookieReadResult =
  | { status: 'missing' }
  | { status: 'duplicate' }
  | { status: 'present'; value: string; rawValue: string }

export type CookieStoreLike = {
  get: (name: string) => { value: string } | undefined
  getAll?: (name: string) => Array<{ name?: string; value: string }>
}

const ALL_SESSION_COOKIE_BASES: readonly SessionCookieBaseName[] = [
  STAFF_AUTH_COOKIE_NAME,
  STAFF_SESSION_COOKIE_NAME,
  CUSTOMER_AUTH_COOKIE_NAME,
  CUSTOMER_SESSION_COOKIE_NAME,
]

export function resolveSessionCookiePrefix(
  env: NodeJS.ProcessEnv = process.env,
): SessionCookiePrefix {
  const raw = env[SESSION_COOKIE_PREFIX_ENV]?.trim() ?? ''
  if (raw === '' || raw === '__Host-' || raw === '__Secure-') {
    return raw
  }
  throw new Error(
    `[internal] Invalid ${SESSION_COOKIE_PREFIX_ENV} value "${raw}". Expected "", "__Host-", or "__Secure-".`,
  )
}

export function getSessionCookieName(
  baseName: SessionCookieBaseName,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${resolveSessionCookiePrefix(env)}${baseName}`
}

export function getStaffAuthCookieName(env: NodeJS.ProcessEnv = process.env): string {
  return getSessionCookieName(STAFF_AUTH_COOKIE_NAME, env)
}

export function getStaffSessionCookieName(env: NodeJS.ProcessEnv = process.env): string {
  return getSessionCookieName(STAFF_SESSION_COOKIE_NAME, env)
}

export function getCustomerAuthCookieName(env: NodeJS.ProcessEnv = process.env): string {
  return getSessionCookieName(CUSTOMER_AUTH_COOKIE_NAME, env)
}

export function getCustomerSessionCookieName(env: NodeJS.ProcessEnv = process.env): string {
  return getSessionCookieName(CUSTOMER_SESSION_COOKIE_NAME, env)
}

export function shouldUseSecureSessionCookie(
  env: NodeJS.ProcessEnv = process.env,
  fallbackSecure?: boolean,
): boolean {
  if (resolveSessionCookiePrefix(env) !== '') {
    return true
  }
  return fallbackSecure ?? env.NODE_ENV === 'production'
}

export function buildSessionCookieOptions(
  overrides: Partial<SessionCookieOptions> = {},
  env: NodeJS.ProcessEnv = process.env,
): SessionCookieOptions {
  const prefix = resolveSessionCookiePrefix(env)
  const secure = prefix !== '' ? true : (overrides.secure ?? env.NODE_ENV === 'production')
  const path = prefix === '__Host-' ? '/' : (overrides.path ?? '/')
  return {
    httpOnly: overrides.httpOnly ?? true,
    sameSite: overrides.sameSite ?? 'lax',
    ...overrides,
    path,
    secure,
  }
}

export function buildClearSessionCookieOptions(
  overrides: Partial<SessionCookieOptions> = {},
  env: NodeJS.ProcessEnv = process.env,
): SessionCookieOptions {
  return buildSessionCookieOptions({ ...overrides, maxAge: 0 }, env)
}

export function readAllRawCookiesFromHeader(
  header: string | null | undefined,
  name: string,
): string[] {
  if (!header) return []
  const values: string[] = []
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eqIndex = trimmed.indexOf('=')
    if (eqIndex <= 0) continue
    if (trimmed.slice(0, eqIndex).trim() === name) {
      values.push(trimmed.slice(eqIndex + 1))
    }
  }
  return values
}

export function readUniqueCookieFromHeader(
  header: string | null | undefined,
  name: string,
  options?: { decodeFallback?: 'raw' | 'null' },
): UniqueCookieReadResult {
  const rawValues = readAllRawCookiesFromHeader(header, name)
  if (rawValues.length === 0) return { status: 'missing' }
  if (rawValues.length > 1) return { status: 'duplicate' }
  const rawValue = rawValues[0]
  if (!rawValue) return { status: 'missing' }
  let value: string
  try {
    value = decodeURIComponent(rawValue)
  } catch {
    if (options?.decodeFallback === 'null') return { status: 'missing' }
    value = rawValue
  }
  if (!value) return { status: 'missing' }
  return { status: 'present', value, rawValue }
}

export function readUniqueSessionCookieFromHeader(
  header: string | null | undefined,
  baseName: SessionCookieBaseName,
  options?: { env?: NodeJS.ProcessEnv; decodeFallback?: 'raw' | 'null' },
): UniqueCookieReadResult {
  const name = getSessionCookieName(baseName, options?.env)
  return readUniqueCookieFromHeader(header, name, { decodeFallback: options?.decodeFallback })
}

export function readUniqueSessionCookieFromStore(
  store: CookieStoreLike,
  baseName: SessionCookieBaseName,
  env: NodeJS.ProcessEnv = process.env,
): UniqueCookieReadResult {
  const name = getSessionCookieName(baseName, env)
  if (typeof store.getAll === 'function') {
    const matches = store
      .getAll(name)
      .filter((entry) => entry && (entry.name === undefined || entry.name === name))
    if (matches.length === 0) return { status: 'missing' }
    if (matches.length > 1) return { status: 'duplicate' }
    const value = matches[0]?.value
    if (!value) return { status: 'missing' }
    return { status: 'present', value, rawValue: value }
  }
  const value = store.get(name)?.value
  if (!value) return { status: 'missing' }
  return { status: 'present', value, rawValue: value }
}

export function hasSessionCookieInHeader(
  header: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!header) return false
  for (const baseName of ALL_SESSION_COOKIE_BASES) {
    const values = readAllRawCookiesFromHeader(header, getSessionCookieName(baseName, env))
    if (values.some((value) => value.length > 0)) return true
  }
  return false
}
