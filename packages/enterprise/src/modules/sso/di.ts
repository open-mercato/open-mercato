import { defineProcessDiRegistrar, asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { asClass, asFunction } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { SsoProviderRegistry } from './lib/registry'
import { OidcProvider } from './lib/oidc-provider'
import { NodeDnsTxtResolver } from './lib/dns-resolver'
import { SsoService } from './services/ssoService'
import { AccountLinkingService } from './services/accountLinkingService'
import { SsoConfigService } from './services/ssoConfigService'
import { SsoDomainProofService } from './services/ssoDomainProofService'
import { HrdService } from './services/hrdService'
import { ScimTokenService } from './services/scimTokenService'
import { ScimService } from './services/scimService'
import { SsoAuthService } from './services/ssoAuthService'
import { SsoAuthorizationService } from './services/ssoAuthorizationService'

export function register(container: AppContainer) {

  container.register({
    ssoAuthorizationService: asClass(SsoAuthorizationService).scoped(),
    authService: asFunction(({ em, ssoAuthorizationService }: { em: EntityManager; ssoAuthorizationService: SsoAuthorizationService }) => new SsoAuthService(em, ssoAuthorizationService)).scoped().proxy(),
    ssoProviderRegistry: asScopedService(() => {
      const registry = new SsoProviderRegistry()
      registry.register(new OidcProvider())
      return registry
    }),
    ssoDomainTxtResolver: asScopedService(() => new NodeDnsTxtResolver()),
    ssoDomainProofService: asClass(SsoDomainProofService).scoped(),
    ssoService: asClass(SsoService).scoped(),
    accountLinkingService: asClass(AccountLinkingService).scoped(),
    ssoConfigService: asClass(SsoConfigService).scoped(),
    hrdService: asClass(HrdService).scoped(),
    scimTokenService: asClass(ScimTokenService).scoped(),
    scimService: asClass(ScimService).scoped(),
  })
}

defineProcessDiRegistrar(register)
