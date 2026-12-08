const PORTAL_RETURN_TO_PATTERN = /^\/[A-Za-z0-9._~/-]{1,512}$/
const PORTAL_ORG_SLUG_PATTERN = /^[A-Za-z0-9_-]{1,200}$/
const PORTAL_UNSAFE_SLUG_FALLBACK_HREF = '/'

export const PORTAL_RETURN_TO_PARAM = 'returnTo'

/**
 * Validates an organization slug before it is interpolated into a portal URL.
 * Directory slugs are `[a-z0-9_-]` (see `organizationCreateSchema`), so anything containing `/`, a backslash,
 * `%`, `:` or `.` is rejected to keep `/{orgSlug}/...` a same-origin path.
 */
export function sanitizePortalOrgSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return PORTAL_ORG_SLUG_PATTERN.test(value) ? value : null
}

/**
 * Validates a portal-relative return path (the part after `/{orgSlug}/portal`).
 * Returns the path when it is safe to prefix with `/{orgSlug}/portal`, otherwise `null`
 * (callers then fall back to the dashboard). Schemes and percent-encoded payloads are rejected
 * because `:` and `%` are not in the character whitelist.
 */
export function sanitizePortalReturnTo(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (!PORTAL_RETURN_TO_PATTERN.test(value)) return null
  if (value.includes('//') || value.includes('\\')) return null
  if (value.split('/').some((segment) => segment === '..')) return null
  if (value.startsWith('/login')) return null
  return value
}

export function extractPortalReturnTo(pathname: string, orgSlug: string): string | null {
  if (!orgSlug) return null
  const prefix = `/${orgSlug}/portal`
  if (!pathname.startsWith(`${prefix}/`)) return null
  return sanitizePortalReturnTo(pathname.slice(prefix.length))
}

export function buildPortalLoginHref(orgSlug: string, returnTo: string | null): string {
  const safeOrgSlug = sanitizePortalOrgSlug(orgSlug)
  if (!safeOrgSlug) return PORTAL_UNSAFE_SLUG_FALLBACK_HREF
  const loginPath = `/${safeOrgSlug}/portal/login`
  const safeReturnTo = sanitizePortalReturnTo(returnTo)
  if (!safeReturnTo) return loginPath
  return `${loginPath}?${PORTAL_RETURN_TO_PARAM}=${encodeURIComponent(safeReturnTo)}`
}

export function resolvePortalPostLoginHref(orgSlug: string, returnTo: unknown): string {
  const safeOrgSlug = sanitizePortalOrgSlug(orgSlug)
  if (!safeOrgSlug) return PORTAL_UNSAFE_SLUG_FALLBACK_HREF
  const safeReturnTo = sanitizePortalReturnTo(returnTo)
  return safeReturnTo ? `/${safeOrgSlug}/portal${safeReturnTo}` : `/${safeOrgSlug}/portal/dashboard`
}
