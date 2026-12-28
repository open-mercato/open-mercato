import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asClass, asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ScimRouteAuthenticator } from '@open-mercato/shared/modules/api-auth'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { SsoProviderRegistry } from './lib/registry'
import { OidcProvider } from './lib/oidc-provider'
import { SsoService } from './services/ssoService'
import { AccountLinkingService } from './services/accountLinkingService'
import { SsoConfigService } from './services/ssoConfigService'
import { HrdService } from './services/hrdService'
import { ScimTokenService } from './services/scimTokenService'
import { ScimService } from './services/scimService'
import { SsoAuthService } from './services/ssoAuthService'
import { SsoAuthorizationService } from './services/ssoAuthorizationService'
import { createDefaultDnsTxtResolver } from './lib/domain-ownership'
import { resolveRoleAssignmentSyncHook } from './lib/role-assignment-sync-hook'
import { resolveReportingLineSyncHook } from './lib/reporting-line-sync-hook'
import { createSsoPrivacyHandler } from './lib/privacy'
import { createActorPrivacyHandler } from './lib/actorPrivacy'
import { registerSsoSessionOwnerEligibilityChecker } from './lib/sessionOwnerEligibility'

registerSsoSessionOwnerEligibilityChecker()

export function register(container: AppContainer) {
  registerSsoSessionOwnerEligibilityChecker()

  container.register({
    ssoAuthorizationService: asClass(SsoAuthorizationService).scoped(),
    authService: asFunction(({ em, ssoAuthorizationService }: { em: EntityManager; ssoAuthorizationService: SsoAuthorizationService }) => new SsoAuthService(em, ssoAuthorizationService)).scoped().proxy(),
    ssoProviderRegistry: asScopedService(() => {
      const registry = new SsoProviderRegistry()
      registry.register(new OidcProvider())
      return registry
    }),
    ssoService: asClass(SsoService).scoped(),
    accountLinkingService: asScopedService((scope) => new AccountLinkingService(
      scope.resolve<EntityManager>('em'),
      scope.resolve<SsoAuthorizationService>('ssoAuthorizationService'),
      resolveRoleAssignmentSyncHook(scope),
    )),
    ssoDnsTxtResolver: asValue(createDefaultDnsTxtResolver()),
    ssoConfigService: asClass(SsoConfigService).scoped(),
    hrdService: asClass(HrdService).scoped(),
    scimTokenService: asClass(ScimTokenService).scoped(),
    scimService: asScopedService((scope) => new ScimService(
      scope.resolve<EntityManager>('em'),
      scope.resolve<SsoAuthorizationService>('ssoAuthorizationService'),
      resolveReportingLineSyncHook(scope),
    )),
    scimRouteAuthenticator: asScopedService<ScimRouteAuthenticator>((scope) => async (req) => {
      const { resolveScimContext } = await import('./api/scim/context')
      try {
        const result = await resolveScimContext(req, { container: scope })
        if (result.ok && (typeof result.scope.tenantId !== 'string' || result.scope.tenantId.trim().length === 0)) {
          const [{ buildScimError, scimJson }, { resolveTranslations }] = await Promise.all([
            import('./lib/scim-response'),
            import('@open-mercato/shared/lib/i18n/server'),
          ])
          const { translate } = await resolveTranslations()
          return {
            ok: false as const,
            response: scimJson(
              buildScimError(503, translate('api.errors.serviceUnavailable', 'Service temporarily unavailable')),
              503,
            ),
          }
        }
        return result
      } catch (error) {
        const { handleScimApiError } = await import('./api/error-handler')
        return { ok: false as const, response: handleScimApiError(error, 'SCIM route authentication') }
      }
    }),
    ssoActorPrivacyHandler: asScopedService((scope) =>
      createActorPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    ssoPrivacyHandler: asScopedService((scope) =>
      createSsoPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
  })
}

defineProcessDiRegistrar(register)
