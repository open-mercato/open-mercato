export type PortalMfaRedirectCandidate = {
  mfa_required?: unknown
  redirect?: unknown
} | null | undefined

const CONTROL_OR_WHITESPACE = /[\u0000- \u007f]/

export function isSafeRelativePortalPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (!value.startsWith('/')) return false
  if (value.startsWith('//')) return false
  if (value.includes('\\')) return false
  if (CONTROL_OR_WHITESPACE.test(value)) return false
  return true
}

export function resolveMfaRedirect(result: PortalMfaRedirectCandidate): string | null {
  if (!result || typeof result !== 'object') return null
  if (result.mfa_required !== true) return null
  return isSafeRelativePortalPath(result.redirect) ? result.redirect : null
}
