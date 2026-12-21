import type { AuthContext } from './server'

/**
 * True when the auth context carries the `isSuperAdmin` flag. The flag reaches callers
 * through the `AuthContext` index signature, not its declared shape. Kept dependency-free
 * so callers can use it without loading the request-auth runtime of `./server`.
 */
export function isSuperAdminAuth(auth: AuthContext | null | undefined): boolean {
  if (!auth) return false
  return (auth as Record<string, unknown>).isSuperAdmin === true
}
