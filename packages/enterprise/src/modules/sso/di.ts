import { asClass, asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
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
<<<<<<< HEAD

export function register(container: AppContainer) {
  const registry = new SsoProviderRegistry()
  registry.register(new OidcProvider())
=======
import { SsoAuthorizationService } from './services/ssoAuthorizationService'
import { createDefaultDnsTxtResolver } from './lib/domain-ownership'
import { createSsoPrivacyHandler } from './lib/privacy'
import { createActorPrivacyHandler } from './lib/actorPrivacy'
import { registerSsoSessionOwnerEligibilityChecker } from './lib/sessionOwnerEligibility'

registerSsoSessionOwnerEligibilityChecker()

export function register(container: AppContainer) {
  registerSsoSessionOwnerEligibilityChecker()
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))

  container.register({
    authService: asFunction(({ em }: { em: EntityManager }) => new SsoAuthService(em)).scoped().proxy(),
    ssoProviderRegistry: asValue(registry),
    ssoService: asClass(SsoService).scoped(),
    accountLinkingService: asClass(AccountLinkingService).scoped(),
    ssoConfigService: asClass(SsoConfigService).scoped(),
    hrdService: asClass(HrdService).scoped(),
    scimTokenService: asClass(ScimTokenService).scoped(),
    scimService: asClass(ScimService).scoped(),
  })
}
