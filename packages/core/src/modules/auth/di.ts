import { asClass, asFunction } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  createRbacFallbackCache,
  isRbacDefaultCacheEnabled,
  resetRbacFallbackCache,
} from '@open-mercato/core/modules/auth/services/rbacDefaultCache'
import { DefaultAuthPrincipalService } from './services/principalService'
<<<<<<< HEAD
=======
import { USER_TIME_ZONE_LOOKUP_DI_KEY } from '@open-mercato/shared/lib/date-locale/types'
import { createUserTimeZoneLookup } from './lib/userTimeZone'
import { isLiveInstallationSuperAdmin } from './lib/installationSuperAdmin'
import { createAuthPrivacyHandler } from './lib/privacy'
import { createConsentLogService, type ConsentLogService } from './lib/consentLogService'
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))

export { resetRbacFallbackCache }

function resolveOptionalCache(container: AppContainer): CacheStrategy | undefined {
  try {
    return container.hasRegistration('cache')
      ? container.resolve<CacheStrategy>('cache')
      : undefined
  } catch {
    return undefined
  }
}

function resolveOptionalOrganizationHierarchyService(
  container: AppContainer,
): OrganizationHierarchyService | undefined {
  try {
    if (!container.hasRegistration('organizationHierarchyService')) return undefined
    const candidate = container.resolve<OrganizationHierarchyService>('organizationHierarchyService')
    return typeof candidate?.resolveAncestorIds === 'function' ? candidate : undefined
  } catch {
    return undefined
  }
}

export function register(container: AppContainer) {
  // Register or override core auth service
  container.register({ authService: asClass(AuthService).scoped() })
  container.register({
<<<<<<< HEAD
    authPrincipalService: asFunction(function authPrincipalServiceFactory(cradle: { em: EntityManager }) {
=======
    authService: asClass(AuthService).scoped(),
    authPrivacyHandler: asScopedService((scope) =>
      createAuthPrivacyHandler(
        scope.resolve<EntityManager>('em'),
        resolveOptionalCache(scope) ?? null,
        scope.hasRegistration('consentLogService')
          ? scope.resolve<ConsentLogService>('consentLogService')
          : null,
      ),
    ),
    consentLogService: asFunction(({ em }: { em: EntityManager }) => createConsentLogService(em)).scoped().proxy(),
    [INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY]: asScopedService((scope): InstallationSuperAdminChecker => {
      return (auth) => isLiveInstallationSuperAdmin(scope.resolve<EntityManager>('em'), auth)
    }),
    [databaseUsageRetentionProviderKey('auth')]: asValue(createAuthRetentionProvider()),
    [USER_TIME_ZONE_LOOKUP_DI_KEY]: asScopedService((scope) => createUserTimeZoneLookup(scope.resolve<EntityManager>('em'))),
  })
  // Password hashing (OM_PASSWORD_HASH). Resolves the process-wide hasher on every
  // resolution so a hasher swapped in with `setPasswordHasher()` is always the one returned.
  container.register({
    passwordHasher: asFunction(function passwordHasherFactory() {
      return getPasswordHasher()
    }),
  })
  container.register({
    authPrincipalService: asScopedService((container) => (asFunction(function authPrincipalServiceFactory(cradle: { em: EntityManager }) {
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
      return new DefaultAuthPrincipalService(
        cradle.em,
        resolveOptionalOrganizationHierarchyService(container),
      )
    }).scoped().proxy(),
  })
  // Resolve optional infrastructure lazily so Auth still works when Directory
  // is disabled and in lean CLI/test containers without a CacheStrategy.
  // Setting `OM_RBAC_DEFAULT_CACHE=on` opts into the in-process fallback;
  // an explicitly registered cache always wins.
  container.register({
    rbacService: asFunction(function rbacServiceFactory(cradle: { em: EntityManager }) {
      const configuredCache = resolveOptionalCache(container)
      return new RbacService(
        cradle.em,
        configuredCache ?? (isRbacDefaultCacheEnabled() ? createRbacFallbackCache() : undefined),
        resolveOptionalOrganizationHierarchyService(container),
      )
    }).scoped().proxy(),
  })
}
