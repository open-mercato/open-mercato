export type PortalMfaRedirectCandidate = {
  mfa_required?: unknown
  redirect?: unknown
} | null | undefined

const CONTROL_OR_WHITESPACE = /[\u0000- \u007f]/
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i
const SLUGLESS_PORTAL_PREFIX = '/portal/'

function hasDotSegment(pathname: string): boolean {
  return pathname.split('/').some((segment) => DOT_SEGMENT.test(segment))
}

function isUnderPortalRoot(value: string, orgSlug: string): boolean {
  const pathname = value.split(/[?#]/, 1)[0] ?? ''
  if (hasDotSegment(pathname)) return false
  const slugPrefix = `/${encodeURIComponent(orgSlug)}/portal/`
  return pathname.startsWith(slugPrefix) || pathname.startsWith(SLUGLESS_PORTAL_PREFIX)
}

export function isSafeRelativePortalPath(value: unknown, orgSlug?: string | null): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (!value.startsWith('/')) return false
  if (value.startsWith('//')) return false
  if (value.includes('\\')) return false
  if (CONTROL_OR_WHITESPACE.test(value)) return false
  if (typeof orgSlug === 'string' && orgSlug.length > 0) return isUnderPortalRoot(value, orgSlug)
  return true
}

export function resolveMfaRedirect(result: PortalMfaRedirectCandidate, orgSlug?: string | null): string | null {
  if (!result || typeof result !== 'object') return null
  if (result.mfa_required !== true) return null
  return isSafeRelativePortalPath(result.redirect, orgSlug) ? result.redirect : null
}
