import type { AuthContext } from './server'

export const INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY = 'installationSuperAdminChecker' as const

/**
 * Module-decoupled contract for checking whether the caller is a live,
 * interactive installation superadmin (backed by `auth`'s
 * `isLiveInstallationSuperAdmin(em, auth)`).
 */
export type InstallationSuperAdminChecker = (auth: AuthContext | null | undefined) => Promise<boolean>

type ResolverLike = {
  hasRegistration?: (name: string) => boolean
  resolve: <T = unknown>(name: string) => T
}

/**
 * Resolves the live installation superadmin checker from DI and invokes it.
 * Fails closed (`false`) whenever the checker is unavailable or throws.
 */
export async function checkLiveInstallationSuperAdmin(
  container: ResolverLike | null | undefined,
  auth: AuthContext | null | undefined,
): Promise<boolean> {
  if (!container || !auth?.sub) return false
  try {
    if (typeof container.hasRegistration === 'function' && !container.hasRegistration(INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY)) {
      return false
    }
    const checker = container.resolve<InstallationSuperAdminChecker>(INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY)
    if (typeof checker !== 'function') return false
    return (await checker(auth)) === true
  } catch {
    return false
  }
}
